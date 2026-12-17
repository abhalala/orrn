import type { createDb } from "@orrn/db";
import { authThrottle, userPhone } from "@orrn/db/schema/auth";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { and, eq, like, lt } from "drizzle-orm";
import { z } from "zod";

import { otpSenderFor, type OtpEnv } from "./otp-sender";
import { toE164 } from "./phone-number";
import { personForPhone, redeemOtp } from "./phone-otp";
import { clientIp, throttleHit } from "./reset-throttle";

type Db = ReturnType<typeof createDb>;

/**
 * The path is Better Auth's own name for a phone sign-in on purpose: its two-factor plugin watches it, so an account
 * whose authenticator app is turned on mid-way is still asked for that code.
 */
export const PHONE_SIGN_IN_PATH = "/sign-in/phone-number";
export const PHONE_CODE_REFUSED = "PHONE_CODE_REFUSED";
/** Per client IP. Generous, because a whole plant shares one address; the per-number limits are the real ones. */
export const PHONE_IP_LIMIT = { max: 30, windowMs: 15 * 60 * 1000 } as const;

/** Counts one public phone call of `what` from this IP; false when the IP is over. */
export async function phoneCallAllowed(db: Db, what: "send" | "verify", headers: Headers | null | undefined, nowMs: number): Promise<boolean> {
  await db.delete(authThrottle).where(and(like(authThrottle.key, "waotp:%"), lt(authThrottle.windowStart, nowMs - 2 * PHONE_IP_LIMIT.windowMs)));
  const ip = clientIp(headers);
  return ip ? throttleHit(db, `waotp:${what}:${ip}`, nowMs, PHONE_IP_LIMIT) : true;
}

const refused = () => new APIError("UNAUTHORIZED", { code: PHONE_CODE_REFUSED, message: "That code is wrong or has expired" });

/** Better Auth plugin: the code typed on the sign-in page makes the session. The code is asked for over tRPC (`auth.phone.requestCode`). */
export function phoneSignIn(db: Db, environment: OtpEnv & { BETTER_AUTH_SECRET: string }) {
  return {
    id: "orrn-phone-sign-in",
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
          const nowMs = Date.now();
          if (!(await phoneCallAllowed(db, "verify", ctx.request?.headers ?? ctx.headers, nowMs))) {
            throw new APIError("TOO_MANY_REQUESTS", { message: "Too many requests. Try again in a few minutes." });
          }
          const phone = toE164(ctx.body.phoneNumber);
          if (!phone || !otpSenderFor(environment)) throw refused();
          const userId = await personForPhone(db, phone, nowMs);
          if (!userId) throw refused();
          const ok = await redeemOtp(db, { purpose: "login", phone, userId }, ctx.body.code, { secret: environment.BETTER_AUTH_SECRET, nowMs });
          if (!ok) throw refused();
          const person = await ctx.context.internalAdapter.findUserById(userId);
          // Also refuses when the number moved to somebody else between the two reads.
          const held = await db
            .update(userPhone)
            .set({ lastUsedAt: new Date(nowMs) })
            .where(and(eq(userPhone.userId, userId), eq(userPhone.phone, phone)))
            .returning({ userId: userPhone.userId });
          if (!person || held.length === 0) throw refused();
          const session = await ctx.context.internalAdapter.createSession(userId, false);
          if (!session) throw new APIError("INTERNAL_SERVER_ERROR", { message: "Sign-in did not finish" });
          await setSessionCookie(ctx, { session, user: person });
          return ctx.json({ status: true });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
