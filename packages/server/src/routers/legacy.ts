import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, like, sql } from "drizzle-orm";
import { z } from "zod";

import { dieCopyCode, normalizeSerial, parseBundleNo } from "@orrn/domain";
import { die } from "@orrn/db/schema/catalog";
import { dieInstance } from "@orrn/db/schema/dies";
import { bundle, bundleGroup, bundleStatusEvent } from "@orrn/db/schema/inventory";
import { legacyBundleMap } from "@orrn/db/schema/legacy";
import { docSeries } from "@orrn/db/schema/series";
import { location } from "@orrn/db/schema/stock";

import type { Context } from "../context";
import { actionProcedure, companyProcedure, router } from "../index";
import { atomicBatch, mapInChunks, pushChunkedInserts, type SqliteBatchItem } from "../lib/atomic";
import { auditInsert } from "../lib/audit";
import { kgPer12ftMilli } from "../lib/bundleWeight";
import { now as clockNow } from "../lib/clock";
import { docPeriod } from "../lib/docNumber";
import { clientRequestIdSchema, replayProbe, replayState, REQUEST_ID_CONFLICT, requestRowIds } from "../lib/importReplay";
import { sourceMeta } from "../lib/ingest/merge/provenance";
import { packRows } from "../lib/ledger";
import { dieCodeClashes, nextDieNo } from "../lib/dieNaming";
import {
  checkSoldBefore,
  importSales,
  importSalesInput,
  listCatchUpVoids,
  markSoldBefore,
  markSoldBeforeInput,
  SOLD_BEFORE_MAX,
  soldBeforeCheckInput,
} from "../lib/oldSales";
import { nextCompanySeq } from "../lib/sequence";

const MAX_IMPORT_ROWS = 2000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const LEGACY_GROUP_PREFIX = "LEGACY";
const LEGACY_COPY_NOTES = "FCMS legacy seed";

const legacyDieCopyRow = z.object({
  dieSeries: z.string().trim().min(1).max(500),
  dieSectionCode: z.string().trim().min(1).max(500),
  reviewReason: z.enum(["brochure", "declared", "inferred", "provisional"]),
});
const dieCopyImportInput = z.object({
  rows: z.array(legacyDieCopyRow).min(1).max(MAX_IMPORT_ROWS),
  clientRequestId: clientRequestIdSchema,
});
type DieCopyInput = z.infer<typeof dieCopyImportInput>;

const legacyImportRow = z.object({
  legacyId: z.string().trim().min(1).max(100).transform((value) => value.toLowerCase()),
  serial: z.string().trim().min(1).max(100).transform(normalizeSerial),
  dieSeries: z.string().trim().min(1).max(500),
  dieSectionCode: z.string().trim().min(1).max(500),
  quantity: z.number().int().positive(),
  weightG: z.number().int().positive(),
  lengthMm: z.number().int().positive(),
  poNumber: z.string().max(500).nullable().optional(),
  /** Epoch milliseconds from FCMS created_at / modified_at. Numbers avoid wire-format date ambiguity. */
  createdAt: z.number().int().nonnegative().max(MAX_DATE_MS),
  updatedAt: z.number().int().nonnegative().max(MAX_DATE_MS),
  /** FCMS 1–6 mapped by the package to Y1–Y6; null means the old unknown location 0. */
  locationCode: z.string().trim().min(1).max(100).nullable().optional(),
});

const importInput = z.object({
  rows: z.array(legacyImportRow).min(1).max(MAX_IMPORT_ROWS),
  clientRequestId: clientRequestIdSchema,
});

type Row = z.infer<typeof legacyImportRow>;
type Input = z.infer<typeof importInput>;
type Mode = "live" | "history";
type ImportContext = Pick<Context, "db" | "companyId" | "session" | "impersonation" | "ingestSource"> & {
  companyId: string;
};

const dieKey = (series: string, sectionCode: string) => `${series}\u0000${sectionCode}`;

function requireNoDuplicate(values: readonly string[], label: string) {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new TRPCError({ code: "BAD_REQUEST", message: `${label} ${value} is on two rows` });
    seen.add(value);
  }
}

