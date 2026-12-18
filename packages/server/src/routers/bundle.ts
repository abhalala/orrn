import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNull, like, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  castRequiredOnBundle,
  readFloorSettings,
  resolveStandard,
  weightNeedsReason,
  weightRange12ftFromMilli,
  SERIES_NEEDED_MESSAGE,
  type BundleNumberPolicy,
  type FloorSettings,
} from "@orrn/domain";
import { user } from "@orrn/db/schema/auth";
import { die } from "@orrn/db/schema/catalog";
import { customer } from "@orrn/db/schema/customers";
import { dieInstance } from "@orrn/db/schema/dies";
import { cast as castTable, melt } from "@orrn/db/schema/foundry";
import { bundleTransfer, openSalesOrderStatuses, salesOrder, salesOrderLine } from "@orrn/db/schema/sales";
import { location, stockLedger } from "@orrn/db/schema/stock";
import { company } from "@orrn/db/schema/tenant";
import { dispatch } from "@orrn/db/schema/dispatch";
import {
  bundle,
  bundleGroup,
  bundleStatusEvent,
  bundleStatuses,
  bundleWeightSources,
  packReject,
  type BundleStatus,
  type BundleWeightSource,
} from "@orrn/db/schema/inventory";

import { actionProcedure, companyProcedure, router } from "../index";
import type { Context } from "../context";
import { auditInsert } from "../lib/audit";
import { legacyBundleMap } from "@orrn/db/schema/legacy";
import { sourceMeta } from "../lib/ingest/merge/provenance";
import { atomicBatch, mapInChunks, pushChunkedInserts, type OrrnDb, type SqliteBatchItem } from "../lib/atomic";
import { bundleBlockReason, holdingDispatchCodes } from "../lib/bundleHold";
import { codesUnderASeries } from "../lib/dieLookup";
import { cancelVoidedLabels } from "../lib/edge-v1";
import { assertFirstPiece } from "../lib/qa";
import { formatBundleSerial, formatGroupCode } from "../lib/bundleSerial";
import { bundleBandTone, bundleBandTones } from "../lib/bundleBand";
import { activeBands, sectionTiers, shownRange, shownRangeSql } from "../lib/weightTiers";
import { kgPer12ftMilli } from "../lib/bundleWeight";
import { isNumberTaken, newNumbersGuard, newPlantBundleNumbers, numberTaken } from "../lib/bundleNumbers";
import { now as clockNow } from "../lib/clock";
import { bundleBySerial, bundleCodes } from "../lib/codeResolver";
import { can, type CompanyRole } from "../lib/permissions";
import { assertDieAllowed } from "../lib/dieOwner";
import { allocatePartyBundleNumbers } from "../lib/docNumber";
import { clientRequestIdSchema, replayProbe, replayState, REQUEST_ID_CONFLICT, requestRowIds } from "../lib/importReplay";
import { lostReplayRace, openReplay, readReplay, replayMeta, type Replay } from "../lib/requestReplay";
import { resolvePlantScrap } from "../lib/foundry";
import {
  ageingTablesExist,
  drawAgeingRowStatements,
  restoreAgeingRowStatements,
  returnPiecesStatements,
  errorText,
  isPackAbort,
  packRejectLedgerRow,
  plantScrapStreamId,
  plantScrapStreamStatements,
  readAgeingRow,
  assertAgeingDraw,
  ageingDrawRaceRefusal,
  loadPackLabelVariablesMany,
  rejectReasons,
  scaleConfigured,
} from "../lib/pack";
import { correctionOutRow, packRows, restoreRows, voidRows, type PostingCtx } from "../lib/ledger";
import { openBundleRows } from "../lib/ageing";
import { ageingRefusal } from "../lib/ageingRefusals";
import { releaseOnVoidStatements } from "../lib/orderHold";
import { batchAbortUnless, batchAbortUnlessOn, isBatchAbort, isBatchAbortOn } from "../lib/orders";
import { nextCompanySeq } from "../lib/sequence";
import { foldKindTotals, stockFilterConditions, stockFilterShape, stockPosition, type StockSum } from "../lib/stockFilters";
import { isPlantStockSql } from "../lib/reallocate";

/** Most bundles one receipt makes (spec §E6). */
const MAX_RECEIPT_ROWS = 200;

const bundleRowSchema = z.object({
  quantity: z.number().int().positive("Quantity must be at least 1"),
  weightG: z.number().int().positive("Weight must be greater than 0").max(10_000_000, "Weight is over 10 t"),
  lengthMm: z.number().int().positive("Length must be greater than 0"),
  poNumber: z.string().max(500).nullable().optional(),
  /** FP-PK-02: where the weight came from. Omitted = typed (`manual`). */
  weightSource: z.enum(bundleWeightSources).optional(),
  /** The stable scale grams the screen held (evidence when the packer typed over it). */
  scaleReadingG: z.number().int().positive().max(10_000_000).nullable().optional(),
  /** Required for a typed weight while the plant's edge node reports a scale (`weightNeedsReason`). */
  weightOverrideReason: z.string().trim().min(1).max(500).nullable().optional(),
  /** XE parity REG #31: why a bundle was cut shorter than its trolley line. Kept only on a real recut. */
  recutReason: z.string().trim().max(200).nullable().optional(),
});

const rejectRowSchema = z.object({
  pcs: z.number().int().positive("Reject pieces must be at least 1").max(100_000),
  /** Weighed rejects post +kg at plant scrap (PLANT-SCRAP); pieces without a weight post nothing. */
  weightG: z.number().int().positive().max(10_000_000).nullable().optional(),
  /** A `qc_reject` reason code (`bend`, `surface`, …, `other` needs a note). */
  reasonCode: z.string().trim().min(1).max(40),
  note: z.string().trim().max(500).nullable().optional(),
});

const receiptInputSchema = z.object({
  dieId: z.string().min(1, "Die is required"),
  unit: z.string().min(1, "Unit is required").max(500),
  purchaseOrderRef: z.string().max(500).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  /** Yard location the bundles are put in (spec P6). Required once the company has yard locations. */
  locationId: z.string().min(1).optional(),
  /** Sales order line these bundles are packed for (spec P13; `orders.openLines` suggests one). */
  salesOrderLineId: z.string().min(1).max(64).optional(),
  /**
   * D20: what the bundles are packed for. `order` needs `salesOrderLineId`; `plant_stock` is the deliberate
   * "Plant stock" choice (no line, written as plant stock: one `bundle_transfer` to no line per bundle).
   * Omitted: a line given = order, no line = unassigned (old clients, legacy imports).
   */
  source: z.enum(["order", "plant_stock"]).optional(),
  /** The die copy that made them; required when the section or a copy is customer-owned (FP-PK-10). */
  dieInstanceId: z.string().min(1).max(64).optional(),
  /**
   * D15: an order line that pins a die copy packs on that copy. Another copy is refused unless an
   * `order.manage` holder sends this (audited `bundle.receipt.pin_override`).
   */
  overridePin: z.boolean().optional(),
  /**
   * BACKLOG 50: one key per save. Sent again (a lost reply on yard Wi-Fi, Save tapped twice), the
   * receipt answers its first result with `replayed: true` and packs nothing more; the same key with
   * other bundles is a CONFLICT (`lib/requestReplay.ts`).
   */
  clientRequestId: clientRequestIdSchema.optional(),
  /** An approved `die_owner_override` the screen just got (FP-DR-13). */
  approvalId: z.string().min(1).max(64).optional(),
  /** The cast the billets came from; required while `requireCastOnBundle` is in effect. */
  castId: z.string().min(1).max(64).optional(),
  /** The released trolley row the pieces come from (W3-AG-S; `ageing.packSource` lists them). */
  ageingRowId: z.string().min(1).max(64).optional(),
  /** Label branding (FP-PK-05), snapshotted on every bundle; default on. */
  showLogo: z.boolean().optional(),
  rows: z.array(bundleRowSchema).min(1, "At least one bundle row is required").max(MAX_RECEIPT_ROWS, "Max 200 rows per receipt"),
  /** Pieces rejected at pack (FP-PK-14). */
  rejects: z.array(rejectRowSchema).max(50, "Max 50 reject lines per receipt").optional(),
});

/** A packing session in progress takes more bundles, or only the rejects counted at the end. */
const addToReceiptSchema = receiptInputSchema
  .extend({
    groupId: z.string().min(1).max(64),
    rows: z.array(bundleRowSchema).max(MAX_RECEIPT_ROWS, "Max 200 rows per receipt"),
  })
  .refine((v) => v.rows.length > 0 || (v.rejects?.length ?? 0) > 0, "At least one bundle row is required");

type ReceiptInput = z.infer<typeof receiptInputSchema>;

/** The signed-in person a pack write runs as (`actionProcedure("bundle.pack")`). */
type PackCtx = Pick<Context, "impersonation"> & {
  db: OrrnDb;
  companyId: string;
  role: CompanyRole;
  session: NonNullable<Context["session"]>;
};

/** FP-PK-02: where each weight came from; a typed weight needs a reason while a scale is on the node. */
function receiptWeights(rows: readonly z.infer<typeof bundleRowSchema>[], scaleOn: boolean) {
  return rows.map((row, idx) => {
    const source: BundleWeightSource = row.weightSource ?? "manual";
    if (source === "scale") {
      // m-1: "scale" without a scale on the node would dodge the typed-weight reason.
      if (!scaleOn) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Row ${idx + 1}: no scale is connected; type the weight and say why` });
      }
      if (row.scaleReadingG != null && row.scaleReadingG !== row.weightG) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Row ${idx + 1}: a scale weight must be the reading` });
      }
      return { weightSource: source, scaleReadingG: row.weightG, weightOverrideReason: null };
    }
    const reason = row.weightOverrideReason?.trim() || null;
    if (weightNeedsReason({ weightSource: source, scaleConfigured: scaleOn }) && !reason) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `Row ${idx + 1}: say why the weight was typed instead of weighed` });
    }
    return { weightSource: source, scaleReadingG: row.scaleReadingG ?? null, weightOverrideReason: reason };
  });
}

/** The caller's own packing session that takes more bundles, and how many it already made (void ones too). */
async function openSession(ctx: PackCtx, groupId: string, dieId: string, adding: number) {
  const [group] = await ctx.db
    .select({ id: bundleGroup.id, code: bundleGroup.code, dieId: bundleGroup.dieId, createdBy: bundleGroup.createdBy })
    .from(bundleGroup)
    .where(and(eq(bundleGroup.id, groupId), eq(bundleGroup.companyId, ctx.companyId)))
    .limit(1);
  if (!group || group.createdBy !== ctx.session.user.id) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Packing session not found" });
  }
  if (group.dieId !== dieId) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "This packing session is for another section. Start a new session." });
  }
  // The ledger line first, then the count: a save that lands in between leaves this one on a line already
  // taken, so the unique index refuses it. Counted first, the two together could pass 200.
  const [lines] = await ctx.db
    .select({ last: sql<number>`coalesce(max(${stockLedger.line}), 0)` })
    .from(stockLedger)
    .where(and(eq(stockLedger.companyId, ctx.companyId), eq(stockLedger.voucherType, "pack"), eq(stockLedger.voucherId, groupId)));
  const [made] = await ctx.db
    .select({ n: sql<number>`count(*)` })
    .from(bundle)
    .where(and(eq(bundle.groupId, groupId), eq(bundle.companyId, ctx.companyId)));
  if (adding > 0 && Number(made?.n ?? 0) + adding > MAX_RECEIPT_ROWS) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "This packing session is full (200 bundles). Finish it and start a new session." });
  }
  return { id: group.id, code: group.code, lastLine: Number(lines?.last ?? 0) };
}


/**
 * The yard a receipt's bundles go to. Required once the company has an active yard location
 * (no default, digest Stage 13); companies without locations keep packing without one.
 */
async function receiptLocation(db: OrrnDb, companyId: string, locationId: string | undefined): Promise<string | null> {
  if (locationId) {
    const loc = await db.query.location.findFirst({
      where: and(eq(location.id, locationId), eq(location.companyId, companyId)),
    });
    if (!loc) throw new TRPCError({ code: "NOT_FOUND", message: "Location not found" });
    if (!loc.active) throw new TRPCError({ code: "BAD_REQUEST", message: `Location ${loc.code} is retired` });
    if (loc.kind !== "yard") {
      throw new TRPCError({ code: "BAD_REQUEST", message: `Bundles go to a yard location, not ${loc.code}` });
    }
    return loc.id;
  }
  const [anyYard] = await db
    .select({ id: location.id })
    .from(location)
    .where(and(eq(location.companyId, companyId), eq(location.kind, "yard"), eq(location.active, true)))
    .limit(1);
  if (anyYard) throw new TRPCError({ code: "BAD_REQUEST", message: "Pick the yard location for these bundles" });
  return null;
}

