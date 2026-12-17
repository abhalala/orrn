/**
 * Pure helpers for the die-room screens. Nothing here computes a drift figure: percent, tone,
 * band position and kg/m arrive from the server (`dieInstance.get`, `.drift`, `die.get`) and are
 * only formatted. What IS parsed here is what a person types (a weight in kg, a wall in mm).
 */
import { usableRange, wallMmText as wallText, withoutGrouping, type Fmt } from "@orrn/domain";
import { dateText, dayTimeText, pinned, sectionText, sectionUnit, wallWithUnit } from "@/shared/lib/fmt-text";
import type { StatusTone } from "@orrn/domain";
import type { Translate } from "@orrn/i18n";

import { serverRefusal } from "@/features/shared/server-refusal";

export type DriftTone = "none" | "under" | "green" | "amber" | "red";
export type BandPosition = "in" | "above" | "below";
// What the route files read from the URL lives in `search-params.ts`: their `validateSearch` and the board model run in the app
// entry, and this model imports the plant formatter text helpers, which the `/` closure must not carry (`scripts/route-imports.test.ts`).
import type { CopyStatus } from "./search-params";
export { CARD_TABS, cardTabParam, COPY_STATUSES, type CardTab, type CopyStatus } from "./search-params";

export function toneToChip(tone: DriftTone): StatusTone {
  switch (tone) {
    case "green":
      return "green";
    case "amber":
      return "amber";
    case "red":
      return "red";
    case "under":
      return "blue";
    case "none":
      return "neutral";
  }
}

export function statusTone(status: CopyStatus): StatusTone {
  switch (status) {
    case "available":
      return "green";
    case "in_use":
      return "blue";
    case "at_nitriding":
    case "at_maker":
    case "on_trial":
    case "pending":
      return "amber";
    case "retired":
    case "returned_to_party":
      return "neutral";
  }
}

/**
 * The word next to a copy's percent (explorer W1 M3). The percent is against the band start, the
 * position is the reading against the band by grams; when the copy is off its band the position
 * chip says so ("Above band"), so the percent chip carries the number only. "+9.3% Near the edge"
 * next to "Above band" read as two verdicts for one copy.
 */
export function percentWord(tone: DriftTone, position: BandPosition | null | undefined): DriftTone | null {
  if (tone === "none") return null;
  if (position === "above" || position === "below") return null;
  return tone;
}

/**
 * The percent chip's colour (review W2-FIXES-A m-5): the server's tone while the chip carries its
 * word; neutral when it carries the number only (off its band), so colour is never the only signal.
 * The position chip next to it carries the verdict and its colour.
 */
export function percentChipTone(tone: DriftTone, position: BandPosition | null | undefined): StatusTone {
  return percentWord(tone, position) ? toneToChip(tone) : "neutral";
}

export function positionTone(position: BandPosition): StatusTone {
  switch (position) {
    case "in":
      return "green";
    case "above":
      return "red";
    case "below":
      return "blue";
  }
}

/** Grams per 12 ft as kg to three decimals: 5967 -> "5.967". */
export function milliKgText(milli: number): string {
  return (milli / 1000).toFixed(3);
}

/** A band as one string, always kg per 12 ft to three decimals: "5.900–6.200". */
export function bandRangeText(minG: number, maxG: number, fmt?: Fmt): string {
  if (fmt) return `${sectionText(fmt, minG)}\u2013${sectionText(fmt, maxG)}`;
  return `${milliKgText(minG)}–${milliKgText(maxG)}`;
}

/**
 * THE band format, used on the board, the section, the card, the lift and the forms:
 * "5.900\u20136.200 kg/12ft" (kg per 12 ft to three decimals, an en dash, the translated unit).
 */
export function formatBand(minG: number, maxG: number, unit: string, fmt?: Fmt): string {
  return `${bandRangeText(minG, maxG, fmt)} ${fmt ? sectionUnit(fmt) : unit}`;
}

/**
 * A band for reading when bands of one section must be told apart: "1.2 mm \u00b7 5.900\u20136.200 kg/12ft",
 * or just the band when the section has no wall written (the server sends 0 then). `mm` and
 * `kg12` are the translated units.
 */
