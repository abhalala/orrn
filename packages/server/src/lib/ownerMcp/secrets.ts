/**
 * What the owner MCP hides in a result before it goes to the AI company (security review 2026-12-11, M2).
 *
 * First the buddy's `stripSecrets` (exact key names, share paths, signed-link queries). Then any key whose name ends
 * in one of `SECRET_SUFFIXES`, in any case: `apiKey`, `accessToken`, `clientSecret`, `uploadUrl`, `privateKey`. A bank
 * account number keeps its last four digits, enough to tell accounts apart (owner question Q8).
 *
 * Kept apart from the buddy's on purpose: the buddy's drafts store results with its own rule, and its tests pin it.
 */
import { HIDDEN, stripSecrets } from "../buddy/envelope";

const SECRET_SUFFIXES = ["token", "secret", "password", "passcode", "apikey", "privatekey", "url", "wrapped"] as const;
const MASKED_SUFFIXES = ["accountnumber", "accountno"] as const;

const endsWithAny = (key: string, list: readonly string[]): boolean => {
  const k = key.toLowerCase();
  return list.some((s) => k.endsWith(s));
};

function lastFour(v: unknown): unknown {
  if (typeof v !== "string" && typeof v !== "number") return v === null || v === undefined ? v : HIDDEN;
  const s = String(v);
  return s.length <= 4 ? "XXXX" : `XXXX${s.slice(-4)}`;
}

function walk(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(walk);
  if (!value || typeof value !== "object" || value instanceof Date) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== null && v !== undefined && endsWithAny(k, SECRET_SUFFIXES)) out[k] = HIDDEN;
    else if (endsWithAny(k, MASKED_SUFFIXES)) out[k] = lastFour(v);
    else out[k] = walk(v);
  }
  return out;
}

export function stripOwnerSecrets(value: unknown): unknown {
  return walk(stripSecrets(value));
}