/**
 * The order line a receipt is packed for: a line of this company, of an open order, for the same
 * section. No line given = not packed against an order.
 */
async function receiptOrderLine(
  db: OrrnDb,
  companyId: string,
  lineId: string | undefined,
  dieId: string,
): Promise<{ id: string; customerId: string; policy: BundleNumberPolicy | null; number: string; lineNo: number; dieInstanceId: string | null } | null> {
  if (!lineId) return null;
  const [line] = await db
    .select({
      id: salesOrderLine.id,
      dieId: salesOrderLine.dieId,
      lineCopyId: salesOrderLine.dieInstanceId,
      lineNo: salesOrderLine.lineNo,
      status: salesOrder.status,
      number: salesOrder.number,
      customerId: salesOrder.customerId,
      policy: customer.bundleNumberPolicy,
    })
    .from(salesOrderLine)
    .innerJoin(salesOrder, and(eq(salesOrder.id, salesOrderLine.salesOrderId), eq(salesOrder.companyId, companyId)))
    .leftJoin(customer, and(eq(customer.id, salesOrder.customerId), eq(customer.companyId, companyId)))
    .where(and(eq(salesOrderLine.id, lineId), eq(salesOrderLine.companyId, companyId)))
    .limit(1);
  if (!line) throw new TRPCError({ code: "NOT_FOUND", message: "Order line not found" });
  if (!(openSalesOrderStatuses as readonly string[]).includes(line.status)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `Order ${line.number} is ${line.status}; pick an open order` });
  }
  if (line.dieId !== dieId) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "That order line is for another section" });
  }
  return { id: line.id, customerId: line.customerId, policy: line.policy ?? null, number: line.number, lineNo: Number(line.lineNo), dieInstanceId: line.lineCopyId ?? null };
}

/**
 * `requireCastOnBundle` (settings, else on once the company has a live melt): the cast must be
 * this company's and have a live melt. Returns the cast id to store, or null.
 */
async function receiptCast(
  db: OrrnDb,
  companyId: string,
  castId: string | undefined,
  floor: Pick<FloorSettings, "requireCastOnBundle" | "settingUp">,
  setupSkipped: string[],
): Promise<string | null> {
  // A melt counts once it is locked (W2 0028: a draft melt has posted nothing and makes no billets).
  const liveMelt = (castFilter?: string) =>
    db
      .select({ id: melt.id })
      .from(melt)
      .where(
        and(
          eq(melt.companyId, companyId),
          eq(melt.status, "locked"),
          isNull(melt.cancelledAt),
          castFilter ? eq(melt.castId, castFilter) : undefined,
        ),
      )
      .limit(1);
  if (castId) {
    const [row] = await db
      .select({ id: castTable.id, number: castTable.number })
      .from(castTable)
      .where(and(eq(castTable.id, castId), eq(castTable.companyId, companyId)))
      .limit(1);
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Cast not found" });
    const [m] = await liveMelt(row.id);
    if (!m) throw new TRPCError({ code: "BAD_REQUEST", message: `Cast ${row.number} has no melt yet; pick another cast` });
    return row.id;
  }
  const hasMelt = floor.requireCastOnBundle === null ? (await liveMelt()).length > 0 : false;
  if (castRequiredOnBundle(floor, hasMelt)) throw new TRPCError({ code: "BAD_REQUEST", message: "Pick the cast these bundles came from" });
  if (hasMelt) setupSkipped.push("no_cast");
  return null;
}

/**
 * One row from a legacy bundle import CSV/JSON. Each row identifies its die by
 * (series, sectionCode) — the same natural key dies are imported with — so
 * customers don't have to know internal die IDs when migrating data.
 */
const bundleImportRowSchema = z.object({
  /** Blank for a die with no series. */
  dieSeries: z.string().max(500).default(""),
  dieSectionCode: z.string().min(1, "dieSectionCode is required").max(500),
  quantity: z.number().int().positive("Quantity must be at least 1"),
  weightG: z.number().int().positive("Weight must be greater than 0"),
  lengthMm: z.number().int().positive("Length must be greater than 0"),
  poNumber: z.string().max(500).nullable().optional(),
  /**
   * The bundle id in the old system (pre-cutover label). When sent, `legacy_bundle_map` links it to
   * the new bundle in the same batch, so the old label still resolves (plan B4).
   */
  legacyId: z.string().trim().min(1).max(100).optional(),
});

/**
 * Code prefix used for auto-created legacy import receipts (per company, per
 * die). We allocate one bundleGroup per (companyId, dieId) the first time a
 * die appears in any import, then reuse it on subsequent imports. The prefix
 * is also how the UI distinguishes legacy receipts in the receipts list.
 */
const LEGACY_GROUP_PREFIX = "LEGACY";
const LEGACY_GROUP_UNIT = "legacy";
const LEGACY_GROUP_NOTES = "Auto-generated for legacy/bulk bundle imports.";

// M4 state machine: only available <-> void.
// Reserved/dispatched transitions are owned by the dispatch state machine in M5.
const M4_ALLOWED_TRANSITIONS: Record<BundleStatus, BundleStatus[]> = {
  available: ["void"],
  void: ["available"],
  reserved: [],
  dispatched: [],
};

function assertTransitionAllowed(from: BundleStatus, to: BundleStatus) {
  if (from === to) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Bundle is already in status "${to}"`,
    });
  }
  const allowed = M4_ALLOWED_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Transition ${from} -> ${to} is not allowed in M4. Dispatch transitions are managed by the dispatch flow.`,
    });
  }
}

/** The die row as a screen may show it: a guessed range reads 0/0, never the guess (lib/weightTiers). */
async function shownDie(db: OrrnDb, row: typeof die.$inferSelect) {
  if (row.rangeDeclared) return row;
  const bands = await activeBands(db, row.companyId, [row.id]);
  return { ...row, ...shownRange(row, sectionTiers(row, bands.get(row.id) ?? [])) };
}

/** Shared by getBundle / getBySerial: die, group, active dispatch and recent events for a bundle row. */
async function loadBundleDetail(
  db: OrrnDb,
  companyId: string,
  row: typeof bundle.$inferSelect | undefined,
) {
  if (!row) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Bundle not found" });
  }

  const [dieRow, groupRow] = await Promise.all([
    db.query.die.findFirst({
      where: and(eq(die.id, row.dieId), eq(die.companyId, companyId)),
    }),
    db.query.bundleGroup.findFirst({
      where: and(eq(bundleGroup.id, row.groupId), eq(bundleGroup.companyId, companyId)),
    }),
  ]);

  let activeDispatch: { id: string; code: string; status: string } | null = null;
  if (row.currentDispatchId && (row.status === "reserved" || row.status === "dispatched")) {
    const d = await db.query.dispatch.findFirst({
      where: and(eq(dispatch.id, row.currentDispatchId), eq(dispatch.companyId, companyId)),
    });
    if (d) {
      activeDispatch = { id: d.id, code: d.code, status: d.status };
    }
  }

  // History with who did it (explorer: "bundle history shows no actor"); null once the user is deleted.
  const events = await db
    .select({
      id: bundleStatusEvent.id,
      companyId: bundleStatusEvent.companyId,
      bundleId: bundleStatusEvent.bundleId,
      fromStatus: bundleStatusEvent.fromStatus,
      toStatus: bundleStatusEvent.toStatus,
      reason: bundleStatusEvent.reason,
      actorId: bundleStatusEvent.actorId,
      actorName: user.name,
      dispatchId: bundleStatusEvent.dispatchId,
      at: bundleStatusEvent.at,
    })
    .from(bundleStatusEvent)
    .leftJoin(user, eq(user.id, bundleStatusEvent.actorId))
    .where(and(eq(bundleStatusEvent.companyId, companyId), eq(bundleStatusEvent.bundleId, row.id)))
    .orderBy(desc(bundleStatusEvent.at))
    .limit(20);

  // Where it is stacked, its die copy and cast, and the order line it is allocated to.
  const [loc] = row.locationId
    ? await db
        .select({ id: location.id, code: location.code, name: location.name })
        .from(location)
        .where(and(eq(location.id, row.locationId), eq(location.companyId, companyId)))
        .limit(1)
    : [];
  const [copy] = row.dieInstanceId
    ? await db
        .select({ id: dieInstance.id, code: dieInstance.code })
        .from(dieInstance)
        .where(and(eq(dieInstance.id, row.dieInstanceId), eq(dieInstance.companyId, companyId)))
        .limit(1)
    : [];
  const [castRow] = row.castId
    ? await db
        .select({ id: castTable.id, number: castTable.number })
        .from(castTable)
        .where(and(eq(castTable.id, row.castId), eq(castTable.companyId, companyId)))
        .limit(1)
    : [];
  const orderOf = async (lineId: string | null) => {
    if (!lineId) return null;
    const [o] = await db
      .select({
        lineId: salesOrderLine.id,
        lineNo: salesOrderLine.lineNo,
        orderId: salesOrder.id,
        orderNumber: salesOrder.number,
        customerId: customer.id,
        customerName: customer.name,
      })
      .from(salesOrderLine)
      .innerJoin(salesOrder, and(eq(salesOrder.id, salesOrderLine.salesOrderId), eq(salesOrder.companyId, companyId)))
      .innerJoin(customer, and(eq(customer.id, salesOrder.customerId), eq(customer.companyId, companyId)))
      .where(and(eq(salesOrderLine.id, lineId), eq(salesOrderLine.companyId, companyId)))
      .limit(1);
    return o ?? null;
  };
  const order = await orderOf(row.salesOrderLineId);
  const packedFor =
    row.packedSalesOrderLineId && row.packedSalesOrderLineId !== row.salesOrderLineId ? await orderOf(row.packedSalesOrderLineId) : null;

  // D15: the same band verdict as the pack line and the stock views (`/b/$serial`).
  const band = await bundleBandTone(db, companyId, {
    dieId: row.dieId,
    dieInstanceId: row.dieInstanceId,
    kgPer12ftMilli: row.kgPer12ftMilli ?? kgPer12ftMilli(row),
    at: row.createdAt,
  });

  return {
    bundle: row,
    die: dieRow ? await shownDie(db, dieRow) : null,
    group: groupRow ?? null,
    activeDispatch,
    events,
    band,
    /** The billed weight range /12' as the packing list prints it (display only; judge by `band`). */
    range12ft: (row.kgPer12ftMilli ?? kgPer12ftMilli(row)) == null ? null : weightRange12ftFromMilli((row.kgPer12ftMilli ?? kgPer12ftMilli(row))!),
    location: loc ?? null,
    dieCopy: copy ?? null,
    cast: castRow ?? null,
    /** The order line the bundle is allocated to now (null = plant stock or unassigned). */
    order,
    /** The order line it was packed for, when it has since moved to another line or to plant stock. */
    packedFor,
  };
}

/** Server verdicts for pack lines of one section (and copy), the one band rule (D15). */
async function previewLines(
  db: OrrnDb,
  companyId: string,
  dieId: string,
  dieInstanceId: string | undefined,
  lines: readonly { lengthMm: number; weightG: number; pcs: number }[],
) {
  const [section] = await db
    .select({ id: die.id })
    .from(die)
    .where(and(eq(die.id, dieId), eq(die.companyId, companyId), isNull(die.deletedAt)))
    .limit(1);
  if (!section) throw new TRPCError({ code: "NOT_FOUND", message: "Die not found" });
  if (dieInstanceId) {
    const [copy] = await db
      .select({ sectionId: dieInstance.sectionId })
      .from(dieInstance)
      .where(and(eq(dieInstance.id, dieInstanceId), eq(dieInstance.companyId, companyId)))
      .limit(1);
    if (!copy || copy.sectionId !== section.id) throw new TRPCError({ code: "NOT_FOUND", message: "Die copy not found" });
  }
  const millis = lines.map((l) => kgPer12ftMilli({ weightG: l.weightG, quantity: l.pcs, lengthMm: l.lengthMm }));
  const verdicts = await bundleBandTones(
    db,
    companyId,
    millis.map((m) => ({ dieId: section.id, dieInstanceId: dieInstanceId ?? null, kgPer12ftMilli: m })),
  );
  return verdicts.map((v, i) => ({
    kgPer12ftMilli: millis[i] ?? null,
    /** Display only (the billed range text). Never colour from it: use `position` / `driftTone`. */
    range12ft: millis[i] == null ? null : weightRange12ftFromMilli(millis[i]!),
    band: v.source ? { bandId: v.bandId, minG: v.minG!, maxG: v.maxG!, source: v.source } : null,
    /** The tier the weighed bundle falls in. Information only: nothing here stops a bundle. */
    fit: v.fit,
    /** The lighter tier this die was in before. Information only. */
    wasTier: v.wasTier,
    position: v.position,
    driftTone: v.tone,
    driftPercentTenths: v.percentTenths,
  }));
}

