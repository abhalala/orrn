import type { createDb } from "@orrn/db";
import { verification } from "@orrn/db/schema/auth";
import { APIError } from "better-auth/api";
import { and, eq, gt } from "drizzle-orm";

type Db = ReturnType<typeof createDb>;

/**
 * Council round 1, A5: `@better-auth/expo`'s `/expo-authorization-proxy` (GET) redirects to whatever
 * `authorizationURL` it is given and sets the OAuth state cookie from it; with `oauthState` it sets the
 * `oauth_state` cookie straight from the URL. Unguarded that is an open redirect on the API's own domain
 * and a way to plant a state cookie in someone's browser.
 *
 * ORRN's only provider is Google, and the native app (`apps/native/lib/google-flow.ts`) sends only
 * `authorizationURL`, the URL Better Auth's own `/sign-in/social` answered. So the proxy follows only
 * an `https://accounts.google.com` URL (exact origin: no other host, port or scheme, no user info), and
 * refuses `oauthState` outright. The proxy puts the URL's `state` in a signed cookie, so that must be the state of a
 * sign-in this server started and still waits for (its `verification` row). It does not prove who
 * started it. Runs in the auth `hooks.before`.
 */
export const EXPO_PROXY_PATH = "/expo-authorization-proxy";
export const EXPO_PROXY_REFUSED = "EXPO_PROXY_REFUSED";
const GOOGLE_AUTHORIZATION_ORIGIN = "https://accounts.google.com";

function refuse(): never {
  throw new APIError("BAD_REQUEST", { code: EXPO_PROXY_REFUSED, message: "This sign-in link is not valid. Start again from the app." });
}

/** True for an authorization URL the proxy may follow. */
export function isGoogleAuthorizationUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.origin === GOOGLE_AUTHORIZATION_ORIGIN && !url.username && !url.password;
}

/** True for the `state` of a sign-in this server started and that has not ended. */
async function isOwnState(db: Db, state: string | null): Promise<boolean> {
  if (!state) return false;
  const row = await db
    .select({ value: verification.value })
    .from(verification)
    .where(and(eq(verification.identifier, state), gt(verification.expiresAt, new Date())))
    .limit(1)
    .get();
  try {
    return row !== undefined && (JSON.parse(row.value) as { oauthState?: unknown } | null)?.oauthState === state;
  } catch {
    return false;
  }
}

export async function expoProxyGuard(db: Db, ctx: { path?: string; query?: unknown }): Promise<void> {
  if (ctx.path !== EXPO_PROXY_PATH) return;
  const query = (ctx.query ?? {}) as { authorizationURL?: unknown; oauthState?: unknown };
  if (query.oauthState !== undefined) refuse();
  if (!isGoogleAuthorizationUrl(query.authorizationURL)) refuse();
  if (!(await isOwnState(db, new URL(query.authorizationURL as string).searchParams.get("state")))) refuse();
}
