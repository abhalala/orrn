/**
 * Order line entry maths on the server (FP-OP-02/03/04; specs §E2 "Arithmetic", C21, C23). The
 * client sends what the clerk typed (pieces OR kg, a copy or a tier, a basis choice); the server
 * picks the weight basis, snapshots it and computes the other side. Pure maths: `@orrn/domain`
 * (`orderGrams`, `orderPieces`, `suggestFirstCopy`, `readFloorSettings`).
 *
 * Basis (Q-OP-1): `copy_current` = the latest reading of the pinned copy, else of the copy the die
 * room would pick first (`suggestFirstCopy`); with no reading it falls back to `band_start`
 * (`die.weight_min_g`) and says so in `basis_note`. `band_start` on request.
 *
 * A die with no known weight range and no reading has NO basis: a guessed range, an import's stand-in
 * or 0 is never worked with. Such a line is ordered by kg (pieces are refused, asking for the kg) and
 * stores null for the basis and the pieces; every later quote, edit, plan and weight refresh reads the
 * basis again (`storedBasis`), so it fills in once a range is stated or the die is weighed.
 */
import {
  orderGrams,
  orderPieces,
  readFloorSettings,
  suggestFirstCopy,
  usableRange,
  type FloorSettings,
  type LengthUnit,
  type QtyBasis,
  type WeightBasis,
} from "@orrn/domain";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, isNull, notInArray, sql } from "drizzle-orm";

import { die } from "@orrn/db/schema/catalog";
import { dieBand, dieInstance } from "@orrn/db/schema/dies";
import { company } from "@orrn/db/schema/tenant";

import type { OrrnDb } from "./atomic";
import { companyTimezone } from "./dayWindow";
import { activeBands, sectionTiers, shownRange } from "./weightTiers";

export const NO_READING_NOTE = "No weight reading on the copy yet; band start used";

export type CompanyFloor = {
  settings: Record<string, unknown>;
  floor: FloorSettings;
  unit: LengthUnit;
  timezone: string;
};

export async function companyFloor(db: OrrnDb, companyId: string): Promise<CompanyFloor> {
  const [row] = await db.select({ settings: company.settings }).from(company).where(eq(company.id, companyId)).limit(1);
  const settings = (row?.settings ?? {}) as Record<string, unknown>;
  return {
    settings,
    floor: readFloorSettings(settings),
    unit: settings.lengthUnit === "inch" ? "inch" : "mm",
    timezone: companyTimezone(settings),
  };
}

export type SectionInfo = {
  id: string;
  sectionCode: string;
  /** The stated range, else tier 1's start to the last tier's end, else 0/0. */
  weightMinG: number;
  weightMaxG: number;
  /** False = nobody has stated a weight range for this die: there is no band start to work with. */
  rangeKnown: boolean;
  alloy: string | null;
  temper: string | null;
  ownerCustomerId: string | null;
};

export async function loadSection(db: OrrnDb, companyId: string, sectionId: string): Promise<SectionInfo> {
  const section = await findSection(db, companyId, sectionId);
  if (!section) throw new TRPCError({ code: "NOT_FOUND", message: "Section not found" });
  return section;
}

async function findSection(db: OrrnDb, companyId: string, sectionId: string): Promise<SectionInfo | null> {
  const [row] = await db
    .select({
      id: die.id,
      sectionCode: die.sectionCode,
      weightMinG: die.weightMinG,
      weightMaxG: die.weightMaxG,
      rangeDeclared: die.rangeDeclared,
      wallTenthMm: die.wallTenthMm,
      wallHundredthMm: die.wallHundredthMm,
      thicknessMm: die.thicknessMm,
      alloy: die.alloy,
      temper: die.temper,
      ownerCustomerId: die.ownerCustomerId,
    })
    .from(die)
    .where(and(eq(die.id, sectionId), eq(die.companyId, companyId), isNull(die.deletedAt)))
    .limit(1);
  if (!row) return null;
  const { rangeDeclared, wallTenthMm: _t, wallHundredthMm: _h, thicknessMm: _m, ...section } = row;
  if (rangeDeclared && usableRange(row.weightMinG, row.weightMaxG)) return { ...section, rangeKnown: true };
  const tiers = sectionTiers(row, (await activeBands(db, companyId, [row.id])).get(row.id) ?? []);
  return { ...section, ...shownRange({ ...row, rangeDeclared: false }, tiers), rangeKnown: tiers.length > 0 };
}