/** Keep future plant numbers beyond every imported full or old month-only number. */
function importedSeriesFloor(row: Row): { period: string; value: number } | null {
  const parsed = parseBundleNo(row.serial);
  if (!parsed) return null;
  const period = parsed.year === undefined
    ? docPeriod("bundle", new Date(row.createdAt))
    : `${parsed.year}-${String(parsed.month).padStart(2, "0")}`;
  return { period, value: parsed.seq };
}

async function resolveLegacyDieIds(ctx: ImportContext, rows: readonly { dieSeries: string; dieSectionCode: string }[]) {
  const uniqueDies = new Map<string, { series: string; sectionCode: string }>();
  for (const row of rows) {
    uniqueDies.set(dieKey(row.dieSeries, row.dieSectionCode), { series: row.dieSeries, sectionCode: row.dieSectionCode });
  }
  const sectionCodes = [...new Set([...uniqueDies.values()].map((row) => row.sectionCode))];
  const dieRows = await mapInChunks(sectionCodes, (part) =>
    ctx.db
      .select({ id: die.id, series: die.series, sectionCode: die.sectionCode })
      .from(die)
      .where(and(eq(die.companyId, ctx.companyId), isNull(die.deletedAt), inArray(die.sectionCode, part))),
  );
  const dieByKey = new Map(dieRows.map((row) => [dieKey(row.series, row.sectionCode), row.id]));
  const missingDies = [...uniqueDies.values()].filter((row) => !dieByKey.has(dieKey(row.series, row.sectionCode)));
  if (missingDies.length > 0) {
    const names = missingDies.slice(0, 5).map((row) => `${row.series} / ${row.sectionCode}`).join(", ");
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Import the FCMS sections first; missing or deleted: ${names}${missingDies.length > 5 ? ` (+${missingDies.length - 5} more)` : ""}`,
    });
  }
  return dieByKey;
}

/**
 * The number each row's die takes (`lib/dieNaming.ts`): its section's next one, up past every number that a
 * section, another die or an earlier row of the sheet has (two series can share a section number).
 */
async function freeDieNumbers(ctx: ImportContext, rows: readonly { sectionCode: string; no: number }[]): Promise<number[]> {
  const key = (r: { sectionCode: string; no: number }) => dieCopyCode(r.sectionCode, r.no).trim().toUpperCase();
  const out = rows.map((r) => ({ ...r }));
  const mine = new Map<string, number>();
  let open = out.map((_, i) => i);
  while (open.length > 0) {
    const taken = await dieCodeClashes(ctx.db, ctx.companyId, open.map((i) => key(out[i]!)));
    open = open.filter((i) => {
      const k = key(out[i]!);
      if (!taken.has(k) && !mine.has(k)) {
        mine.set(k, i);
        return false;
      }
      out[i]!.no += 1;
      return true;
    });
  }
  return out.map((r) => r.no);
}

async function importDieCopies(ctx: ImportContext, input: DieCopyInput) {
  const ids = await requestRowIds(ctx.companyId, "die_instance.create", input.clientRequestId, input.rows.length);
  const landed = async () =>
    replayState(
      ids,
      (
        await ctx.db
          .select({ id: dieInstance.id })
          .from(dieInstance)
          .where(and(eq(dieInstance.companyId, ctx.companyId), inArray(dieInstance.id, replayProbe(ids))))
      ).map((row) => row.id),
    );
  const replayed = { success: true, replayed: true, copyCount: input.rows.length, ids };
  const replay = await landed();
  if (replay === "replayed") return replayed;
  if (replay === "conflict") throw new TRPCError(REQUEST_ID_CONFLICT);
  requireNoDuplicate(input.rows.map((row) => dieKey(row.dieSeries, row.dieSectionCode)), "Section");
  const dieByKey = await resolveLegacyDieIds(ctx, input.rows);
  const sectionIds = [...new Set(dieByKey.values())];
  const maxRows = await mapInChunks(sectionIds, (part) =>
    ctx.db
      .select({ sectionId: dieInstance.sectionId, maxSeq: sql<number>`coalesce(max(${dieInstance.seqNo}), 0)` })
      .from(dieInstance)
      .where(and(eq(dieInstance.companyId, ctx.companyId), inArray(dieInstance.sectionId, part)))
      .groupBy(dieInstance.sectionId),
  );
  const maxBySection = new Map(maxRows.map((row) => [row.sectionId, Number(row.maxSeq)]));
  const sectionOf = (row: (typeof input.rows)[number]) => dieByKey.get(dieKey(row.dieSeries, row.dieSectionCode))!;
  const numbers = await freeDieNumbers(ctx, input.rows.map((row) => ({ sectionCode: row.dieSectionCode, no: nextDieNo(maxBySection.get(sectionOf(row))) })));
  const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
  const userId = ctx.session!.user.id;
  const now = clockNow();
  const statements: SqliteBatchItem[] = [];
  pushChunkedInserts(
    statements,
    (rows) => ctx.db.insert(dieInstance).values(rows),
    input.rows.map((row, index) => {
      const sectionId = sectionOf(row);
      const seqNo = numbers[index]!;
      return {
        id: ids[index]!,
        companyId: ctx.companyId,
        serverSeq: seq,
        sectionId,
        seqNo,
        code: dieCopyCode(row.dieSectionCode, seqNo),
        status: "pending" as const,
        tierRank: null,
        trialKgPer12ftMilli: null,
        cavityCount: null,
        ownerUnknown: false,
        notes: `${LEGACY_COPY_NOTES}; ${row.reviewReason} section band. Review actual copy weight, tier, cavities, supplier and rack before production.`,
        createdBy: userId,
        createdAt: now,
        updatedAt: now,
      };
    }),
  );
  statements.push(
    auditInsert(ctx, {
      action: "legacy.importDieCopies",
      subjectType: "legacy_import",
      subjectId: input.clientRequestId,
      meta: { copyCount: input.rows.length, status: "pending", ...sourceMeta(ctx) },
    }),
  );
  try {
    await atomicBatch(ctx.db, statements);
  } catch (error) {
    if ((await landed()) === "replayed") return replayed;
    throw error;
  }
  return { success: true, replayed: false, copyCount: input.rows.length, ids };
}

async function importLegacy(ctx: ImportContext, input: Input, mode: Mode) {
  if (mode === "history" && input.rows.some((row) => row.locationCode != null)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Sold history cannot have a stock location" });
  }

  const ids = await requestRowIds(ctx.companyId, "bundle.import", input.clientRequestId, input.rows.length);
  const landed = async () =>
    replayState(
      ids,
      (
        await ctx.db
          .select({ id: bundle.id })
          .from(bundle)
          .where(and(eq(bundle.companyId, ctx.companyId), inArray(bundle.id, replayProbe(ids))))
      ).map((row) => row.id),
    );
  const replayed = {
    success: true,
    replayed: true,
    bundleCount: input.rows.length,
    historicalCount: mode === "history" ? input.rows.length : 0,
    ids,
  };
  const replay = await landed();
  if (replay === "replayed") return replayed;
  if (replay === "conflict") throw new TRPCError(REQUEST_ID_CONFLICT);

  const legacyIds = input.rows.map((row) => row.legacyId);
  const serials = input.rows.map((row) => row.serial);
  requireNoDuplicate(legacyIds, "Old bundle id");
  requireNoDuplicate(serials, "Bundle serial");

  const [linked, serialClashes] = await Promise.all([
    mapInChunks(legacyIds, (part) =>
      ctx.db
        .select({ legacyId: legacyBundleMap.legacyId })
        .from(legacyBundleMap)
        .where(and(eq(legacyBundleMap.companyId, ctx.companyId), inArray(legacyBundleMap.legacyId, part))),
    ),
    mapInChunks(serials, (part) =>
      ctx.db
        .select({ serial: bundle.serial })
        .from(bundle)
        // Sold history may share its number (FCMS gave some numbers out twice, and a label is never
        // renumbered); a number a live bundle has is taken.
        .where(and(eq(bundle.companyId, ctx.companyId), eq(bundle.historical, false), inArray(bundle.serial, part))),
    ),
  ]);
  // A resend whose first copy committed after the probe above (its answer was lost) finds its own rows here.
  // Probe again: this request's rows mean replayed; anything else is a real collision.
  if ((linked.length > 0 || serialClashes.length > 0) && (await landed()) === "replayed") return replayed;
  if (linked.length > 0) {
    throw new TRPCError({
      code: "CONFLICT",
      message: `Old bundle id ${linked[0]!.legacyId} is already in orrn; retry with its original clientRequestId`,
    });
  }
  if (serialClashes.length > 0) {
    throw new TRPCError({ code: "CONFLICT", message: `Bundle serial ${serialClashes[0]!.serial} is already in orrn` });
  }

  const dieByKey = await resolveLegacyDieIds(ctx, input.rows);

  const locationIdByCode = new Map<string, string>();
  if (mode === "live") {
    const codes = [...new Set(input.rows.map((row) => row.locationCode).filter((code): code is string => code != null))];
    const locations = await mapInChunks(codes, (part) =>
      ctx.db
        .select({ id: location.id, code: location.code, kind: location.kind, active: location.active })
        .from(location)
        .where(and(eq(location.companyId, ctx.companyId), inArray(location.code, part))),
    );
    for (const row of locations) {
      if (row.kind !== "yard" || !row.active) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Legacy location ${row.code} is not an active yard` });
      }
      locationIdByCode.set(row.code, row.id);
    }
    const missing = codes.filter((code) => !locationIdByCode.has(code));
    if (missing.length > 0) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: `Create the legacy yards first: ${missing.join(", ")}` });
    }
  }

  const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
  const userId = ctx.session!.user.id;
  const now = clockNow();
  const statements: SqliteBatchItem[] = [];
  const dieIds = [...new Set(dieByKey.values())];
  const existingGroups = await mapInChunks(dieIds, (part) =>
    ctx.db
      .select({ id: bundleGroup.id, dieId: bundleGroup.dieId })
      .from(bundleGroup)
      .where(and(eq(bundleGroup.companyId, ctx.companyId), inArray(bundleGroup.dieId, part), like(bundleGroup.code, `${LEGACY_GROUP_PREFIX}-%`)))
      .orderBy(asc(bundleGroup.code)),
  );
  const groupByDie = new Map<string, string>();
  for (const group of existingGroups) {
    if (!groupByDie.has(group.dieId)) groupByDie.set(group.dieId, group.id);
  }
  let newGroups = 0;
  let nextLegacySuffix = seq;
  const allLegacyGroups = await ctx.db
    .select({ code: bundleGroup.code })
    .from(bundleGroup)
    .where(and(eq(bundleGroup.companyId, ctx.companyId), like(bundleGroup.code, `${LEGACY_GROUP_PREFIX}-%`)));
  for (const group of allLegacyGroups) {
    const match = /^LEGACY-(\d+)$/.exec(group.code);
    if (match) nextLegacySuffix = Math.max(nextLegacySuffix, Number(match[1]) + 1);
  }
  for (const [key, dieId] of dieByKey) {
    if (groupByDie.has(dieId)) continue;
    const [series, sectionCode] = key.split("\u0000");
    const groupId = crypto.randomUUID();
    const code = `${LEGACY_GROUP_PREFIX}-${String(nextLegacySuffix).padStart(6, "0")}`;
    nextLegacySuffix += 1;
    newGroups += 1;
    groupByDie.set(dieId, groupId);
    statements.push(
      ctx.db.insert(bundleGroup).values({
        id: groupId,
        companyId: ctx.companyId,
        serverSeq: seq,
        code,
        dieId,
        unit: "legacy",
        notes: `FCMS cutover receipt for ${series} / ${sectionCode}.`,
        createdBy: userId,
        createdAt: now,
        updatedAt: now,
      }),
    );
  }

  const bundleRows: Array<typeof bundle.$inferInsert> = [];
  const eventRows: Array<typeof bundleStatusEvent.$inferInsert> = [];
  const seriesFloors = new Map<string, number>();
  for (const [index, row] of input.rows.entries()) {
    const bundleId = ids[index]!;
    const dieId = dieByKey.get(dieKey(row.dieSeries, row.dieSectionCode))!;
    const createdAt = new Date(row.createdAt);
    const updatedAt = new Date(row.updatedAt);
    const historical = mode === "history";
    bundleRows.push({
      id: bundleId,
      companyId: ctx.companyId,
      serverSeq: seq,
      groupId: groupByDie.get(dieId)!,
      dieId,
      serial: row.serial,
      poNumber: row.poNumber ?? null,
      quantity: row.quantity,
      weightG: row.weightG,
      lengthMm: row.lengthMm,
      status: historical ? "dispatched" : "available",
      locationId: historical ? null : row.locationCode == null ? null : locationIdByCode.get(row.locationCode)!,
      kgPer12ftMilli: kgPer12ftMilli(row),
      numberStyle: parseBundleNo(row.serial) ? "plant" : "legacy",
      historical,
      createdBy: userId,
      createdAt,
      updatedAt,
    });
    // The audit row names the importer. Source-dated events have no actor: the current user did not pack/sell them.
    eventRows.push({
      id: crypto.randomUUID(),
      companyId: ctx.companyId,
      bundleId,
      fromStatus: null,
      toStatus: "available",
      reason: "legacy-import",
      actorId: null,
      at: createdAt,
    });
    if (historical) {
      eventRows.push({
        id: crypto.randomUUID(),
        companyId: ctx.companyId,
        bundleId,
        fromStatus: "available",
        toStatus: "dispatched",
        reason: "legacy-import",
        actorId: null,
        at: updatedAt,
      });
    }
    const floor = importedSeriesFloor(row);
    if (floor) seriesFloors.set(floor.period, Math.max(seriesFloors.get(floor.period) ?? 0, floor.value));
  }

  pushChunkedInserts(statements, (rows) => ctx.db.insert(bundle).values(rows), bundleRows);
  pushChunkedInserts(statements, (rows) => ctx.db.insert(bundleStatusEvent).values(rows), eventRows);
  pushChunkedInserts(
    statements,
    (rows) => ctx.db.insert(legacyBundleMap).values(rows),
    input.rows.map((row, index) => ({
      id: crypto.randomUUID(),
      companyId: ctx.companyId,
      serverSeq: seq,
      legacyId: row.legacyId,
      bundleId: ids[index]!,
      createdBy: userId,
      createdAt: now,
    })),
  );

  for (const [period, value] of seriesFloors) {
    statements.push(
      ctx.db
        .insert(docSeries)
        .values({ id: crypto.randomUUID(), companyId: ctx.companyId, serverSeq: seq, docType: "bundle", period, scope: "", value, createdBy: userId })
        .onConflictDoUpdate({
          target: [docSeries.companyId, docSeries.docType, docSeries.period, docSeries.scope],
          set: { value: sql`max(${docSeries.value}, excluded.value)`, serverSeq: seq, updatedAt: now },
        }),
    );
  }

  const openingVoucherId = mode === "live" ? crypto.randomUUID() : null;
  if (openingVoucherId) {
    statements.push(
      ...packRows(
        { db: ctx.db, companyId: ctx.companyId, userId, seq, postedAt: now },
        { type: "opening", id: openingVoucherId },
        bundleRows.map((row) => ({ id: row.id!, weightG: row.weightG, locationId: row.locationId ?? null })),
      ),
    );
  }
  statements.push(
    auditInsert(ctx, {
      action: mode === "live" ? "legacy.importLive" : "legacy.importHistory",
      subjectType: "legacy_import",
      subjectId: input.clientRequestId,
      meta: {
        bundleCount: bundleRows.length,
        historicalCount: mode === "history" ? bundleRows.length : 0,
        totalWeightG: bundleRows.reduce((sum, row) => sum + row.weightG, 0),
        dieCount: dieByKey.size,
        newGroups,
        reusedGroups: dieByKey.size - newGroups,
        openingVoucherId,
        seriesFloorCount: seriesFloors.size,
        ...sourceMeta(ctx),
      },
    }),
  );

  try {
    await atomicBatch(ctx.db, statements);
  } catch (error) {
    if ((await landed()) === "replayed") return replayed;
    throw error;
  }
  return {
    success: true,
    replayed: false,
    bundleCount: bundleRows.length,
    historicalCount: mode === "history" ? bundleRows.length : 0,
    dieCount: dieByKey.size,
    newGroups,
    reusedGroups: dieByKey.size - newGroups,
    openingVoucherId,
    ids,
  };
}

