import type { createDb } from "@orrn/db";
import { authThrottle, userPhone } from "@orrn/db/schema/auth";
import type { AuthContext, BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { and, eq, like, lt } from "drizzle-orm";
import { z } from "zod";

import { otpSenderFor, type OtpEnv } from "./otp-sender";
import { toE164 } from "./phone-number";
import { personForPhone, redeemOtp } from "./phone-otp";
import { clientIp, throttleHit } from "./reset-throttle";

type Db = ReturnType<typeof createDb>;
type InternalAdapter = AuthContext["internalAdapter"];

/** The least time a refused sign-in takes. */
const REFUSAL_MS = 300;

/**
 * The path is Better Auth's own name for a phone sign-in on purpose: its two-factor plugin watches it, so an account
 * whose authenticator app is turned on mid-way is still asked for that code.
 */
export const PHONE_SIGN_IN_PATH = "/sign-in/phone-number";
export const PHONE_CODE_REFUSED = "PHONE_CODE_REFUSED";
/** Per client IP. Generous, because a whole plant shares one address; the per-number limits are the real ones. */
export const PHONE_IP_LIMIT = { max: 30, windowMs: 15 * 60 * 1000 } as const;

/** An IPv6 caller holds a whole /64, so that is what counts; an IPv4 address counts as itself. */
export function network(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const left = head.split(":").filter(Boolean);
  const right = (tail ?? "").split(":").filter(Boolean);
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** Counts one public phone call of `what` from this IP; false when the IP is over. */
export async function phoneCallAllowed(db: Db, what: "send" | "verify", headers: Headers | null | undefined, nowMs: number): Promise<boolean> {
  await db.delete(authThrottle).where(and(like(authThrottle.key, "waotp:%"), lt(authThrottle.windowStart, nowMs - 2 * PHONE_IP_LIMIT.windowMs)));
  const ip = clientIp(headers);
  return ip ? throttleHit(db, `waotp:${what}:${network(ip)}`, nowMs, PHONE_IP_LIMIT) : true;
}

const refused = () => new APIError("UNAUTHORIZED", { code: PHONE_CODE_REFUSED, message: "That code is wrong or has expired" });

type EndpointCtx = {
  body: { phoneNumber: string; code: string };
  request?: Request;
  headers?: Headers;
  context: { internalAdapter: InternalAdapter };
};

async function signInWithCode(db: Db, environment: OtpEnv & { BETTER_AUTH_SECRET: string }, ctx: EndpointCtx, nowMs: number) {
  const { internalAdapter } = ctx.context;
  // Off on this stage: nothing is read or written.
  if (!otpSenderFor(environment)) throw refused();
  if (!(await phoneCallAllowed(db, "verify", ctx.request?.headers ?? ctx.headers, nowMs))) {
    throw new APIError("TOO_MANY_REQUESTS", { message: "Too many requests. Try again in a few minutes." });
  }
  const phone = toE164(ctx.body.phoneNumber);
  if (!phone) throw refused();
  const userId = await personForPhone(db, phone, nowMs);
  if (!userId) throw refused();
  const ok = await redeemOtp(db, { purpose: "login", phone, userId }, ctx.body.code, { secret: environment.BETTER_AUTH_SECRET, nowMs });
  if (!ok) throw refused();
  const user = await internalAdapter.findUserById(userId);
  // Also refuses when the number moved to somebody else between the two reads.
  const held = await db
    .update(userPhone)
    .set({ lastUsedAt: new Date(nowMs) })
    .where(and(eq(userPhone.userId, userId), eq(userPhone.phone, phone)))
    .returning({ userId: userPhone.userId });
  if (!user || held.length === 0) throw refused();
  const session = await internalAdapter.createSession(userId, false);
  if (!session) throw new APIError("INTERNAL_SERVER_ERROR", { message: "Sign-in did not finish" });
  // Removing or moving a number ends its sessions in one batch. One made just after that batch is ended here.
  const still = await db.select({ userId: userPhone.userId }).from(userPhone).where(and(eq(userPhone.userId, userId), eq(userPhone.phone, phone))).get();
  if (!still) {
    await internalAdapter.deleteSession(session.token);
    throw refused();
  }
  return { user, session };
}

/** Better Auth plugin: the code typed on the sign-in page makes the session. The code is asked for over tRPC (`auth.phone.requestCode`). */
export function phoneSignIn(db: Db, environment: OtpEnv & { BETTER_AUTH_SECRET: string }) {
  return {
    id: "orrn-phone-sign-in",
    // Better Auth's own limit on `/sign-in/*` is 3 in 10 seconds per IP: too few at a shift change behind one address.
    // `phoneCallAllowed` still caps the address at 30 in 15 minutes.
    rateLimit: [{ pathMatcher: (path: string) => path === PHONE_SIGN_IN_PATH, window: 10, max: 20 }],
    endpoints: {
      signInPhoneNumber: createAuthEndpoint(
        PHONE_SIGN_IN_PATH,
        {
          method: "POST",
          body: z.object({ phoneNumber: z.string().max(32), code: z.string().max(16) }),
          // A cross-site form cannot send JSON without a preflight, so it cannot sign a visitor in as somebody else.
          metadata: { allowedMediaTypes: ["application/json"] },
        },
        async (ctx) => {
          const startedMs = Date.now();
          try {
            const { user, session } = await signInWithCode(db, environment, ctx, startedMs);
            await setSessionCookie(ctx, { session, user });
            return ctx.json({ status: true });
          } catch (error) {
            // Every refusal takes the same least time: a known number costs more reads than an unknown one.
            await new Promise((done) => setTimeout(done, Math.max(0, REFUSAL_MS - (Date.now() - startedMs))));
            if (error instanceof APIError) throw error;
            // A database error carries the bound values, so the number: log its name only.
            console.error("WhatsApp sign-in failed", error instanceof Error ? error.name : "unknown");
            throw new APIError("INTERNAL_SERVER_ERROR", { message: "Sign-in did not finish" });
          }
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