/**
 * The basis a line was locked with, or null when it had none. Lines saved before this rule hold 0 (no
 * range) or 1 (the start of an import's 1 to 500000 stand-in): neither is a weight, so both read as none.
 */
export function storedBasis(kgPer12ftMilli: number | null | undefined): number | null {
  return kgPer12ftMilli != null && kgPer12ftMilli > 1 ? kgPer12ftMilli : null;
}

/** A kg line of a die with no known weight: it is confirmed and planned by kg (`confirmBlockers`). */
export function piecesUnknown(line: { qtyBasis?: QtyBasis | null; kgPer12ftMilli?: number | null }): boolean {
  return line.qtyBasis === "kg" && storedBasis(line.kgPer12ftMilli) === null;
}

/**
 * The basis lines that were saved without one would get now, by line id; null while the die still has
 * none, or when its section was deleted since. Each section and its copies are read once.
 */
export async function currentBases(
  db: OrrnDb,
  companyId: string,
  lines: readonly { id: string; sectionId: string; dieInstanceId: string | null }[],
): Promise<Map<string, number | null>> {
  const sections = new Map<string, { section: SectionInfo; copies: CopyInfo[] } | null>();
  for (const sectionId of new Set(lines.map((l) => l.sectionId))) {
    const section = await findSection(db, companyId, sectionId);
    sections.set(sectionId, section ? { section, copies: await sectionCopies(db, companyId, section) } : null);
  }
  return new Map(
    lines.map((l) => {
      const s = sections.get(l.sectionId);
      return [l.id, s ? chooseBasis(s.section, s.copies, { pinnedCopyId: l.dieInstanceId }).basisMilli : null];
    }),
  );
}

export type CopyInfo = {
  id: string;
  code: string;
  seqNo: number;
  status: string;
  tierRank: number | null;
  latestMilli: number | null;
  readingId: string | null;
  bandMinG: number;
  bandMaxG: number;
};

/**
 * Copies of a section (retired left out) with their latest reading and effective band. Copies waiting for review
 * come too while the plant is "Setting up" (`settingUp`): a line may pin one, `chooseBasis` never suggests one.
 */
export async function sectionCopies(db: OrrnDb, companyId: string, section: SectionInfo, settingUp = false): Promise<CopyInfo[]> {
  const latest = (col: "id" | "kg_per_12ft_milli") =>
    sql`(select r.${sql.raw(col)} from die_weight_reading r where r.company_id = ${dieInstance.companyId} and r.die_instance_id = ${dieInstance.id} order by r.read_at desc, r.id desc limit 1)`;
  const rows = await db
    .select({
      id: dieInstance.id,
      code: dieInstance.code,
      seqNo: dieInstance.seqNo,
      status: dieInstance.status,
      tierRank: dieInstance.tierRank,
      latestMilli: sql<number | null>`${latest("kg_per_12ft_milli")}`,
      readingId: sql<string | null>`${latest("id")}`,
      bandMinG: dieBand.weightMinG,
      bandMaxG: dieBand.weightMaxG,
    })
    .from(dieInstance)
    .leftJoin(dieBand, and(eq(dieBand.id, dieInstance.bandId), eq(dieBand.companyId, dieInstance.companyId)))
    .where(
      and(
        eq(dieInstance.companyId, companyId),
        eq(dieInstance.sectionId, section.id),
        notInArray(dieInstance.status, settingUp ? ["retired", "returned_to_party"] : ["retired", "pending", "returned_to_party"]),
      ),
    )
    .orderBy(asc(dieInstance.seqNo));
  return rows.map((r) => ({
    ...r,
    latestMilli: r.latestMilli == null ? null : Number(r.latestMilli),
    bandMinG: r.bandMinG ?? section.weightMinG,
    bandMaxG: r.bandMaxG ?? section.weightMaxG,
  }));
}

