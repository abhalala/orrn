/**
 * The ONE band rule (D15, wave-0 H1): a bundle's band is its die copy's band when the bundle names a
 * copy (a copy with no `band_id` is on the section's primary band), else the section's primary band
 * (`die.weight_min_g/max_g`). The raw kg per 12 ft is judged against that band: `position`
 * (below/in/above, by grams) and the drift `tone` from @orrn/domain `driftTone` with the plant's
 * drift settings. `bundle.previewLine`, `bundle.getBySerial` (`/b/$serial`), the pack session
 * (`bundle.getGroup`) and the stock views all call this helper, so one bundle gets one tone.
 *
 * Beside the band every verdict says which tier the weight falls in (`fit`; lib/weightTiers.ts), or
 * that it is lighter than tier 1, heavier than the last, or in a gap. When no range is picked for the
 * copy there may be no target weight to drift from: the section's own range is only a guess
 * (`die.range_declared = 0`), or the weight has reached another tier of the section
 * (`ownRangeApplies`: a good bundle of a heavier tier is not a worn die). Then the band is the tier the
 * weight falls in (`source: "tier"`, no drift tone or percent), and without one it is null. Nothing
 * here ever stops a bundle.
 */
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  bandPosition,
  driftPercentTenths,
  driftTone,
  lighterTierBefore,
  readFloorSettings,
  usableRange,
  type BandPosition,
  type DriftBands,
  type DriftTone,
  type WasTier,
  type WeightTier,
} from "@orrn/domain";
import { die } from "@orrn/db/schema/catalog";
import { dieBand, dieInstance, dieWeightReading } from "@orrn/db/schema/dies";
import { company } from "@orrn/db/schema/tenant";

import { mapInChunks, type OrrnDb } from "./atomic";
import { activeBands, fitPosition, ownRangeApplies, sectionTiers, weightFit, type WeightFit } from "./weightTiers";

export type BandSource = "copy" | "section" | "tier";

export type BundleBand = {
  /** `die_band.id` of the copy's band; null on the section's primary band or with no band. */
  bandId: string | null;
  source: BandSource | null;
  minG: number | null;
  maxG: number | null;
  /** The band start (grams per 12 ft = kg/12 ft × 1000) drift is measured from. */
  bandStartMilli: number | null;
  position: BandPosition | null;
  tone: DriftTone;
  percentTenths: number | null;
  /** Which of the section's tiers the weight falls in; `count` 0 = "No known weight range". */
  fit: WeightFit;
  /** The lighter tier its die was in before, when no drift is shown. Said in words, never a warning. */
  wasTier: WasTier | null;
};

/** `at` = when the bundle was packed (default now): only a reading from before it can say where its die was. */
export type BandSubject = { dieId: string; dieInstanceId?: string | null; kgPer12ftMilli: number | null; at?: Date | null };

type Band = { bandId: string | null; source: BandSource; minG: number; maxG: number };

/** Pure verdict: raw kg/12 ft against the chosen band. */
export function bandVerdict(
  latestMilli: number | null,
  band: Band | null,
  drift?: DriftBands | null,
  tiers: readonly WeightTier[] = [],
  earlierMilli?: number | null,
): BundleBand {
  const fit = weightFit(latestMilli, tiers);
  if (!band) {
    const hit = fit.state === "in" ? fit.ranges[0] : undefined;
    return {
      fit,
      bandId: hit?.id ?? null,
      source: hit ? "tier" : null,
      minG: hit?.weightMinG ?? null,
      maxG: hit?.weightMaxG ?? null,
      bandStartMilli: null,
      position: fitPosition(fit),
      tone: "none",
      percentTenths: null,
      wasTier: lighterTierBefore(fit, tiers, earlierMilli),
    };
  }
  return {
    fit,
    bandId: band.bandId,
    source: band.source,
    minG: band.minG,
    maxG: band.maxG,
    bandStartMilli: band.minG,
    position: bandPosition(latestMilli, band.minG, band.maxG),
    tone: driftTone({ latestMilli, bandStartMilli: band.minG, bands: drift ?? null }),
    percentTenths: latestMilli == null ? null : driftPercentTenths(latestMilli, band.minG),
    wasTier: null,
  };
}

/** The plant's drift tone settings (`settings.drift`), read once per call. */
export async function plantDriftBands(db: OrrnDb, companyId: string): Promise<DriftBands> {
  const [co] = await db.select({ settings: company.settings }).from(company).where(eq(company.id, companyId)).limit(1);
  return readFloorSettings(co?.settings).drift;
}

