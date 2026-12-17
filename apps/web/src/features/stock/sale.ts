import type { MessageKey, Translate } from "@orrn/i18n";

/** `bundle.getBySerial().sale`: when a sold bundle left and who took it. Every part may be unknown. */
export type BundleSale = {
  /** Sold in the old system, before orrn. False: it left on a dispatch made here. */
  beforeOrrn: boolean;
  /** Plant calendar day, YYYY-MM-DD. */
  soldOn: string | null;
  /** As the old book writes it; a live customer only where `customerId` is set. */
  customerName: string | null;
  customerId: string | null;
  invoice: string | null;
};

/**
 * The line under the status word: the day, then the buyer if known ("10 Nov · Example Windows"). A sale
 * from before orrn with no day says so; nothing else (an import or a change date) ever stands in for it.
 */
export function saleLine(t: Translate, sale: BundleSale, day: (ymd: string) => string | null): string | null {
  const when = sale.soldOn ? day(sale.soldOn) : sale.beforeOrrn ? t("bundle.sale.dayNotRecorded") : null;
  return [when, sale.customerName].filter(Boolean).join(" · ") || null;
}

export type SaleBlock = "on_dispatch" | "on_order" | "held_for_order" | "reallocation_pending" | "in_ageing" | "quality_hold";

/** What has to be settled first, for the reasons a person can settle. */
export const SALE_BLOCK_KEYS = {
  on_dispatch: "bundle.sale.blocked.onDispatch",
  on_order: "bundle.sale.blocked.onOrder",
  held_for_order: "bundle.sale.blocked.heldForOrder",
  reallocation_pending: "bundle.sale.blocked.reallocationPending",
  in_ageing: "bundle.sale.blocked.inAgeing",
  quality_hold: "bundle.sale.blocked.qualityHold",
} as const satisfies Record<SaleBlock, string>;

export const isSettleable = (blocked: string): blocked is SaleBlock => blocked in SALE_BLOCK_KEYS;

/** The refusals of `legacy.markSoldBefore` that have their own words; null for a role or connection failure. */
export function soldBeforeErrorKey(error: unknown): MessageKey | null {
  const { data, message = "" } = (error ?? {}) as { data?: { code?: string } | null; message?: string };
  if (data?.code === "CONFLICT" || data?.code === "NOT_FOUND") return "bundle.changedElsewhere";
  if (data?.code !== "BAD_REQUEST") return null;
  if (/in the future/.test(message)) return "bundle.sale.inFuture";
  return /before the bundle was packed/.test(message) ? "bundle.sale.beforePacked" : null;
}
