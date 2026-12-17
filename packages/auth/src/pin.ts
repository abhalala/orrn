import type { createDb } from "@orrn/db";
import { authThrottle, session, user, userPin } from "@orrn/db/schema/auth";
import { company, membership, platformAdmin } from "@orrn/db/schema/tenant";
import { and, eq, inArray, lt, sql } from "drizzle-orm";

import { cleanUsername, PIN_ROLES } from "@orrn/domain";
import { hashPassword, verifyPassword } from "./password";
import { throttleCount } from "./reset-throttle";
import { writeUserAudit } from "./sign-in-methods";

/**
 * Sign-in with a username and a six-digit PIN (docs/PIN_LOGIN.md), for floor staff. An owner, admin or manager sets both.
 *
 * Off in every plant until an owner turns on `company.settings.pinLogin`. Six digits are a weak secret, so a PIN
 * session is never a strong one, only floor roles may use one, it opens only the plant that set it, and ten wrong tries
 * in a row, or a hundred over the PIN's life, end it until somebody sets a new one. Only a salted scrypt hash of a keyed
 * digest is stored, so a copy of the database alone does not give the PINs away.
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
export const PIN_PLANT_LIMIT = { max: 100, windowMs: 30 * 60 * 1000 } as const;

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

/** The key is derived from the server's secret for PINs alone: cookies are signed with that secret itself. */
async function keyed(secret: string, userId: string, pin: string): Promise<string> {
  const text = new TextEncoder();
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: text.encode("orrn user-pin") },
    await crypto.subtle.importKey("raw", text.encode(secret), "HKDF", false, ["deriveKey"]),
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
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
 * May this person use a PIN in this plant? They work there in a floor role, the plant takes PINs, and they have no
 * authenticator app (a PIN must never stand in for it), owe no password change and are not Godseye staff.
 */
export async function pinAllowed(db: Db, userId: string, companyId: string): Promise<boolean> {
  const row = await db
    .select({ twoFactor: user.twoFactorEnabled, mustChange: user.mustChangePassword, staff: platformAdmin.userId })
    .from(user)
    .innerJoin(membership, eq(membership.userId, user.id))
    .innerJoin(company, eq(company.id, membership.companyId))
    .leftJoin(platformAdmin, eq(platformAdmin.userId, user.id))
    .where(and(eq(user.id, userId), eq(company.id, companyId), inArray(membership.role, [...PIN_ROLES]), plantTakesPins))
    .limit(1)
    .get();
  return Boolean(row && row.twoFactor !== true && !row.mustChange && !row.staff);
}

export const hashPin = async (secret: string, userId: string, pin: string) => hashPassword(await keyed(secret, userId, pin));

/** Is this the PIN behind `pinHash`? For somebody already signed in with it; sign-in itself counts its tries (`personForPin`). */
export const isSamePin = async (secret: string, userId: string, pin: string, pinHash: string) => verifyPassword({ hash: pinHash, password: await keyed(secret, userId, pin) });

/** Sessions made with the old PIN end when it is replaced or the person leaves. For a batch. */
export const endPinSessions = (db: Db, userId: string) => db.delete(session).where(and(eq(session.userId, userId), eq(session.signInMethod, "pin")));

/** True once wrong tries ended the PIN. */
export const pinLocked = (row: { failures: number; wrongTotal: number }) => row.failures >= PIN_TRIES || row.wrongTotal >= PIN_LIFETIME_TRIES;

const plantKey = (companyId: string) => `pin:c:${companyId}`;

/** One counted try: its throttle key and the window it was counted in. */
export type Try = { key: string; windowStart: number };

/**
 * Takes one of the plant's tries for this window before the PIN is checked, so tries sent at once all count; a right PIN
 * gives it back. The first try past the limit is written to the plant's audit log. Null when the plant is over.
 */
async function takePlantTry(db: Db, person: { userId: string; companyId: string }, nowMs: number): Promise<Try | null> {
  const key = plantKey(person.companyId);
  const { hits, windowStart } = await throttleCount(db, key, nowMs, PIN_PLANT_LIMIT);
  if (hits <= PIN_PLANT_LIMIT.max) return { key, windowStart };
  if (hits === PIN_PLANT_LIMIT.max + 1) await writeUserAudit(db, { userId: person.userId, companyId: person.companyId, action: "auth.pin.plantLimited" });
  return null;
}

