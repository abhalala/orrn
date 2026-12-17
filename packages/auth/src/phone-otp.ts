import type { createDb } from "@orrn/db";
import { phoneOtp, user, userPhone } from "@orrn/db/schema/auth";
import { company, membership, platformAdmin } from "@orrn/db/schema/tenant";
import { and, desc, eq, gt, isNull, lt, ne, sql, type SQL } from "drizzle-orm";

import { otpSenderFor, OtpSendError, type OtpEnv, type OtpSender } from "./otp-sender";

/**
 * Sign-in with a phone number and a one-time code sent over WhatsApp (docs/WHATSAPP_OTP.md).
 *
 * Off everywhere unless the stage has a sender (`otpSenderFor`) AND the plant has `settings.whatsappOtpLogin`
 * (set only by Godseye, `platform.companiesSetWhatsappLogin`). It signs in an existing account by its verified
 * number (`user_phone`) and never creates one. A code is six digits, works once, for five minutes; only its HMAC
 * is stored. Five wrong tries end a code and ten in a day lock the number's codes for that purpose.
 *
 * Every limit is inside the statement that writes, so requests sent at once cannot all pass.
 */
type Db = ReturnType<typeof createDb>;
export type OtpPurpose = "login" | "verify";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const OTP_CODE_MS = 5 * MINUTE;
/** The least time between two codes to one number. */
export const OTP_RESEND_MS = MINUTE;
export const OTP_SENDS_PER_HOUR = 5;
export const OTP_SENDS_PER_DAY = 10;
/** Wrong tries that end one code. */
export const OTP_TRIES = 5;
/** Wrong tries in a day, over every code of the number, after which none is sent or accepted. */
export const OTP_LOCK_FAILURES = 10;
/** Operators reissue a dropped number after about 90 days: one not used for this long must be verified again. */
export const PHONE_IDLE_MS = 60 * DAY;

const at = (ms: number) => new Date(ms);

/** Six digits, every value equally likely. */
export function newOtpCode(): string {
  const limit = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000;
  const word = new Uint32Array(1);
  do crypto.getRandomValues(word);
  while (word[0]! >= limit);
  return String(word[0]! % 1_000_000).padStart(6, "0");
}

const keyFor = (secret: string) =>
  crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
// Bound to the row, purpose, person and number. Keyed, because six digits under a plain hash are found by trying them all.
const signed = (row: { id: string; purpose: OtpPurpose; userId: string; phone: string }, code: string) =>
  new TextEncoder().encode(`phone-otp:${row.id}:${row.purpose}:${row.userId}:${row.phone}:${code}`);

const toHex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (b) => Number.parseInt(b, 16));

const count = (where: SQL | undefined) => sql`(select count(*) from ${phoneOtp} where ${where})`;
const failures = (key: { purpose: OtpPurpose; phone: string; userId: string }, nowMs: number) =>
  sql`(select coalesce(sum(f.failures), 0) from phone_otp f where f.phone = ${key.phone} and f.purpose = ${key.purpose}
    and f.user_id = ${key.userId} and f.created_at > ${nowMs - DAY})`;

/** Makes a code and ends the number's earlier ones, or null when a limit or the lockout refuses. */
export async function issueOtp(
  db: Db,
  key: { purpose: OtpPurpose; phone: string; userId: string },
  opts: { secret: string; nowMs: number },
): Promise<{ id: string; code: string } | null> {
  const { nowMs } = opts;
  const id = crypto.randomUUID();
  const code = newOtpCode();
  const codeHash = toHex(await crypto.subtle.sign("HMAC", await keyFor(opts.secret), signed({ id, ...key }, code)));
  await db.delete(phoneOtp).where(lt(phoneOtp.createdAt, at(nowMs - DAY)));
  // Counted per number and per person: a signed-in person cannot text many numbers, nor many people one number.
  const sentSince = (column: typeof phoneOtp.phone | typeof phoneOtp.userId, value: string, since: number) =>
    count(and(eq(column, value), eq(phoneOtp.purpose, key.purpose), gt(phoneOtp.createdAt, at(since))));
  const within = (column: typeof phoneOtp.phone | typeof phoneOtp.userId, value: string) => sql`${sentSince(column, value, nowMs - OTP_RESEND_MS)} = 0
    and ${sentSince(column, value, nowMs - HOUR)} < ${OTP_SENDS_PER_HOUR}
    and ${sentSince(column, value, nowMs - DAY)} < ${OTP_SENDS_PER_DAY}`;
  const inserted = await db.all<{ id: string }>(sql`
    insert into phone_otp (id, purpose, phone, user_id, code_hash, failures, created_at, expires_at)
    select ${id}, ${key.purpose}, ${key.phone}, ${key.userId}, ${codeHash}, 0, ${nowMs}, ${nowMs + OTP_CODE_MS}
    where ${within(phoneOtp.phone, key.phone)} and ${within(phoneOtp.userId, key.userId)}
      and ${failures(key, nowMs)} < ${OTP_LOCK_FAILURES}
    returning id`);
  if (inserted.length === 0) return null;
  await db
    .update(phoneOtp)
    .set({ usedAt: at(nowMs) })
    .where(and(eq(phoneOtp.userId, key.userId), eq(phoneOtp.purpose, key.purpose), isNull(phoneOtp.usedAt), ne(phoneOtp.id, id)));
  return { id, code };
}

