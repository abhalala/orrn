import type { PlPart } from "./packingListParts";

/** A stored packing list, any version: only the keys a part can live under. The full shape is the server's. */
type Loose = {
  dispatch: Record<string, unknown>;
  company: Record<string, unknown>;
  header?: Record<string, unknown> & { plNumber: string };
  groups?: (Record<string, unknown> & { rows: Record<string, unknown>[] })[];
  issue?: Record<string, unknown>;
  print?: Record<string, unknown>;
  rowInfo?: Record<string, Record<string, unknown>>;
};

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

/**
 * The same list without the parts left out. The one place they are taken off: every renderer (screen,
 * PDF, print HTML, Excel, phone, and
 * the server for the party portal) works from what this returns, so a part cannot survive in a footer or in
 * the file's metadata. Bill to / ship to, bundles and totals are never touched (a bundle loses only its PO
 * number), and neither is the stored snapshot. Renderers also read `plHidden` to drop the label of a part
 * that is gone.
 */
export function plCopy<T extends { dispatch: object; company: object }>(stored: T, hide?: readonly PlPart[]): T {
  const off = plHidden(hide);
  if (off.size === 0) return stored;
  const pl = stored as unknown as Loose;
  const out: Loose = { ...pl, dispatch: { ...pl.dispatch } };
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
  return out as unknown as T;
}
