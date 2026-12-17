import type { createDb } from "@orrn/db";
import { authThrottle, session, user, userPin } from "@orrn/db/schema/auth";
import { company, membership, platformAdmin } from "@orrn/db/schema/tenant";
import { and, eq, gt, gte, lt, notInArray, sql } from "drizzle-orm";

import { NO_PIN_ROLES } from "./pin-roles";
import { hashPassword, verifyPassword } from "./password";
import { throttleHit } from "./reset-throttle";
import { writeUserAudit } from "./sign-in-methods";

/**
 * Sign-in with an email and a personal six-digit PIN (docs/PIN_LOGIN.md), for floor staff.
 *
 * Off in every plant until an owner turns on `company.settings.pinLogin`. Six digits are a weak secret, so a PIN
 * session is never a strong one, owners and admins cannot use a PIN, and ten wrong tries in a row, or a hundred over
 * the PIN's life, end it until the person signs in another way and sets a new one. Only a salted scrypt hash of a keyed digest is stored, so a
 * copy of the database alone does not give the PINs away.
 */
type Db = ReturnType<typeof createDb>;

/** Wrong tries in a row that end a PIN. */
export const PIN_TRIES = 10;
/** Wrong tries in all that end a PIN, so a right one now and then does not give a patient guesser fresh tries for ever. */
export const PIN_LIFETIME_TRIES = 100;
/**
 * Wrong tries across one plant's people, so nobody tries one common PIN on everybody. Past it the plant takes no PIN
 * until the window ends. Not over 30 minutes: `limitPasswordReset` clears older windows.
 */
export const PIN_PLANT_LIMIT = { max: 30, windowMs: 30 * 60 * 1000 } as const;

/** Keypad shapes and favourites that the rules below let through. */
const COMMON = new Set(
  "102030 142536 147258 147852 147896 159357 159753 163264 246810 258147 258369 258456 258852 321654 357159 369258 369852 456123 456789 654123 741852 753159 753951 789123 789456 852456 951753 963852 987321".split(" "),
);

const dayMonth = (d: string, m: string) => Number(d) >= 1 && Number(d) <= 31 && Number(m) >= 1 && Number(m) <= 12;

/** The PINs people try first: three or fewer different digits (112233, 123321), runs (123456), keypad shapes, dates. */
export function pinProblem(pin: string): "format" | "weak" | null {
  if (!/^\d{6}$/.test(pin)) return "format";
  if (new Set(pin).size <= 3 || COMMON.has(pin)) return "weak";
  const [a, b, c] = [pin.slice(0, 2), pin.slice(2, 4), pin.slice(4)];
  if (dayMonth(a, b) || dayMonth(b, a) || dayMonth(c, b)) return "weak";
  const steps = new Set([...pin].slice(1).map((d, i) => (Number(d) - Number(pin[i]) + 10) % 10));
  return steps.size === 1 ? "weak" : null;
}