/**
 * Checks a typed code and spends it. One answer for every refusal (wrong, expired, used, locked, no such number), so
 * a caller cannot tell them apart. The try is counted before the code is compared, so tries sent at once all count.
 */
export async function redeemOtp(
  db: Db,
  key: { purpose: OtpPurpose; phone: string; userId: string },
  code: string,
  opts: { secret: string; nowMs: number },
): Promise<boolean> {
  const { nowMs } = opts;
  if (!/^\d{6}$/.test(code)) return false;
  const live = and(isNull(phoneOtp.usedAt), gt(phoneOtp.expiresAt, at(nowMs)));
  const row = await db
    .select({ id: phoneOtp.id })
    .from(phoneOtp)
    .where(and(eq(phoneOtp.phone, key.phone), eq(phoneOtp.userId, key.userId), eq(phoneOtp.purpose, key.purpose), live))
    .orderBy(desc(phoneOtp.createdAt))
    .get();
  if (!row) return false;
  const [tried] = await db
    .update(phoneOtp)
    .set({ failures: sql`${phoneOtp.failures} + 1` })
    .where(and(eq(phoneOtp.id, row.id), live, lt(phoneOtp.failures, OTP_TRIES), sql`${failures(key, nowMs)} < ${OTP_LOCK_FAILURES}`))
    .returning({ codeHash: phoneOtp.codeHash });
  if (!tried) return false;
  // `verify` compares in constant time.
  if (!(await crypto.subtle.verify("HMAC", await keyFor(opts.secret), fromHex(tried.codeHash), signed({ id: row.id, ...key }, code)))) return false;
  const spent = await db
    .update(phoneOtp)
    .set({ usedAt: at(nowMs), failures: sql`${phoneOtp.failures} - 1` })
    .where(and(eq(phoneOtp.id, row.id), isNull(phoneOtp.usedAt)))
    .returning({ id: phoneOtp.id });
  return spent.length === 1;
}

/** A plant that takes WhatsApp codes: active, switched on, and not one that requires secure sign-in (a code is not). */
const plantTakesCodes = sql`${company.status} = 'active' and json_extract(${company.settings}, '$.whatsappOtpLogin') = 1
  and coalesce(json_extract(${company.settings}, '$.requireStrongSignIn'), 0) <> 1`;

/** True when some plant on this stage takes codes; the sign-in page shows the button then. Says nothing about who. */
export async function phoneSignInOffered(db: Db, environment: OtpEnv): Promise<boolean> {
  if (!otpSenderFor(environment)) return false;
  return Boolean(await db.select({ id: company.id }).from(company).where(plantTakesCodes).limit(1).get());
}

/**
 * May this person use WhatsApp codes at all? They belong to a plant that takes them, have no authenticator app (a
 * code must never stand in for it), owe no password change, and are not Godseye staff (who reach every plant).
 */
export async function phoneSignInAllowed(db: Db, userId: string): Promise<boolean> {
  const row = await db
    .select({ twoFactor: user.twoFactorEnabled, mustChange: user.mustChangePassword, staff: platformAdmin.userId })
    .from(user)
    .innerJoin(membership, eq(membership.userId, user.id))
    .innerJoin(company, eq(company.id, membership.companyId))
    .leftJoin(platformAdmin, eq(platformAdmin.userId, user.id))
    .where(and(eq(user.id, userId), plantTakesCodes))
    .limit(1)
    .get();
  return Boolean(row && row.twoFactor !== true && !row.mustChange && !row.staff);
}

/** The person a verified, recently used number signs in, if they may use codes. */
export async function personForPhone(db: Db, phone: string, nowMs: number): Promise<string | null> {
  const row = await db
    .select({ userId: userPhone.userId, verifiedAt: userPhone.verifiedAt, lastUsedAt: userPhone.lastUsedAt })
    .from(userPhone)
    .where(eq(userPhone.phone, phone))
    .get();
  if (!row || nowMs - (row.lastUsedAt ?? row.verifiedAt).getTime() > PHONE_IDLE_MS) return null;
  return (await phoneSignInAllowed(db, row.userId)) ? row.userId : null;
}

export type SendResult = "sent" | "limited" | "failed";

/** Makes and sends one code. The log names the provider and its status numbers only. */
export async function sendOtp(
  db: Db,
  sender: OtpSender,
  key: { purpose: OtpPurpose; phone: string; userId: string },
  opts: { secret: string; nowMs: number },
): Promise<SendResult> {
  const made = await issueOtp(db, key, opts);
  if (!made) return "limited";
  try {
    await sender.send({ to: key.phone, code: made.code });
    return "sent";
  } catch (error) {
    await db.update(phoneOtp).set({ usedAt: at(opts.nowMs) }).where(eq(phoneOtp.id, made.id));
    console.error(error instanceof OtpSendError ? error.message : "WhatsApp code not sent");
    return "failed";
  }
}

/** The public request: sends a code when the number signs somebody in, and says nothing either way. */
export async function sendLoginCode(db: Db, environment: OtpEnv & { BETTER_AUTH_SECRET: string }, phone: string, nowMs: number): Promise<void> {
  const sender = otpSenderFor(environment);
  if (!sender) return;
  const userId = await personForPhone(db, phone, nowMs);
  if (userId) await sendOtp(db, sender, { purpose: "login", phone, userId }, { secret: environment.BETTER_AUTH_SECRET, nowMs });
}
