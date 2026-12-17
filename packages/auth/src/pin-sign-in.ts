import type { createDb } from "@orrn/db";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { z } from "zod";

import { PIN_MESSAGE, PIN_SESSION_LIMITED } from "./enrolment-guard";
import { giveTryBack, personForPin, pinStillSet } from "./pin";
import { clientIp, throttleCount } from "./reset-throttle";
import { sessionOfRequest } from "./session-method";

type Db = ReturnType<typeof createDb>;

export const PIN_SIGN_IN_PATH = "/sign-in/pin";
export const PIN_REFUSED = "PIN_REFUSED";
/**
 * Wrong tries from one place, so one person cannot stop everybody's PIN: at ten a PIN, that is two people's in a window.
 * A right PIN is taken back out of the count. A device somebody has signed in on with a PIN counts on its own (a signed
 * cookie naming that person), so a stranger on the plant's Wi-Fi who uses up the address does not stop the plant's tablets.
 */
export const PIN_IP_LIMIT = { max: 20, windowMs: 15 * 60 * 1000 } as const;
const DEVICE_COOKIE = "pin_device";
const DEVICE_COOKIE_MAX_AGE = 90 * 24 * 60 * 60;

/** One home or phone line can hold an IPv6 /56, so its addresses count as one. */
export function ipKey(ip: string): string {
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => g.padStart(4, "0")).join("").slice(0, 14)}::/56`;
}

/**
 * All a PIN session may call at Better Auth's own endpoints: read itself, sign out, and sign in another way. The rest
 * manages the account or hands out its other credentials (`/get-access-token` gives the Google token, which signs in).
 */
const ALLOWED_PATHS = new Set([
  "/get-session",
  "/sign-out",
  "/sign-up/email",
  "/magic-link/verify",
  "/request-password-reset",
  "/reset-password",
  "/reset-password/:token",
  "/callback/:id",
  "/passkey/generate-authenticate-options",
  "/passkey/verify-authentication",
  // The code step of a password sign-in; from a PIN session itself the enrolment guard refuses the first.
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
  "/expo-authorization-proxy",
  "/error",
  "/ok",
]);

/** Before-hook: refuses every other path to a session made with a PIN. Reads the live `session` row, not a cookie's copy. */
export async function pinSessionGuard(db: Db, ctx: { path?: string }): Promise<void> {
  if (!ctx.path || ALLOWED_PATHS.has(ctx.path) || ctx.path.startsWith("/sign-in/")) return;
  const current = await sessionOfRequest(db, ctx);
  if (current?.signInMethod === "pin") throw new APIError("FORBIDDEN", { code: PIN_SESSION_LIMITED, message: PIN_MESSAGE });
}

/** Better Auth plugin: a username and a PIN make a session (`pin.ts`). */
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
          body: z.object({ username: z.string().max(64), pin: z.string().max(16) }),
          // A cross-site form cannot send JSON without a preflight, so it cannot sign a visitor in as somebody else.
          metadata: { allowedMediaTypes: ["application/json"] },
        },
        async (ctx) => {
          const ip = clientIp(ctx.request?.headers ?? ctx.headers);
          const deviceCookie = ctx.context.createAuthCookie(DEVICE_COOKIE, { maxAge: DEVICE_COOKIE_MAX_AGE });
          const device = await ctx.getSignedCookie(deviceCookie.name, ctx.context.secret);
          const key = device ? `pin:d:${device}` : ip ? `pin:i:${ipKey(ip)}` : null;
          const counted = key ? await throttleCount(db, key, Date.now(), PIN_IP_LIMIT) : null;
          if (counted && counted.hits > PIN_IP_LIMIT.max) {
            throw new APIError("TOO_MANY_REQUESTS", { message: "Too many requests. Try again in a few minutes." });
          }
          const checked = await personForPin(db, ctx.body, { secret });
          const userId = checked?.userId;
          const person = userId ? await ctx.context.internalAdapter.findUserById(userId) : null;
          if (!checked || !userId || !person) throw new APIError("UNAUTHORIZED", { code: PIN_REFUSED, message: "Wrong username or PIN" });
          if (key && counted) await giveTryBack(db, { key, windowStart: counted.windowStart });
          // `true`: a one-day session that ends with the browser, for tablets people share.
          const session = await ctx.context.internalAdapter.createSession(userId, true);
          if (!session) throw new APIError("INTERNAL_SERVER_ERROR", { message: "Sign-in did not finish" });
          if (!(await pinStillSet(db, checked))) {
            await ctx.context.internalAdapter.deleteSession(session.token);
            throw new APIError("UNAUTHORIZED", { code: PIN_REFUSED, message: "Wrong username or PIN" });
          }
          await setSessionCookie(ctx, { session, user: person }, true);
          await ctx.setSignedCookie(deviceCookie.name, userId, ctx.context.secret, deviceCookie.attributes);
          return ctx.json({ status: true });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}
