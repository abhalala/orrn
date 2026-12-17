import { formatLength, lengthFromInput, parseDecimal } from "@orrn/domain";

/** The three boxes of the pack cut length. The packer types in ONE; the other two show the same length. */
export type LengthBox = "ft" | "in" | "mm";
export type LengthTyped = {
  typed: LengthBox;
  text: string;
  /** Typed by the packer (a length from the order, the trolley or the draft is not). */
  hand?: true;
  /** The length the packer had typed in another box before this one took over. */
  first?: { typed: LengthBox; text: string };
};

export const EMPTY_LENGTH: LengthTyped = { typed: "mm", text: "" };

/** Stored mm as the typed mm box (a draft or an order line gives mm). */
export function lengthTypedFromMm(mm: number): LengthTyped {
  return mm > 0 ? { typed: "mm", text: String(Math.round(mm)) } : EMPTY_LENGTH;
}

/** Whole mm of what was typed (1 ft = 12 in = 304.8 mm, exact); null when empty or not a length. */
export function lengthMmOf(v: LengthTyped): number | null {
  if (v.text.trim() === "") return null;
  if (v.typed === "mm") return lengthFromInput({ unit: "mm", mm: v.text });
  return lengthFromInput({ unit: "inch", ...(v.typed === "ft" ? { feet: v.text } : { inches: v.text }) });
}

/** At most 3 decimals, zeros dropped. */
function trim3(n: number): string {
  return String(Number(n.toFixed(3)));
}

/** The text each box shows: the typed one as typed, the other two worked out (3 decimals for ft and in, whole mm). */
export function lengthBoxTexts(v: LengthTyped): Record<LengthBox, string> {
  const own = { ft: "", in: "", mm: "", [v.typed]: v.text } as Record<LengthBox, string>;
  const n = parseDecimal(v.text);
  if (n === null || v.text.trim() === "") return own;
  const mm = lengthMmOf(v);
  if (mm === null) return own;
  if (v.typed === "mm") {
    return { ...own, ft: trim3(n / 304.8), in: trim3(n / 25.4) };
  }
  if (v.typed === "ft") return { ...own, in: trim3(n * 12), mm: String(mm) };
  return { ...own, ft: trim3(n / 12), mm: String(mm) };
}

export function lengthTyped(v: LengthTyped): boolean {
  return v.text.trim() !== "";
}

/** One keystroke in a box. Typing in another box makes it the typed one and remembers the length it replaced. */
export function typeLength(prev: LengthTyped, box: LengthBox, text: string): LengthTyped {
  const first = box === prev.typed ? prev.first : prev.hand && lengthMmOf(prev) !== null ? { typed: prev.typed, text: prev.text } : undefined;
  return { typed: box, text, hand: true, ...(first ? { first } : {}) };
}

/** A cut length under 3 ft is rare enough to ask about. */
export const SHORT_LENGTH_MM = 914;

export type LengthDoubt = {
  mm: number;
  short: boolean;
  /** The different length typed in another box just before, now replaced. */
  firstMm: number | null;
  /** Whole feet in one box and under 12 inches in the other: the two added up, as the phone app and the order lines read them. */
  sum: LengthTyped | null;
};

/** Why the packer must confirm this length, or null. `acceptedMm` is the length already accepted for it (0 = none). */
export function lengthDoubt(v: LengthTyped, acceptedMm: number): LengthDoubt | null {
  const mm = lengthMmOf(v);
  if (!v.hand || mm === null || mm === acceptedMm) return null;
  const before = v.first ? lengthMmOf(v.first) : null;
  const firstMm = before !== null && before !== mm ? before : null;
  const short = mm < SHORT_LENGTH_MM;
  if (!short && firstMm === null) return null;
  return { mm, short, firstMm, sum: firstMm === null ? null : feetPlusInches(v.first!, v) };
}

function feetPlusInches(a: { typed: LengthBox; text: string }, b: { typed: LengthBox; text: string }): LengthTyped | null {
  const feet = a.typed === "ft" ? a : b.typed === "ft" ? b : null;
  const inches = a.typed === "in" ? a : b.typed === "in" ? b : null;
  if (!feet || !inches) return null;
  const ft = parseDecimal(feet.text);
  const inch = parseDecimal(inches.text);
  if (ft === null || inch === null || !Number.isInteger(ft) || inch >= 12) return null;
  return { typed: "in", text: trim3(ft * 12 + inch), hand: true };
}

/** The full length in feet and inches, on every plant: "11 ft 6 in". */
export function feetInchesText(mm: number): string {
  return formatLength(mm, "inch");
}