/** Packing order of serials (26J9 before 26J10; BG-…-B001 is fixed width). */
const bySerial = (a: { serial: string }, b: { serial: string }) => a.serial.length - b.serial.length || (a.serial < b.serial ? -1 : a.serial > b.serial ? 1 : 0);

/**
 * BACKLOG 50: the first answer of a receipt sent again, read back from what it packed (same group,
 * bundles in packing order, rejects). Nothing is written.
 */
async function receiptReplay(db: OrrnDb, companyId: string, groupId: string, only?: { bundleIds: string[]; rejectCount: number }) {
  const [group] = await db
    .select({ code: bundleGroup.code })
    .from(bundleGroup)
    .where(and(eq(bundleGroup.id, groupId), eq(bundleGroup.companyId, companyId)))
    .limit(1);
  const rows = await db
    .select({ id: bundle.id, serial: bundle.serial, partyNo: bundle.partyNo, kgPer12ftMilli: bundle.kgPer12ftMilli })
    .from(bundle)
    .where(and(eq(bundle.groupId, groupId), eq(bundle.companyId, companyId)))
    // An add answers its own bundles, not the whole session (at most 200 rows, so no id list is bound).
    .then((all) => (only ? all.filter((b) => only.bundleIds.includes(b.id)) : all));
  const [rejects] = await db
    .select({ n: sql<number>`count(*)` })
    .from(packReject)
    .where(and(eq(packReject.groupId, groupId), eq(packReject.companyId, companyId)));
  rows.sort(bySerial);
  return {
    success: true,
    replayed: true,
    groupId,
    code: group?.code ?? "",
    bundleCount: rows.length,
    bundles: rows,
    rejectCount: only ? only.rejectCount : Number(rejects?.n ?? 0),
  };
}

/**
 * The last bundle number of an old (legacy) group the import appends to. Only `bulkImport` makes
 * bundles in such a group, numbered 1, 2, 3 with no gaps, and bundles are never deleted, so the
 * last number is found by looking up serials on bundle_company_serial_idx: powers of two first,
 * then 16 probes a round between the last one found and the first one missing. About 30 rows read
 * for a group of 5,000, where reading every bundle of the group grew with each chunk (S4-3). A
 * group that does not start at 1 falls back to reading its serials.
 */
async function lastLegacySerial(ctx: { db: OrrnDb; companyId: string }, group: { id: string; code: string }): Promise<number> {
  const present = async (ks: number[]) =>
    new Set(
      (
        await ctx.db
          .select({ serial: bundle.serial })
          .from(bundle)
          .where(and(eq(bundle.companyId, ctx.companyId), inArray(bundle.serial, ks.map((k) => formatBundleSerial(group.code, k)))))
      ).map((r) => r.serial),
    );
  const has = (set: Set<string>, k: number) => set.has(formatBundleSerial(group.code, k));
  const powers = Array.from({ length: 24 }, (_, i) => 2 ** i);
  const got = await present(powers);
  if (!has(got, 1)) {
    const rows = await ctx.db.select({ serial: bundle.serial }).from(bundle).where(and(eq(bundle.companyId, ctx.companyId), eq(bundle.groupId, group.id)));
    let max = 0;
    for (const r of rows) {
      const n = Number(/-B(\d+)$/.exec(r.serial)?.[1] ?? 0);
      if (Number.isFinite(n) && n > max) max = n;
    }
    return max;
  }
  let lo = 1;
  for (const p of powers) {
    if (!has(got, p)) break;
    lo = p;
  }
  let hi = lo * 2;
  while (hi - lo > 1) {
    const step = Math.max(1, Math.floor((hi - lo) / 16));
    const ks: number[] = [];
    for (let k = lo + step; k < hi; k += step) ks.push(k);
    const g = await present(ks);
    let nextLo = lo;
    let nextHi = hi;
    for (const k of ks) {
      if (has(g, k)) nextLo = k;
      else {
        nextHi = k;
        break;
      }
    }
    lo = nextLo;
    hi = nextHi;
  }
  return lo;
}

/**
 * The one way bundles are packed. `createReceipt` opens a packing session with them (`addTo` null);
 * `addToReceipt` puts them in a session the caller already opened (the packer saves and labels one
 * bundle at a time). Same checks, numbers, ledger rows and permissions for both.
 */
