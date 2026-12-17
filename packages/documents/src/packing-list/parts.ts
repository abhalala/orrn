import { PL_PARTS, plCopy, plCopyCode, plHidden, plNumberWithoutPrefix, type PlPart } from "@orrn/domain";

import { isPlSnapshotV2 } from "./snapshot";
import type { PackingListSnapshot } from "./types";

// Taking the parts off lives in the domain package, so the server does it for the party portal the same way.
export { PL_PARTS, plCopy, plCopyCode, plHidden, plNumberWithoutPrefix, type PlPart };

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

/** Footer text: "Fourcubes · Not a tax invoice. ..." or, without the plant's name, the second part alone. */
export function plFooterText(companyName: string, locked: string): string {
  return companyName ? `${companyName} · ${locked}` : locked;
}
