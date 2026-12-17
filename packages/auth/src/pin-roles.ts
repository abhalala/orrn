// No heavy imports: `@orrn/server` reads this at Worker startup.

/** Better Auth needs an email on every account. An operator without one gets this: `.invalid` never receives mail. */
const NO_EMAIL = "@no-email.invalid";
export const noEmailFor = (userId: string) => `${userId}${NO_EMAIL}`;
export const hasNoEmail = (email: string) => email.endsWith(NO_EMAIL);

/** A PIN session ends this long after it was made, whatever its row or cookie says (`createContext`). */
export const PIN_SESSION_MAX_MS = 24 * 60 * 60 * 1000;

/**
 * Better Auth keeps a session to one day only while the browser also sends its "don't remember" cookie; without it the
 * row slides on for a week at a time. So the age is checked here, from when the session was made.
 */
export function pinSessionOver(session: { signInMethod?: unknown; createdAt: Date | string | number }, nowMs: number): boolean {
  return session.signInMethod === "pin" && nowMs - new Date(session.createdAt).getTime() >= PIN_SESSION_MAX_MS;
}