export type BasisChoice = {
  weightBasis: WeightBasis | null;
  /** The locked kg/12ft × 1000 every line figure is computed with; null = the die's weight is not known yet. */
  basisMilli: number | null;
  bandStartMilli: number | null;
  copyMilli: number | null;
  readingId: string | null;
  basisNote: string | null;
  /** The copy whose reading was used or that would be picked first (a hint, never a pin). */
  copyId: string | null;
  copyCode: string | null;
};

/** Pick the weight basis for a line (Q-OP-1). `pinnedCopyId` must already belong to the section. */
export function chooseBasis(
  section: SectionInfo,
  copies: readonly CopyInfo[],
  input: { pinnedCopyId?: string | null; weightBasis?: WeightBasis | null; rangeOnly?: boolean },
): BasisChoice {
  const pinned = input.pinnedCopyId ? (copies.find((c) => c.id === input.pinnedCopyId) ?? null) : null;
  const reviewed = copies.filter((c) => c.status !== "pending");
  const copy = pinned ?? suggestFirstCopy(reviewed.filter((c) => c.latestMilli != null)) ?? suggestFirstCopy(reviewed);
  const bandStartMilli = section.rangeKnown ? section.weightMinG : null;
  const band = {
    weightBasis: bandStartMilli === null ? null : ("band_start" as const),
    basisMilli: bandStartMilli,
    bandStartMilli,
    copyMilli: copy?.latestMilli ?? null,
    readingId: copy?.readingId ?? null,
    copyId: copy?.id ?? null,
    copyCode: copy?.code ?? null,
  };
  // With no known range there is no band start to choose: the reading is used if there is one, except
  // for a party's own order, which must never show what a copy it may not see weighs (`rangeOnly`):
  // its kg, cut length and pieces together would give that away.
  if (bandStartMilli === null ? input.rangeOnly : input.weightBasis === "band_start") return { ...band, basisNote: null };
  if (copy && copy.latestMilli != null && copy.latestMilli > 0) {
    return {
      weightBasis: "copy_current",
      basisMilli: copy.latestMilli,
      bandStartMilli,
      copyMilli: copy.latestMilli,
      readingId: copy.readingId,
      basisNote: null,
      copyId: copy.id,
      copyCode: copy.code,
    };
  }
  return { ...band, basisNote: bandStartMilli === null ? null : NO_READING_NOTE };
}

/** `pcs` and `impliedG` are null on a kg line whose die has no known weight. */
export type LineQty = { qtyBasis: QtyBasis; pcs: number | null; kgG: number; impliedG: number | null };

/**
 * The other side of the line from the side the clerk committed (FP-OP-03): pieces → kg is
 * `orderGrams`; kg → pieces is `orderPieces`, and `impliedG` is what those pieces weigh.
 */
export function lineQty(
  input: { qtyBasis: QtyBasis; pcs?: number | null; kgG?: number | null; cutLengthMm: number },
  basisMilli: number | null,
  unit: LengthUnit,
  sectionCode: string,
): LineQty {
  if (input.qtyBasis === "pcs") {
    if (!(input.pcs && input.pcs > 0)) throw new TRPCError({ code: "BAD_REQUEST", message: "Enter the pieces" });
    if (basisMilli === null) throw new TRPCError({ code: "BAD_REQUEST", message: `No known weight for ${sectionCode}; enter the kg` });
    const kgG = orderGrams(input.pcs, input.cutLengthMm, basisMilli, unit);
    if (!(kgG > 0)) throw new TRPCError({ code: "BAD_REQUEST", message: "Weight must be more than 0" });
    return { qtyBasis: "pcs", pcs: input.pcs, kgG, impliedG: kgG };
  }
  if (!(input.kgG && input.kgG > 0)) throw new TRPCError({ code: "BAD_REQUEST", message: "Weight must be more than 0" });
  if (basisMilli === null) return { qtyBasis: "kg", pcs: null, kgG: input.kgG, impliedG: null };
  const pcs = orderPieces(input.kgG, input.cutLengthMm, basisMilli, unit);
  return { qtyBasis: "kg", pcs, kgG: input.kgG, impliedG: orderGrams(pcs, input.cutLengthMm, basisMilli, unit) };
}

