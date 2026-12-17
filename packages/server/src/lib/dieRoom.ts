/**
 * Die room helpers shared by the die, band, copy, issue, file and maker procedures (FP-DR).
 * Every derived figure (percent, tone, band position, kg/m) is computed here from stored grams
 * with `@orrn/domain` and never stored.
 */
import {
  bandPosition,
  driftPercentTenths,
  driftTone,
  kgPerMetre,
  lighterTierBefore,
  readFloorSettings,
  usableRange,
  wallHundredthsOf,
  wallTenthsOf,
  type BandPosition,
  type DriftBands,
  type DriftTone,
  type WasTier,
  type WeightTier,
} from "@orrn/domain";
import { die } from "@orrn/db/schema/catalog";
import { customer } from "@orrn/db/schema/customers";
import { dieBand } from "@orrn/db/schema/dies";
import { dieIssue } from "@orrn/db/schema/press";
import { company } from "@orrn/db/schema/tenant";
import { TRPCError } from "@trpc/server";
import { and, eq, getTableColumns, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { mapInChunks, type OrrnDb, type SqliteBatchItem } from "./atomic";
import { auditInsert } from "./audit";
import { fitPosition, ownRangeApplies, sectionWallHundredth, weightFit, type SectionRange } from "./weightTiers";
import type { Context } from "../context";

/**
 * The flag a screen sends to be told about dies handed back to their party (`returned_to_party`). Phones in
 * use were made before that status and stop on one they do not know, so a read leaves those dies out, or
 * words one that was opened as retired, unless this is sent. A new copy status needs the same.
 */
export const includeReturnedInput = z.boolean().optional();

export type DieRoomCtx = {
  db: OrrnDb;
  companyId: string;
  session: NonNullable<Context["session"]>;
  impersonation?: Context["impersonation"];
};

export function auditCtx(ctx: DieRoomCtx) {
  return { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation };
}

export function audit(ctx: DieRoomCtx, input: Parameters<typeof auditInsert>[1]) {
  return auditInsert(auditCtx(ctx), input);
}

/** Drift colours from `company.settings` (`driftGreenMaxBp` / `driftAmberMaxBp`, defaults 800 / 1000). */
export async function loadDriftBands(db: OrrnDb, companyId: string): Promise<DriftBands> {
  const [row] = await db.select({ settings: company.settings }).from(company).where(eq(company.id, companyId)).limit(1);
  return readFloorSettings((row?.settings ?? {}) as Record<string, unknown>).drift;
}

/** The whole floor settings object (alloy / temper defaults, drift). */
export async function loadFloorSettings(db: OrrnDb, companyId: string) {
  const [row] = await db.select({ settings: company.settings }).from(company).where(eq(company.id, companyId)).limit(1);
  return readFloorSettings((row?.settings ?? {}) as Record<string, unknown>);
}

/** Section wall for the band key: `wall_tenth_mm`, else `thickness_mm x 10` (DR Q8), else 0. */
export function sectionWallTenth(section: { wallTenthMm: number | null; thicknessMm: number | null }): number {
  if (section.wallTenthMm != null) return section.wallTenthMm;
  if (section.thicknessMm != null) return Math.round(section.thicknessMm * 10);
  return 0;
}

/**
 * The two wall columns for a write. `wallHundredthMm` (0.65 mm = 65) wins; a caller that only knows
 * `wallTenthMm` (an older phone) still works. Both columns are always written together.
 */
export function wallColumns(input: { wallTenthMm?: number | null; wallHundredthMm?: number | null }): { wallTenthMm: number | null; wallHundredthMm: number | null } {
  if (input.wallHundredthMm != null) return { wallTenthMm: wallTenthsOf(input.wallHundredthMm), wallHundredthMm: input.wallHundredthMm };
  if (input.wallTenthMm != null) return { wallTenthMm: input.wallTenthMm, wallHundredthMm: input.wallTenthMm * 10 };
  return { wallTenthMm: null, wallHundredthMm: null };
}

export type EffectiveBand = {
  /** Null = the section's primary band (`die.weight_min_g/max_g`). */
  id: string | null;
  wallTenthMm: number;
  /** The exact wall (0.65 mm = 65); 0 = not known. */
  wallHundredthMm: number;
  /** 0/0 = no range known: the section's own figures are a guess, or nobody picked the copy's range. */
  weightMinG: number;
  weightMaxG: number;
  label: string | null;
  /** The section's only tier, taken because nobody picked a range for the copy: shown, but no drift is measured from it. */
  assumed?: true;
};

/** The section's own range; 0/0 while it is only a guess (`range_declared = 0`). */
export function primaryBand(section: SectionRange): EffectiveBand {
  return {
    id: null,
    wallTenthMm: sectionWallTenth(section),
    wallHundredthMm: sectionWallHundredth(section),
    weightMinG: section.rangeDeclared ? section.weightMinG : 0,
    weightMaxG: section.rangeDeclared ? section.weightMaxG : 0,
    label: null,
  };
}

/**
 * A copy's band: its active `die_band`, else the primary band. Where the section's own range is only
 * a guess, the section's tier when it has exactly one, else no known range.
 */
export function effectiveBand(
  section: SectionRange,
  band:
    | { id: string; wallTenthMm: number; wallHundredthMm: number | null; weightMinG: number; weightMaxG: number; label: string | null; active: boolean }
    | null
    | undefined,
  tiers: readonly WeightTier[],
): EffectiveBand {
  if (band && band.active) {
    return {
      id: band.id,
      wallTenthMm: band.wallTenthMm,
      wallHundredthMm: wallHundredthsOf(band),
      weightMinG: band.weightMinG,
      weightMaxG: band.weightMaxG,
      label: band.label,
    };
  }
  const only = !section.rangeDeclared && tiers.length === 1 ? tiers[0]! : null;
  return only ? { id: only.id, wallTenthMm: wallTenthsOf(only.wallHundredthMm), wallHundredthMm: only.wallHundredthMm, weightMinG: only.weightMinG, weightMaxG: only.weightMaxG, label: only.label, assumed: true } : primaryBand(section);
}

/** "5.900-6.200" (kg per 12 ft, 3 dp) when a band has no label. Empty when no range is known. */
export function bandText(band: Pick<EffectiveBand, "weightMinG" | "weightMaxG" | "label">): string {
  if (band.label) return band.label;
  if (!usableRange(band.weightMinG, band.weightMaxG)) return "";
  return `${(band.weightMinG / 1000).toFixed(3)}-${(band.weightMaxG / 1000).toFixed(3)}`;
}

export type CopyFigures = {
  /** Latest reading, grams per 12 ft (= kg/12 ft thousandths). */
  currentMilli: number | null;
  /** Percent drift against the band start, in tenths (+1.1 % = 11). Null without a reading. */
  pctTenth: number | null;
  tone: DriftTone;
  position: BandPosition | null;
  /** kg per metre, 3 dp. Null without a reading. */
  kgPerMetre: number | null;
  /** The lighter tier the die was in before, when no range was picked for it and no drift is shown. Said in words, never a warning. */
  wasTier: WasTier | null;
};

/**
 * Server-computed reading figures for one copy (FP-DR-04/05/06). Drift is measured from the range
 * picked for the copy, or from the section's own range while that one applies (`ownRangeApplies`);
 * otherwise the copy has a tier and a position but no drift, the same rule as its bundles (lib/bundleBand).
 */
export function copyFigures(
  latestMilli: number | null | undefined,
  band: Pick<EffectiveBand, "id" | "weightMinG" | "weightMaxG" | "assumed">,
  bands: DriftBands,
  tiers: readonly WeightTier[],
  /** The lightest reading before the latest one (`lightestEarlierSql`). */
  earlierMilli?: number | null,
): CopyFigures {
  const latest = latestMilli ?? null;
  if (band.assumed || (band.id === null && !ownRangeApplies(latest, band, tiers))) {
    return {
      currentMilli: latest,
      pctTenth: null,
      tone: "none",
      position: fitPosition(weightFit(latest, tiers)),
      kgPerMetre: latest == null ? null : kgPerMetre(latest),
      wasTier: lighterTierBefore(weightFit(latest, tiers), tiers, earlierMilli),
    };
  }
  return {
    currentMilli: latest,
    pctTenth: latest == null ? null : driftPercentTenths(latest, band.weightMinG),
    tone: driftTone({ latestMilli: latest, bandStartMilli: band.weightMinG, bands }),
    position: usableRange(band.weightMinG, band.weightMaxG) ? bandPosition(latest, band.weightMinG, band.weightMaxG) : null,
    kgPerMetre: latest == null ? null : kgPerMetre(latest),
    // The drift against this range is the sign here.
    wasTier: null,
  };
}

const TONE_RANK: Record<DriftTone, number> = { none: 0, under: 1, green: 2, amber: 3, red: 4 };

/** The worst tone of a list (red > amber > green > under > none). */
export function worstTone(tones: DriftTone[]): DriftTone {
  let worst: DriftTone = "none";
  for (const t of tones) if (TONE_RANK[t] > TONE_RANK[worst]) worst = t;
  return worst;
}

/**
 * SQL: a copy's latest reading (grams per 12 ft), for a select column over `die_instance`. The
 * outer columns are table-qualified on purpose: drizzle renders a bare column name in a
 * single-table select, which inside this subquery would bind to the reading row instead.
 */
export function latestReadingSql() {
  const I = (c: string) => sql`${sql.identifier("die_instance")}.${sql.identifier(c)}`;
  return sql<number | null>`(
    select r.kg_per_12ft_milli from die_weight_reading r
    where r.die_instance_id = ${I("id")} and r.company_id = ${I("company_id")}
    order by r.read_at desc limit 1
  )`;
}

/** SQL beside `latestReadingSql`: the lightest reading before the latest one, null with fewer than two. */
export function lightestEarlierSql() {
  const I = (c: string) => sql`${sql.identifier("die_instance")}.${sql.identifier(c)}`;
  const of = sql`r.die_instance_id = ${I("id")} and r.company_id = ${I("company_id")}`;
  return sql<number | null>`(
    select min(r.kg_per_12ft_milli) from die_weight_reading r
    where ${of} and r.read_at < (select max(r.read_at) from die_weight_reading r where ${of})
  )`;
}

/** A live (not soft-deleted) customer of this company, or BAD_REQUEST. Returns its name. */
export async function requireLiveCustomer(db: OrrnDb, companyId: string, customerId: string): Promise<string> {
  const [row] = await db
    .select({ name: customer.name })
    .from(customer)
    .where(and(eq(customer.id, customerId), eq(customer.companyId, companyId), isNull(customer.deletedAt)))
    .limit(1);
  if (!row) throw new TRPCError({ code: "BAD_REQUEST", message: "Pick a customer of this plant" });
  return row.name;
}

/** Names of customers by id (soft-deleted included: a deleted customer still owns its dies). */
export async function customerNames(db: OrrnDb, companyId: string, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (unique.length === 0) return new Map();
  const rows = await mapInChunks(unique, (slice) =>
    db
      .select({ id: customer.id, name: customer.name })
      .from(customer)
      .where(and(eq(customer.companyId, companyId), inArray(customer.id, slice))),
  );
  return new Map(rows.map((r) => [r.id, r.name]));
}

/**
 * Keyset paging for newest-first die room lists (`issues.list`, `maker.jobs.list`): the cursor is
 * the last row's `(time, id)`; the next page is strictly older, ties broken by id. Opaque to clients.
 */
export const listCursorInput = z.string().min(1).max(200).optional();

export function encodeListCursor(at: Date | number, id: string): string {
  return `${typeof at === "number" ? at : at.getTime()}~${id}`;
}

export function decodeListCursor(cursor: string | undefined): { at: number; id: string } | null {
  if (!cursor) return null;
  const m = /^(\d{1,15})~([^~]{1,128})$/.exec(cursor);
  if (!m) throw new TRPCError({ code: "BAD_REQUEST", message: "This list page is out of date; reload the list" });
  return { at: Number(m[1]), id: m[2]! };
}

/** The section row (live, this company) or NOT_FOUND. */
export async function loadSection(db: OrrnDb, companyId: string, sectionId: string, opts: { includeDeleted?: boolean } = {}) {
  const [row] = await db
    .select()
    .from(die)
    .where(and(eq(die.id, sectionId), eq(die.companyId, companyId), opts.includeDeleted ? undefined : isNull(die.deletedAt)))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Section not found" });
  return row;
}

/** An active band of this section, or BAD_REQUEST with `message`. */
export async function requireActiveBand(db: OrrnDb, companyId: string, sectionId: string, bandId: string, message: string) {
  const [row] = await db
    .select()
    .from(dieBand)
    .where(and(eq(dieBand.id, bandId), eq(dieBand.companyId, companyId), eq(dieBand.sectionId, sectionId), eq(dieBand.active, true)))
    .limit(1);
  if (!row) throw new TRPCError({ code: "BAD_REQUEST", message });
  return row;
}

/**
 * A statement that fails the WHOLE batch unless `landed` holds at that point (it inserts a
 * `die_issue` row with a NULL id: NOT NULL violation). D1 rolls the batch back, so the die room's
 * multi-row writes (issue + copy + run; nitriding log + copy + store draws) land together or not
 * at all. Catch with `isDieRoomAbort`.
 */
export function dieRoomAbortUnless(db: OrrnDb, landed: SQL): SqliteBatchItem {
  const nulls = Object.fromEntries(
    Object.entries(getTableColumns(dieIssue)).map(([key, column]) => [key, sql`null`.as(column.name)]),
  );
  const from = db.select({ one: sql`1` }).from(company).limit(1).as("die_room_abort_src");
  return db.insert(dieIssue).select(db.select(nulls).from(from).where(sql`not (${landed})`) as never);
}

export function isDieRoomAbort(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur && depth < 6; depth += 1) {
    if ((cur instanceof Error ? cur.message : String(cur)).includes("NOT NULL constraint failed: die_issue.id")) return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

/** Error text through the `cause` chain (unique-index names live in the driver's message). */
export function errorText(e: unknown): string {
  let text = "";
  for (let cur: unknown = e, depth = 0; cur && depth < 6; depth += 1) {
    text += ` ${cur instanceof Error ? cur.message : String(cur)}`;
    cur = (cur as { cause?: unknown }).cause;
  }
  return text;
}
