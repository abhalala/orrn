/**
 * Roles that never sign in with a PIN: they change members, money and settings. Its own module with no imports, so
 * `@orrn/server` can read it at Worker startup.
 */
export const NO_PIN_ROLES = ["owner", "admin"] as const;

/** A PIN session ends this long after it was made, whatever its row or cookie says (`createContext`). */
export const PIN_SESSION_MAX_MS = 24 * 60 * 60 * 1000;

/**
 * Better Auth keeps a session to one day only while the browser also sends its "don't remember" cookie; without it the
 * row slides on for a week at a time. So the age is checked here, from when the session was made.
 */
export function pinSessionOver(session: { signInMethod?: unknown; createdAt: Date | string | number }, nowMs: number): boolean {
  return session.signInMethod === "pin" && nowMs - new Date(session.createdAt).getTime() >= PIN_SESSION_MAX_MS;
}
