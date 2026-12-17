import { PL_PARTS, type PlPart } from "@orrn/domain";

import { isPlSnapshotV2 } from "./snapshot";
import type { PackingListSnapshot } from "./types";

export { PL_PARTS, type PlPart };

/** The parts really left out for a choice: without the plant's details the insurance policy goes too. */
export function plHidden(hide: readonly PlPart[] = []): ReadonlySet<PlPart> {
  const out = new Set(hide);
  if (out.has("companyDetails")) out.add("insurance");
  return out;
}

/**
 * The PL number without the plant's prefix: "FC/PL/2026-27/14" -> "2026-27/14", "PL-0007" -> "0007".
 * Only the printed text changes. The stored number stays, and the dispatch search matches any part of
 * a number, so the shorter text still finds the list.
 */
export function plNumberWithoutPrefix(code: string): string {
  return code.match(/(?:\d{4}|\d{2})-\d{2}\/\d+$/)?.[0] ?? code.match(/\d.*$/)?.[0] ?? code;
}

/** The number to print on this copy. */
export function plCopyCode(code: string, hide?: readonly PlPart[]): string {
  return plHidden(hide).has("numberPrefix") ? plNumberWithoutPrefix(code) : code;
}

/** Which parts this list has anything to print for; the others are offered as "not on this copy". */
export function plPartsOn(pl: PackingListSnapshot, code: string): ReadonlySet<PlPart> {
  const h = isPlSnapshotV2(pl) ? pl.header : null;
  const on = new Set<PlPart>(["companyDetails", "dispatchNumber"]);
  // Every v2 list prints the PO and invoice labels, filled or not; the older layout has never had them.
  if (h) on.add("poNumbers").add("orderNumbers");
  if (h?.transitInsurance) on.add("insurance");
  if (pl.dispatch.notes?.trim()) on.add("notes");
  if (h && (h.vehicleNo || h.driverName || h.driverPhone || h.transporter)) on.add("transport");
  if (plNumberWithoutPrefix(code) !== code) on.add("numberPrefix");
  return on;
}

export type PlPartChoice = {
  part: PlPart;
  /** Will this copy print it? */
  on: boolean;
  /** Nothing to choose: the copy has no such part, or it goes with our company details. */
  locked: boolean;
  /** The words under the choice (`packingList.parts.*`), if any. */
  hint: "absent" | "withCompany" | "companyDetailsHint" | "numberPrefixHint" | null;
  vars?: { full: string; short: string };
};

/**
 * The choices as the web and the phone show them, so both offer the same parts and act the same. With no
 * list yet (a dispatch being built, a client's defaults) pass null: every part can be chosen.
 */
export function plPartChoices(pl: PackingListSnapshot | null, code: string | null, hide: readonly PlPart[]): PlPartChoice[] {
  const present: ReadonlySet<PlPart> = pl && code !== null ? plPartsOn(pl, code) : new Set(PL_PARTS);
  const off = plHidden(hide);
  return PL_PARTS.map((part): PlPartChoice => {
    if (!present.has(part)) return { part, on: false, locked: true, hint: "absent" };
    if (part === "insurance" && off.has("companyDetails")) return { part, on: false, locked: true, hint: "withCompany" };
    const choice = { part, on: !off.has(part), locked: false };
    if (part === "companyDetails") return { ...choice, hint: "companyDetailsHint" };
    if (part === "numberPrefix" && pl && code !== null) return { ...choice, hint: "numberPrefixHint", vars: { full: code, short: plNumberWithoutPrefix(code) } };
    return { ...choice, hint: null };
  });
}

/**
 * The same list without the parts left out. The one place they are taken off: every renderer (screen,
 * PDF, print HTML, Excel, phone) works from what this returns, so a part cannot survive in a footer or
 * in the file's metadata. Bill to / ship to, bundles and totals are never touched (a bundle loses only its PO
 * number), and neither is the stored snapshot. Renderers also read `plHidden` to drop the label of a part that is gone.
 */
export function plCopy<T extends PackingListSnapshot>(pl: T, hide?: readonly PlPart[]): T {
  const off = plHidden(hide);
  if (off.size === 0) return pl;
  const out: T = { ...pl, dispatch: { ...pl.dispatch } };
  const header = pl.header ? { ...pl.header } : undefined;

  if (off.has("companyDetails")) {
    out.company = { name: "" };
    if (header) header.company = { name: "", legalName: null, gstin: null, address: null, phone: null };
    if (out.issue) out.issue = { ...out.issue, branding: { show: false, tagline: null, logoUrl: null } };
    if (out.print) out.print = { ...out.print, showBranding: false };
  }
  if (off.has("insurance") && header) header.transitInsurance = null;
  if (off.has("notes")) out.dispatch.notes = null;
  if (off.has("transport") && header) Object.assign(header, { vehicleNo: null, driverName: null, driverPhone: null, transporter: null });
  if (off.has("poNumbers")) {
    if (header) header.poNumbers = [];
    if (out.groups) out.groups = out.groups.map((g) => ({ ...g, poNumber: null, poDate: null, rows: g.rows.map((r) => ({ ...r, po: null })) }));
  }
  if (off.has("dispatchNumber")) {
    out.dispatch.code = "";
    if (header) header.dispatchCode = "";
    if (out.issue) out.issue = { ...out.issue, dispatchCodes: [] };
  }
  if (off.has("orderNumbers")) {
    if (header) Object.assign(header, { invoiceNumber: null, invoiceDate: null });
    if (out.groups) out.groups = out.groups.map((g) => ({ ...g, orderNumber: null, orderPeriod: null, lineNo: null }));
    if (out.rowInfo) out.rowInfo = Object.fromEntries(Object.entries(out.rowInfo).map(([no, info]) => [no, { ...info, originalSo: null }]));
  }
  if (off.has("numberPrefix") && header) header.plNumber = plNumberWithoutPrefix(header.plNumber);

  if (header) out.header = header;
  return out;
}

/** Footer text: "Fourcubes · Not a tax invoice. ..." or, without the plant's name, the second part alone. */
export function plFooterText(companyName: string, locked: string): string {
  return companyName ? `${companyName} · ${locked}` : locked;
}
