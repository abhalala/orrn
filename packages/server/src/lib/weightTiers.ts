/**
 * The tiers of a section (see `@orrn/domain` weightTier; a tier is a weight range, lightest first):
 * its own range while that range was stated by somebody (`die.range_declared`, the default), and its
 * active `die_band` rows. A range that is only a guess (`range_declared = 0`) is never a tier and never
 * leaves the server: callers show `shownRange`, 0/0 ("No known weight range") when there is no tier.
 */
import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";

import { tierOfWeight, tiersOf, usableRange, wallHundredthsOf, type BandPosition, type TierFit, type WeightTier } from "@orrn/domain";
import { die } from "@orrn/db/schema/catalog";
import { dieBand } from "@orrn/db/schema/dies";

import { mapInChunks, type OrrnDb } from "./atomic";

export type SectionRange = {
  wallTenthMm: number | null;
  wallHundredthMm?: number | null;
  thicknessMm: number | null;
  weightMinG: number;
  weightMaxG: number;
  rangeDeclared: boolean;
};

/** The section's own wall, exact: `wall_hundredth_mm` / `wall_tenth_mm`, else `thickness_mm`, else 0. */
export function sectionWallHundredth(section: Pick<SectionRange, "wallTenthMm" | "wallHundredthMm" | "thicknessMm">): number {
  if (section.wallTenthMm != null) return wallHundredthsOf(section);
  if (section.thicknessMm != null) return Math.round(section.thicknessMm * 10) * 10;
  return 0;
}

type BandRow = { id: string; wallTenthMm: number; wallHundredthMm: number | null; weightMinG: number; weightMaxG: number; label: string | null };

/** Tiers of one section from its rows; `bands` are the ACTIVE ones. */
export function sectionTiers(section: SectionRange, bands: readonly BandRow[]): WeightTier[] {
  const own =
    section.rangeDeclared && usableRange(section.weightMinG, section.weightMaxG)
      ? [{ id: null, wallHundredthMm: sectionWallHundredth(section), weightMinG: section.weightMinG, weightMaxG: section.weightMaxG, label: null }]
      : [];
  return tiersOf([
    ...own,
    ...bands.map((b) => ({ id: b.id, wallHundredthMm: wallHundredthsOf(b), weightMinG: b.weightMinG, weightMaxG: b.weightMaxG, label: b.label })),
  ]);
}

/** The active bands of many sections, by section id. */
export async function activeBands(db: OrrnDb, companyId: string, sectionIds: readonly string[]): Promise<Map<string, BandRow[]>> {
  const out = new Map<string, BandRow[]>();
  const ids = [...new Set(sectionIds)];
  if (ids.length === 0) return out;
  const rows = await mapInChunks(ids, (slice) =>
    db
      .select({
        sectionId: dieBand.sectionId,
        id: dieBand.id,
        wallTenthMm: dieBand.wallTenthMm,
        wallHundredthMm: dieBand.wallHundredthMm,
        weightMinG: dieBand.weightMinG,
        weightMaxG: dieBand.weightMaxG,
        label: dieBand.label,
      })
      .from(dieBand)
      .where(and(eq(dieBand.companyId, companyId), inArray(dieBand.sectionId, slice), eq(dieBand.active, true)))
      .orderBy(asc(dieBand.weightMinG), asc(dieBand.weightMaxG)),
  );
  for (const { sectionId, ...band } of rows) out.set(sectionId, [...(out.get(sectionId) ?? []), band]);
  return out;
}

/** Where a measured kg/12ft falls: the tier numbers to name, their ranges, and how many the section has. */
export type WeightFit = TierFit & { ranges: WeightTier[]; count: number };

export function weightFit(latestMilli: number | null | undefined, tiers: readonly WeightTier[]): WeightFit {
  const fit = tierOfWeight(latestMilli, tiers);
  return { ...fit, ranges: tiers.filter((t) => fit.tiers.includes(t.tier)), count: tiers.length };
}

