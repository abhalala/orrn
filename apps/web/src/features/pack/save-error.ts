import type { Translate } from "@orrn/i18n";
import { mapSentence } from "@orrn/i18n/refusal";

import { isConnectionError } from "./print-labels";

/**
 * What a failed `bundle.createReceipt` means for the packer:
 * - `forbidden`: their role cannot pack.
 * - `yard`: the chosen yard was retired or removed since the yards loaded.
 * - `unsure`: orrn never answered (connection dropped) or a server/gateway
 *   failed (5xx). The session may have saved: check the Pack list before
 *   trying again, or a retry packs every bundle twice.
 * - `owned`: the die belongs to a customer (FP-PK-10); `ownerName` names them.
 * - `cast` / `copy`: the Source step needed a cast or a die copy.
 * - `reason`: a typed weight with a scale connected needs a reason; `scale`: no scale is connected any
 *   more, so a scale weight is refused.
 * - `order`: the order line was closed or is of another section.
 * - `trolley` (W3-AG-W): the trolley line the pieces come from was refused (not released, fewer pieces left, a different cast, or one is required).
 * - `pending`: the die copy still waits for its catalogue review (an imported copy); the message names it.
 * - `failed`: orrn refused it; nothing was saved. The reason is added when orrn's sentence is a known one (`knownReason`).
 */
export type SaveErrorKind = "forbidden" | "yard" | "unsure" | "owned" | "cast" | "copy" | "reason" | "scale" | "order" | "trolley" | "pending" | "failed";

/** `bundle.ts` createReceipt: "Die copy 12170-1 is pending catalogue review; pack from the section without it ...". */
const PENDING_COPY = /^Die copy (\S+) is pending catalogue review/;

/** `requestReplay.ts` REPLAY_CONFLICT. */
const KEY_USED = /^This request id was already used/;

export function saveErrorKind(error: unknown): SaveErrorKind {
  if (isConnectionError(error)) return "unsure";
  const e = (error && typeof error === "object" ? error : {}) as {
    data?: { code?: string; httpStatus?: number } | null;
    message?: unknown;
  };
  const code = e.data?.code;
  const status = e.data?.httpStatus;
  if (!code || (typeof status === "number" && status >= 500)) return "unsure";
  const message = typeof e.message === "string" ? e.message : "";
  if (code === "FORBIDDEN") return /^This die belongs to/i.test(message) ? "owned" : "forbidden";
  if (code === "BAD_REQUEST" || code === "NOT_FOUND") {
    if (/^Pick the cast|^Cast .* has no melt|^Cast not found/i.test(message)) return "cast";
    if (PENDING_COPY.test(message)) return "pending";
    if (/^Pick the die copy|^This section has no copies/i.test(message)) return "copy";
    if (/say why the weight was typed/i.test(message)) return "reason";
    if (/no scale is connected|a scale weight must be/i.test(message)) return "scale";
    if (/trolley line|packs aged metal from a trolley/i.test(message)) return "trolley";
    if (/pick an open order|another section|Order line not found/i.test(message)) return "order";
  }
  if ((code === "BAD_REQUEST" || code === "NOT_FOUND") && /\b(yard|location)/i.test(message)) return "yard";
  return "failed";
}

/**
 * Whether a save may be in orrn after this error, given that it `might` have been before it. No answer
 * and a server error (5xx) both leave it open: the bundles can be written and only the answer lost. Only a
 * refusal of the pack itself settles it, because orrn looks for the same save before it refuses one. A
 * refusal at the door (signed out, no access, too many calls) says nothing about an earlier try, and
 * "already used for a different request" means something IS saved under this key.
 */
export function mayBeSaved(error: unknown, might: boolean): boolean {
  const kind = saveErrorKind(error);
  if (kind === "unsure") return true;
  const { data, message } = error as { data?: { code?: string } | null; message?: unknown };
  if (typeof message === "string" && KEY_USED.test(message)) return true;
  const code = data?.code;
  const refused = kind === "owned" || code === "BAD_REQUEST" || code === "NOT_FOUND" || code === "CONFLICT";
  return refused ? false : might;
}

/**
 * One save, sent once more when the first try leaves it open. `might` = an earlier try of the same save is
 * still open. `unsure` in the answer: only the same save may follow.
 */
export async function sendSave<T>(call: () => Promise<T>, might: boolean): Promise<{ ok: true; res: T } | { ok: false; unsure: boolean; error: unknown }> {
  let unsure = might;
  for (let left = 1; ; left--) {
    try {
      return { ok: true, res: await call() };
    } catch (error) {
      unsure = mayBeSaved(error, unsure);
      if (left === 0 || saveErrorKind(error) !== "unsure") return { ok: false, unsure, error };
    }
  }
}

/** The owner named in "This die belongs to {name}", for the notice. */
export function ownerNameOf(error: unknown): string | null {
  const message = error && typeof error === "object" ? (error as { message?: unknown }).message : null;
  const m = typeof message === "string" ? /^This die belongs to (.+)$/i.exec(message) : null;
  return m?.[1] && !/^another customer$/i.test(m[1]) ? m[1] : null;
}

/** The die copy a `pending` refusal names. */
export function pendingCopyOf(error: unknown): string {
  const message = error && typeof error === "object" ? (error as { message?: unknown }).message : null;
  return (typeof message === "string" ? PENDING_COPY.exec(message)?.[1] : null) ?? "";
}

/** Why a `failed` save was refused, in the person's language, or undefined for a sentence this build does not know. */
export function knownReason(t: Translate, error: unknown): string | undefined {
  const message = error && typeof error === "object" ? (error as { message?: unknown }).message : null;
  const hit = typeof message === "string" ? mapSentence(message, t) : null;
  return hit ? t(hit.key, hit.vars) : undefined;
}