async function packReceipt(ctx: PackCtx, request: ReceiptInput, addTo: string | null) {
  // BACKLOG 50: a save sent again answers the first one, before anything is read or numbered.
  const { clientRequestId, ...input } = request;
  let replay: Replay | null = clientRequestId
    ? addTo
      ? await openReplay(ctx.db, ctx.companyId, "bundle.receipt.add", clientRequestId, { groupId: addTo, ...input })
      : await openReplay(ctx.db, ctx.companyId, "bundle.receipt", clientRequestId, input)
    : null;
  const firstAnswer = (r: Replay) =>
    receiptReplay(ctx.db, ctx.companyId, r.priorSubjectId!, addTo ? (r.prior?.replay as { bundleIds: string[]; rejectCount: number }) : undefined);
  if (replay?.priorSubjectId) return firstAnswer(replay);
  const open = addTo ? await openSession(ctx, addTo, input.dieId, input.rows.length) : null;

  const dieRow = await ctx.db.query.die.findFirst({
    where: and(
      eq(die.id, input.dieId),
      eq(die.companyId, ctx.companyId),
      isNull(die.deletedAt),
    ),
  });
  if (!dieRow) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Die not found" });
  }
  const rejects = input.rejects ?? [];

  // Trolley draw (W3-AG-S): a released trolley row, server remaining, the bundle's cast; die and
  // length come from the row. Checked again inside the batch (drawAgeingRowStatements).
  const ageingRow = input.ageingRowId ? await readAgeingRow(ctx.db, ctx.companyId, input.ageingRowId) : null;
  const drawPcs = input.rows.reduce((s, r) => s + r.quantity, 0) + rejects.reduce((s, r) => s + r.pcs, 0);
  if (ageingRow) {
    assertAgeingDraw(ageingRow, drawPcs, input.castId ?? null);
    if (ageingRow.dieId !== input.dieId) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "That trolley row is of another section" });
    }
    if (input.rows.some((r) => r.lengthMm > ageingRow.lengthMm)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "A bundle can't be longer than the trolley row's cut length" });
    }
    if (drawPcs > ageingRow.remaining) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Only ${ageingRow.remaining} pieces left on this trolley row; this pack takes ${drawPcs}`,
      });
    }
  }

  // D20: "Plant stock" is a choice, never a line; "For an order" needs the line.
  if (input.source === "plant_stock" && input.salesOrderLineId) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Plant stock is not packed against an order line" });
  }
  if (input.source === "order" && !input.salesOrderLineId) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Pick the order line" });
  }
  const plantStock = input.source === "plant_stock";
  const locationId = await receiptLocation(ctx.db, ctx.companyId, input.locationId);
  const line = await receiptOrderLine(ctx.db, ctx.companyId, input.salesOrderLineId, input.dieId);
  const salesOrderLineId = line?.id ?? null;

  // D15: a line that pins a copy packs on that copy. Another copy only by the office, audited.
  const pinnedCopyId = line?.dieInstanceId ?? null;
  const pinOverridden = Boolean(pinnedCopyId && input.dieInstanceId && input.dieInstanceId !== pinnedCopyId);
  if (pinOverridden) {
    const officeMay = can({ company: { role: ctx.role }, isPlatformAdmin: false, platformRole: null }, "order.manage");
    if (!input.overridePin) {
      const [pin] = await ctx.db
        .select({ code: dieInstance.code })
        .from(dieInstance)
        .where(and(eq(dieInstance.id, pinnedCopyId!), eq(dieInstance.companyId, ctx.companyId)))
        .limit(1);
      throw new TRPCError({ code: "BAD_REQUEST", message: `This line is pinned to ${pin?.code ?? "another die copy"}` });
    }
    if (!officeMay) {
      throw new TRPCError({ code: "FORBIDDEN", message: "Only the office can pack on another die copy than the order line's" });
    }
  }
  const chosenCopyId = pinOverridden ? input.dieInstanceId! : (pinnedCopyId ?? input.dieInstanceId ?? null);

  const [co] = await ctx.db
    .select({ settings: company.settings })
    .from(company)
    .where(eq(company.id, ctx.companyId))
    .limit(1);
  const floor = readFloorSettings(co?.settings);
  // "Setting up": what this pack went ahead without, kept in the audit row for the office to finish.
  const setupSkipped: string[] = [];

  // m-13: a retired copy or one away at the die maker cannot have pressed these.
  if (chosenCopyId) {
    const [copy] = await ctx.db
      .select({ code: dieInstance.code, status: dieInstance.status })
      .from(dieInstance)
      .where(and(eq(dieInstance.id, chosenCopyId), eq(dieInstance.companyId, ctx.companyId), eq(dieInstance.sectionId, input.dieId)))
      .limit(1);
    if (copy?.status === "pending" && floor.settingUp) setupSkipped.push("copy_pending");
    else if (copy?.status === "pending") throw new TRPCError({ code: "BAD_REQUEST", message: `Die copy ${copy.code} is pending catalogue review; pack from the section without it or review it first` });
    if (copy?.status === "retired") throw new TRPCError({ code: "BAD_REQUEST", message: `Die copy ${copy.code} is retired` });
    if (copy?.status === "at_maker") throw new TRPCError({ code: "BAD_REQUEST", message: `Die copy ${copy.code} is at the die maker` });
  }

  // XE QA (row 24): with the plant setting on, packing waits for the run's first piece to pass.
  await assertFirstPiece(ctx.db, ctx.companyId, { sectionId: input.dieId, dieInstanceId: chosenCopyId, ageingRowId: input.ageingRowId ?? null });

  // FP-PK-10: an owned die makes only its owner's material; plant stock (no line) is blocked.
  const owner = await assertDieAllowed(ctx.db, ctx.companyId, {
    dieId: input.dieId,
    // The resolved copy: the line's pin, else the one the screen named (D15).
    dieInstanceId: chosenCopyId,
    customerId: line?.customerId ?? null,
    purpose: "pack",
    approvalId: input.approvalId ?? null,
  });
  if (owner.setupNotes) setupSkipped.push(...owner.setupNotes);

  // Setting ageing.requireForPack (spec §6): a section with released pieces still on a trolley packs
  // from that trolley row; a section with nothing released packs as before.
  if (floor.ageing.requireForPack && !ageingRow) {
    const [onTrolley] = await ctx.db.all<{ one: number }>(
      sql`select 1 as one from ageing_row r join ageing_batch b on b.id = r.batch_id and b.company_id = r.company_id
          where r.company_id = ${ctx.companyId} and r.die_id = ${input.dieId} and r.status = 'released' and r.source <> 'bundle'
            and b.status = 'released' and r.pcs - r.packed_pcs - r.scrap_pcs - r.rework_pcs > 0 limit 1`,
    );
    if (onTrolley) throw ageingRefusal("ageing_row_required");
  }
  const castId = await receiptCast(ctx.db, ctx.companyId, input.castId, floor, setupSkipped);

  // FP-PK-02: a typed weight needs a reason while a scale is on the node.
  const scaleOn = await scaleConfigured(ctx.db, ctx.companyId);
  const weights = receiptWeights(input.rows, scaleOn);

  const rejectReasonTexts = await rejectReasons(ctx.db, ctx.companyId, rejects);
  const plantScrap = rejects.some((r) => r.weightG) ? await resolvePlantScrap(ctx.db, ctx.companyId) : null;
  // m-5: the stream the reject kg posts to, resolved before the batch (created in it when new).
  const existingStream = plantScrap ? await plantScrapStreamId(ctx.db, ctx.companyId) : null;
  const scrapStreamId = existingStream ?? crypto.randomUUID();

  const groupId = open?.id ?? crypto.randomUUID();
  const now = clockNow();
  const userId = ctx.session.user.id;

  const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
  const code = open?.code ?? formatGroupCode(seq);

  // Plant tenants number every bundle from the monthly doc series (26I4086); everyone else
  // keeps BG-000001-B001. The block is reserved in one atomic statement before the batch.
  const plantNumbers =
    co?.settings?.bundleNumbering === "plant" && input.rows.length > 0
      ? await newPlantBundleNumbers(ctx.db, ctx.companyId, now, input.rows.length, userId)
      : null;
  const lastSerial = open && !plantNumbers && input.rows.length > 0 ? await lastLegacySerial(ctx, open) : 0;
  const serials = input.rows.map((_, idx) => (plantNumbers ? plantNumbers[idx]! : formatBundleSerial(code, lastSerial + idx + 1)));
  // FP-PK-07 (C25): the customer's own series when it has a policy, else the company serial.
  const partyNos =
    line?.policy && input.rows.length > 0
      ? (await allocatePartyBundleNumbers(ctx.db, ctx.companyId, line.customerId, line.policy, now, input.rows.length, userId)).numbers
      : serials;
  // Snapshot the BIS pair for the section's profile kind (semi falls back to solid).
  const standard = resolveStandard(floor.standards, dieRow.profileKind ?? null);
  const showLogo = input.showLogo ?? true;
  const dieInstanceId = owner.dieInstanceId ?? chosenCopyId;

  const bundleRows = input.rows.map((row, idx) => ({
    id: crypto.randomUUID(),
    companyId: ctx.companyId,
    serverSeq: seq,
    groupId,
    dieId: input.dieId,
    serial: serials[idx]!,
    poNumber: row.poNumber ?? input.purchaseOrderRef ?? null,
    quantity: row.quantity,
    weightG: row.weightG,
    lengthMm: row.lengthMm,
    status: "available" as const,
    currentDispatchId: null,
    locationId,
    dieInstanceId,
    castId,
    salesOrderLineId,
    // Server-computed; a client value is never read (spec §E6).
    kgPer12ftMilli: kgPer12ftMilli(row),
    numberStyle: plantNumbers ? ("plant" as const) : ("legacy" as const),
    ageingRowId: ageingRow?.id ?? null,
    packedSalesOrderLineId: salesOrderLineId,
    partyNo: partyNos[idx]!,
    recut: Boolean(ageingRow && row.lengthMm < ageingRow.lengthMm),
    recutReason: ageingRow && row.lengthMm < ageingRow.lengthMm ? row.recutReason || null : null,
    weightSource: weights[idx]!.weightSource,
    weightOverrideReason: weights[idx]!.weightOverrideReason,
    scaleReadingG: weights[idx]!.scaleReadingG,
    bisStandard: standard?.standard || null,
    cmlNo: standard?.cml || null,
    showLogo,
    createdBy: userId,
    createdAt: now,
    updatedAt: now,
  }));

  const eventRows = bundleRows.map((row) => ({
    id: crypto.randomUUID(),
    companyId: ctx.companyId,
    bundleId: row.id,
    fromStatus: null,
    toStatus: "available" as const,
    reason: "receipt",
    actorId: userId,
    at: now,
  }));

  const rejectRows = rejects.map((r, idx) => ({
    id: crypto.randomUUID(),
    companyId: ctx.companyId,
    serverSeq: seq,
    groupId,
    ageingRowId: ageingRow?.id ?? null,
    dieId: input.dieId,
    pcs: r.pcs,
    weightG: r.weightG ?? null,
    reason: rejectReasonTexts[idx]!,
    createdBy: userId,
    createdAt: now,
  }));

  const groupValues = {
    id: groupId,
    companyId: ctx.companyId,
    serverSeq: seq,
    code,
    dieId: input.dieId,
    unit: input.unit,
    purchaseOrderRef: input.purchaseOrderRef ?? null,
    notes: input.notes ?? null,
    ageingBatchId: null,
    dieInstanceId,
    createdBy: userId,
  };
  const opening: SqliteBatchItem[] = open
    ? // The session is open already; only its yard is checked again inside the batch (as below).
      locationId
      ? [batchAbortUnlessOn(ctx.db, bundleGroup, sql`exists (select 1 from location y where y.id = ${locationId} and y.company_id = ${ctx.companyId} and y.active = 1 and y.kind = 'yard')`)]
      : []
    : [
        locationId
          ? // The group row lands only while the yard is still an active yard. Without it the bundle
            // inserts below break their group foreign key and the whole batch rolls back, so a yard
            // retired or re-typed after our read takes no bundles (write-time guard).
            ctx.db.insert(bundleGroup).select(
              ctx.db
                .select({
                  id: sql<string>`${groupValues.id}`.as("id"),
                  companyId: sql<string>`${groupValues.companyId}`.as("company_id"),
                  serverSeq: sql<number>`${groupValues.serverSeq}`.as("server_seq"),
                  code: sql<string>`${groupValues.code}`.as("code"),
                  dieId: sql<string>`${groupValues.dieId}`.as("die_id"),
                  unit: sql<string>`${groupValues.unit}`.as("unit"),
                  purchaseOrderRef: sql<string | null>`${groupValues.purchaseOrderRef}`.as("purchase_order_ref"),
                  notes: sql<string | null>`${groupValues.notes}`.as("notes"),
                  ageingBatchId: sql<string | null>`null`.as("ageing_batch_id"),
                  dieInstanceId: sql<string | null>`${dieInstanceId}`.as("die_instance_id"),
                  createdBy: sql<string>`${groupValues.createdBy}`.as("created_by"),
                  createdAt: sql<number>`${now.getTime()}`.as("created_at"),
                  updatedAt: sql<number>`${now.getTime()}`.as("updated_at"),
                })
                .from(location)
                .where(
                  and(
                    eq(location.id, locationId),
                    eq(location.companyId, ctx.companyId),
                    eq(location.active, true),
                    eq(location.kind, "yard"),
                  ),
                ),
            )
          : ctx.db.insert(bundleGroup).values(groupValues),
      ];
  const statements: SqliteBatchItem[] = [...opening];
  pushChunkedInserts(statements, (rows) => ctx.db.insert(bundle).values(rows), bundleRows);
  statements.push(newNumbersGuard(ctx.db, ctx.companyId, seq));
  if (salesOrderLineId) {
    // Write-time: the order line still exists, is for this section and its order is still open
    // (closed, cancelled or the line removed after the read above rolls the whole pack back).
    statements.push(
      batchAbortUnless(
        ctx.db,
        "sales_order_line",
        sql`exists (select 1 from sales_order_line l join sales_order o on o.id = l.sales_order_id and o.company_id = ${ctx.companyId} where l.id = ${salesOrderLineId} and l.company_id = ${ctx.companyId} and l.die_id = ${input.dieId} and o.status in ('booking', 'confirmed', 'dispatching'))`,
      ),
    );
  }
  if (plantStock) {
    // D20 / C8: plant stock = no line and the latest transfer went to no line. No ledger row.
    pushChunkedInserts(
      statements,
      (rows) => ctx.db.insert(bundleTransfer).values(rows),
      bundleRows.map((b) => ({
        id: crypto.randomUUID(),
        companyId: ctx.companyId,
        serverSeq: seq,
        bundleId: b.id,
        fromSalesOrderLineId: null,
        toSalesOrderLineId: null,
        batchId: groupId,
        reason: "Packed as plant stock",
        createdBy: userId,
        createdAt: now,
      })),
    );
  }
  if (ageingRow) {
    statements.push(
      ...drawAgeingRowStatements(ctx.db, ctx.companyId, ageingRow.id, drawPcs, {
        batchId: ageingRow.batchId,
        seq,
        userId,
        groupId,
        audit: { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
      }),
    );
  }
  pushChunkedInserts(statements, (rows) => ctx.db.insert(bundleStatusEvent).values(rows), eventRows);
  // Pack = + bundle kg at its location, voucher = this receipt (spec §5).
  statements.push(
    ...packRows(
      { db: ctx.db, companyId: ctx.companyId, userId, seq, postedAt: now },
      { type: "pack", id: groupId },
      bundleRows,
      open?.lastLine ?? 0,
    ),
  );
  if (rejectRows.length > 0) {
    pushChunkedInserts(statements, (rows) => ctx.db.insert(packReject).values(rows), rejectRows);
    if (plantScrap) {
      statements.push(
        ...plantScrapStreamStatements(ctx.db, ctx.companyId, { id: scrapStreamId, existing: existingStream !== null, userId, seq }),
      );
      for (const r of rejectRows) {
        if (!r.weightG) continue;
        // C10: weighed reject kg = + at plant scrap (PLANT-SCRAP stream), voucher = the reject row.
        statements.push(
          packRejectLedgerRow(ctx.db, {
            companyId: ctx.companyId,
            seq,
            rejectId: r.id,
            weightG: r.weightG,
            plantScrapId: plantScrap.id,
            streamId: scrapStreamId,
            userId,
            postedAt: now,
          }),
        );
      }
    }
  }
  statements.push(
    auditInsert(
      { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
      {
        ...(replay ? { id: replay.id } : {}),
        action: open ? "bundle.receipt.add" : "bundle.receipt.create",
        subjectType: "bundle_group",
        subjectId: groupId,
        meta: {
          ...replayMeta(replay, clientRequestId, open ? { bundleIds: bundleRows.map((b) => b.id), rejectCount: rejectRows.length } : undefined),
          code,
          dieId: input.dieId,
          count: bundleRows.length,
          purchaseOrderRef: input.purchaseOrderRef ?? null,
          locationId,
          source: plantStock ? "plant_stock" : salesOrderLineId ? "order" : "unassigned",
          salesOrderLineId,
          dieInstanceId,
          castId,
          ageingRowId: ageingRow?.id ?? null,
          rejectPcs: rejects.reduce((s, r) => s + r.pcs, 0),
          typedWeights: weights.filter((w) => w.weightSource === "manual").length,
          ...(owner.grantId ? { dieOwnerOverride: owner.grantId } : {}),
          ...(setupSkipped.length > 0 ? { setupSkipped } : {}),
        },
      },
    ),
  );

  if (pinOverridden) {
    statements.push(
      auditInsert(
        { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
        {
          action: "bundle.receipt.pin_override",
          subjectType: "bundle_group",
          subjectId: groupId,
          meta: { groupId, salesOrderLineId, pinnedCopyId, usedCopyId: dieInstanceId },
        },
      ),
    );
  }

  try {
    await atomicBatch(ctx.db, statements);
  } catch (e) {
    if (open && /UNIQUE constraint failed: (?:stock_ledger|bundle)\./.test(errorText(e))) {
      // Two saves into one session at the same moment: the next number or ledger line is taken, so nothing
      // of this one landed. When the other was this same save, answer it.
      if (replay) {
        replay = await readReplay(ctx.db, ctx.companyId, replay);
        if (replay.priorSubjectId) return firstAnswer(replay);
      }
      throw new TRPCError({ code: "CONFLICT", message: "This packing session was saved from another screen meanwhile. Try again." });
    }
    // An identical save landed first (the record's primary key): answer it, nothing more packed.
    if (lostReplayRace(e, replay)) {
      replay = await readReplay(ctx.db, ctx.companyId, replay!);
      if (replay.priorSubjectId) return firstAnswer(replay);
    }
    if (isNumberTaken(e)) throw numberTaken();
    if (salesOrderLineId && isBatchAbort(e, "sales_order_line")) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "That order line changed meanwhile (closed, cancelled or removed). Pick the line again.",
      });
    }
    if (ageingRow && isPackAbort(e)) {
      const now2 = await readAgeingRow(ctx.db, ctx.companyId, ageingRow.id);
      // The row changed meanwhile: held, voided, or drawn by another pack.
      if (now2.status !== "released" || now2.remaining < drawPcs) throw await ageingDrawRaceRefusal(ctx.db, ctx.companyId, ageingRow.id);
    }
    if (locationId && isBatchAbortOn(e, "bundle_group")) await receiptLocation(ctx.db, ctx.companyId, locationId);
    if (locationId && errorText(e).includes("FOREIGN KEY constraint failed")) {
      // Rolled back by the write-time yard guard: name the reason.
      await receiptLocation(ctx.db, ctx.companyId, locationId);
    }
    throw e;
  }

  return {
    success: true,
    replayed: false,
    groupId,
    code,
    bundleCount: bundleRows.length,
    bundles: bundleRows.map((b) => ({ id: b.id, serial: b.serial, partyNo: b.partyNo, kgPer12ftMilli: b.kgPer12ftMilli })),
    rejectCount: rejectRows.length,
  };
}

export const bundleRouter = router({
  createReceipt: actionProcedure("bundle.pack")
    .input(receiptInputSchema)
    .mutation(({ ctx, input }) => packReceipt(ctx, input, null)),

  /**
   * One more bundle for a packing session in progress, saved as it is packed so its label can print at
   * once. Only the person who opened the session adds to it; 200 bundles in all, void ones included.
   */
  addToReceipt: actionProcedure("bundle.pack")
    .input(addToReceiptSchema)
    .mutation(({ ctx, input }) => {
      const { groupId, ...rest } = input;
      return packReceipt(ctx, rest, groupId);
    }),

  /**
   * FP-PK-03: live kg per 12 ft and drift for one line on the pack screen, computed on the server
   * (clients never send derived numbers). Band and tone come from the one band rule (D15,
   * `lib/bundleBand.ts`): the copy's band when a copy is named, else the section's primary band.
   */
  previewLine: companyProcedure
    .input(
      z.object({
        dieId: z.string().min(1),
        dieInstanceId: z.string().min(1).max(64).optional(),
        lengthMm: z.number().int().positive().max(100_000),
        weightG: z.number().int().positive().max(10_000_000),
        pcs: z.number().int().positive().max(100_000),
      }),
    )
    .query(async ({ ctx, input }) => {
      const [line] = await previewLines(ctx.db, ctx.companyId, input.dieId, input.dieInstanceId, [
        { lengthMm: input.lengthMm, weightG: input.weightG, pcs: input.pcs },
      ]);
      return line!;
    }),

  /**
   * The same verdict for many lines of one section (and copy) in one call: the saved bundles of a
   * pack session, so Review and the saved rows show the server's tone, not their own arithmetic.
   * Result i belongs to line i. At most 200 lines (a receipt's limit).
   */
  previewLines: companyProcedure
    .input(
      z.object({
        dieId: z.string().min(1),
        dieInstanceId: z.string().min(1).max(64).optional(),
        lines: z
          .array(
            z.object({
              lengthMm: z.number().int().positive().max(100_000),
              weightG: z.number().int().positive().max(10_000_000),
              pcs: z.number().int().positive().max(100_000),
            }),
          )
          .min(1)
          .max(MAX_RECEIPT_ROWS),
      }),
    )
    .query(async ({ ctx, input }) => ({ lines: await previewLines(ctx.db, ctx.companyId, input.dieId, input.dieInstanceId, input.lines) })),

  listGroups: companyProcedure
    .input(
      z.object({
        search: z.string().optional(),
        dieId: z.string().optional(),
        limit: z.number().min(1).max(100).default(50),
        offset: z.number().default(0),
      }),
    )
    .query(async ({ ctx, input }) => {
      const conditions = [eq(bundleGroup.companyId, ctx.companyId)];
      if (input.dieId) {
        conditions.push(eq(bundleGroup.dieId, input.dieId));
      }
      if (input.search) {
        const pattern = `%${input.search}%`;
        conditions.push(
          sql`(${bundleGroup.code} LIKE ${pattern} OR ${bundleGroup.purchaseOrderRef} LIKE ${pattern})`,
        );
      }

      const items = await ctx.db
        .select({
          id: bundleGroup.id,
          code: bundleGroup.code,
          dieId: bundleGroup.dieId,
          dieSeries: die.series,
          dieSectionCode: die.sectionCode,
          unit: bundleGroup.unit,
          purchaseOrderRef: bundleGroup.purchaseOrderRef,
          notes: bundleGroup.notes,
          createdAt: bundleGroup.createdAt,
          /** Who packed the session ("Packed by"); null once that user is deleted. */
          createdByName: user.name,
          // Void bundles are out of every packed figure (plant ruling RP11, as Today); the left join
          // keeps a session whose bundles are all void in the list, at 0.
          bundleCount: sql<number>`count(case when ${bundle.status} <> 'void' then ${bundle.id} end)`.as(
            "bundle_count",
          ),
          totalQuantity: sql<number>`coalesce(sum(case when ${bundle.status} <> 'void' then ${bundle.quantity} end), 0)`.as(
            "total_quantity",
          ),
          totalWeightG: sql<number>`coalesce(sum(case when ${bundle.status} <> 'void' then ${bundle.weightG} end), 0)`.as(
            "total_weight_g",
          ),
          totalLengthMm: sql<number>`coalesce(sum(case when ${bundle.status} <> 'void' then ${bundle.lengthMm} end), 0)`.as(
            "total_length_mm",
          ),
        })
        .from(bundleGroup)
        .innerJoin(
          die,
          and(eq(die.id, bundleGroup.dieId), eq(die.companyId, bundleGroup.companyId)),
        )
        .leftJoin(
          bundle,
          and(eq(bundle.groupId, bundleGroup.id), eq(bundle.companyId, bundleGroup.companyId)),
        )
        .leftJoin(user, eq(user.id, bundleGroup.createdBy))
        .where(and(...conditions))
        .groupBy(bundleGroup.id, die.series, die.sectionCode, user.name)
        .orderBy(desc(bundleGroup.createdAt))
        .limit(input.limit)
        .offset(input.offset);

      const totalRow = await ctx.db
        .select({ count: sql<number>`count(*)` })
        .from(bundleGroup)
        .where(and(...conditions));

      return {
        items,
        total: totalRow[0]?.count ?? 0,
      };
    }),

  getGroup: companyProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const group = await ctx.db.query.bundleGroup.findFirst({
        where: and(
          eq(bundleGroup.id, input.id),
          eq(bundleGroup.companyId, ctx.companyId),
        ),
      });
      if (!group) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Receipt not found" });
      }

      const dieRow = await ctx.db.query.die.findFirst({
        where: and(eq(die.id, group.dieId), eq(die.companyId, ctx.companyId)),
      });

      const bundles = await ctx.db
        .select()
        .from(bundle)
        .where(and(eq(bundle.companyId, ctx.companyId), eq(bundle.groupId, group.id)))
        .orderBy(asc(bundle.serial))
        .limit(500);

      // "Packed by" on the session page; null once that user is deleted.
      const packer = group.createdBy
        ? await ctx.db.select({ name: user.name }).from(user).where(eq(user.id, group.createdBy)).get()
        : undefined;

      // The session's packed figures leave void bundles out (RP11); the list above still has them.
      const totals = { bundles: 0, pieces: 0, weightG: 0 };
      for (const b of bundles) {
        if (b.status === "void") continue;
        totals.bundles += 1;
        totals.pieces += b.quantity;
        totals.weightG += b.weightG;
      }


      // D15: each bundle's band verdict, the same one `/b/$serial` shows.
      const bands = await bundleBandTones(
        ctx.db,
        ctx.companyId,
        bundles.map((b) => ({ dieId: b.dieId, dieInstanceId: b.dieInstanceId, kgPer12ftMilli: b.kgPer12ftMilli ?? kgPer12ftMilli(b), at: b.createdAt })),
      );
      return {
        group,
        die: dieRow ? await shownDie(ctx.db, dieRow) : null,
        bundles: bundles.map((b, i) => ({ ...b, band: bands[i]! })),
        totals,
        packedByName: packer?.name ?? null,
      };
    }),

  listBundles: companyProcedure
    .input(
      z.object({
        search: z.string().optional(),
        status: z.enum(bundleStatuses).optional(),
        dieId: z.string().optional(),
        groupId: z.string().optional(),
        // locationId, customerId, salesOrderId, plantStock, profileKind, packedFrom/To (lib/stockFilters.ts)
        ...stockFilterShape,
        limit: z.number().min(1).max(100).default(50),
        offset: z.number().default(0),
      }),
    )
    .query(async ({ ctx, input }) => {
      // Every filter but the status: the in-stock figure and the status breakdown use these (I-3).
      const filters: SQL[] = [];
      if (input.dieId) filters.push(eq(bundle.dieId, input.dieId));
      if (input.groupId) filters.push(eq(bundle.groupId, input.groupId));
      if (input.search) {
        const pattern = `%${input.search}%`;
        filters.push(sql`(${bundle.serial} LIKE ${pattern} OR ${bundle.poNumber} LIKE ${pattern} OR ${bundle.partyNo} LIKE ${pattern})`);
      }
      filters.push(...(await stockFilterConditions(ctx.db, ctx.companyId, input)));
      const conditions = [eq(bundle.companyId, ctx.companyId), ...(input.status ? [eq(bundle.status, input.status)] : []), ...filters];

      const items = await ctx.db
        .select({
          id: bundle.id,
          serial: bundle.serial,
          partyNo: bundle.partyNo,
          stickerStale: bundle.stickerStale,
          status: bundle.status,
          quantity: bundle.quantity,
          weightG: bundle.weightG,
          lengthMm: bundle.lengthMm,
          poNumber: bundle.poNumber,
          dieId: bundle.dieId,
          dieInstanceId: bundle.dieInstanceId,
          kgPer12ftMilli: bundle.kgPer12ftMilli,
          dieSeries: die.series,
          dieSectionCode: die.sectionCode,
          profileKind: die.profileKind,
          groupId: bundle.groupId,
          groupCode: bundleGroup.code,
          // Where the bundle is stacked (explorer High 14); null = no yard recorded (legacy).
          locationId: bundle.locationId,
          locationCode: location.code,
          // The order line it sits on now, as printed (`SO-12/1`), and whether it is plant stock.
          orderCode: sql<string | null>`case when ${salesOrder.number} is null then null else ${salesOrder.number} || '/' || ${salesOrderLine.lineNo} end`,
          plantStock: sql<number>`case when ${isPlantStockSql(ctx.companyId, { id: sql`${bundle.id}`, line: sql`${bundle.salesOrderLineId}` })} then 1 else 0 end`,
          createdAt: bundle.createdAt,
        })
        .from(bundle)
        .innerJoin(die, and(eq(die.id, bundle.dieId), eq(die.companyId, bundle.companyId)))
        .innerJoin(
          bundleGroup,
          and(eq(bundleGroup.id, bundle.groupId), eq(bundleGroup.companyId, bundle.companyId)),
        )
        .leftJoin(location, and(eq(location.id, bundle.locationId), eq(location.companyId, bundle.companyId)))
        .leftJoin(salesOrderLine, and(eq(salesOrderLine.id, bundle.salesOrderLineId), eq(salesOrderLine.companyId, bundle.companyId)))
        .leftJoin(salesOrder, and(eq(salesOrder.id, salesOrderLine.salesOrderId), eq(salesOrder.companyId, bundle.companyId)))
        .where(and(...conditions))
        .orderBy(desc(bundle.createdAt))
        .limit(input.limit)
        .offset(input.offset);

      const totalRow = await ctx.db
        .select({ count: sql<number>`count(*)` })
        .from(bundle)
        .where(and(...conditions));
      // Hollow / solid / semi over the whole filter, from the server (BACKLOG 36).
      const kindRows = await ctx.db
        .select({
          kind: die.profileKind,
          bundles: sql<number>`count(*)`,
          pcs: sql<number>`coalesce(sum(${bundle.quantity}), 0)`,
          weightG: sql<number>`coalesce(sum(${bundle.weightG}), 0)`,
        })
        .from(bundle)
        .innerJoin(die, and(eq(die.id, bundle.dieId), eq(die.companyId, bundle.companyId)))
        .where(and(...conditions))
        .groupBy(die.profileKind);

      // D15: the stock Bundles list shows the same band verdict as `/b/$serial`.
      const bands = await bundleBandTones(
        ctx.db,
        ctx.companyId,
        items.map((b) => ({ dieId: b.dieId, dieInstanceId: b.dieInstanceId, kgPer12ftMilli: b.kgPer12ftMilli ?? kgPer12ftMilli(b), at: b.createdAt })),
      );
      // The listed bundles per status (Bundles "All" shows the breakdown) and the one in-stock figure.
      const statusRows = await ctx.db
        .select({
          status: bundle.status,
          bundles: sql<number>`count(*)`,
          pcs: sql<number>`coalesce(sum(${bundle.quantity}), 0)`,
          weightG: sql<number>`coalesce(sum(${bundle.weightG}), 0)`,
        })
        .from(bundle)
        .where(and(eq(bundle.companyId, ctx.companyId), ...filters))
        .groupBy(bundle.status);
      const byStatus = Object.fromEntries(
        bundleStatuses.map((st) => {
          const r = statusRows.find((x) => x.status === st);
          return [st, { bundles: Number(r?.bundles ?? 0), pcs: Number(r?.pcs ?? 0), weightG: Number(r?.weightG ?? 0) }];
        }),
      ) as Record<(typeof bundleStatuses)[number], StockSum>;
      const listed = (input.status ? [input.status] : [...bundleStatuses]).reduce<StockSum>(
        (acc, st) => ({ bundles: acc.bundles + byStatus[st].bundles, pcs: acc.pcs + byStatus[st].pcs, weightG: acc.weightG + byStatus[st].weightG }),
        { bundles: 0, pcs: 0, weightG: 0 },
      );
      const codes = await bundleCodes(ctx.db, ctx.companyId, items);
      return {
        // `code` opens this bundle: its number, or its own address when another bundle has the same number.
        items: items.map((b, i) => ({ ...b, code: codes.get(b.id)!, plantStock: Number(b.plantStock) === 1, band: bands[i]! })),
        total: totalRow[0]?.count ?? 0,
        /** Σ of the listed bundles (every status the filter shows). */
        totals: listed,
        kindTotals: foldKindTotals(kindRows),
        byStatus,
        stock: await stockPosition(ctx.db, ctx.companyId, filters),
      };
    }),

  /**
   * The label sheet (explorer High 13): everything a printed bundle label shows, for a whole packing
   * session or a few bundles, so the screen can lay out an A4 sticker sheet for the browser to print
   * when no label printer is connected. Same variables as the printer path (`loadPackLabelVariables`).
   * Void bundles are left out. At most 200 labels.
   */
  labelSheet: companyProcedure
    .input(
      z
        .object({
          groupId: z.string().min(1).max(64).optional(),
          bundleIds: z.array(z.string().min(1).max(64)).min(1).max(200).optional(),
        })
        .refine((v) => Boolean(v.groupId) !== Boolean(v.bundleIds), { message: "Give a packing session or bundle ids" }),
    )
    .query(async ({ ctx, input }) => {
      const rows = input.groupId
        ? await ctx.db
            .select()
            .from(bundle)
            .where(and(eq(bundle.companyId, ctx.companyId), eq(bundle.groupId, input.groupId)))
            .orderBy(asc(bundle.serial))
            .limit(200)
        : await mapInChunks(input.bundleIds!, (ids) =>
            ctx.db.select().from(bundle).where(and(eq(bundle.companyId, ctx.companyId), inArray(bundle.id, ids))),
          );
      const live = rows.filter((b) => b.status !== "void");
      if (input.groupId && rows.length === 0) {
        const [g] = await ctx.db
          .select({ id: bundleGroup.id })
          .from(bundleGroup)
          .where(and(eq(bundleGroup.id, input.groupId), eq(bundleGroup.companyId, ctx.companyId)))
          .limit(1);
        if (!g) throw new TRPCError({ code: "NOT_FOUND", message: "Receipt not found" });
      }
      const dieIds = [...new Set(live.map((b) => b.dieId))];
      const dies = await mapInChunks(dieIds, (ids) =>
        ctx.db
          .select({ id: die.id, series: die.series, sectionCode: die.sectionCode, name: die.name })
          .from(die)
          .where(and(eq(die.companyId, ctx.companyId), inArray(die.id, ids))),
      );
      const dieById = new Map(dies.map((d) => [d.id, d]));
      const [co] = await ctx.db.select({ name: company.name, settings: company.settings }).from(company).where(eq(company.id, ctx.companyId)).limit(1);
      const letterhead = readFloorSettings(co?.settings).letterhead;
      const sorted = live.sort((a, c) => a.serial.localeCompare(c.serial, "en", { numeric: true }));
      // m-4: every label's cast, order line and QR in a few batched reads, not ~4 queries per bundle.
      const allVars = await loadPackLabelVariablesMany(ctx.db, ctx.companyId, sorted);
      const labels = sorted.map((b, i) => {
        const vars = allVars[i]!;
        const d = dieById.get(b.dieId);
        return {
          bundleId: b.id,
          serial: b.serial,
          partyNo: vars.partyNo,
          qr: vars.qr,
          cast: vars.cast,
          salesOrder: vars.salesOrder,
          standard: vars.standard,
          cml: vars.cml,
          showLogo: vars.showLogo === "1",
          sectionCode: d?.sectionCode ?? "",
          series: d?.series ?? "",
          dieName: d?.name ?? null,
          weightG: b.weightG,
          pieces: b.quantity,
          lengthMm: b.lengthMm,
          kgPer12ftMilli: b.kgPer12ftMilli ?? kgPer12ftMilli(b),
          poNumber: b.poNumber,
          packedAt: b.createdAt,
        };
      });
      return { company: { name: letterhead.legalName || co?.name || "" }, labels };
    }),

  /**
   * The stickers were printed (the label sheet's Print): their "needs reprint" flag clears (final explore
   * round 1, I3). Only the caller's plant, only bundles that carried the flag. The label printer path
   * clears it itself when the job is accepted.
   */
  labelsPrinted: actionProcedure("bundle.pack")
    .input(z.object({ bundleIds: z.array(z.string().min(1).max(64)).min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      let cleared = 0;
      for (let i = 0; i < input.bundleIds.length; i += 80) {
        const done = await ctx.db
          .update(bundle)
          .set({ stickerStale: false })
          .where(and(eq(bundle.companyId, ctx.companyId), eq(bundle.stickerStale, true), inArray(bundle.id, input.bundleIds.slice(i, i + 80))))
          .returning({ id: bundle.id });
        cleared += done.length;
      }
      return { cleared };
    }),

  getBundle: companyProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const row = await ctx.db.query.bundle.findFirst({
        where: and(eq(bundle.id, input.id), eq(bundle.companyId, ctx.companyId)),
      });
      return loadBundleDetail(ctx.db, ctx.companyId, row);
    }),

  getBySerial: companyProcedure
    .input(z.object({ serial: z.string().min(1).max(200) }))
    .query(async ({ ctx, input }) => {
      // Never a silent pick: a number two bundles share is refused, and each has its own address.
      const row = await bundleBySerial(ctx.db, ctx.companyId, input.serial);
      return loadBundleDetail(ctx.db, ctx.companyId, row ?? undefined);
    }),

  /**
   * Weight, pieces or cut length typed wrong on a bundle already saved: the same bundle and number, new
   * figures. The ledger takes the old kg out and puts the new kg in (it is never edited). Only stock in
   * the yard that is on no load and in no oven; the packer corrects their own bundles, a supervisor any.
   * A bundle that left on a completed dispatch and came back is never corrected: that dispatch, its packing
   * list and an undo of the return all read the bundle's own figures. Void it and pack it again instead.
   * The figures it already has answer success and write nothing, so a retry is safe.
   */
  correct: actionProcedure("bundle.pack")
    .input(bundleRowSchema.omit({ recutReason: true }).extend({ id: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      const [b] = await ctx.db.select().from(bundle).where(and(eq(bundle.id, input.id), eq(bundle.companyId, ctx.companyId))).limit(1);
      if (!b) throw new TRPCError({ code: "NOT_FOUND", message: "Bundle not found" });
      const me = { company: { role: ctx.role }, isPlatformAdmin: false, platformRole: null };
      if (b.createdBy !== ctx.session.user.id && !can(me, "bundle.restore")) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only the person who packed this bundle or a supervisor can change it" });
      }
      const poNumber = input.poNumber === undefined ? b.poNumber : input.poNumber;
      const answer = { id: b.id, serial: b.serial, partyNo: b.partyNo, kgPer12ftMilli: kgPer12ftMilli(input) };
      if (b.status === "available" && b.weightG === input.weightG && b.quantity === input.quantity && b.lengthMm === input.lengthMm && b.poNumber === poNumber) {
        return { ...answer, changed: false };
      }
      if (b.historical || b.status !== "available") {
        const codes = await holdingDispatchCodes(ctx.db, ctx.companyId, [b]);
        throw new TRPCError({ code: "BAD_REQUEST", message: b.historical ? `Bundle ${b.serial} is FCMS sold history; it never changes` : bundleBlockReason(b, codes) });
      }
      // Held for a customer's order: what that order was promised doesn't change under it (the serverSeq guard covers a hold that lands meanwhile).
      if (b.heldForLineId) throw new TRPCError({ code: "BAD_REQUEST", message: `Bundle ${b.serial} is held for an order; release the hold first` });
      const itemOn = (status: SQL) => sql`exists (select 1 from dispatch_item di join dispatch d on d.id = di.dispatch_id and d.company_id = di.company_id where di.company_id = ${ctx.companyId} and di.bundle_id = ${b.id} and d.deleted_at is null and ${status})`;
      const onLoad = itemOn(sql`d.status in ('draft', 'reserved')`);
      const leftBefore = itemOn(sql`d.status = 'completed'`);
      const standing = async () => (await ctx.db.all<{ onLoad: number; leftBefore: number }>(sql`select ${onLoad} as "onLoad", ${leftBefore} as "leftBefore"`))[0]!;
      const cameBack = () => new TRPCError({ code: "BAD_REQUEST", message: `Bundle ${b.serial} left on a dispatch and came back. Void it and pack it again to change its figures.` });
      if ((await standing()).leftBefore) throw cameBack();
      const [weight] = receiptWeights([input], await scaleConfigured(ctx.db, ctx.companyId));
      const aged = (await openBundleRows(ctx.db, ctx.companyId, [b.id])).get(b.id);
      if (aged) throw ageingRefusal(aged.status === "held" ? "bundle_ageing_held" : "bundle_in_ageing", { serial: b.serial, batch: aged.batchNumber });

      // Pieces come off, or go back on, the trolley line they were packed from.
      const trolley = b.ageingRowId ? await readAgeingRow(ctx.db, ctx.companyId, b.ageingRowId) : null;
      const fromLine = trolley && trolley.source !== "bundle" ? trolley : null;
      if (fromLine && input.lengthMm > fromLine.lengthMm) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "A bundle can't be longer than the trolley row's cut length" });
      }
      const morePcs = input.quantity - b.quantity;
      if (fromLine && morePcs > 0) assertAgeingDraw(fromLine, morePcs, b.castId);

      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      const at = clockNow();
      const voucherId = crypto.randomUUID();
      const userId = ctx.session.user.id;
      const posting: PostingCtx = { db: ctx.db, companyId: ctx.companyId, userId, seq, postedAt: at };
      const audit = { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation };
      const recut = Boolean(fromLine && input.lengthMm < fromLine.lengthMm);
      try {
        await atomicBatch(ctx.db, [
          // Out with the old kg before the UPDATE, in with the new kg after it.
          correctionOutRow(posting, { bundleId: b.id, voucherId, readSeq: b.serverSeq, reason: "Corrected" }),
          ctx.db
            .update(bundle)
            .set({
              weightG: input.weightG,
              quantity: input.quantity,
              lengthMm: input.lengthMm,
              poNumber,
              kgPer12ftMilli: answer.kgPer12ftMilli,
              ...weight!,
              recut,
              recutReason: recut ? b.recutReason : null,
              // The label on the bundle carries the old figures until the new one prints.
              stickerStale: true,
              serverSeq: seq,
              updatedAt: at,
            })
            .where(and(eq(bundle.id, b.id), eq(bundle.companyId, ctx.companyId), eq(bundle.status, "available"), eq(bundle.serverSeq, b.serverSeq), sql`not ${onLoad}`, sql`not ${leftBefore}`)),
          batchAbortUnlessOn(ctx.db, bundle, sql`exists (select 1 from ${bundle} cb where cb.id = ${b.id} and cb.company_id = ${ctx.companyId} and cb.server_seq = ${seq})`),
          restoreRows(posting, { bundleId: b.id, voucherId, reason: "Corrected" }),
          ...(fromLine && morePcs > 0
            ? drawAgeingRowStatements(ctx.db, ctx.companyId, fromLine.id, morePcs, { batchId: fromLine.batchId, seq, userId, groupId: b.groupId, audit })
            : []),
          ...(fromLine && morePcs < 0 ? returnPiecesStatements(ctx.db, ctx.companyId, fromLine.id, -morePcs, seq) : []),
          auditInsert(audit, {
            action: "bundle.correct",
            subjectType: "bundle",
            subjectId: b.id,
            meta: {
              before: { weightG: b.weightG, quantity: b.quantity, lengthMm: b.lengthMm, poNumber: b.poNumber },
              after: { weightG: input.weightG, quantity: input.quantity, lengthMm: input.lengthMm, poNumber },
              ...(weight!.weightOverrideReason ? { reason: weight!.weightOverrideReason } : {}),
            },
          }),
        ]);
      } catch (e) {
        if (isBatchAbortOn(e, "bundle")) {
          const now = await standing();
          // On a load now is the nearer reason; a load that has left and come back is the other.
          if (now.leftBefore && !now.onLoad) throw cameBack();
          throw new TRPCError(
            now.onLoad
              ? { code: "BAD_REQUEST", message: `Bundle ${b.serial} is on a dispatch; take it off the dispatch first` }
              : { code: "CONFLICT", message: `Bundle ${b.serial} changed meanwhile. Open it again.` },
          );
        }
        if (fromLine && isPackAbort(e)) throw await ageingDrawRaceRefusal(ctx.db, ctx.companyId, fromLine.id);
        throw e;
      }
      return { ...answer, changed: true };
    }),

  transitionStatus: actionProcedure("bundle.void")
    .input(
      z.object({
        id: z.string(),
        toStatus: z.enum(bundleStatuses),
        reason: z.string().max(500).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const existing = await ctx.db.query.bundle.findFirst({
        where: and(eq(bundle.id, input.id), eq(bundle.companyId, ctx.companyId)),
      });
      if (!existing) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Bundle not found" });
      }
      // FCMS sold history never goes back to stock and is never voided, whatever its status reads.
      if (existing.historical) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Bundle ${existing.serial} is FCMS sold history; its status never changes` });
      }

      // Reserved/dispatched bundles belong to the dispatch flow; say who holds them.
      if (
        input.toStatus !== existing.status &&
        (existing.status === "reserved" || existing.status === "dispatched")
      ) {
        const codes = await holdingDispatchCodes(ctx.db, ctx.companyId, [existing]);
        throw new TRPCError({ code: "BAD_REQUEST", message: bundleBlockReason(existing, codes) });
      }
      assertTransitionAllowed(existing.status, input.toStatus);
      const me = { company: { role: ctx.role }, isPlatformAdmin: false, platformRole: null };
      if (input.toStatus !== "void" && !can(me, "bundle.restore")) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You don't have permission to do that" });
      }
      // The packer's void always says why; the supervisor's old clients may still send none.
      if (input.toStatus === "void" && !can(me, "bundle.restore") && !input.reason?.trim()) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Say why this bundle is void" });
      }

      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      const eventId = crypto.randomUUID();
      const posting: PostingCtx = {
        db: ctx.db,
        companyId: ctx.companyId,
        userId: ctx.session.user.id,
        seq,
        postedAt: clockNow(),
      };
      // Void reverses the pack row; restore packs again. Voucher = the status event. Runs after
      // the UPDATE and lands only if it did (lib/ledger.ts).
      const ledgerPosting =
        input.toStatus === "void"
          ? voidRows(posting, { bundleId: existing.id, voucherId: eventId, reason: input.reason ?? null })
          : restoreRows(posting, { bundleId: existing.id, voucherId: eventId, reason: input.reason ?? null });

      // A bundle in the oven or held in ageing is not voided from here: the trolley owns it (W3-AG-S).
      if (input.toStatus === "void") {
        const open = (await openBundleRows(ctx.db, ctx.companyId, [existing.id])).get(existing.id);
        if (open && (open.status === "pending" || open.status === "held")) throw ageingRefusal(open.status === "held" ? "bundle_ageing_held" : "bundle_in_ageing", { serial: existing.serial, batch: open.batchNumber });
      }
      // D6 + Q60-A (review C1): a bundle packed from a trolley row gives its pieces back on void while the
      // row's batch is open; once closed, the void writes them off as loose aged stock (batch untouched).
      // Its own whole-bundle row never moves.
      const ageingRestore =
        existing.ageingRowId && (await ageingTablesExist(ctx.db))
          ? restoreAgeingRowStatements(ctx.db, {
              companyId: ctx.companyId,
              bundleId: existing.id,
              ageingRowId: existing.ageingRowId,
              seq,
              to: input.toStatus === "void" ? "void" : "available",
              userId: ctx.session.user.id,
              reason: input.reason ?? null,
              audit: { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
            })
          : [];

      // D17: voiding a held bundle releases its hold (audited `order.release`, reason `voided`).
      const voiding = input.toStatus === "void";
      const holdRelease = voiding
        ? await releaseOnVoidStatements(
            { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
            existing.id,
            and(eq(bundle.companyId, ctx.companyId), eq(bundle.id, existing.id), eq(bundle.status, "void"), eq(bundle.serverSeq, seq)),
          )
        : [];

      try {
        await atomicBatch(ctx.db, [
          ctx.db
            .update(bundle)
            .set({ status: input.toStatus, serverSeq: seq, ...(voiding ? { heldForLineId: null, heldAt: null } : {}) })
            // Status predicate (audit S6): a dispatch that reserved the bundle
            // after our read must not have its hold overwritten by a void.
            .where(
              and(
                eq(bundle.companyId, ctx.companyId),
                eq(bundle.id, existing.id),
                eq(bundle.status, existing.status),
              ),
            ),
          ledgerPosting,
          ...ageingRestore,
          ...holdRelease,
          ctx.db.insert(bundleStatusEvent).values({
            id: eventId,
            companyId: ctx.companyId,
            bundleId: existing.id,
            fromStatus: existing.status,
            toStatus: input.toStatus,
            reason: input.reason ?? null,
            actorId: ctx.session.user.id,
          }),
          auditInsert(
            { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
            {
              action: "bundle.transition",
              subjectType: "bundle",
              subjectId: existing.id,
              meta: {
                from: existing.status,
                to: input.toStatus,
                reason: input.reason ?? null,
              },
            },
          ),
        ]);
      } catch (e) {
        // Restoring a bundle whose pieces went back on the trolley line, when that line no longer has them.
        if (existing.ageingRowId && isPackAbort(e)) throw await ageingDrawRaceRefusal(ctx.db, ctx.companyId, existing.ageingRowId);
        throw e;
      }
      if (voiding) await cancelVoidedLabels(ctx.db, ctx.companyId, sql`${existing.id}`);

      return { success: true };
    }),

  stockSummary: companyProcedure
    .input(
      z.object({
        status: z.enum(bundleStatuses).default("available"),
        // The same filters as the Lengths, Yards and Bundles tabs (FP-PK-08).
        ...stockFilterShape,
      }),
    )
    .query(async ({ ctx, input }) => {
      const filters = await stockFilterConditions(ctx.db, ctx.companyId, input);
      const rows = await ctx.db
        .select({
          dieId: bundle.dieId,
          dieSeries: die.series,
          dieSectionCode: die.sectionCode,
          dieName: die.name,
          // The die's weight band (grams per 12 ft): the Stock section block shows it (Task 21).
          dieWeightMinG: shownRangeSql().min,
          dieWeightMaxG: shownRangeSql().max,
          bundleCount: sql<number>`count(*)`.as("bundle_count"),
          totalQuantity: sql<number>`coalesce(sum(${bundle.quantity}), 0)`.as("total_quantity"),
          totalWeightG: sql<number>`coalesce(sum(${bundle.weightG}), 0)`.as("total_weight_g"),
          totalLengthMm: sql<number>`coalesce(sum(${bundle.lengthMm}), 0)`.as("total_length_mm"),
        })
        .from(bundle)
        .innerJoin(die, and(eq(die.id, bundle.dieId), eq(die.companyId, bundle.companyId)))
        .where(and(eq(bundle.companyId, ctx.companyId), eq(bundle.status, input.status), ...filters))
        .groupBy(bundle.dieId, die.series, die.sectionCode, die.name, die.weightMinG, die.weightMaxG, die.rangeDeclared)
        .orderBy(asc(die.series), asc(die.sectionCode));

      const totals = rows.reduce(
        (acc, row) => ({
          bundleCount: acc.bundleCount + Number(row.bundleCount),
          totalQuantity: acc.totalQuantity + Number(row.totalQuantity),
          totalWeightG: acc.totalWeightG + Number(row.totalWeightG),
          totalLengthMm: acc.totalLengthMm + Number(row.totalLengthMm),
        }),
        { bundleCount: 0, totalQuantity: 0, totalWeightG: 0, totalLengthMm: 0 },
      );

      // The Sections tab's figures (in stock = available, held, hollow / solid / semi) from the server (I-3).
      return { items: rows, totals, stock: await stockPosition(ctx.db, ctx.companyId, filters) };
    }),

  /**
   * Bulk-import bundles from a CSV / JSON file (typically migrating from a
   * legacy system). Each row identifies its die by (series, sectionCode);
   * bundles for the same die land in a single auto-created `LEGACY-…` bundle
   * group, lazily allocated on first use and reused on subsequent imports.
   *
   * This is intentionally separate from `createReceipt` — production receipts
   * are operator workflow with PO refs, units, etc.; legacy bundles are a
   * "just put these on the shelf" data-migration tool.
   */
  bulkImport: actionProcedure("bundle.import")
    .input(
      z.object({
        rows: z
          .array(bundleImportRowSchema)
          .min(1, "At least one row is required")
          .max(2000, "Max 2000 bundles per import — split larger files into batches"),
        /** Same id, same rows: a resend answers `replayed` instead of adding the bundles twice (lib/importReplay). */
        clientRequestId: clientRequestIdSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // 0. A chunk sent again (lost reply, same sheet picked again) must never add its bundles twice.
      const rowIds = input.clientRequestId
        ? await requestRowIds(ctx.companyId, "bundle.import", input.clientRequestId, input.rows.length)
        : null;
      const landed = async (ids: string[]) =>
        replayState(
          ids,
          (
            await ctx.db
              .select({ id: bundle.id })
              .from(bundle)
              .where(and(eq(bundle.companyId, ctx.companyId), inArray(bundle.id, replayProbe(ids))))
          ).map((r) => r.id),
        );
      // The new bundles' ids in input order (the merge records what it wrote, plan A5).
      const ids = rowIds ?? input.rows.map(() => crypto.randomUUID());
      const replayed = {
        success: true,
        replayed: true,
        bundleCount: input.rows.length,
        dieCount: 0,
        newDies: 0,
        newGroups: 0,
        reusedGroups: 0,
        ids,
      } as const;
      if (rowIds) {
        const state = await landed(rowIds);
        if (state === "replayed") return replayed;
        if (state === "conflict") throw new TRPCError(REQUEST_ID_CONFLICT);
      }

      // 0b. Old bundle ids: each once in the call and not already linked to a bundle.
      const legacyIds = input.rows.map((row) => row.legacyId).filter((v): v is string => !!v);
      if (legacyIds.length > 0) {
        const twice = legacyIds.find((v, i) => legacyIds.indexOf(v) !== i);
        if (twice) throw new TRPCError({ code: "BAD_REQUEST", message: `Old bundle id ${twice} is on two rows` });
        const linked = await mapInChunks([...new Set(legacyIds)], (part) =>
          ctx.db
            .select({ legacyId: legacyBundleMap.legacyId })
            .from(legacyBundleMap)
            .where(and(eq(legacyBundleMap.companyId, ctx.companyId), inArray(legacyBundleMap.legacyId, part))),
        );
        if (linked.length > 0) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `Old bundle id ${linked[0]!.legacyId} is already in orrn` });
        }
      }

      // 1. Resolve every (series, sectionCode) in the file to a die id.
      //    Build a Set of unique keys first so a 2000-row file with 5 distinct
      //    dies hits the DB once per die rather than once per row. While
      //    walking the rows we also track the weight min/max per die-key so
      //    any die we have to auto-create gets a sensible initial range
      //    derived from the bundles being imported, rather than `0..0`.
      const uniqueDieKeys = new Map<string, { series: string; sectionCode: string }>();
      const weightRangeByKey = new Map<string, { min: number; max: number }>();
      for (const row of input.rows) {
        const key = `${row.dieSeries}::${row.dieSectionCode}`;
        if (!uniqueDieKeys.has(key)) {
          uniqueDieKeys.set(key, { series: row.dieSeries, sectionCode: row.dieSectionCode });
        }
        const range = weightRangeByKey.get(key);
        if (range) {
          if (row.weightG < range.min) range.min = row.weightG;
          if (row.weightG > range.max) range.max = row.weightG;
        } else {
          weightRangeByKey.set(key, { min: row.weightG, max: row.weightG });
        }
      }

      const dieKeyToId = new Map<string, { id: string; series: string; sectionCode: string }>();
      const keysToCreate: Array<{ series: string; sectionCode: string }> = [];
      const archivedKeys: string[] = [];
      for (const [key, { series, sectionCode }] of uniqueDieKeys) {
        // Look up by the natural key WITHOUT a `deletedAt` filter so we can
        // tell "doesn't exist yet" apart from "exists but was soft-deleted".
        // The latter is a hard error: the unique index is on
        // (companyId, series, sectionCode) regardless of deletedAt, so we'd
        // hit a constraint violation if we tried to auto-create over it, and
        // silently resurrecting a die the operator retired is the wrong call.
        const dieRow = await ctx.db.query.die.findFirst({
          where: and(
            eq(die.companyId, ctx.companyId),
            eq(die.series, series),
            eq(die.sectionCode, sectionCode),
          ),
          columns: { id: true, series: true, sectionCode: true, deletedAt: true },
        });
        if (!dieRow) {
          keysToCreate.push({ series, sectionCode });
          continue;
        }
        if (dieRow.deletedAt) {
          archivedKeys.push([series, sectionCode].filter(Boolean).join(" / "));
          continue;
        }
        dieKeyToId.set(key, {
          id: dieRow.id,
          series: dieRow.series,
          sectionCode: dieRow.sectionCode,
        });
      }

      if (archivedKeys.length > 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Die${archivedKeys.length === 1 ? "" : "s"} previously deleted: ${archivedKeys
            .slice(0, 5)
            .join(", ")}${archivedKeys.length > 5 ? ` (+${archivedKeys.length - 5} more)` : ""}. Bundles can't be imported into a deleted die; remove those rows (bundle.importCheck lists them).`,
        });
      }

      const noSeries = keysToCreate.filter((k) => k.series === "").map((k) => k.sectionCode);
      if (noSeries.length > 0 && (await codesUnderASeries(ctx.db, ctx.companyId, noSeries)).size > 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: SERIES_NEEDED_MESSAGE });
      }

      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      const userId = ctx.session.user.id;
      const statements: SqliteBatchItem[] = [];

      // 2. Auto-create any dies that don't exist yet. The natural key
      //    (series, sectionCode) stays exactly as the operator imported it so
      //    subsequent imports — and a later real dies-catalog import — match
      //    the same row. The "legacy" marker lives in the `name` field so it
      //    stands out on the dies index page without polluting the natural
      //    key. Weight min/max default to the range observed in this import;
      //    dimensions are empty and notes prompt operators to fill in the
      //    real values before producing new receipts against the die.
      const newDieIds: string[] = [];
      for (const { series, sectionCode } of keysToCreate) {
        const dieId = crypto.randomUUID();
        const range = weightRangeByKey.get(`${series}::${sectionCode}`) ?? { min: 0, max: 0 };
        statements.push(
          ctx.db.insert(die).values({
            id: dieId,
            companyId: ctx.companyId,
            serverSeq: seq,
            series,
            sectionCode,
            name: `LEGACY · ${[series, sectionCode].filter(Boolean).join(" / ")}`,
            dimensions: {},
            weightMinG: range.min,
            weightMaxG: range.max,
            // Read off the packed bundles, so it is a guess and not a tier (screens say none is known).
            rangeDeclared: false,
            status: "active",
            notes:
              "Auto-created from a bulk bundle import. Review the weight range and add dimensions before producing new receipts against this die.",
          }),
        );
        dieKeyToId.set(`${series}::${sectionCode}`, { id: dieId, series, sectionCode });
        newDieIds.push(dieId);
      }

      // 3. For every die used in this import, find-or-create its legacy group.
      //    A single (companyId, dieId) can have at most ONE legacy group; if
      //    one exists we append to it so the receipts list doesn't explode
      //    after repeated imports.
      const dieIds = Array.from(dieKeyToId.values()).map((d) => d.id);

      // Chunked: a 2000-row import can touch far more than 100 dies.
      const existingLegacyGroups = await mapInChunks(dieIds, (ids) =>
        ctx.db
          .select({
            id: bundleGroup.id,
            code: bundleGroup.code,
            dieId: bundleGroup.dieId,
          })
          .from(bundleGroup)
          .where(
            and(
              eq(bundleGroup.companyId, ctx.companyId),
              inArray(bundleGroup.dieId, ids),
              like(bundleGroup.code, `${LEGACY_GROUP_PREFIX}-%`),
            ),
          ),
      );

      const dieIdToGroup = new Map<string, { id: string; code: string }>();
      for (const g of existingLegacyGroups) {
        // First match wins — we expect at most one per (companyId, dieId).
        if (!dieIdToGroup.has(g.dieId)) {
          dieIdToGroup.set(g.dieId, { id: g.id, code: g.code });
        }
      }

      // A request creates several groups but consumes only one company sequence value. Start beyond
      // every existing numeric suffix so the next import cannot overlap this request's range.
      let nextLegacySuffix = seq;
      const allLegacyGroups = await ctx.db
        .select({ code: bundleGroup.code })
        .from(bundleGroup)
        .where(and(eq(bundleGroup.companyId, ctx.companyId), like(bundleGroup.code, `${LEGACY_GROUP_PREFIX}-%`)));
      for (const group of allLegacyGroups) {
        const match = /^LEGACY-(\d+)$/.exec(group.code);
        if (match) nextLegacySuffix = Math.max(nextLegacySuffix, Number(match[1]) + 1);
      }
      const newGroups: Array<{
        id: string;
        code: string;
        dieId: string;
      }> = [];
      for (const dieRow of dieKeyToId.values()) {
        if (dieIdToGroup.has(dieRow.id)) continue;
        const code = `${LEGACY_GROUP_PREFIX}-${String(nextLegacySuffix).padStart(6, "0")}`;
        nextLegacySuffix += 1;
        const groupId = crypto.randomUUID();
        dieIdToGroup.set(dieRow.id, { id: groupId, code });
        newGroups.push({ id: groupId, code, dieId: dieRow.id });
        statements.push(
          ctx.db.insert(bundleGroup).values({
            id: groupId,
            companyId: ctx.companyId,
            serverSeq: seq,
            code,
            dieId: dieRow.id,
            unit: LEGACY_GROUP_UNIT,
            purchaseOrderRef: null,
            notes: LEGACY_GROUP_NOTES,
            createdBy: userId,
          }),
        );
      }

      // 5. For each existing legacy group we're appending to, find the highest
      //    serial index so we can continue numbering without collisions. New
      //    groups start at 1.
      const existingDieIdsAppendedTo = Array.from(dieIdToGroup.keys()).filter(
        (id) => !newGroups.some((g) => g.dieId === id),
      );
      const groupIdToNextIdx = new Map<string, number>();
      for (const g of newGroups) {
        groupIdToNextIdx.set(g.id, 1);
      }
      for (const dieId of existingDieIdsAppendedTo) {
        const group = dieIdToGroup.get(dieId)!;
        groupIdToNextIdx.set(group.id, (await lastLegacySerial(ctx, group)) + 1);
      }

      // 6. Build the bundle + status event rows.
      const now = clockNow();
      const bundleRows: Array<typeof bundle.$inferInsert> = [];
      const eventRows: Array<typeof bundleStatusEvent.$inferInsert> = [];

      for (const [rowIndex, row] of input.rows.entries()) {
        const dieRow = dieKeyToId.get(`${row.dieSeries}::${row.dieSectionCode}`)!;
        const group = dieIdToGroup.get(dieRow.id)!;
        const idx = groupIdToNextIdx.get(group.id)!;
        groupIdToNextIdx.set(group.id, idx + 1);

        const bundleId = ids[rowIndex]!;
        bundleRows.push({
          id: bundleId,
          companyId: ctx.companyId,
          serverSeq: seq,
          groupId: group.id,
          dieId: dieRow.id,
          serial: formatBundleSerial(group.code, idx),
          quantity: row.quantity,
          weightG: row.weightG,
          lengthMm: row.lengthMm,
          poNumber: row.poNumber ?? null,
          status: "available",
          kgPer12ftMilli: kgPer12ftMilli(row),
          numberStyle: "legacy",
          createdBy: userId,
        });
        eventRows.push({
          id: crypto.randomUUID(),
          companyId: ctx.companyId,
          bundleId,
          fromStatus: null,
          toStatus: "available",
          reason: "legacy-import",
          actorId: userId,
          at: now,
        });
      }

      // 7. Chunk-insert everything in a single atomic batch. Imported stock is taken onto the
      //    ledger with an opening voucher; its place is unknown until it is moved.
      const openingVoucherId = crypto.randomUUID();
      pushChunkedInserts(statements, (rows) => ctx.db.insert(bundle).values(rows), bundleRows);
      statements.push(newNumbersGuard(ctx.db, ctx.companyId, seq));
      pushChunkedInserts(statements, (rows) => ctx.db.insert(bundleStatusEvent).values(rows), eventRows);
      pushChunkedInserts(
        statements,
        (rows) => ctx.db.insert(legacyBundleMap).values(rows),
        input.rows.flatMap((row, i) =>
          row.legacyId
            ? [{ id: crypto.randomUUID(), companyId: ctx.companyId, serverSeq: seq, legacyId: row.legacyId, bundleId: ids[i]!, createdBy: userId }]
            : [],
        ),
      );
      statements.push(
        ...packRows(
          { db: ctx.db, companyId: ctx.companyId, userId, seq, postedAt: now },
          { type: "opening", id: openingVoucherId },
          bundleRows.map((b) => ({ id: b.id!, weightG: b.weightG, locationId: null })),
        ),
      );

      statements.push(
        auditInsert(
          { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
          {
            action: "bundle.import",
            subjectType: "bundle_group",
            meta: {
              bundleCount: bundleRows.length,
              dieCount: dieKeyToId.size,
              newDies: newDieIds.length,
              newGroups: newGroups.length,
              reusedGroups: existingDieIdsAppendedTo.length,
              openingVoucherId,
              ...(legacyIds.length > 0 ? { legacyIds: legacyIds.length } : {}),
              ...sourceMeta(ctx),
            },
          },
        ),
      );

      try {
        await atomicBatch(ctx.db, statements);
      } catch (error) {
        // An identical request that landed a moment earlier: its bundle ids are taken, so this
        // whole batch rolled back. Answer as a replay; anything else is a real failure.
        if (rowIds && (await landed(rowIds)) === "replayed") return replayed;
        if (isNumberTaken(error)) throw numberTaken();
        throw error;
      }

      return {
        success: true,
        replayed: false,
        bundleCount: bundleRows.length,
        dieCount: dieKeyToId.size,
        newDies: newDieIds.length,
        newGroups: newGroups.length,
        reusedGroups: existingDieIdsAppendedTo.length,
        ids,
      };
    }),

  /**
   * Read-only check before an old-bundles sheet is saved: which of its dies
   * (series, section code) were deleted. `bulkImport` refuses a whole chunk
   * that names one, so the sheet turns those rows into problem rows first
   * instead of stopping part-way (T25 fix round 1).
   */
  importCheck: actionProcedure("bundle.import")
    .input(
      z.object({
        dies: z
          .array(z.object({ series: z.string().max(500), sectionCode: z.string().min(1).max(500) }))
          .min(1, "At least one die is required")
          .max(2000, "Max 2000 dies per check"),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const key = (d: { series: string; sectionCode: string }) => `${d.series}\u0000${d.sectionCode}`;
      const codes = [...new Set(input.dies.map((d) => d.sectionCode))];
      const found = await mapInChunks(codes, (slice) =>
        ctx.db
          .select({ series: die.series, sectionCode: die.sectionCode, deletedAt: die.deletedAt })
          .from(die)
          .where(and(eq(die.companyId, ctx.companyId), inArray(die.sectionCode, slice))),
      );
      const asked = new Set(input.dies.map(key));
      const known = new Set(found.map(key));
      const underASeries = new Set(found.filter((d) => d.series !== "" && !d.deletedAt).map((d) => d.sectionCode));
      return {
        deleted: found.filter((d) => d.deletedAt && asked.has(key(d))).map((d) => ({ series: d.series, sectionCode: d.sectionCode })),
        /** Given with no series, but in the plant under one: the row needs its series. */
        seriesNeeded: input.dies.filter((d) => d.series === "" && !known.has(key(d)) && underASeries.has(d.sectionCode)),
      };
    }),
});