/** FCMS cutover only. Everyday spreadsheet imports stay on bundle.bulkImport. */
export const legacyRouter = router({
  reconcile: companyProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db
      .select({
        historical: bundle.historical,
        locationId: bundle.locationId,
        count: sql<number>`count(*)`,
        weightG: sql<number>`coalesce(sum(${bundle.weightG}), 0)`,
      })
      .from(legacyBundleMap)
      .innerJoin(bundle, and(eq(bundle.id, legacyBundleMap.bundleId), eq(bundle.companyId, legacyBundleMap.companyId)))
      .where(eq(legacyBundleMap.companyId, ctx.companyId))
      .groupBy(bundle.historical, bundle.locationId);
    const [copyCount] = await ctx.db
      .select({ count: sql<number>`count(*)` })
      .from(dieInstance)
      .where(and(eq(dieInstance.companyId, ctx.companyId), like(dieInstance.notes, `${LEGACY_COPY_NOTES}%`)));
    // Every bundle in the company, also ones packed in ORRN with no old QR link. The cutover runner
    // refuses a first import unless this is 0.
    const [bundleTotal] = await ctx.db
      .select({ count: sql<number>`count(*)` })
      .from(bundle)
      .where(eq(bundle.companyId, ctx.companyId));
    return {
      rows: rows.map((row) => ({ ...row, count: Number(row.count), weightG: Number(row.weightG) })),
      mapCount: rows.reduce((sum, row) => sum + Number(row.count), 0),
      legacyDieCopyCount: Number(copyCount?.count ?? 0),
      bundleCount: Number(bundleTotal?.count ?? 0),
    };
  }),
  importDieCopies: actionProcedure("masters.publish")
    .input(dieCopyImportInput)
    .mutation(({ ctx, input }) => importDieCopies(ctx, input)),
  importLive: actionProcedure("masters.publish")
    .input(importInput)
    .mutation(({ ctx, input }) => importLegacy(ctx, input, "live")),
  importHistory: actionProcedure("masters.publish")
    .input(importInput)
    .mutation(({ ctx, input }) => importLegacy(ctx, input, "history")),
  /** The dry run of `markSoldBefore`: which of these can go, and the counts to send with them. */
  soldBeforeCheck: actionProcedure("bundle.soldBefore")
    .input(soldBeforeCheckInput)
    .query(({ ctx, input }) => checkSoldBefore(ctx.db, ctx.companyId, input)),
  /** Bundles the catch-up voided because the old system had sold them. */
  soldBeforeCatchUp: actionProcedure("bundle.soldBefore")
    .input(z.object({ cursor: z.string().max(100).nullish(), limit: z.number().int().min(1).max(SOLD_BEFORE_MAX).default(SOLD_BEFORE_MAX) }))
    .query(({ ctx, input }) => listCatchUpVoids(ctx.db, ctx.companyId, input)),
  markSoldBefore: actionProcedure("bundle.soldBefore")
    .input(markSoldBeforeInput)
    .mutation(({ ctx, input }) => markSoldBefore(ctx, input)),
  /** When, to whom and on which invoice the old book says a sold bundle went. Moves nothing. */
  importSales: actionProcedure("bundle.soldBefore")
    .input(importSalesInput)
    .mutation(({ ctx, input }) => importSales(ctx, input)),
});