export function bandTitle(band: RangeLike, mm: string, kg12: string, fmt?: Fmt): string {
  const range = formatBand(band.weightMinG, band.weightMaxG, kg12, fmt);
  const wall = wallTenth(band);
  if (wall <= 0) return range;
  return fmt ? `${wallWithUnit(fmt, wall)} \u00b7 ${range}` : `${wallMmText(wall)} ${mm} \u00b7 ${range}`;
}

/** A weight range as the server sends it: the exact wall in hundredths of a mm beside the older tenths. */
export type RangeLike = { wallTenthMm?: number | null; wallHundredthMm?: number | null; weightMinG: number; weightMaxG: number };

/** The wall in tenths of a mm, not rounded: 0.65 mm is 6.5. 0 = no wall written. */
export function wallTenth(band: Pick<RangeLike, "wallTenthMm" | "wallHundredthMm">): number {
  return band.wallHundredthMm ? band.wallHundredthMm / 10 : (band.wallTenthMm ?? 0);
}

/** `bandTitle` for a screen: "No known weight range" where the server has none (it sends 0 and 0, never a guess). */
export function rangeTitle(t: Translate, fmt: Fmt, band: RangeLike): string {
  return usableRange(band.weightMinG, band.weightMaxG) ? bandTitle(band, t("units.mm"), sectionUnit(fmt), fmt) : t("status.range.noRange");
}

/** The kg range alone, or "No known weight range". */
export function rangeOrNone(t: Translate, fmt: Fmt, minG: number, maxG: number): string {
  return usableRange(minG, maxG) ? formatBand(minG, maxG, sectionUnit(fmt), fmt) : t("status.range.noRange");
}

/** Wall in tenths of a mm: 12 -> "1.2", 6.5 -> "0.65". */
export function wallMmText(tenth: number): string {
  return wallText(Math.round(tenth * 10));
}

/** Percent drift from the server's tenths: 11 -> "+1.1%", -4 -> "-0.4%", 0 -> "0.0%". */
export function pctTenthText(tenth: number): string {
  const sign = tenth > 0 ? "+" : tenth < 0 ? "-" : "";
  const abs = Math.abs(tenth);
  return `${sign}${Math.floor(abs / 10)}.${abs % 10}%`;
}

/** kg per metre as the server sends it (3 dp already); null = no reading. */
export function kgPerMetreText(value: number | null | undefined): string {
  return value == null ? "" : value.toFixed(3);
}

/** Whole kg from grams with thousands grouping, for life and output: 8_000_000 -> "8,000". */
export function kgGroupedText(grams: number): string {
  return new Intl.NumberFormat("en-IN", { maximumFractionDigits: 3 }).format(grams / 1000);
}