async function keyed(secret: string, userId: string, pin: string): Promise<string> {
  const text = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", text.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, text.encode(`user-pin:${userId}:${pin}`));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** An active plant that takes PINs and does not require secure sign-in, which a PIN is not. */
const plantTakesPins = sql`${company.status} = 'active' and json_extract(${company.settings}, '$.pinLogin') = 1
  and coalesce(json_extract(${company.settings}, '$.requireStrongSignIn'), 0) <> 1`;

/** True when some plant on this stage takes PINs; the sign-in page shows the button then. Never says which. */
export async function pinSignInOffered(db: Db): Promise<boolean> {
  return Boolean(await db.select({ id: company.id }).from(company).where(plantTakesPins).limit(1).get());
}

/**
 * May this person use a PIN at all? They work, below admin, in a plant that takes them, have no authenticator app (a
 * PIN must never stand in for it), owe no password change and are not Godseye staff.
 * Answers the plant that lets them, or null.
 */
async function pinPlant(db: Db, userId: string): Promise<string | null> {
  const row = await db
    .select({ companyId: company.id, twoFactor: user.twoFactorEnabled, mustChange: user.mustChangePassword, staff: platformAdmin.userId })
    .from(user)
    .innerJoin(membership, eq(membership.userId, user.id))
    .innerJoin(company, eq(company.id, membership.companyId))
    .leftJoin(platformAdmin, eq(platformAdmin.userId, user.id))
    .where(and(eq(user.id, userId), notInArray(membership.role, [...NO_PIN_ROLES]), plantTakesPins))
    .limit(1)
    .get();
  return row && row.twoFactor !== true && !row.mustChange && !row.staff ? row.companyId : null;
}

export async function pinAllowed(db: Db, userId: string): Promise<boolean> {
  return (await pinPlant(db, userId)) !== null;
}

/** Sessions made with the old PIN end when it is replaced or removed: that is how a person puts a stranger out. */
const endPinSessions = (db: Db, userId: string) => db.delete(session).where(and(eq(session.userId, userId), eq(session.signInMethod, "pin")));

/** Saves the person's PIN, replacing the old one and its count of wrong tries. The caller checked `pinProblem`. */
export async function savePin(db: Db, userId: string, pin: string, opts: { secret: string; nowMs: number }): Promise<void> {
  const pinHash = await hashPassword(await keyed(opts.secret, userId, pin));
  const values = { pinHash, failures: 0, wrongTotal: 0, setAt: new Date(opts.nowMs) };
  await db.insert(userPin).values({ userId, ...values }).onConflictDoUpdate({ target: userPin.userId, set: values });
  await endPinSessions(db, userId);
}

export async function removePin(db: Db, userId: string): Promise<boolean> {
  const gone = await db.delete(userPin).where(eq(userPin.userId, userId)).returning({ userId: userPin.userId });
  await endPinSessions(db, userId);
  return gone.length > 0;
}

/** For Settings: whether the person has a PIN, and whether wrong tries ended it. */
export async function pinState(db: Db, userId: string): Promise<{ set: boolean; locked: boolean }> {
  const row = await db.select({ failures: userPin.failures, wrongTotal: userPin.wrongTotal }).from(userPin).where(eq(userPin.userId, userId)).get();
  return { set: Boolean(row), locked: Boolean(row && (row.failures >= PIN_TRIES || row.wrongTotal >= PIN_LIFETIME_TRIES)) };
}

const plantKey = (companyId: string) => `pin:c:${companyId}`;

/** True once the plant's people have had `PIN_PLANT_LIMIT` wrong tries in this window. */
async function plantLimited(db: Db, companyId: string, nowMs: number): Promise<boolean> {
  const row = await db
    .select({ key: authThrottle.key })
    .from(authThrottle)
    .where(and(eq(authThrottle.key, plantKey(companyId)), gt(authThrottle.windowStart, nowMs - PIN_PLANT_LIMIT.windowMs), gte(authThrottle.hits, PIN_PLANT_LIMIT.max)))
    .get();
  return Boolean(row);
}

/**
 * The person an email and PIN sign in, or null. Every refusal (no such email, no PIN, not allowed, ended, wrong) gives
 * the same answer after the same hashing work. The try is counted in the statement that reads the hash, before the
 * comparison, so tries sent at once all count.
 */
export async function personForPin(db: Db, input: { email: string; pin: string }, opts: { secret: string }): Promise<string | null> {
  if (!/^\d{6}$/.test(input.pin)) return null;
  const found = await db.select({ id: user.id }).from(user).where(eq(user.email, input.email.trim().toLowerCase())).get();
  const nowMs = Date.now();
  const companyId = found ? await pinPlant(db, found.id) : null;
  const userId = found && companyId && !(await plantLimited(db, companyId, nowMs)) ? found.id : null;
  const [tried] = userId
    ? await db
        .update(userPin)
        .set({ failures: sql`${userPin.failures} + 1`, wrongTotal: sql`${userPin.wrongTotal} + 1` })
        .where(and(eq(userPin.userId, userId), lt(userPin.failures, PIN_TRIES), lt(userPin.wrongTotal, PIN_LIFETIME_TRIES)))
        .returning({ pinHash: userPin.pinHash, failures: userPin.failures, wrongTotal: userPin.wrongTotal })
    : [];
  const typed = await keyed(opts.secret, userId ?? "nobody", input.pin);
  if (!userId || !companyId || !tried) {
    await hashPassword(typed);
    return null;
  }
  if (!(await verifyPassword({ hash: tried.pinHash, password: typed }))) {
    await throttleHit(db, plantKey(companyId), nowMs, PIN_PLANT_LIMIT);
    // The plant's own log, so an owner sees somebody guessing.
    if (tried.failures === PIN_TRIES || tried.wrongTotal === PIN_LIFETIME_TRIES) await writeUserAudit(db, { userId, companyId, action: "auth.pin.locked" });
    return null;
  }
  // Only the PIN that was checked: one replaced or removed meanwhile signs nobody in.
  const cleared = await db
    .update(userPin)
    .set({ failures: 0, wrongTotal: sql`${userPin.wrongTotal} - 1` })
    .where(and(eq(userPin.userId, userId), eq(userPin.pinHash, tried.pinHash)))
    .returning({ userId: userPin.userId });
  return cleared.length === 1 ? userId : null;
}