/** Commercial alloy / temper: the line's own, else the die's, else the plant default (FP-DR-14). */
export function alloyTemper(
  input: { alloy?: string | null; temper?: string | null },
  section: Pick<SectionInfo, "alloy" | "temper">,
  floor: Pick<FloorSettings, "defaultAlloy" | "defaultTemper">,
): { alloy: string; temper: string } {
  const pick = (...v: (string | null | undefined)[]) => v.map((x) => x?.trim()).find((x) => x) ?? "";
  return {
    alloy: pick(input.alloy, section.alloy, floor.defaultAlloy),
    temper: pick(input.temper, section.temper, floor.defaultTemper),
  };
}

/** What an order screen (or the portal) sends for one line; every field past the PL-8 set is optional. */
export type LineEntry = {
  sectionId: string;
  cutLengthMm: number;
  kgPer12ftMilli?: number | null;
  pcs?: number | null;
  kgG?: number | null;
  dieInstanceId?: string | null;
  tierRank?: number | null;
  qtyBasis?: QtyBasis;
  weightBasis?: WeightBasis;
  alloy?: string | null;
  temper?: string | null;
  ratePaise?: number | null;
};

/** The stored values of a line, computed on the server. `undefined` = leave the column as it is. */
export type ResolvedLine = {
  kgG: number;
  pcs: number | null;
  kgPer12ftMilli: number | null;
  alloy: string;
  temper: string;
  dieInstanceId?: string | null;
  tierRank?: number | null;
  qtyBasis?: QtyBasis | null;
  impliedG?: number | null;
  weightBasis?: WeightBasis | null;
  bandStartMilli?: number | null;
  copyMilli?: number | null;
  readingId?: string | null;
  basisNote?: string | null;
  ratePaise?: number | null;
};

/**
 * Resolve every line of a save. With `qtyBasis` the line takes the W1 path (server basis and the
 * other side computed); without it the PL-8 figures are stored as typed. A pinned copy must be a
 * live copy of the line's section. A rate needs `priceOnSalesOrder` and `order.price` (C23).
 */
export async function resolveLines(
  db: OrrnDb,
  companyId: string,
  lines: readonly LineEntry[],
  opts: {
    canPrice: boolean;
    floor?: CompanyFloor;
    /** The order is a party's own (`source` portal): also when the office edits it later. */
    rangeOnly?: boolean;
  },
): Promise<ResolvedLine[]> {
  const floor = opts.floor ?? (await companyFloor(db, companyId));
  const sections = new Map<string, SectionInfo>();
  const copies = new Map<string, CopyInfo[]>();
  const out: ResolvedLine[] = [];
  for (const [i, l] of lines.entries()) {
    const n = i + 1;
    let section = sections.get(l.sectionId);
    if (!section) {
      section = await loadSection(db, companyId, l.sectionId);
      sections.set(l.sectionId, section);
    }
    const needCopies = Boolean(l.dieInstanceId) || Boolean(l.qtyBasis);
    let list = copies.get(l.sectionId);
    if (needCopies && !list) {
      list = await sectionCopies(db, companyId, section, floor.floor.settingUp);
      copies.set(l.sectionId, list);
    }
    if (l.dieInstanceId && !list!.some((c) => c.id === l.dieInstanceId)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `Line ${n}: that copy is not a live copy of ${section.sectionCode}` });
    }
    if (l.ratePaise != null) {
      if (!floor.floor.priceOnSalesOrder) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Rates on sales orders are turned off for this plant" });
      }
      if (!opts.canPrice) throw new TRPCError({ code: "FORBIDDEN", message: "You don't have permission to set rates" });
    }
    const { alloy, temper } = alloyTemper(l, section, floor.floor);
    const common = {
      alloy,
      temper,
      ...(l.dieInstanceId !== undefined ? { dieInstanceId: l.dieInstanceId } : {}),
      ...(l.tierRank !== undefined ? { tierRank: l.tierRank } : {}),
      ...(l.ratePaise !== undefined ? { ratePaise: l.ratePaise } : {}),
    };
    if (!l.qtyBasis) {
      if (!(l.kgG && l.kgG > 0)) throw new TRPCError({ code: "BAD_REQUEST", message: "Weight must be more than 0" });
      out.push({ ...common, kgG: l.kgG, pcs: l.pcs ?? null, kgPer12ftMilli: l.kgPer12ftMilli ?? null });
      continue;
    }
    const basis = chooseBasis(section, list!, { pinnedCopyId: l.dieInstanceId, weightBasis: l.weightBasis, rangeOnly: opts.rangeOnly });
    const qty = lineQty({ qtyBasis: l.qtyBasis, pcs: l.pcs, kgG: l.kgG, cutLengthMm: l.cutLengthMm }, basis.basisMilli, floor.unit, section.sectionCode);
    out.push({
      ...common,
      kgG: qty.kgG,
      pcs: qty.pcs,
      kgPer12ftMilli: basis.basisMilli,
      qtyBasis: qty.qtyBasis,
      impliedG: qty.impliedG,
      weightBasis: basis.weightBasis,
      bandStartMilli: basis.bandStartMilli,
      copyMilli: basis.copyMilli,
      readingId: basis.readingId,
      basisNote: basis.basisNote,
    });
  }
  return out;
}

