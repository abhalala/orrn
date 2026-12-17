import type { MessageKey } from "@orrn/i18n";

import { freshSignInNeeded } from "@/shared/lib/strong-sign-in";

/**
 * A Better Auth client error (`{ code, status }`), a thrown fetch failure, or
 * nothing. The client returns `{ data, error }` instead of throwing for HTTP
 * errors; a dead network either throws a TypeError or reports status 0.
 */
export type AuthClientError = { code?: string; status?: number; message?: string } | Error | null | undefined;

function parts(error: AuthClientError): { code: string; status: number | undefined; network: boolean } {
  if (!error) return { code: "", status: undefined, network: false };
  if (error instanceof Error) return { code: "", status: undefined, network: error instanceof TypeError };
  return { code: error.code ?? "", status: error.status, network: error.status === 0 };
}

/** The browser's "the person closed the passkey sheet, or it timed out" (a DOMException or a plain Error). */
function isNotAllowed(error: AuthClientError): boolean {
  return Boolean(error && typeof error === "object" && (error as { name?: unknown }).name === "NotAllowedError");
}

/**
 * Codes a passkey or Google sign-in can end with, and what the sign-in page says. The Google codes come
 * from `packages/auth/src/google-guard.ts`. The passkey client (`@better-auth/passkey/client`) turns
 * every browser failure into `AUTH_CANCELLED`; the server answers an unknown or unverifiable passkey
 * with `PASSKEY_NOT_FOUND` / `AUTHENTICATION_FAILED` at status 401, which must not read as a wrong
 * password.
 */
const METHOD_ERRORS: Record<string, MessageKey> = {
  GOOGLE_NOT_INVITED: "auth.errors.googleNotInvited",
  // The invite was for another email; this one now waits for an admin to confirm it.
  GOOGLE_INVITE_WAITING: "auth.errors.googleInviteWaiting",
  // Sign-up on an invite whose Google email an admin confirmed (sign-up-guard.ts).
  SIGN_UP_INVITE_GOOGLE_ONLY: "auth.errors.inviteGoogleOnly",
  GOOGLE_NOT_FOR_STAFF: "auth.errors.googleNotForStaff",
  GOOGLE_EMAIL_NOT_VERIFIED: "auth.errors.googleEmailNotVerified",
  // Council r1 A6: the account has a passkey or the authenticator app; link Google from Settings.
  GOOGLE_LINK_FROM_SETTINGS: "auth.errors.googleLinkFromSettings",
  // The plant does not take sign-in with a WhatsApp code (`shared/lib/strong-sign-in.ts` signed the person out).
  PHONE_SIGN_IN_OFF: "auth.errors.phoneSignInOff",
  PIN_REFUSED: "auth.pin.wrong",
  AUTH_CANCELLED: "auth.errors.passkeyCancelled",
  PASSKEY_NOT_FOUND: "auth.errors.passkeyNotFound",
  AUTHENTICATION_FAILED: "auth.errors.passkeyNotFound",
  // Better Auth 1.6.9 only logs "Credential account not found" and answers INVALID_EMAIL_OR_PASSWORD,
  // so this code does not reach the browser today; if it ever does, it gets its own words.
  CREDENTIAL_ACCOUNT_NOT_FOUND: "auth.errors.noPasswordYet",
};

/** Google refusals that can reach the sign-in page as `?error=CODE`. */
const LOGIN_PAGE_ERRORS = new Set(["GOOGLE_NOT_INVITED", "GOOGLE_INVITE_WAITING", "GOOGLE_NOT_FOR_STAFF", "GOOGLE_EMAIL_NOT_VERIFIED", "GOOGLE_LINK_FROM_SETTINGS", "PHONE_SIGN_IN_OFF"]);