/** Takes one counted try back out: it was a right PIN. Only from its own window, never from a newer one's wrong tries. */
export const giveTryBack = (db: Db, taken: Try) =>
  db
    .update(authThrottle)
    .set({ hits: sql`max(0, ${authThrottle.hits} - 1)` })
    .where(and(eq(authThrottle.key, taken.key), eq(authThrottle.windowStart, taken.windowStart)));

/**
 * The person a username and PIN sign in, or null. Every refusal (no such username, no PIN, not allowed, ended, wrong) gives
 * the same answer after the same hashing work. The try is counted in the statement that reads the hash, before the
 * comparison, so tries sent at once all count. The person's try comes first: once their PIN is stopped, no number of
 * requests at that username costs the plant anything.
 */
export async function personForPin(db: Db, input: { username: string; pin: string }, opts: { secret: string }): Promise<{ userId: string; pinHash: string } | null> {
  if (!/^\d{6}$/.test(input.pin)) return null;
  const found = await db
    .select({ userId: userPin.userId, companyId: userPin.companyId, failures: userPin.failures, wrongTotal: userPin.wrongTotal })
    .from(userPin)
    .where(eq(userPin.username, cleanUsername(input.username)))
    .get();
  const nowMs = Date.now();
  const person = found && !pinLocked(found) && (await pinAllowed(db, found.userId, found.companyId)) ? found : null;
  const userId = person?.userId;
  const [tried] = userId
    ? await db
        .update(userPin)
        .set({ failures: sql`${userPin.failures} + 1`, wrongTotal: sql`${userPin.wrongTotal} + 1` })
        .where(and(eq(userPin.userId, userId), lt(userPin.failures, PIN_TRIES), lt(userPin.wrongTotal, PIN_LIFETIME_TRIES)))
        .returning({ pinHash: userPin.pinHash, failures: userPin.failures, wrongTotal: userPin.wrongTotal })
    : [];
  const plantTry = person && tried ? await takePlantTry(db, person, nowMs) : null;
  // The plant is over its limit, so the PIN is not checked and the person's try was none.
  if (person && tried && !plantTry) {
    await db
      .update(userPin)
      .set({ failures: sql`max(0, ${userPin.failures} - 1)`, wrongTotal: sql`max(0, ${userPin.wrongTotal} - 1)` })
      .where(and(eq(userPin.userId, person.userId), eq(userPin.pinHash, tried.pinHash)));
  }
  const typed = await keyed(opts.secret, userId ?? "nobody", input.pin);
  if (!person || !plantTry || !userId || !tried) {
    await hashPassword(typed);
    return null;
  }
  if (!(await verifyPassword({ hash: tried.pinHash, password: typed }))) {
    // The plant's own log, so an owner sees somebody guessing.
    if (tried.failures === PIN_TRIES || tried.wrongTotal === PIN_LIFETIME_TRIES) await writeUserAudit(db, { userId, companyId: person.companyId, action: "auth.pin.locked" });
    return null;
  }
  // Only the PIN that was checked: one replaced or removed meanwhile signs nobody in.
  const cleared = await db
    .update(userPin)
    .set({ failures: 0, wrongTotal: sql`${userPin.wrongTotal} - 1` })
    .where(and(eq(userPin.userId, userId), eq(userPin.pinHash, tried.pinHash)))
    .returning({ userId: userPin.userId });
  if (cleared.length !== 1) return null;
  await giveTryBack(db, plantTry);
  return { userId, pinHash: tried.pinHash };
}

/** Is this still the person's PIN? Asked once the session exists: a PIN changed meanwhile ended only the sessions it could see. */
export async function pinStillSet(db: Db, checked: { userId: string; pinHash: string }): Promise<boolean> {
  return Boolean(await db.select({ userId: userPin.userId }).from(userPin).where(and(eq(userPin.userId, checked.userId), eq(userPin.pinHash, checked.pinHash))).get());
}