/** The stored columns of a line an edit starts from (`sales_order_line` row). */
export type StoredLine = {
  dieId: string;
  cutLengthMm: number;
  kgG: number;
  pcs: number | null;
  kgPer12ftMilli: number | null;
  dieInstanceId: string | null;
  tierRank: number | null;
  qtyBasis: QtyBasis | null;
  impliedG: number | null;
  weightBasis: WeightBasis | null;
  bandStartMilli: number | null;
  copyMilli: number | null;
  readingId: string | null;
  basisNote: string | null;
};

export type LineEdit = {
  resolved: ResolvedLine;
  /** The line takes the W1 path (server basis); PL-8 lines store what was typed. */
  w1: boolean;
  /** The weight basis was read again (section, pin or basis choice changed): `order.weight.refresh`. */
  rebased: boolean;
  /** kg, pcs, cut length or section differ from the stored line. */
  figuresChanged: boolean;
  /** The pinned copy after the edit, and whether it differs from the stored one. */
  pin: string | null;
  pinChanged: boolean;
};

/**
 * Resolve the edit of stored lines (FP-OP-04, review round 1 I-4). A W1 line keeps the basis it
 * was locked with (`kg_per_12ft_milli` and its snapshot) unless its section, pinned copy or basis
 * choice changes; the side the clerk did not commit is recomputed from that basis, so a typed
 * figure for the other side is ignored (a pieces line ignores kg, a kg line ignores pieces). A
 * re-base reads the basis again exactly as `orders.repriceWeight` does. PL-8 lines (no
 * `qtyBasis` stored or sent) keep the PL-8 rule: figures as typed.
 */
