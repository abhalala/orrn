import { describe, expect, test } from "bun:test";

import { lighterTierBefore, tierOfWeight, tiersOf, wallHundredthsOf, wallMmText, wallTenthsOf, tierFitWords } from "./weightTier";

const c = (wallHundredthMm: number, weightMinG: number, weightMaxG: number) => ({ wallHundredthMm, weightMinG, weightMaxG });

describe("wall thickness in hundredths", () => {
  test("0.65 and 0.75 mm stay apart, and a whole tenth reads as before", () => {
    expect(wallMmText(65)).toBe("0.65");
    expect(wallMmText(75)).toBe("0.75");
    expect(wallMmText(120)).toBe("1.2");
    expect(wallMmText(300)).toBe("3.0");
    expect(wallMmText(0)).toBe("");
    expect(wallMmText(null)).toBe("");
  });

  test("the rounded tenths older readers use", () => {
    expect(wallTenthsOf(65)).toBe(7);
    expect(wallTenthsOf(120)).toBe(12);
    expect(wallTenthsOf(117)).toBe(12);
    expect(wallTenthsOf(3)).toBe(1); // a real wall never becomes "not known"
    expect(wallTenthsOf(0)).toBe(0);
  });

  test("a row from before the change keeps its wall, and a wall edited by an old app wins", () => {
    expect(wallHundredthsOf({ wallTenthMm: 12, wallHundredthMm: null })).toBe(120);
    expect(wallHundredthsOf({ wallTenthMm: 7, wallHundredthMm: 65 })).toBe(65);
    expect(wallHundredthsOf({ wallTenthMm: 15, wallHundredthMm: 65 })).toBe(150);
    expect(wallHundredthsOf({ wallTenthMm: 0 })).toBe(0);
    expect(wallHundredthsOf({ wallTenthMm: null })).toBe(0);
  });
});

describe("tiers are the weight ranges of a section, lightest first", () => {
  // Made-up figures: two ranges that touch at 2.200, a gap, then a third.
  const tiers = tiersOf([c(120, 3000, 3300), c(65, 2000, 2200), c(75, 2200, 2500)]);

  test("tier 1 is the lightest, whatever order they were entered in; an unset 0/0 range is no tier", () => {
    expect(tiers.map((t) => [t.tier, t.weightMinG, t.wallHundredthMm])).toEqual([[1, 2000, 65], [2, 2200, 75], [3, 3000, 120]]);
    expect(tiersOf([c(0, 0, 0), c(100, 500, 400)])).toEqual([]);
  });

  test("inside one tier, and on a free edge", () => {
    expect(tierOfWeight(2100, tiers)).toEqual({ state: "in", tiers: [1] });
    expect(tierOfWeight(2000, tiers)).toEqual({ state: "in", tiers: [1] });
    expect(tierOfWeight(2500, tiers)).toEqual({ state: "in", tiers: [2] });
  });

  test("on a shared edge it is the heavier tier", () => {
    expect(tierOfWeight(2200, tiers)).toEqual({ state: "in", tiers: [2] });
  });

  test("lighter than tier 1, heavier than the last, or in a gap: said so, never the nearest", () => {
    expect(tierOfWeight(1999, tiers)).toEqual({ state: "below", tiers: [1] });
    expect(tierOfWeight(3301, tiers)).toEqual({ state: "above", tiers: [3] });
    expect(tierOfWeight(2750, tiers)).toEqual({ state: "between", tiers: [2, 3] });
  });

  test("overlapping ranges are all named", () => {
    const overlap = tiersOf([c(100, 5000, 5400), c(100, 5200, 5600), c(100, 5400, 5800)]);
    expect(tierOfWeight(5300, overlap)).toEqual({ state: "in", tiers: [1, 2] });
    expect(tierOfWeight(5400, overlap)).toEqual({ state: "in", tiers: [2, 3] });
  });

  test("no tier or no weight is unknown, never a guess", () => {
    expect(tierOfWeight(1000, [])).toEqual({ state: "unknown", tiers: [] });
    expect(tierOfWeight(null, tiers)).toEqual({ state: "unknown", tiers: [] });
    expect(tierOfWeight(0, tiers)).toEqual({ state: "unknown", tiers: [] });
  });
});

describe("a die that was lighter before", () => {
  // Tier 1 is the section's own stated range (no id), tier 2 and 3 are its others.
  const t = [
    { id: null, tier: 1, weightMinG: 2_000, weightMaxG: 2_200 },
    { id: "b", tier: 2, weightMinG: 2_300, weightMaxG: 2_500 },
    { id: "c", tier: 3, weightMinG: 2_900, weightMaxG: 3_100 },
  ];
  const was = (now: number | null, earlier: number | null, tiers: typeof t | { id: string; tier: number; weightMinG: number; weightMaxG: number }[] = t) =>
    lighterTierBefore(tierOfWeight(now, tiers), tiers, earlier);
  const noOwn = t.map((x) => ({ ...x, id: x.id ?? "a" }));

  test("an earlier reading in a lighter tier is named first", () => {
    expect(was(2_400, 2_100)).toEqual({ tier: 1, seen: "reading" });
    expect(was(3_000, 2_400)).toEqual({ tier: 2, seen: "reading" });
    expect(was(2_700, 2_400)).toEqual({ tier: 2, seen: "reading" }); // between 2 and 3
    expect(was(3_500, 3_000, noOwn)).toEqual({ tier: 3, seen: "reading" }); // past the last one
  });
  test("with no such reading, only the section's own stated range is named", () => {
    expect(was(2_400, null)).toEqual({ tier: 1, seen: "range" });
    expect(was(2_400, 2_350)).toEqual({ tier: 1, seen: "range" });
    expect(was(2_400, null, noOwn)).toBeNull();
  });
  test("the same tier, a lighter weight, no weight or no tier says nothing", () => {
    expect(was(2_100, 2_050)).toBeNull();
    expect(was(2_100, 2_400)).toBeNull();
    expect(was(1_500, 2_100)).toBeNull();
    expect(was(null, 2_100)).toBeNull();
    expect(lighterTierBefore(tierOfWeight(2_400, []), [], 2_100)).toBeNull();
  });
});

describe("the words for a fit", () => {
  const tiers = tiersOf([
    { weightMinG: 1_000, weightMaxG: 1_200, wallHundredthMm: 65 },
    { weightMinG: 1_500, weightMaxG: 1_800, wallHundredthMm: 120 },
  ]);
  const words = (milli: number | null) => tierFitWords({ ...tierOfWeight(milli, tiers), count: tiers.length });
  test("in, lighter, heavier and between each have their own words; nothing is guessed", () => {
    expect(words(1_100)).toMatchObject({ key: "in", vars: { tier: 1 } });
    expect(words(900)).toMatchObject({ key: "below", vars: { tier: 1 } });
    expect(words(1_900)).toMatchObject({ key: "above", vars: { tier: 2 } });
    expect(words(1_300)).toMatchObject({ key: "between", vars: { tier: 1, next: 2 } });
    expect(words(null)).toBeNull();
    expect(tierFitWords({ state: "in", tiers: [1, 2], count: 3 })).toMatchObject({ key: "inMany", vars: { tiers: "1, 2" } });
  });
  test("with no tier there is no known weight range, weighed or not", () => {
    expect(tierFitWords({ ...tierOfWeight(1_100, []), count: 0 })?.key).toBe("unknown");
  });
});
