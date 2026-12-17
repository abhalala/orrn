import { isPlSnapshotV2 } from "./snapshot";
import type { PackingListSnapshot } from "./types";

/**
 * The parts of a packing list staff may leave off one copy, in the order the web and the phone offer
 * them. Everything is on unless somebody leaves it out; a choice is made per copy and never stored.
 *
 * - companyDetails: the plant's name, legal name, GSTIN, address, phone, logo and tagline
 * - insurance: the transit insurance policy (it names the plant's policy, so it goes with companyDetails)
 * - notes: the dispatch's typed notes
 * - transport: vehicle, driver and transporter
 * - ourNumbers: the plant's own dispatch, order and invoice numbers
 * - numberPrefix: the letters before the year in the PL number (a plant's book often starts with its initials)
 */
export const PL_PARTS = ["companyDetails", "insurance", "notes", "transport", "ourNumbers", "numberPrefix"] as const;
export type PlPart = (typeof PL_PARTS)[number];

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
  const on = new Set<PlPart>(["companyDetails", "ourNumbers"]);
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

/** The choices as the web and the phone show them, so both offer the same parts and act the same. */
export function plPartChoices(pl: PackingListSnapshot, code: string, hide: readonly PlPart[]): PlPartChoice[] {
  const present = plPartsOn(pl, code);
  const off = plHidden(hide);
  return PL_PARTS.map((part): PlPartChoice => {
    if (!present.has(part)) return { part, on: false, locked: true, hint: "absent" };
    if (part === "insurance" && off.has("companyDetails")) return { part, on: false, locked: true, hint: "withCompany" };
    const choice = { part, on: !off.has(part), locked: false };
    if (part === "companyDetails") return { ...choice, hint: "companyDetailsHint" };
    if (part === "numberPrefix") return { ...choice, hint: "numberPrefixHint", vars: { full: code, short: plNumberWithoutPrefix(code) } };
    return { ...choice, hint: null };
  });
}

/**
 * The same list without the parts left out. The one place they are taken off: every renderer (screen,
 * PDF, print HTML, Excel, phone) works from what this returns, so a part cannot survive in a footer or
 * in the file's metadata. Bill to / ship to, bundles and totals are never touched, and neither is the
 * stored snapshot. Renderers also read `plHidden` to drop the label of a part that is gone.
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
  if (off.has("ourNumbers")) {
    out.dispatch.code = "";
    if (header) Object.assign(header, { dispatchCode: "", invoiceNumber: null, invoiceDate: null });
    if (out.issue) out.issue = { ...out.issue, dispatchCodes: [] };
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
