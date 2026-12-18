/**
 * Tiers of a section (owner's definition, 2026-12-17): a tier IS a weight range, a wall thickness plus
 * kg per 12 ft. Tier 1 is the lightest range (the most product for the least aluminium), the next
 * heavier one tier 2, and so on. The number is only the position in that order; it is never stored, so
 * adding a die copy can never renumber anything. Grams per 12 ft (= kg/12ft thousandths). A wall is in
 * hundredths of a mm, so 0.65 and 0.75 mm stay apart; 0 means the wall is not printed or not known.
 *
 * A range is only ever stated by a person or a brochure. Nothing here derives one from packed bundles.
 */

export type WeightRange = {
  /** `die_band.id`; null = the range stated on the section itself. */
  id: string | null;
  wallHundredthMm: number;
  weightMinG: number;
  weightMaxG: number;
  label: string | null;
};

export type WeightTier = WeightRange & { tier: number };

/**
 * Where a weight falls among a section's tiers: `in` (one tier, or several where ranges overlap),
 * `below` tier 1, `above` the last tier, in the gap `between` two, `unknown` with no tiers or no
 * weight. The nearest tier is never picked silently, and no state ever stops a bundle.
 */
export type TierState = "in" | "below" | "above" | "between" | "unknown";

export type TierFit = {
  state: TierState;
  /** The tier numbers to name: the ones it is in; 1 for `below`; the last for `above`; both sides of the gap. */
  tiers: number[];
};

/** The largest wall orrn stores: 1000.00 mm. */
export const WALL_HUNDREDTH_MAX = 100_000;

/** The tenths older readers and the duplicate guard use: nearest tenth, and never 0 for a real wall. */
export function wallTenthsOf(wallHundredthMm: number): number {
  if (!(wallHundredthMm > 0)) return 0;
  return Math.max(1, Math.round(wallHundredthMm / 10));
}

/**
 * The exact wall of a stored row. Hundredths count only while they agree with the stored tenths, so a
 * row whose tenths were changed by an older app version reads as the tenths it was given.
 */
export function wallHundredthsOf(stored: { wallTenthMm: number | null | undefined; wallHundredthMm?: number | null }): number {
  const tenth = stored.wallTenthMm ?? 0;
  const exact = stored.wallHundredthMm;
  if (exact != null && exact > 0 && wallTenthsOf(exact) === tenth) return exact;
  return tenth * 10;
}

/** "1.2", "3.0", "0.65": one decimal, two only when the wall needs it. Empty when not known. */
export function wallMmText(wallHundredthMm: number | null | undefined): string {
  if (!wallHundredthMm || wallHundredthMm <= 0) return "";
  return (wallHundredthMm / 100).toFixed(wallHundredthMm % 10 === 0 ? 1 : 2);
}

/** A range counts with a positive start and max ≥ min (an unset range is 0/0). */
export function usableRange(minG: number | null | undefined, maxG: number | null | undefined): boolean {
  return minG != null && maxG != null && minG > 0 && maxG >= minG;
}

/** The usable ranges in tier order: lightest first; same range, thinner wall first. */
export function tiersOf<T extends Pick<WeightRange, "weightMinG" | "weightMaxG" | "wallHundredthMm">>(ranges: readonly T[]): (T & { tier: number })[] {
  return ranges
    .filter((r) => usableRange(r.weightMinG, r.weightMaxG))
    .sort((a, b) => a.weightMinG - b.weightMinG || a.weightMaxG - b.weightMaxG || a.wallHundredthMm - b.wallHundredthMm)
    .map((r, i) => ({ ...r, tier: i + 1 }));
}

/**
 * The tier a weight falls in. Both ends are inside, but brochure ranges often touch (2.000 to 2.200,
 * then 2.200 to 2.500): a weight exactly on a shared edge belongs to the heavier tier. Ranges that
 * really overlap all match, and the screen names each.
 */
export function tierOfWeight(latestMilli: number | null | undefined, tiers: readonly Pick<WeightTier, "tier" | "weightMinG" | "weightMaxG">[]): TierFit {
  if (latestMilli == null || !(latestMilli > 0) || tiers.length === 0) return { state: "unknown", tiers: [] };
  const inside = tiers.filter((c) => latestMilli >= c.weightMinG && latestMilli <= c.weightMaxG);
  if (inside.length > 0) {
    const startsHere = inside.some((c) => c.weightMinG === latestMilli);
    const matches = startsHere ? inside.filter((c) => c.weightMaxG !== latestMilli || c.weightMinG === latestMilli) : inside;
    return { state: "in", tiers: matches.map((c) => c.tier) };
  }
  const lighter = tiers.filter((c) => c.weightMaxG < latestMilli);
  const heavier = tiers.filter((c) => c.weightMinG > latestMilli);
  if (lighter.length === 0) return { state: "below", tiers: [Math.min(...heavier.map((c) => c.tier))] };
  if (heavier.length === 0) return { state: "above", tiers: [Math.max(...lighter.map((c) => c.tier))] };
  return { state: "between", tiers: [Math.max(...lighter.map((c) => c.tier)), Math.min(...heavier.map((c) => c.tier))] };
}

/** The lighter tier a weight moved up from; `seen` = who says so: an earlier reading, or only the section's own stated range. */
export type WasTier = { tier: number; seen: "reading" | "range" };

/**
 * A die that wears grows heavier, so one in tier 2 may be a worn tier 1 die. That is not a fault by
 * itself (it may be a good tier 2 die), so it is said in plain words and never as a warning. Null when
 * nothing shows a lighter tier. `earlierMilli` is the lightest reading before this weight.
 */
export function lighterTierBefore(
  fit: TierFit,
  tiers: readonly Pick<WeightTier, "id" | "tier" | "weightMinG" | "weightMaxG">[],
  earlierMilli: number | null | undefined,
): WasTier | null {
  // Half a step up when the weight is past a tier: between 2 and 3, or heavier than the last one.
  const at = fit.state === "in" ? Math.min(...fit.tiers) : fit.state === "between" || fit.state === "above" ? fit.tiers[0]! + 0.5 : null;
  if (at === null) return null;
  const before = tierOfWeight(earlierMilli, tiers);
  if (before.state === "in") {
    const tier = Math.max(...before.tiers);
    if (tier < at) return { tier, seen: "reading" };
  }
  const own = tiers.find((t) => t.id === null);
  return own && own.tier < at ? { tier: own.tier, seen: "range" } : null;
}

/** The words for a fit: a key under `dieRoom.fit` with its numbers. Null when there is no weight to place yet. */
export type TierFitWords = {
  key: "unknown" | "in" | "inMany" | "below" | "above" | "between";
  vars: { tier: number; next: number; tiers: string };
};

/** One wording for web and phone. `count` is how many tiers the section has; 0 = "No known weight range". */
export function tierFitWords(fit: TierFit & { count: number }): TierFitWords | null {
  const vars = { tier: fit.tiers[0] ?? 0, next: fit.tiers[1] ?? 0, tiers: fit.tiers.join(", ") };
  if (fit.count === 0) return { key: "unknown", vars };
  if (fit.state === "unknown") return null;
  return { key: fit.state === "in" && fit.tiers.length > 1 ? "inMany" : fit.state, vars };
}
