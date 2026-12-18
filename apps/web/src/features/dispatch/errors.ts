import type { Translate } from "@orrn/i18n";

type TrpcLike = { message?: unknown; data?: { code?: unknown } | null };

/**
 * What to tell someone when a write failed, for the codes that mean the same
 * on every screen: in their language, never the server's English (a zod
 * failure arrives as JSON text).
 */
export function actionErrorText(t: Translate, error: unknown): string {
  const e = (error && typeof error === "object" ? error : {}) as TrpcLike;
  switch (e.data?.code) {
    case "FORBIDDEN":
      return t("errors.forbidden");
    case "UNAUTHORIZED":
      return t("errors.sessionExpired");
    case "NOT_FOUND":
      return t("errors.notFoundInCompany");
    case "CONFLICT":
      return t("errors.conflict");
    case undefined:
      return t("errors.network");
    default:
      return t("errors.generic");
  }
}

/**
 * "Setting up": a customer change or Complete asks before sending bundles of a die whose owner has no name yet.
 * Returns the customer they would go to and the bundles; null for any other failure. Saying yes sends the same
 * call again with `confirmUnknownOwner`.
 */
export function unknownOwnerAsk(error: unknown): { customer: string; serials: string } | null {
  const meta = (error as { data?: { meta?: { confirmFor?: unknown; serials?: unknown } | null } | null } | null)?.data?.meta;
  if (typeof meta?.confirmFor !== "string" || !Array.isArray(meta.serials)) return null;
  const more = meta.serials.length - 5;
  return { customer: meta.confirmFor, serials: meta.serials.slice(0, 5).join(", ") + (more > 0 ? ` +${more}` : "") };
}

/**
 * What to tell someone when a dispatch action failed: what happened and how
 * to fix it, in their language. The server's English messages are only read
 * to tell an empty dispatch from one that moved on. A CONFLICT is a bundle
 * that can't be held or sent (Build marks those rows after the refresh).
 */
export function dispatchErrorText(t: Translate, error: unknown): string {
  const e = (error && typeof error === "object" ? error : {}) as TrpcLike;
  const message = typeof e.message === "string" ? e.message : "";
  const ask = unknownOwnerAsk(error);
  if (ask) return t("dispatch.errors.askUnknownOwner", ask);
  // A customer change or Dispatch: the die of these bundles is another customer's.
  const serials = e.data?.code === "BAD_REQUEST" && /^(.+): the die belongs to another customer\./.exec(message)?.[1];
  if (serials) return t("dispatch.errors.dieOwnedOther", { serials: serials.replace(/ and (\d+) more$/, " +$1") });
  switch (e.data?.code) {
    case "CONFLICT":
      // Check N6: an order line was saved while Dispatch ran; nothing about the bundles changed.
      if (/^The order was edited while you pressed Dispatch/i.test(message)) return t("dispatch.errors.orderEdited");
      return t("dispatch.errors.conflict");
    case "BAD_REQUEST":
      // Arch 52: the late time and reason are checked on the sheet first; these are the server's own refusals.
      if (/in the future/i.test(message)) return t("dispatch.late.future");
      if (/at most 72 hours/i.test(message)) return t("dispatch.late.tooOld");
      if (/reason the packing list is entered late/i.test(message)) return t("dispatch.late.noReason");
      if (/needs the time the truck left/i.test(message)) return t("dispatch.late.noTime");
      return /empty/i.test(message) ? t("dispatch.errors.empty") : t("dispatch.errors.moved");
    case "PRECONDITION_FAILED":
      // Q36 decided: off-band rows refused at Complete (rejected rows named first, they need someone to act).
      if (/rejected for the order line/i.test(message)) return t("dispatch.errors.offBandRejected");
      if (/off the order line/i.test(message)) return t("dispatch.errors.offBand");
      // Review Focus 5 / pl-flow 61: over ordered + tolerance; the request (and the note) went to a manager.
      if (/^Over the order balance/i.test(message)) return t("dispatch.errors.overdraw");
      // BACKLOG 70: no vehicle number (the sheet asks first; this is a header cleared meanwhile).
      if (/^No vehicle number/i.test(message)) return t("dispatch.vehicleMissing");
      // Arch 52: a late packing list waits for a second person to approve the time.
      if (/^Entered late/i.test(message)) return t("dispatch.errors.lateEntry");
      return actionErrorText(t, error);
    default:
      return actionErrorText(t, error);
  }
}

/** The server refused because the data changed first (a second "Make packing list", a bundle taken). */
export function isConflict(error: unknown): boolean {
  return (error as TrpcLike | null)?.data?.code === "CONFLICT";
}

/**
 * Whether a read failed before it ever loaded. React Query v5 keeps `data`
 * after a failed refetch (a poll, a refocus) and still sets `isError`; the
 * screen keeps showing what it had instead of an error panel.
 */
export function failedFirstLoad(query: { isError: boolean; data: unknown }): boolean {
  return query.isError && query.data === undefined;
}
