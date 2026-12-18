/**
 * The parts a packing list leaves off, in words, for every summary a person says yes to before a change runs: the buddy's
 * draft card, the owner MCP's summary and the WhatsApp YES. Pure (no database), English; the web card says the same in the
 * person's language from `plPartsOf`.
 *
 * An empty list ("print every part") and null must never read alike: null on a dispatch or a list is the client's
 * default, which may leave parts off, and on a client it is "no default", which prints everything. Leaving off our company
 * details always takes the insurance policy with it (`plHidden`), so the words say so.
 */
import { PL_PARTS, type PlPart } from "@orrn/domain";

/** The changes whose `hide` is the packing list parts left off. */
export const PL_PARTS_PATHS: ReadonlySet<string> = new Set(["packingList.setPrintParts", "customer.setPackingListParts"]);

/** What null means for this change. */
export type PlPartsWhenNull = "customerDefault" | "printAll";

/** The choice as the summaries read it; null when `hide` is not a parts choice of this change. */
export function plPartsOf(path: string, key: string, v: unknown): { hide: PlPart[] | null; whenNull: PlPartsWhenNull } | null {
  if (key !== "hide" || !PL_PARTS_PATHS.has(path)) return null;
  const whenNull: PlPartsWhenNull = path === "customer.setPackingListParts" ? "printAll" : "customerDefault";
  if (v === null || v === undefined) return { hide: null, whenNull };
  if (!Array.isArray(v) || !v.every((x) => (PL_PARTS as readonly unknown[]).includes(x))) return null;
  return { hide: PL_PARTS.filter((p) => v.includes(p)), whenNull };
}

/** The English names of the settings screen (`packingList.parts.*` in en.ts). */
const PART_NAMES: Record<PlPart, string> = {
  companyDetails: "Our company details",
  insurance: "Transit insurance policy",
  notes: "Notes",
  transport: "Vehicle, driver and transporter",
  poNumbers: "PO numbers",
  dispatchNumber: "Our dispatch number",
  orderNumbers: "Our order and invoice numbers",
  numberPrefix: "Letters before the PL number",
};

export const PL_PARTS_LABEL = "Leave off";

export function plPartsText(parts: { hide: PlPart[] | null; whenNull: PlPartsWhenNull }): string {
  if (parts.hide === null) return parts.whenNull === "printAll" ? "No default: print every part" : "The client's default";
  if (parts.hide.length === 0) return "Nothing: print every part";
  const withInsurance = parts.hide.includes("companyDetails") && !parts.hide.includes("insurance");
  return parts.hide.map((p) => (p === "companyDetails" && withInsurance ? `${PART_NAMES[p]} (the transit insurance policy goes with it)` : PART_NAMES[p])).join(", ");
}
