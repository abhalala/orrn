import type { createDb } from "@orrn/db";
import { authThrottle, user } from "@orrn/db/schema/auth";
import { APIError, formCsrfMiddleware, isAPIError } from "better-auth/api";
import { and, eq, gte, lt, or } from "drizzle-orm";

import { giveTryBack, type Try } from "./pin";
import { ipKey } from "./pin-sign-in";
import { clientIp, emailHash, throttleCount } from "./reset-throttle";
import { readSessionOfRequest } from "./session-method";

type Db = ReturnType<typeof createDb>;

/**
 * How many wrong passwords and codes a sign-in takes, in 15 minutes (owner, 2026-12-17):
 * - 10 passwords for one account from one address, so one connection does not stop a person's sign-in everywhere;
 * - 100 passwords for one account from everywhere, against guessing spread over many addresses;
 * - 10 authenticator and backup codes for one person, from anywhere: only somebody with the password gets that far;
 * - 60 of either from one address, over all accounts (a plant's phones and PCs share one).
 * A try is taken before the check, so tries sent at once all count, and a right one is given back. Past the limit nothing
 * is checked: a right password gets the same 429, also for an email with no account. Counted in `auth_throttle`, on a
 * hash of the email. PINs have their own limits (pin-sign-in.ts).
 */
const WINDOW_MS = 15 * 60 * 1000;
export const PASSWORD_LIMIT = { max: 10, windowMs: WINDOW_MS } as const;
export const ACCOUNT_LIMIT = { max: 100, windowMs: WINDOW_MS } as const;
export const CODE_LIMIT = { max: 10, windowMs: WINDOW_MS } as const;
export const SIGN_IN_ADDRESS_LIMIT = { max: 60, windowMs: WINDOW_MS } as const;

/** Better Auth endpoints that check the password of the person signed in. Their tries count with the sign-in page's. */
const PASSWORD_AGAIN: ReadonlySet<string> = new Set([
  "/change-password",
  "/verify-password",
  "/delete-user",
  "/two-factor/enable",
  "/two-factor/disable",
  "/two-factor/get-totp-uri",
  "/two-factor/generate-backup-codes",
]);
const CODE_PATHS: ReadonlySet<string> = new Set(["/two-factor/verify-totp", "/two-factor/verify-backup-code", "/two-factor/verify-otp"]);
/** Better Auth's cookie between the password and the code (`TWO_FACTOR_COOKIE_NAME`). */
const CODE_STEP_COOKIE = "two_factor";

type Ctx = {
  path?: string;
  body?: unknown;
  request?: Request;
  getSignedCookie: (name: string, secret: string) => Promise<string | null | false | undefined>;
  context: {
    secret: string;
    createAuthCookie: (name: string) => { name: string };
    internalAdapter: { findVerificationValue: (identifier: string) => Promise<{ value: string } | null> };
  };
};

/** The tries a request took, until its answer says whether to give them back. */
const taken = new WeakMap<Request, Try[]>();

type Count = { key: string; limit: { max: number; windowMs: number } };

async function passwordCounts(email: string, ip: string | null): Promise<Count[]> {
  const hash = await emailHash(email);
  return [{ key: `pw:a:${hash}:${ip ?? "none"}`, limit: PASSWORD_LIMIT }, { key: `pw:e:${hash}`, limit: ACCOUNT_LIMIT }];
}

/**
 * Everybody whose code this request could be checked against: the person signed in, and the one whose password was just
 * given. Better Auth checks the first when both are there; counting both means a mix of cookies never hides a guess.
 */
async function codeCounts(db: Db, ctx: Ctx): Promise<Count[]> {
  const cookie = await ctx.getSignedCookie(ctx.context.createAuthCookie(CODE_STEP_COOKIE).name, ctx.context.secret);
  const step = cookie ? await ctx.context.internalAdapter.findVerificationValue(cookie) : null;
  const held = await readSessionOfRequest(db, ctx);
  return [...new Set([step?.value, held?.userId])].filter((id) => id !== undefined).map((id) => ({ key: `2fa:u:${id}`, limit: CODE_LIMIT }));
}

