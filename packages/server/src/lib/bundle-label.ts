import { kgPer12ft } from "@orrn/domain";
import type { bundle, bundleGroup } from "@orrn/db/schema/inventory";
import type { die } from "@orrn/db/schema/catalog";

export type BundleLabelLayout = `x${number}`;

/** Template variables; the full list (this plus `PackLabelVariables`) is frozen as `LABEL_VARIABLES` in @orrn/domain (BACKLOG 54: no `uuid`). */
export type BundleLabelVariables = {
  length: string;
  poNumber: string;
  quantity: string;
  serialNumber: string;
  seriesName: string;
  weight: string;
  weight12ft: string;
  weight_each: string;
  layout: string;
  /**
   * Cast number the bundle was packed from (`K31`), "" when the bundle has no cast. Templates print
   * it with the `{{cast}}` placeholder (FD hardware table: "spool template must print cast").
   */
  cast: string;
};

type BundleRow = typeof bundle.$inferSelect;
type BundleGroupRow = typeof bundleGroup.$inferSelect;
type DieRow = typeof die.$inferSelect;

function formatUnit(value: number, unit: string): string {
  if (!Number.isFinite(value)) return unit ? `— ${unit}` : "—";
  const formatted = String(Number(value.toFixed(3)));
  return unit ? `${formatted} ${unit}` : formatted;
}

/**
 * Pack label variables (FP-PK-04/05), merged over `buildBundleLabelVariables` by the print call.
 * Names are the template placeholders: `{{qr}}` the label QR address (`/b/{serial}?c={slug}`),
 * `{{cast}}` the cast number (same name and meaning as W1-SPOOL's), `{{salesOrder}}` the order the
 * bundle was packed for (`SO-12/1`), `{{standard}}` / `{{cml}}` the BIS pair snapshotted at pack,
 * `{{partyNo}}` the customer's own bundle number (else the serial), `{{showLogo}}` "1"/"0" (a
 * template hides its logo block on "0"). Every value is a string, "" when absent, never undefined.
 */
export type PackLabelVariables = {
  qr: string;
  cast: string;
  salesOrder: string;
  standard: string;
  cml: string;
  partyNo: string;
  showLogo: string;
};

export function buildPackLabelVariables(input: {
  bundleRow: Pick<BundleRow, "serial" | "partyNo" | "bisStandard" | "cmlNo" | "showLogo">;
  qrUrl: string;
  castNumber?: string | null;
  /** The packed-for order line as printed: `SO-12/1`. */
  salesOrderCode?: string | null;
}): PackLabelVariables {
  const b = input.bundleRow;
  return {
    qr: input.qrUrl,
    cast: input.castNumber ?? "",
    salesOrder: input.salesOrderCode ?? "",
    standard: b.bisStandard ?? "",
    cml: b.cmlNo ?? "",
    partyNo: b.partyNo ?? b.serial,
    showLogo: b.showLogo === false ? "0" : "1",
  };
}

/**
 * The section number must be on the sticker: a series alone does not say which profile it is. A section
 * with no series of its own carries its number as the series too; that prints once.
 */
function sectionText(dieRow: DieRow | null): string {
  const series = dieRow?.series?.trim() ?? "";
  const code = dieRow?.sectionCode?.trim() ?? "";
  if (series.toLowerCase() === code.toLowerCase()) return code;
  return [series, code].filter(Boolean).join(" ");
}

const MM_PER = { ft: 304.8, inch: 25.4 } as const;
/** The steps people type a length in, the likeliest first. */
const TYPED_STEPS = { ft: [1 / 10, 1 / 100, 1 / 48], inch: [1 / 4, 1 / 8, 1 / 10, 1 / 100] } as const;

/** The stored whole mm as the number that was typed: 3658 mm is 12 ft, not 12.001. */
function typedIn(unit: "ft" | "inch", mm: number): number {
  for (const step of TYPED_STEPS[unit]) {
    const value = Math.round(mm / MM_PER[unit] / step) * step;
    if (Math.round(value * MM_PER[unit]) === mm) return value;
  }
  return mm / MM_PER[unit];
}

/**
 * The cut length in the unit it was typed in. `bundle_group.unit` is `ft`, `in` or `mm` when the pack
 * screen knows which box was typed in. `inch` only says the plant works in feet and inches (the phone,
 * and every session from before the typed unit was kept): whole feet print as feet, the rest as inches.
 * FCMS imports carry `legacy`; their lengths were typed in feet.
 */
export function bundleLengthText(lengthMm: number, unit: string): string {
  if (unit === "ft" || unit === "legacy") return formatUnit(typedIn("ft", lengthMm), "ft");
  if (unit === "inch") {
    const feet = typedIn("ft", lengthMm);
    if (Number.isInteger(feet)) return formatUnit(feet, "ft");
  }
  if (unit === "inch" || unit === "in") return formatUnit(typedIn("inch", lengthMm), "inch");
  // The column is free text: some old sessions hold "pcs", which is no length.
  return formatUnit(lengthMm, "mm");
}

export function buildBundleLabelVariables({
  bundleRow,
  groupRow,
  dieRow,
  layout,
  castRow = null,
}: {
  bundleRow: BundleRow;
  groupRow: BundleGroupRow;
  dieRow: DieRow | null;
  layout: string;
  /** The bundle's cast, looked up in the same company by the caller; null when none. */
  castRow?: { number: string } | null;
}): BundleLabelVariables {
  const weightKg = bundleRow.weightG / 1000;
  const quantity = bundleRow.quantity;
  const weightEach = quantity > 0 ? weightKg / quantity : Number.NaN;
  const weight12ft =
    kgPer12ft({ weightG: bundleRow.weightG, pieces: quantity, lengthMm: bundleRow.lengthMm }) ?? Number.NaN;
  const bundlePo = "poNumber" in bundleRow ? bundleRow.poNumber : null;

  return {
    length: bundleLengthText(bundleRow.lengthMm, groupRow.unit),
    poNumber: bundlePo || groupRow.purchaseOrderRef || "",
    quantity: String(quantity),
    serialNumber: bundleRow.serial,
    seriesName: sectionText(dieRow),
    weight: formatUnit(weightKg, "kg"),
    weight12ft: formatUnit(weight12ft, "kg per 12 ft"),
    weight_each: formatUnit(weightEach, ""),
    layout,
    cast: castRow?.number ?? "",
  };
}
