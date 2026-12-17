import type { Translate } from "@orrn/i18n";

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