/** What this request's try counts against; empty when it checks no password or code. */
async function countsFor(db: Db, ctx: Ctx, ip: string | null): Promise<Count[]> {
  const path = ctx.path ?? "";
  if (path === "/sign-in/email") {
    const email = (ctx.body as { email?: unknown } | undefined)?.email;
    return typeof email === "string" ? passwordCounts(email, ip) : [];
  }
  if (PASSWORD_AGAIN.has(path)) {
    const held = await readSessionOfRequest(db, ctx);
    const person = held && (await db.select({ email: user.email }).from(user).where(eq(user.id, held.userId)).get());
    return person ? passwordCounts(person.email, ip) : [];
  }
  return CODE_PATHS.has(path) ? codeCounts(db, ctx) : [];
}

/** Before-hook: takes the request's tries, or answers 429. Only requests from outside; server code calling in-process is not one. */
export async function takeSignInTries(db: Db, ctx: Ctx): Promise<void> {
  if (!ctx.request) return;
  const address = clientIp(ctx.request.headers);
  const ip = address && ipKey(address);
  // Better Auth's own cross-site check, which it makes only inside the endpoint: another website must not use up tries.
  if (ctx.path === "/sign-in/email") await formCsrfMiddleware(ctx as never);
  const counts = await countsFor(db, ctx, ip);
  if (!counts.length) return;
  if (ip) counts.push({ key: `pw:i:${ip}`, limit: SIGN_IN_ADDRESS_LIMIT });
  const nowMs = Date.now();
  // Old windows are of no use (the longest is 30 minutes, for PINs); keep the table small.
  await db.delete(authThrottle).where(lt(authThrottle.windowStart, nowMs - 2 * WINDOW_MS));
  const tries: Try[] = [];
  for (const { key, limit } of counts) {
    const { hits, windowStart } = await throttleCount(db, key, nowMs, limit);
    tries.push({ key, windowStart });
    if (hits > limit.max) {
      // Nothing was checked, so this try counts nowhere.
      for (const other of tries) await giveTryBack(db, other);
      throw new APIError("TOO_MANY_REQUESTS", { message: "Too many tries. Try again in 15 minutes." });
    }
  }
  taken.set(ctx.request, tries);
}

/**
 * The password or code was right: its tries come off the count. Never throws: a try left counted ends with its window,
 * while what runs after this (the audit row, ending buddy grants on a password change) must not be skipped.
 */
async function giveSignInTriesBack(db: Db, ctx: { request?: Request }): Promise<void> {
  const tries = ctx.request && taken.get(ctx.request);
  if (!ctx.request || !tries) return;
  taken.delete(ctx.request);
  try {
    for (const one of tries) await giveTryBack(db, one);
  } catch (error) {
    console.error("sign-in try not given back", error instanceof Error ? error.name : "unknown");
  }
}

/** `signInRemovalBody` answers in the before-hook, so no after-hook runs: gives the tries back unless it said the password is wrong. */
export async function withSignInTries<T>(db: Db, ctx: { request?: Request }, answer: () => Promise<T | undefined>): Promise<T | undefined> {
  try {
    const answered = await answer();
    if (answered !== undefined) await giveSignInTriesBack(db, ctx);
    return answered;
  } catch (error) {
    if (isAPIError(error) && error.body?.code !== "INVALID_PASSWORD") await giveSignInTriesBack(db, ctx);
    throw error;
  }
}

/** Better Auth's answers given before it looks at the password or code. Any other error keeps the try. */
const NOT_CHECKED: ReadonlySet<unknown> = new Set(["PASSWORD_TOO_SHORT", "PASSWORD_TOO_LONG", "TWO_FACTOR_NOT_ENABLED", "TOTP_NOT_ENABLED", "BACKUP_CODES_NOT_ENABLED", "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE"]);

/** After-hook: any answer but an error means the password or code was right. */
export async function signInTriesAfter(db: Db, ctx: { request?: Request; context: { returned?: unknown } }): Promise<void> {
  const { returned } = ctx.context;
  if (!isAPIError(returned) || NOT_CHECKED.has(returned.body?.code)) await giveSignInTriesBack(db, ctx);
}

/** A new password set from the emailed link: tries at the old one no longer hold the person up. */
export async function forgetPasswordTries(db: Db, email: string): Promise<void> {
  const hash = await emailHash(email);
  const prefix = `pw:a:${hash}`;
  // ";" follows ":", so the second is every address of this email.
  await db.delete(authThrottle).where(or(eq(authThrottle.key, `pw:e:${hash}`), and(gte(authThrottle.key, `${prefix}:`), lt(authThrottle.key, `${prefix};`))));
}