/**
 * The sign-in page's `?error=`: Google refusals (the callback lands on `/login?error=CODE`) and
 * anything Better Auth's own error page forwards (`/api/auth/error` redirects to `/login?error=` because
 * `onAPIError.errorURL` is the web sign-in page), such as `access_denied` or `state_mismatch`. Known
 * codes get their own words, every other code the generic one. The URL's text is never shown.
 */
export function loginErrorKey(code: string | undefined): MessageKey | null {
  if (!code) return null;
  // Council r1 A4: the plant's secure sign-in notice is its own block on the page (it names the plant).
  if (code === "STRONG_SIGN_IN_NEEDED") return null;
  // The plant stopped taking PINs, or never did (shared/lib/strong-sign-in.ts).
  if (code === "PIN_SIGN_IN_OFF") return "auth.pin.off";
  return LOGIN_PAGE_ERRORS.has(code) ? METHOD_ERRORS[code]! : "auth.errors.signInFailed";
}

function isRateLimited(code: string, status: number | undefined) {
  return status === 429 || code.startsWith("TOO_MANY");
}

/** Message for a failed sign-in (email + password, passkey or Google). Shown inline, never a toast. */
export function signInErrorKey(error: AuthClientError): MessageKey {
  if (isNotAllowed(error)) return "auth.errors.passkeyCancelled";
  const { code, status, network } = parts(error);
  if (network) return "errors.network";
  if (isRateLimited(code, status)) return "auth.errors.tooMany";
  const method = METHOD_ERRORS[code];
  if (method) return method;
  if (code === "INVALID_EMAIL_OR_PASSWORD" || code === "INVALID_PASSWORD" || status === 401) {
    return "auth.login.wrongCredentials";
  }
  return "errors.generic";
}

/** A refused WhatsApp code at `/sign-in/phone-number`. Every 401 is one answer: wrong, expired, used, locked, unknown. */
export function phoneCodeErrorKey(error: AuthClientError): MessageKey {
  const { code, status, network } = parts(error);
  if (network) return "errors.network";
  if (isRateLimited(code, status)) return "auth.errors.tooMany";
  return status === 401 ? "auth.errors.phoneCodeWrong" : "errors.generic";
}

/** An invite, role change or party login refused because this session was made with a WhatsApp code; else `fallback`. */
export function accessErrorKey(error: unknown, fallback: MessageKey): MessageKey {
  const meta = (error as { data?: { meta?: { reason?: unknown } | null } | null } | null)?.data?.meta;
  return meta?.reason === "PHONE_SESSION_REFUSED" ? "auth.errors.phoneSessionNoAccess" : fallback;
}

/** A failed `auth.phone.*` call (asking for a code, or proving a number in Settings), as words. */
export function phoneRequestErrorKey(error: unknown): MessageKey {
  if (freshSignInNeeded(error)) return "auth.errors.signInAgain";
  const code = (error as { data?: { code?: unknown } | null } | null)?.data?.code;
  if (code === undefined) return "errors.network";
  if (code === "BAD_REQUEST") return "auth.errors.phoneInvalid";
  if (code === "TOO_MANY_REQUESTS") return "auth.errors.tooMany";
  if (code === "BAD_GATEWAY") return "settings.signIn.phoneSendFailed";
  if (code === "FORBIDDEN" || code === "PRECONDITION_FAILED") return "settings.signIn.phoneOff";
  return "errors.generic";
}

/**
 * Offer "Email me a link to set a password" under this sign-in error (plan 2026-11-18, Task 8). Better
 * Auth answers an account with no password (a magic-link approval, Google or a passkey only) exactly as
 * a wrong password, so the link is offered on both; the answer to it never says whether the email has
 * an account.
 */
export function offersPasswordLink(key: MessageKey | null): boolean {
  return key === "auth.login.wrongCredentials" || key === "auth.errors.noPasswordYet";
}

/** Message for a failed authenticator code. */
/**
 * Council round 2 (N-C1): in a plant that requires secure sign-in, a session made with a password alone
 * may not add a strong method when the person already has one (the server answers STRONG_SIGN_IN_NEEDED).
 * Turning on the authenticator app, adding a passkey and linking Google all say so in these words.
 */
