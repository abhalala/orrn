import type { createDb } from "@orrn/db";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { z } from "zod";

import { PIN_MESSAGE, PIN_SESSION_LIMITED } from "./enrolment-guard";
import { personForPin } from "./pin";
import { clientIp, throttleHit } from "./reset-throttle";
import { sessionOfRequest } from "./session-method";

type Db = ReturnType<typeof createDb>;

export const PIN_SIGN_IN_PATH = "/sign-in/pin";
export const PIN_REFUSED = "PIN_REFUSED";
/** Per client IP. Generous, because a whole plant shares one address; the tries per PIN and per plant (pin.ts) are the real limits. */
export const PIN_IP_LIMIT = { max: 120, windowMs: 15 * 60 * 1000 } as const;

/** One home or phone line holds a whole IPv6 /64, so its addresses count as one. */
export function ipKey(ip: string): string {
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** What a PIN session may not do at Better Auth's own endpoints: change, check or remove any way of signing in. */
const REFUSED_PATHS = new Set([
  "/change-password",
  "/set-password",
  "/verify-password",
  "/change-email",
  "/delete-user",
  "/unlink-account",
  "/link-social",
  "/two-factor/enable",
  "/two-factor/disable",
  "/two-factor/get-totp-uri",
  "/two-factor/generate-backup-codes",
  "/passkey/generate-register-options",
  "/passkey/verify-registration",
  "/passkey/delete-passkey",
  "/passkey/update-passkey",
]);

/** Before-hook: refuses those paths to a session made with a PIN. Reads the live `session` row, not a cookie's copy. */
export async function pinSessionGuard(db: Db, ctx: { path?: string }): Promise<void> {
  if (!ctx.path || !REFUSED_PATHS.has(ctx.path)) return;
  const current = await sessionOfRequest(db, ctx);
  if (current?.signInMethod === "pin") throw new APIError("FORBIDDEN", { code: PIN_SESSION_LIMITED, message: PIN_MESSAGE });
}

/** Better Auth plugin: an email and a personal PIN make a session (`pin.ts`). */
export function pinSignIn(db: Db, secret: string) {
  return {
    id: "orrn-pin-sign-in",
    // Better Auth's own limit on `/sign-in/*` is 3 in 10 seconds per IP: too few at a shift change behind one address.
    rateLimit: [{ pathMatcher: (path: string) => path === PIN_SIGN_IN_PATH, window: 10, max: 20 }],
    endpoints: {
      signInPin: createAuthEndpoint(
        PIN_SIGN_IN_PATH,
        {
          method: "POST",
          body: z.object({ email: z.string().max(254), pin: z.string().max(16) }),
          // A cross-site form cannot send JSON without a preflight, so it cannot sign a visitor in as somebody else.
          metadata: { allowedMediaTypes: ["application/json"] },
        },
        async (ctx) => {
          const ip = clientIp(ctx.request?.headers ?? ctx.headers);
          if (ip && !(await throttleHit(db, `pin:i:${ipKey(ip)}`, Date.now(), PIN_IP_LIMIT))) {
            throw new APIError("TOO_MANY_REQUESTS", { message: "Too many requests. Try again in a few minutes." });
          }
          const userId = await personForPin(db, ctx.body, { secret });
          const person = userId ? await ctx.context.internalAdapter.findUserById(userId) : null;
          if (!userId || !person) throw new APIError("UNAUTHORIZED", { code: PIN_REFUSED, message: "Wrong email or PIN" });
          // `true`: a one-day session that ends with the browser, for tablets people share.
          const session = await ctx.context.internalAdapter.createSession(userId, true);
          if (!session) throw new APIError("INTERNAL_SERVER_ERROR", { message: "Sign-in did not finish" });
          await setSessionCookie(ctx, { session, user: person }, true);
          return ctx.json({ status: true });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