/**
 * Band and tone for many bundles (or pack lines) at once; result i belongs to subject i.
 * A copy of another section is ignored (the section band applies).
 */
export async function bundleBandTones(
  db: OrrnDb,
  companyId: string,
  subjects: readonly BandSubject[],
  drift?: DriftBands,
): Promise<BundleBand[]> {
  if (subjects.length === 0) return [];
  const dieIds = [...new Set(subjects.map((s) => s.dieId))];
  const copyIds = [...new Set(subjects.flatMap((s) => (s.dieInstanceId ? [s.dieInstanceId] : [])))];
  const [sections, copies, bands, sectionBands, lightest] = await Promise.all([
    mapInChunks(dieIds, (ids) =>
      db
        .select({
          id: die.id,
          weightMinG: die.weightMinG,
          weightMaxG: die.weightMaxG,
          rangeDeclared: die.rangeDeclared,
          wallTenthMm: die.wallTenthMm,
          wallHundredthMm: die.wallHundredthMm,
          thicknessMm: die.thicknessMm,
        })
        .from(die)
        .where(and(eq(die.companyId, companyId), inArray(die.id, ids))),
    ),
    copyIds.length
      ? mapInChunks(copyIds, (ids) =>
          db
            .select({ id: dieInstance.id, sectionId: dieInstance.sectionId, bandId: dieInstance.bandId, minG: dieBand.weightMinG, maxG: dieBand.weightMaxG })
            .from(dieInstance)
            .leftJoin(dieBand, and(eq(dieBand.id, dieInstance.bandId), eq(dieBand.companyId, companyId)))
            .where(and(eq(dieInstance.companyId, companyId), inArray(dieInstance.id, ids))),
        )
      : Promise.resolve([]),
    drift ? Promise.resolve(drift) : plantDriftBands(db, companyId),
    activeBands(db, companyId, dieIds),
    copyIds.length
      ? mapInChunks(copyIds, (ids) =>
          db
            .select({
              id: dieWeightReading.dieInstanceId,
              milli: sql<number>`min(${dieWeightReading.kgPer12ftMilli})`,
              // SQLite reads a bare column beside min() from the row that holds the minimum.
              readAt: sql<number>`${dieWeightReading.readAt}`,
            })
            .from(dieWeightReading)
            .where(and(eq(dieWeightReading.companyId, companyId), inArray(dieWeightReading.dieInstanceId, ids)))
            .groupBy(dieWeightReading.dieInstanceId),
        )
      : Promise.resolve([]),
  ]);
  const sectionBand = new Map<string, Band | null>(
    sections.map((s) => [
      s.id,
      s.rangeDeclared && usableRange(s.weightMinG, s.weightMaxG)
        ? { bandId: null, source: "section" as const, minG: s.weightMinG, maxG: s.weightMaxG }
        : null,
    ]),
  );
  const tiers = new Map(sections.map((s) => [s.id, sectionTiers(s, sectionBands.get(s.id) ?? [])]));
  const copyById = new Map(copies.map((c) => [c.id, c]));
  const lightestById = new Map(lightest.map((r) => [r.id, r]));
  return subjects.map((s) => {
    const own = sectionBand.get(s.dieId) ?? null;
    const sectionTier = tiers.get(s.dieId) ?? [];
    const primary = own && ownRangeApplies(s.kgPer12ftMilli, { weightMinG: own.minG, weightMaxG: own.maxG }, sectionTier) ? own : null;
    let band = primary;
    const copy = s.dieInstanceId ? copyById.get(s.dieInstanceId) : undefined;
    if (copy && copy.sectionId === s.dieId) {
      band =
        copy.bandId && usableRange(copy.minG, copy.maxG)
          ? { bandId: copy.bandId, source: "copy", minG: copy.minG!, maxG: copy.maxG! }
          : primary;
    }
    const earlier = copy && copy.sectionId === s.dieId ? lightestById.get(copy.id) : undefined;
    return bandVerdict(s.kgPer12ftMilli, band, bands, sectionTier, earlier && (!s.at || Number(earlier.readAt) <= s.at.getTime()) ? earlier.milli : null);
  });
}

/** One bundle or pack line: `bundleBandTones` for a single subject. */
export async function bundleBandTone(db: OrrnDb, companyId: string, subject: BandSubject): Promise<BundleBand> {
  return (await bundleBandTones(db, companyId, [subject]))[0]!;
}