export const ENROL_REFUSED_CODE = "STRONG_SIGN_IN_NEEDED";
export const ENROL_REFUSED_KEY: MessageKey = "auth.login.strongSignInNeededPlant";

/** A session made with a WhatsApp code may not change how the account signs in (`PHONE_SESSION_REFUSED`). */
export const PHONE_SESSION_CODE = "PHONE_SESSION_REFUSED";
export const PHONE_SESSION_KEY: MessageKey = "auth.errors.phoneSessionRefused";

export function totpErrorKey(error: AuthClientError): MessageKey {
  const { code, status, network } = parts(error);
  if (network) return "errors.network";
  if (isRateLimited(code, status)) return "auth.errors.tooMany";
  if (code === ENROL_REFUSED_CODE) return ENROL_REFUSED_KEY;
  if (code === PHONE_SESSION_CODE) return PHONE_SESSION_KEY;
  // The short-lived two-factor cookie from the password step ran out.
  if (code === "INVALID_TWO_FACTOR_COOKIE") return "auth.errors.twoFactorExpired";
  if (code === "INVALID_CODE" || code === "INVALID_TWO_FACTOR_CODE" || status === 401) return "auth.totp.wrongCode";
  return "errors.generic";
}

/**
 * Sign-up refused because the email already has an account. Better Auth 1.6
 * says `USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL`; older builds said
 * `USER_ALREADY_EXISTS` (audit N4: the invite page checked only the old one).
 */
export function isExistingAccount(error: AuthClientError): boolean {
  const { code } = parts(error);
  return code === "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL" || code === "USER_ALREADY_EXISTS";
}

/**
 * Sign-up refused by the server's invite check (packages/auth/src/sign-up-guard.ts): the invite is
 * dead (expired, used, revoked) or is for another email. Null for any other error.
 */
export function inviteSignUpRefusal(error: AuthClientError): "expired" | "wrongEmail" | null {
  const { code } = parts(error);
  if (code === "SIGN_UP_INVITE_EMAIL_MISMATCH") return "wrongEmail";
  if (code === "SIGN_UP_INVITE_NOT_VALID" || code === "SIGN_UP_NEEDS_INVITE") return "expired";
  return null;
}

/** What the invite page shows when `invite.acceptByToken` fails. */
export type InviteAcceptOutcome = "wrongEmail" | "googleOnly" | "expired" | "failed";

export function inviteAcceptOutcome(error: unknown): InviteAcceptOutcome {
  const code =
    error && typeof error === "object" ? (error as { data?: { code?: unknown } | null }).data?.code : undefined;
  // Signed in as someone else than the invited email.
  if (code === "FORBIDDEN") return "wrongEmail";
  // The right email, but an admin confirmed it from Google and this account never proved it.
  if (code === "PRECONDITION_FAILED") return "googleOnly";
  // Unknown token, or expired / revoked / already used.
  if (code === "NOT_FOUND" || code === "BAD_REQUEST") return "expired";
  return "failed";
}

/** A refused new PIN (`auth.changeInitialPin`) as words, and where they go. */
export function pinChangeErrorKey(error: unknown): { field: "pin" | "form"; key: MessageKey } {
  if (error instanceof TypeError) return { field: "form", key: "errors.network" };
  const data = (error as { data?: { code?: unknown; meta?: { reason?: unknown } | null } | null } | null)?.data;
  const reason = data?.meta?.reason;
  if (reason === "PIN_WEAK") return { field: "pin", key: "settings.team.pin.weak" };
  if (reason === "PIN_SAME") return { field: "pin", key: "welcome.pin.same" };
  if (data?.code === "CONFLICT") return { field: "form", key: "welcome.pin.replaced" };
  return { field: "form", key: "errors.generic" };
}