export async function resolveLineEdits(
  db: OrrnDb,
  companyId: string,
  edits: readonly { input: LineEntry; stored: StoredLine }[],
  opts: { canPrice: boolean; floor?: CompanyFloor; rangeOnly?: boolean },
): Promise<LineEdit[]> {
  const floor = opts.floor ?? (await companyFloor(db, companyId));
  const out: LineEdit[] = [];
  for (const { input, stored } of edits) {
    const sectionChanged = input.sectionId !== stored.dieId;
    const lengthChanged = input.cutLengthMm !== stored.cutLengthMm;
    const w1 = input.qtyBasis != null || stored.qtyBasis != null;
    if (!w1) {
      const [r] = await resolveLines(db, companyId, [input], { canPrice: opts.canPrice, floor });
      const pin = r!.dieInstanceId !== undefined ? r!.dieInstanceId : sectionChanged ? null : stored.dieInstanceId;
      out.push({
        resolved: r!,
        w1: false,
        rebased: false,
        figuresChanged: r!.kgG !== stored.kgG || r!.pcs !== stored.pcs || sectionChanged || lengthChanged,
        pin,
        pinChanged: (pin ?? null) !== (stored.dieInstanceId ?? null),
      });
      continue;
    }
    const qtyBasis: QtyBasis = input.qtyBasis ?? stored.qtyBasis!;
    const pin = input.dieInstanceId !== undefined ? input.dieInstanceId : sectionChanged ? null : stored.dieInstanceId;
    const pinChanged = (pin ?? null) !== (stored.dieInstanceId ?? null);
    const basisAsked = input.weightBasis !== undefined && input.weightBasis !== stored.weightBasis;
    const noBasis = storedBasis(stored.kgPer12ftMilli) === null;
    // A pieces line from before this rule (a basis of 0 or 1) that nobody touched: it stays as it is
    // until the die has a known weight, so the rest of its order can still be edited.
    const kept =
      noBasis &&
      qtyBasis === "pcs" &&
      stored.qtyBasis === "pcs" &&
      stored.pcs != null &&
      (input.pcs ?? stored.pcs) === stored.pcs &&
      !sectionChanged &&
      !lengthChanged &&
      !pinChanged &&
      (opts.rangeOnly ? !(await loadSection(db, companyId, stored.dieId)).rangeKnown : (await currentBases(db, companyId, [{ id: "", sectionId: stored.dieId, dieInstanceId: pin ?? null }])).get("") == null);
    const rebased = !kept && (sectionChanged || pinChanged || basisAsked || stored.qtyBasis == null || noBasis);
    const entry: LineEntry = {
      ...input,
      qtyBasis,
      dieInstanceId: pin,
      // The committed side only: the other side is always the server's.
      pcs: qtyBasis === "pcs" ? (input.pcs ?? stored.pcs) : undefined,
      kgG: qtyBasis === "kg" ? (input.kgG ?? stored.kgG) : undefined,
    };
    let resolved: ResolvedLine;
    if (rebased) {
      // A band start the clerk chose stays chosen; one that was only the no-reading fallback does not.
      const keptChoice = stored.weightBasis === "band_start" && !stored.basisNote && !sectionChanged ? "band_start" : undefined;
      [resolved] = (await resolveLines(db, companyId, [{ ...entry, weightBasis: input.weightBasis ?? keptChoice }], {
        canPrice: opts.canPrice,
        floor,
        rangeOnly: opts.rangeOnly,
      })) as [ResolvedLine];
    } else {
      // Same validation as a save (rate rules, alloy / temper defaults)
      // (the pin is unchanged here, so a copy retired since is not asked about again) …
      const [base] = (await resolveLines(db, companyId, [{ ...entry, qtyBasis: undefined, dieInstanceId: undefined, kgG: stored.kgG }], {
        canPrice: opts.canPrice,
        floor,
      })) as [ResolvedLine];
      // … and the figures from the basis the line was locked with.
      const basisMilli = stored.kgPer12ftMilli!;
      const qty = kept
        ? { qtyBasis, pcs: stored.pcs, kgG: stored.kgG, impliedG: stored.impliedG }
        : lineQty({ qtyBasis, pcs: entry.pcs, kgG: entry.kgG, cutLengthMm: input.cutLengthMm }, basisMilli, floor.unit, "");
      resolved = {
        ...base,
        dieInstanceId: pin,
        kgG: qty.kgG,
        pcs: qty.pcs,
        kgPer12ftMilli: basisMilli,
        qtyBasis: qty.qtyBasis,
        impliedG: qty.impliedG,
        weightBasis: stored.weightBasis,
        bandStartMilli: stored.bandStartMilli,
        copyMilli: stored.copyMilli,
        readingId: stored.readingId,
        basisNote: stored.basisNote,
      };
    }
    // The pieces of a kg line that had no basis (or only a stand-in's 0 or 1) were never ordered by
    // anybody: filling them in or taking them away is not a change of what was ordered.
    const filledIn = noBasis && qtyBasis === "kg" && (!stored.pcs || stored.qtyBasis === "kg");
    out.push({
      resolved,
      w1: true,
      rebased,
      figuresChanged: resolved.kgG !== stored.kgG || (resolved.pcs !== stored.pcs && !filledIn) || sectionChanged || lengthChanged,
      pin: pin ?? null,
      pinChanged,
    });
  }
  return out;
}