/**
 * Whether a weight may be judged against the section's own range when nobody picked a range for the
 * die. Not once it has reached another tier (or gone past one): a good die of the next tier is not a
 * worn one, so there is no drift to warn about and the screen names the tier (`fit`). Just outside the
 * own range, short of the next tier, the drift against that range still shows. On an edge two ranges
 * share, the heavier tier has it (`tierOfWeight`), here too. An own range nobody stated (0/0) never applies.
 */
export function ownRangeApplies(latestMilli: number | null | undefined, own: ShownRange, tiers: readonly WeightTier[]): boolean {
  if (latestMilli == null) return true;
  if (!usableRange(own.weightMinG, own.weightMaxG)) return false;
  if (latestMilli > own.weightMaxG) return !tiers.some((t) => t.weightMaxG > own.weightMaxG && t.weightMinG <= latestMilli);
  if (latestMilli < own.weightMinG) return !tiers.some((t) => t.weightMinG < own.weightMinG && t.weightMaxG >= latestMilli);
  const fit = tierOfWeight(latestMilli, tiers);
  const self = tiers.find((t) => t.id === null);
  return !self || fit.state !== "in" || fit.tiers.includes(self.tier);
}

/** below / in / above over all the tiers; null in a gap between two, or with nothing to compare. */
export function fitPosition(fit: TierFit): BandPosition | null {
  return fit.state === "between" || fit.state === "unknown" ? null : fit.state;
}

export type ShownRange = { weightMinG: number; weightMaxG: number };

/**
 * The range a screen may show for a section. A stated range is itself. Otherwise the lightest start to
 * the heaviest end of its tiers (screens that know `tiers` list them instead), or 0/0 with none.
 */
export function shownRange(section: SectionRange, tiers: readonly WeightTier[]): ShownRange {
  if (section.rangeDeclared) return { weightMinG: section.weightMinG, weightMaxG: section.weightMaxG };
  if (tiers.length === 0) return { weightMinG: 0, weightMaxG: 0 };
  return { weightMinG: Math.min(...tiers.map((c) => c.weightMinG)), weightMaxG: Math.max(...tiers.map((c) => c.weightMaxG)) };
}

/** `shownRange` in SQL, for grouped and raw reads. `alias` is the `die` table or its alias. */
export function shownRangeSql(alias = "die"): { min: SQL<number>; max: SQL<number> } {
  const d = (column: string) => sql`${sql.identifier(alias)}.${sql.identifier(column)}`;
  const side = (fn: "min" | "max", column: string) => sql<number>`(case when ${d("range_declared")} = 1 then ${d(column)} else coalesce((
    select ${sql.raw(fn)}(wc.${sql.identifier(column)}) from die_band wc
    where wc.company_id = ${d("company_id")} and wc.section_id = ${d("id")} and wc.active = 1
  ), 0) end)`;
  return { min: side("min", "weight_min_g"), max: side("max", "weight_max_g") };
}

/**
 * The range of a copy that names no band, in SQL: the stated range, else the section's tier when it
 * has exactly one, else 0/0 (nobody has said which range the copy is).
 */
export function copyDefaultRangeSql(alias = "die"): { min: SQL<number>; max: SQL<number> } {
  const d = (column: string) => sql`${sql.identifier(alias)}.${sql.identifier(column)}`;
  const side = (column: string) => sql<number>`(case when ${d("range_declared")} = 1 then ${d(column)} else coalesce((
    select max(wc.${sql.identifier(column)}) from die_band wc
    where wc.company_id = ${d("company_id")} and wc.section_id = ${d("id")} and wc.active = 1
    having count(*) = 1
  ), 0) end)`;
  return { min: side("weight_min_g"), max: side("weight_max_g") };
}

/** 1 to 500000 g: what an import writes when nobody knew the range. Never a stated one, whoever sends it. */
export const isStandInRange = (weightMinG: number, weightMaxG: number): boolean => weightMinG === 1 && weightMaxG === 500_000;

/** SQL for an UPDATE of `die`: a different range is a stated one; the same figures change nothing. */
export function declaredWhenChanged(weightMinG: number, weightMaxG: number): SQL<boolean> {
  return sql<boolean>`case when ${die.weightMinG} <> ${weightMinG} or ${die.weightMaxG} <> ${weightMaxG} then 1 else ${die.rangeDeclared} end`;
}