export function bytesText(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} B`;
}

/** The server refuses a section above 500 kg per 12 ft. */
export const MAX_MILLI = 500_000;

/**
 * What a person typed in a kg field -> grams (the integer the server stores). Up to three decimals,
 * no more (a weight finer than a gram is a typo). Null when empty or not a positive number.
 */
export function parseKgToMilli(text: string): number | null {
  const clean = withoutGrouping(text);
  if (clean === null || !/^\d{1,6}(\.\d{1,3})?$/.test(clean)) return null;
  const [whole = "0", frac = ""] = clean.split(".");
  const milli = Number(whole) * 1000 + Number(frac.padEnd(3, "0"));
  return milli >= 1 && milli <= MAX_MILLI ? milli : null;
}

/** Wall in mm typed by a person -> hundredths of a mm (walls come as fine as 0.65 mm). Two decimals at most. */
export function parseWallHundredths(text: string): number | null {
  const clean = withoutGrouping(text);
  if (clean === null || !/^\d{1,3}(\.\d{1,2})?$/.test(clean)) return null;
  const hundredth = Math.round(Number(clean) * 100);
  return hundredth >= 1 ? hundredth : null;
}

/** A whole number >= 1 (tier rank). */
export function parseRank(text: string): number | null {
  const clean = text.trim();
  if (!/^\d{1,2}$/.test(clean)) return null;
  const n = Number(clean);
  return n >= 1 ? n : null;
}

/** "12170-2": what the floor writes. A typed slash finds the same copy (the server matches both). */
export function copyCodeQuery(raw: string): string {
  return raw.trim().replace(/\//g, "-");
}

/** Life line: "1,200 of 8,000 kg" (produced of life) in kg; null when the copy has no life set. */
export function lifeText(producedG: number, lifeG: number | null): { produced: string; life: string } | null {
  if (lifeG == null) return null;
  return { produced: kgGroupedText(producedG), life: kgGroupedText(lifeG) };
}

type MetaCarrier = { data?: { meta?: unknown; code?: string } | null; message?: string };

/** The existing band or copy a CONFLICT names (`meta.existing`), when the server sent one. */
export function conflictExisting(error: unknown): { sectionCode: string; weightMinG: number; weightMaxG: number; wallTenthMm: number; wallHundredthMm?: number; bandId: string } | null {
  const meta = (error as MetaCarrier | null)?.data?.meta as { existing?: Record<string, unknown> } | undefined;
  const e = meta?.existing;
  if (!e || typeof e.sectionCode !== "string") return null;
  return {
    sectionCode: e.sectionCode,
    weightMinG: Number(e.weightMinG),
    weightMaxG: Number(e.weightMaxG),
    wallTenthMm: Number(e.wallTenthMm),
    ...(typeof e.wallHundredthMm === "number" ? { wallHundredthMm: e.wallHundredthMm } : {}),
    bandId: String(e.bandId),
  };
}

export function errorCode(error: unknown): string | undefined {
  return (error as MetaCarrier | null)?.data?.code;
}

/**
 * The words for a failed die-room call, in the person's language. Every sentence the die room routers
 * can raise has a `refusal.*` key (features/shared/server-refusal.ts, shared with the phone); the
 * server's English is never shown. A role refusal and anything unexpected use the shared wording.
 */
export function refusalText(error: unknown, t: Translate): string {
  return serverRefusal(t, error);
}

/**
 * "24 Oct 2026" from an ISO string, epoch ms or Date (the API sends ISO strings). Empty when unknown. The die room reads
 * the Kolkata clock in English month names, as it always did; only the date order follows the plant.
 */
export function shortDate(fmt: Fmt, value: string | number | Date | null | undefined): string {
  if (value == null) return "";
  return dateText(pinned(fmt, { zone: "Asia/Kolkata", locale: "en" }), value);
}

/** "24 Oct, 09:12" for a reading or an issue: the plant's date order and clock, Kolkata, English month names. */
export function shortDateTime(fmt: Fmt, value: string | number | Date | null | undefined): string {
  if (value == null) return "";
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? "" : dayTimeText(pinned(fmt, { zone: "Asia/Kolkata", locale: "en" }), ms);
}

/** Basis points as percent with one decimal: 7550 -> "75.5%". */
export function bpText(bp: number | null | undefined): string {
  return bp == null ? "" : `${(bp / 100).toFixed(1)}%`;
}

/** Whole kg typed by a person (a die's life) -> grams. Null when empty or not a whole number >= 1. */
export function parseWholeKgToGrams(text: string): number | null {
  const clean = withoutGrouping(text);
  if (clean === null || !/^\d{1,8}$/.test(clean)) return null;
  const kg = Number(clean);
  return kg >= 1 ? kg * 1000 : null;
}

/** Grams -> whole kg text for an input ("8000"); empty for null. */
export function gramsToWholeKg(grams: number | null | undefined): string {
  return grams == null ? "" : String(Math.round(grams / 1000));
}

/** A non-negative whole number of grams typed in a nitriding field. */
export function parseGrams(text: string): number | null {
  const clean = withoutGrouping(text);
  return clean !== null && /^\d{1,9}$/.test(clean) ? Number(clean) : null;
}

export type DieFileKind = "image" | "pdf" | "cdr" | "dwg";

/** The file kind a picked file belongs to, by name and type; null when the die room takes no such file. */
export function dieFileKind(file: { name: string; type: string }): DieFileKind | null {
  const ext = file.name.toLowerCase().split(".").pop() ?? "";
  if (file.type.startsWith("image/")) return "image";
  if (ext === "pdf" || file.type === "application/pdf") return "pdf";
  if (ext === "cdr") return "cdr";
  if (ext === "dwg") return "dwg";
  return null;
}
