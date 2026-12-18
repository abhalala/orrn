import { and, asc, count, desc, eq, inArray, isNotNull, isNull, lte, ne, notInArray, sum } from "drizzle-orm";

import { atomicBatch, chunk, type OrrnDb } from "@orrn/db";
import type { BatchItem } from "drizzle-orm/batch";
import { die } from "@orrn/db/schema/catalog";
import { customer } from "@orrn/db/schema/customers";
import { dieBand, dieFile, dieInstance } from "@orrn/db/schema/dies";
import { dispatch, dispatchItem } from "@orrn/db/schema/dispatch";
import { bundle, bundleGroup } from "@orrn/db/schema/inventory";
import { printerProfile, printLog } from "@orrn/db/schema/printing";
import { salesOrder, salesOrderLine } from "@orrn/db/schema/sales";
import { edgeSnapshot, edgeSnapshotChunk } from "@orrn/db/schema/spool";
import { location } from "@orrn/db/schema/stock";
import { company } from "@orrn/db/schema/tenant";
import {
  type EdgeSnapshotChunkPayload,
  type EdgeSnapshotManifest,
  type EdgeSnapshotRecordItem,
  type EdgeSnapshotSection,
  type EdgeSnapshotSectionDescriptor,
  edgeSnapshotSections,
} from "@orrn/edge-runtime";
import { shownRangeSql } from "./weightTiers";

type SqliteBatchItem = BatchItem<"sqlite">;

/**
 * A complete section is reused for this long before the next manifest rebuilds it. Rebuilding every
 * section inside one request outran the agent's 15 s manifest timeout on a large plant; ten minutes is
 * still fresh for fallback reads, and every rebuilt section is kept even when the request is cut short.
 */
export const EDGE_SNAPSHOT_CACHE_TTL_MS = 10 * 60_000;
/**
 * Chunk rows are stored in D1 and travel through the encrypted backup and the migration rehearsal, which
 * replay each row as one SQL statement; 900 KiB rows stalled that rehearsal. 64 KiB keeps every row small.
 */
export const EDGE_SNAPSHOT_MAX_CHUNK_BYTES = 64 * 1024;
/** Older generations (beyond the newest two) are only kept long enough for an in-flight download. */
export const EDGE_SNAPSHOT_MIN_RETENTION_MS = 60 * 60_000;
/**
 * Statements written per trip to D1 when a section is rebuilt. Every trip is a network round trip that the
 * agent's 15 s manifest timeout pays for, so chunks are not inserted one by one; 8 x 64 KiB keeps a batch small.
 */
const EDGE_SNAPSHOT_WRITE_BATCH = 8;
/** `-0` admits 1.0.0 pre-releases (pilot builds); under semver they sort below plain 1.0.0. */
export const EDGE_SNAPSHOT_MIN_AGENT_VERSION = "1.0.0-0";

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function compareUtf8(a: string, b: string): number {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const difference = left[i]! - right[i]!;
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

/**
 * Snapshot digest canonicalization shared by contract with the Go cache:
 * UTF-8 JSON without whitespace, arrays in wire order, and object keys sorted
 * recursively by UTF-8 bytes. Numbers, strings, booleans, and null retain their
 * JSON values. U+2028/U+2029 escaping matches Go's JSON encoder.
 */
export function canonicalizeEdgeSnapshotDocument(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeEdgeSnapshotDocument(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort(compareUtf8)
    .map((key) => {
      const canonicalKey = JSON.stringify(key).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
      return `${canonicalKey}:${canonicalizeEdgeSnapshotDocument(record[key])}`;
    })
    .join(",")}}`;
}

/** The chunk hash covers every actual wire field except the top-level hash itself. */
export function edgeSnapshotUnsignedChunkDocument(
  payload: EdgeSnapshotChunkPayload,
): Omit<EdgeSnapshotChunkPayload, "sha256"> {
  const { sha256: _sha256, ...unsigned } = payload;
  return unsigned;
}

type BuiltSectionData = {
  records: EdgeSnapshotRecordItem[];
  summaries: Array<Record<string, unknown>>;
};

/**
 * Bundles that left the plant (dispatched) or were voided are history, not stock: a plant with years of
 * dispatches would otherwise ship every bundle ever made to the node on every rebuild (Fourcubes: 81,602
 * of 83,797). They still count in the status totals, which come from one aggregate query.
 */
const OUT_OF_PLANT_STATUSES = ["dispatched", "void"] as const;

async function buildStockSection(db: OrrnDb, companyId: string): Promise<BuiltSectionData> {
  const shown = shownRangeSql(); // a guessed range never leaves the server: 0/0 when none is known
  const [bundles, dies, locations, groups, totals] = await db.batch([
    db
      .select({
        id: bundle.id,
        serial: bundle.serial,
        groupId: bundle.groupId,
        dieId: bundle.dieId,
        dieInstanceId: bundle.dieInstanceId,
        locationId: bundle.locationId,
        salesOrderLineId: bundle.salesOrderLineId,
        heldForLineId: bundle.heldForLineId,
        partyNo: bundle.partyNo,
        stickerStale: bundle.stickerStale,
        quantity: bundle.quantity,
        weightG: bundle.weightG,
        lengthMm: bundle.lengthMm,
        kgPer12ftMilli: bundle.kgPer12ftMilli,
        status: bundle.status,
        createdAt: bundle.createdAt,
        updatedAt: bundle.updatedAt,
      })
      .from(bundle)
      .where(and(eq(bundle.companyId, companyId), notInArray(bundle.status, [...OUT_OF_PLANT_STATUSES])))
      .orderBy(asc(bundle.serial)),
    db
      .select({
        id: die.id,
        series: die.series,
        sectionCode: die.sectionCode,
        name: die.name,
        weightMinG: shown.min,
        weightMaxG: shown.max,
      })
      .from(die)
      .where(eq(die.companyId, companyId)),
    db
      .select({
        id: location.id,
        code: location.code,
        name: location.name,
        kind: location.kind,
        active: location.active,
      })
      .from(location)
      .where(eq(location.companyId, companyId)),
    db
      .select({
        id: bundleGroup.id,
        code: bundleGroup.code,
      })
      .from(bundleGroup)
      .where(eq(bundleGroup.companyId, companyId)),
    db
      .select({ status: bundle.status, count: count(), weightG: sum(bundle.weightG), pieces: sum(bundle.quantity) })
      .from(bundle)
      .where(eq(bundle.companyId, companyId))
      .groupBy(bundle.status),
  ]);

  const dieMap = new Map(dies.map((d) => [d.id, d]));
  const locMap = new Map(locations.map((l) => [l.id, l]));
  const groupMap = new Map(groups.map((g) => [g.id, g]));

  const statusTotals: Record<string, { count: number; weightG: number; pieces: number }> = {};
  for (const row of totals) {
    statusTotals[row.status] = { count: row.count, weightG: Number(row.weightG ?? 0), pieces: Number(row.pieces ?? 0) };
  }

  const records: EdgeSnapshotRecordItem[] = bundles.map((b) => {
    const d = dieMap.get(b.dieId);
    const loc = b.locationId ? locMap.get(b.locationId) : undefined;
    const grp = groupMap.get(b.groupId);

    let bandVerdict: "in_band" | "under" | "over" | "unknown" = "unknown";
    if (d && d.weightMaxG > 0 && b.kgPer12ftMilli != null) {
      if (b.kgPer12ftMilli < d.weightMinG) bandVerdict = "under";
      else if (b.kgPer12ftMilli > d.weightMaxG) bandVerdict = "over";
      else bandVerdict = "in_band";
    }

    return {
      entityId: b.id,
      sortKey: b.serial,
      dto: {
        id: b.id,
        serial: b.serial,
        groupCode: grp?.code ?? null,
        dieId: b.dieId,
        sectionCode: d?.sectionCode ?? null,
        sectionName: d?.name ?? null,
        series: d?.series ?? null,
        dieInstanceId: b.dieInstanceId ?? null,
        locationId: b.locationId ?? null,
        locationCode: loc?.code ?? null,
        locationName: loc?.name ?? null,
        salesOrderLineId: b.salesOrderLineId ?? null,
        heldForLineId: b.heldForLineId ?? null,
        partyNo: b.partyNo ?? b.serial,
        stickerStale: Boolean(b.stickerStale),
        quantity: b.quantity,
        weightG: b.weightG,
        lengthMm: b.lengthMm,
        kgPer12ftMilli: b.kgPer12ftMilli ?? null,
        bandMinG: d?.weightMinG || null,
        bandMaxG: d?.weightMaxG || null,
        bandVerdict,
        status: b.status,
        createdAt: b.createdAt ? b.createdAt.toISOString() : null,
        updatedAt: b.updatedAt ? b.updatedAt.toISOString() : null,
      },
    };
  });

  const summaries: Array<Record<string, unknown>> = [
    {
      kind: "stock_summary",
      totalBundles: totals.reduce((total, row) => total + row.count, 0),
      inPlantBundles: bundles.length,
      statusTotals,
      locations: locations.map((l) => ({
        id: l.id,
        code: l.code,
        name: l.name,
        kind: l.kind,
        active: Boolean(l.active),
      })),
    },
  ];

  return { records, summaries };
}

async function buildOrdersSection(db: OrrnDb, companyId: string): Promise<BuiltSectionData> {
  // Explicit projection on salesOrderLine omitting ratePaise and any price/rate fields
  const [orders, lines, customers, dies, bundles, completedDispatches, dispatchItems] = await db.batch([
    db
      .select({
        id: salesOrder.id,
        period: salesOrder.period,
        number: salesOrder.number,
        customerId: salesOrder.customerId,
        poNumber: salesOrder.poNumber,
        orderDate: salesOrder.orderDate,
        expectedDate: salesOrder.expectedDate,
        status: salesOrder.status,
        finish: salesOrder.finish,
        source: salesOrder.source,
        note: salesOrder.note,
        createdAt: salesOrder.createdAt,
        updatedAt: salesOrder.updatedAt,
      })
      .from(salesOrder)
      .where(eq(salesOrder.companyId, companyId))
      .orderBy(desc(salesOrder.orderDate), asc(salesOrder.number)),
    db
      .select({
        id: salesOrderLine.id,
        salesOrderId: salesOrderLine.salesOrderId,
        lineNo: salesOrderLine.lineNo,
        dieId: salesOrderLine.dieId,
        dieInstanceId: salesOrderLine.dieInstanceId,
        tierRank: salesOrderLine.tierRank,
        kgPer12ftMilli: salesOrderLine.kgPer12ftMilli,
        cutLengthMm: salesOrderLine.cutLengthMm,
        pcs: salesOrderLine.pcs,
        kgG: salesOrderLine.kgG,
        finish: salesOrderLine.finish,
        qtyBasis: salesOrderLine.qtyBasis,
        impliedG: salesOrderLine.impliedG,
        weightBasis: salesOrderLine.weightBasis,
        bandStartMilli: salesOrderLine.bandStartMilli,
        copyMilli: salesOrderLine.copyMilli,
        alloy: salesOrderLine.alloy,
        temper: salesOrderLine.temper,
        note: salesOrderLine.note,
      })
      .from(salesOrderLine)
      .where(eq(salesOrderLine.companyId, companyId))
      .orderBy(asc(salesOrderLine.lineNo)),
    db
      .select({
        id: customer.id,
        name: customer.name,
      })
      .from(customer)
      .where(eq(customer.companyId, companyId)),
    db
      .select({
        id: die.id,
        series: die.series,
        sectionCode: die.sectionCode,
        name: die.name,
      })
      .from(die)
      .where(eq(die.companyId, companyId)),
    db
      .select({
        id: bundle.id,
        salesOrderLineId: bundle.salesOrderLineId,
        weightG: bundle.weightG,
        quantity: bundle.quantity,
        status: bundle.status,
      })
      .from(bundle)
      .where(and(eq(bundle.companyId, companyId), isNotNull(bundle.salesOrderLineId))),
    db
      .select({
        id: dispatch.id,
      })
      .from(dispatch)
      .where(and(eq(dispatch.companyId, companyId), eq(dispatch.status, "completed"))),
    db
      .select({
        dispatchId: dispatchItem.dispatchId,
        bundleId: dispatchItem.bundleId,
        salesOrderLineId: dispatchItem.salesOrderLineId,
      })
      .from(dispatchItem)
      .where(and(eq(dispatchItem.companyId, companyId), isNotNull(dispatchItem.salesOrderLineId), isNull(dispatchItem.returnId))),
  ]);

  const customerMap = new Map(customers.map((c) => [c.id, c]));
  const dieMap = new Map(dies.map((d) => [d.id, d]));
  const bundleWeightById = new Map(bundles.map((b) => [b.id, b]));
  const completedDispatchIds = new Set(completedDispatches.map((d) => d.id));

  const producedByLine = new Map<string, { weightG: number; pcs: number }>();
  for (const b of bundles) {
    if (!b.salesOrderLineId || b.status === "void") continue;
    const prev = producedByLine.get(b.salesOrderLineId) ?? { weightG: 0, pcs: 0 };
    prev.weightG += b.weightG;
    prev.pcs += b.quantity;
    producedByLine.set(b.salesOrderLineId, prev);
  }

  const dispatchedByLine = new Map<string, { weightG: number; pcs: number }>();
  for (const item of dispatchItems) {
    if (!item.salesOrderLineId || !completedDispatchIds.has(item.dispatchId)) continue;
    const b = bundleWeightById.get(item.bundleId);
    if (!b) continue;
    const prev = dispatchedByLine.get(item.salesOrderLineId) ?? { weightG: 0, pcs: 0 };
    prev.weightG += b.weightG;
    prev.pcs += b.quantity;
    dispatchedByLine.set(item.salesOrderLineId, prev);
  }

  const linesByOrder = new Map<string, Array<Record<string, unknown>>>();
  for (const line of lines) {
    const d = dieMap.get(line.dieId);
    const prod = producedByLine.get(line.id) ?? { weightG: 0, pcs: 0 };
    const disp = dispatchedByLine.get(line.id) ?? { weightG: 0, pcs: 0 };
    const bakiKgG = Math.max(0, line.kgG - disp.weightG);
    const list = linesByOrder.get(line.salesOrderId) ?? [];
    list.push({
      id: line.id,
      lineNo: line.lineNo,
      dieId: line.dieId,
      sectionCode: d?.sectionCode ?? null,
      sectionName: d?.name ?? null,
      series: d?.series ?? null,
      dieInstanceId: line.dieInstanceId ?? null,
      tierRank: line.tierRank ?? null,
      kgPer12ftMilli: line.kgPer12ftMilli ?? null,
      cutLengthMm: line.cutLengthMm,
      pcs: line.pcs ?? null,
      kgG: line.kgG,
      producedKgG: prod.weightG,
      producedPcs: prod.pcs,
      dispatchedKgG: disp.weightG,
      dispatchedPcs: disp.pcs,
      bakiKgG,
      finish: line.finish ?? null,
      qtyBasis: line.qtyBasis ?? null,
      impliedG: line.impliedG ?? null,
      weightBasis: line.weightBasis ?? null,
      bandStartMilli: line.bandStartMilli ?? null,
      copyMilli: line.copyMilli ?? null,
      alloy: line.alloy ?? null,
      temper: line.temper ?? null,
      note: line.note ?? null,
    });
    linesByOrder.set(line.salesOrderId, list);
  }

  const records: EdgeSnapshotRecordItem[] = orders.map((o) => {
    const cust = customerMap.get(o.customerId);
    const orderLines = linesByOrder.get(o.id) ?? [];
    return {
      entityId: o.id,
      sortKey: `${o.orderDate}:${o.number}`,
      dto: {
        id: o.id,
        period: o.period,
        number: o.number,
        customerId: o.customerId,
        customerName: cust?.name ?? null,
        poNumber: o.poNumber ?? null,
        orderDate: o.orderDate,
        expectedDate: o.expectedDate ?? null,
        status: o.status,
        finish: o.finish ?? null,
        source: o.source,
        note: o.note ?? null,
        lines: orderLines,
        createdAt: o.createdAt ? o.createdAt.toISOString() : null,
        updatedAt: o.updatedAt ? o.updatedAt.toISOString() : null,
      },
    };
  });

  return {
    records,
    summaries: [{ kind: "orders_summary", totalOrders: orders.length, totalLines: lines.length }],
  };
}

async function buildDiesSection(db: OrrnDb, companyId: string): Promise<BuiltSectionData> {
  const shown = shownRangeSql();
  // Explicit projection omitting drawingKey and r2Key
  const [dies, copies, bands, files, customers] = await db.batch([
    db
      .select({
        id: die.id,
        series: die.series,
        sectionCode: die.sectionCode,
        name: die.name,
        legMm: die.legMm,
        widthMm: die.widthMm,
        thicknessMm: die.thicknessMm,
        dimensions: die.dimensions,
        weightMinG: shown.min,
        weightMaxG: shown.max,
        status: die.status,
        notes: die.notes,
        alloy: die.alloy,
        temper: die.temper,
        profileKind: die.profileKind,
        ownerCustomerId: die.ownerCustomerId,
        cavityCount: die.cavityCount,
        wallTenthMm: die.wallTenthMm,
        createdAt: die.createdAt,
        updatedAt: die.updatedAt,
      })
      .from(die)
      .where(and(eq(die.companyId, companyId), isNull(die.deletedAt)))
      .orderBy(asc(die.sectionCode)),
    db
      .select({
        id: dieInstance.id,
        sectionId: dieInstance.sectionId,
        seqNo: dieInstance.seqNo,
        code: dieInstance.code,
        status: dieInstance.status,
        tierRank: dieInstance.tierRank,
        trialKgPer12ftMilli: dieInstance.trialKgPer12ftMilli,
        hardness: dieInstance.hardness,
        lifeG: dieInstance.lifeG,
        bandId: dieInstance.bandId,
        ownerCustomerId: dieInstance.ownerCustomerId,
        cavityCount: dieInstance.cavityCount,
        rackNo: dieInstance.rackNo,
      })
      .from(dieInstance)
      // A die handed back to its party is not in the plant, and a node made before that status does not know it.
      .where(and(eq(dieInstance.companyId, companyId), ne(dieInstance.status, "returned_to_party")))
      .orderBy(asc(dieInstance.seqNo)),
    db
      .select({
        id: dieBand.id,
        sectionId: dieBand.sectionId,
        wallTenthMm: dieBand.wallTenthMm,
        weightMinG: dieBand.weightMinG,
        weightMaxG: dieBand.weightMaxG,
        label: dieBand.label,
        active: dieBand.active,
      })
      .from(dieBand)
      .where(eq(dieBand.companyId, companyId)),
    db
      .select({
        id: dieFile.id,
        sectionId: dieFile.sectionId,
        dieInstanceId: dieFile.dieInstanceId,
        kind: dieFile.kind,
        filename: dieFile.filename,
        bytes: dieFile.bytes,
        pressDrawing: dieFile.pressDrawing,
      })
      .from(dieFile)
      .where(eq(dieFile.companyId, companyId)),
    db
      .select({
        id: customer.id,
        name: customer.name,
      })
      .from(customer)
      .where(eq(customer.companyId, companyId)),
  ]);

  const customerMap = new Map(customers.map((c) => [c.id, c.name]));
  const copiesBySection = new Map<string, Array<Record<string, unknown>>>();
  for (const c of copies) {
    const list = copiesBySection.get(c.sectionId) ?? [];
    list.push({
      id: c.id,
      seqNo: c.seqNo,
      code: c.code,
      status: c.status,
      tierRank: c.tierRank ?? null,
      trialKgPer12ftMilli: c.trialKgPer12ftMilli ?? null,
      hardness: c.hardness ?? null,
      lifeG: c.lifeG ?? null,
      bandId: c.bandId ?? null,
      ownerCustomerId: c.ownerCustomerId ?? null,
      ownerCustomerName: c.ownerCustomerId ? (customerMap.get(c.ownerCustomerId) ?? null) : null,
      cavityCount: c.cavityCount ?? null,
      rackNo: c.rackNo ?? null,
    });
    copiesBySection.set(c.sectionId, list);
  }

  const bandsBySection = new Map<string, Array<Record<string, unknown>>>();
  for (const b of bands) {
    const list = bandsBySection.get(b.sectionId) ?? [];
    list.push({
      id: b.id,
      wallTenthMm: b.wallTenthMm,
      weightMinG: b.weightMinG,
      weightMaxG: b.weightMaxG,
      label: b.label ?? null,
      active: Boolean(b.active),
    });
    bandsBySection.set(b.sectionId, list);
  }

  const filesBySection = new Map<string, Array<Record<string, unknown>>>();
  for (const f of files) {
    const list = filesBySection.get(f.sectionId) ?? [];
    list.push({
      id: f.id,
      dieInstanceId: f.dieInstanceId ?? null,
      kind: f.kind,
      filename: f.filename,
      bytes: f.bytes,
      pressDrawing: Boolean(f.pressDrawing),
    });
    filesBySection.set(f.sectionId, list);
  }

  const records: EdgeSnapshotRecordItem[] = dies.map((d) => ({
    entityId: d.id,
    sortKey: `${d.sectionCode}:${d.series}`,
    dto: {
      id: d.id,
      series: d.series,
      sectionCode: d.sectionCode,
      name: d.name ?? null,
      legMm: d.legMm ?? null,
      widthMm: d.widthMm ?? null,
      thicknessMm: d.thicknessMm ?? null,
      dimensions: d.dimensions ?? {},
      weightMinG: d.weightMinG,
      weightMaxG: d.weightMaxG,
      status: d.status,
      notes: d.notes ?? null,
      alloy: d.alloy ?? null,
      temper: d.temper ?? null,
      profileKind: d.profileKind ?? null,
      ownerCustomerId: d.ownerCustomerId ?? null,
      ownerCustomerName: d.ownerCustomerId ? (customerMap.get(d.ownerCustomerId) ?? null) : null,
      cavityCount: d.cavityCount ?? null,
      wallTenthMm: d.wallTenthMm ?? null,
      copies: copiesBySection.get(d.id) ?? [],
      bands: bandsBySection.get(d.id) ?? [],
      files: filesBySection.get(d.id) ?? [],
      createdAt: d.createdAt ? d.createdAt.toISOString() : null,
      updatedAt: d.updatedAt ? d.updatedAt.toISOString() : null,
    },
  }));

  return {
    records,
    summaries: [{ kind: "dies_summary", totalSections: dies.length, totalCopies: copies.length }],
  };
}

async function buildPrintStatusSection(db: OrrnDb, companyId: string): Promise<BuiltSectionData> {
  // Explicit projection omitting variables and spoolJobId
  const [logs, profiles] = await db.batch([
    db
      .select({
        id: printLog.id,
        bundleId: printLog.bundleId,
        // Joined, not looked up in a map of every bundle: years of dispatched bundles would be read to name a few labels.
        bundleSerial: bundle.serial,
        templateId: printLog.templateId,
        profileId: printLog.profileId,
        deploymentId: printLog.deploymentId,
        status: printLog.status,
        copies: printLog.copies,
        layout: printLog.layout,
        responseText: printLog.responseText,
        attempt: printLog.attempt,
        labelVersion: printLog.labelVersion,
        jobKey: printLog.jobKey,
        createdAt: printLog.createdAt,
        updatedAt: printLog.updatedAt,
      })
      .from(printLog)
      .leftJoin(bundle, and(eq(bundle.id, printLog.bundleId), eq(bundle.companyId, companyId)))
      .where(eq(printLog.companyId, companyId))
      .orderBy(desc(printLog.createdAt))
      .limit(500),
    db
      .select({
        id: printerProfile.id,
        name: printerProfile.name,
        deploymentId: printerProfile.deploymentId,
      })
      .from(printerProfile)
      .where(eq(printerProfile.companyId, companyId)),
  ]);

  const profileMap = new Map(profiles.map((p) => [p.id, p]));

  const records: EdgeSnapshotRecordItem[] = logs.map((l) => {
    const prof = profileMap.get(l.profileId);
    return {
      entityId: l.id,
      sortKey: `${l.createdAt ? l.createdAt.toISOString() : ""}:${l.id}`,
      dto: {
        id: l.id,
        bundleId: l.bundleId ?? null,
        bundleSerial: l.bundleSerial ?? null,
        profileId: l.profileId,
        profileName: prof?.name ?? null,
        deploymentId: l.deploymentId ?? prof?.deploymentId ?? null,
        status: l.status,
        copies: l.copies ?? 1,
        layout: l.layout ?? "x0",
        responseText: l.responseText ?? null,
        attempt: l.attempt,
        labelVersion: l.labelVersion ?? 1,
        jobKey: l.jobKey ?? null,
        createdAt: l.createdAt ? l.createdAt.toISOString() : null,
        updatedAt: l.updatedAt ? l.updatedAt.toISOString() : null,
      },
    };
  });

  return {
    records,
    summaries: [{ kind: "print_status_summary", totalJobs: logs.length }],
  };
}

function sanitizeCompanySettings(settings: Record<string, unknown>): Record<string, unknown> {
  // `units` is not passed on: the plant's own unit choices (company.settings.units) are for the web screens. The edge reprint and read
  // fallback is a paper-style surface that stays on today's units (kg and feet), so it reads the fixed `dto.units` below.
  const allowedKeys = ["timezone", "standards", "orderToleranceBp", "bundleNumberStyle", "dieRoom"];
  const out: Record<string, unknown> = {};
  for (const k of allowedKeys) {
    if (k in settings) {
      out[k] = settings[k];
    }
  }
  return out;
}

async function buildCompanyFormatSection(db: OrrnDb, companyId: string): Promise<BuiltSectionData> {
  const [compRows] = await db.batch([
    db
      .select({
        id: company.id,
        name: company.name,
        slug: company.slug,
        settings: company.settings,
      })
      .from(company)
      .where(eq(company.id, companyId))
      .limit(1),
  ]);

  const comp = compRows[0];
  const safeSettings = sanitizeCompanySettings((comp?.settings ?? {}) as Record<string, unknown>);
  const records: EdgeSnapshotRecordItem[] = comp
    ? [
        {
          entityId: comp.id,
          sortKey: comp.slug,
          dto: {
            id: comp.id,
            name: comp.name,
            slug: comp.slug,
            timezone: (safeSettings.timezone as string) ?? "Asia/Kolkata",
            units: { weight: "kg", length: "ft" },
            settings: safeSettings,
          },
        },
      ]
    : [];

  return {
    records,
    summaries: [{ kind: "company_format_summary", companyName: comp?.name ?? "" }],
  };
}

async function buildSectionData(
  db: OrrnDb,
  companyId: string,
  section: EdgeSnapshotSection,
): Promise<BuiltSectionData> {
  switch (section) {
    case "stock":
      return buildStockSection(db, companyId);
    case "orders":
      return buildOrdersSection(db, companyId);
    case "dies":
      return buildDiesSection(db, companyId);
    case "print_status":
      return buildPrintStatusSection(db, companyId);
    case "company_format":
      return buildCompanyFormatSection(db, companyId);
  }
}

function chunkSectionRecords(
  records: EdgeSnapshotRecordItem[],
  summaries: Array<Record<string, unknown>>,
): Array<{ records: EdgeSnapshotRecordItem[]; summaries: Array<Record<string, unknown>> }> {
  if (records.length === 0) {
    return [{ records: [], summaries }];
  }

  const chunks: Array<{ records: EdgeSnapshotRecordItem[]; summaries: Array<Record<string, unknown>> }> = [];
  let currentRecords: EdgeSnapshotRecordItem[] = [];
  let currentBytes = 1024;
  const encoder = new TextEncoder();

  for (const rec of records) {
    const recBytes = encoder.encode(JSON.stringify(rec)).byteLength + 2;
    if (currentRecords.length > 0 && currentBytes + recBytes > EDGE_SNAPSHOT_MAX_CHUNK_BYTES) {
      chunks.push({
        records: currentRecords,
        summaries: chunks.length === 0 ? summaries : [],
      });
      currentRecords = [];
      currentBytes = 1024;
    }
    currentRecords.push(rec);
    currentBytes += recBytes;
  }

  if (currentRecords.length > 0) {
    chunks.push({
      records: currentRecords,
      summaries: chunks.length === 0 ? summaries : [],
    });
  }

  return chunks;
}

/**
 * Drops a section's generations past the retention window, except the newest two complete ones. Also clears
 * incomplete rows left behind by requests that were cut short. Put it after the statement that completes the new one.
 */
function pruneOldSnapshotsStatement(db: OrrnDb, companyId: string, section: EdgeSnapshotSection, nowMs: number): SqliteBatchItem {
  const newestComplete = db
    .select({ id: edgeSnapshot.id })
    .from(edgeSnapshot)
    .where(and(eq(edgeSnapshot.companyId, companyId), eq(edgeSnapshot.section, section), eq(edgeSnapshot.complete, true)))
    .orderBy(desc(edgeSnapshot.generatedAt), desc(edgeSnapshot.id))
    .limit(2);
  return db
    .delete(edgeSnapshot)
    .where(
      and(
        eq(edgeSnapshot.companyId, companyId),
        eq(edgeSnapshot.section, section),
        notInArray(edgeSnapshot.id, newestComplete),
        lte(edgeSnapshot.generatedAt, new Date(nowMs - EDGE_SNAPSHOT_MIN_RETENTION_MS)),
      ),
    );
}

/** The sections whose latest complete snapshot is still fresh and whole, read in two trips for all five. */
async function readFreshSections(
  db: OrrnDb,
  companyId: string,
  nowMs: number,
): Promise<Map<EdgeSnapshotSection, EdgeSnapshotSectionDescriptor>> {
  const latestOf = (section: EdgeSnapshotSection) =>
    db
      .select()
      .from(edgeSnapshot)
      .where(and(eq(edgeSnapshot.companyId, companyId), eq(edgeSnapshot.section, section), eq(edgeSnapshot.complete, true)))
      .orderBy(desc(edgeSnapshot.generatedAt), desc(edgeSnapshot.id))
      .limit(1);
  const [first, ...rest] = edgeSnapshotSections.map(latestOf);
  const latest = (await db.batch([first!, ...rest])).flat();
  const fresh = latest.filter((row) => nowMs - row.generatedAt.getTime() < EDGE_SNAPSHOT_CACHE_TTL_MS);
  const out = new Map<EdgeSnapshotSection, EdgeSnapshotSectionDescriptor>();
  if (fresh.length === 0) return out;

  const chunks = await db
    .select({
      snapshotId: edgeSnapshotChunk.snapshotId,
      sequence: edgeSnapshotChunk.sequence,
      sha256: edgeSnapshotChunk.sha256,
      recordCount: edgeSnapshotChunk.recordCount,
      byteLength: edgeSnapshotChunk.byteLength,
    })
    .from(edgeSnapshotChunk)
    // At most one id per section.
    .where(inArray(edgeSnapshotChunk.snapshotId, fresh.map((row) => row.id)))
    .orderBy(asc(edgeSnapshotChunk.sequence));
  for (const row of fresh) {
    const own = chunks.filter((c) => c.snapshotId === row.id).map(({ snapshotId: _, ...descriptor }) => descriptor);
    if (own.length === 0 || own.length !== row.chunkCount) continue;
    const section = row.section as EdgeSnapshotSection;
    out.set(section, {
      section,
      snapshotId: row.id,
      generatedAt: row.generatedAt.toISOString(),
      contentSha256: row.contentSha256,
      recordCount: row.recordCount,
      chunkCount: row.chunkCount,
      complete: true,
      chunks: own,
    });
  }
  return out;
}

/**
 * Builds or returns the cached company snapshot manifest across all 5 sections.
 * Reuses complete sections for `EDGE_SNAPSHOT_CACHE_TTL_MS` unless `forceRebuild: true`.
 */
export async function buildOrGetCompanySnapshotManifest(
  db: OrrnDb,
  input: {
    companyId: string;
    forceRebuild?: boolean;
    nowMs?: number;
  },
): Promise<EdgeSnapshotManifest> {
  const nowMs = input.nowMs ?? Date.now();
  const now = new Date(nowMs);
  const descriptors: EdgeSnapshotSectionDescriptor[] = [];

  const fresh = input.forceRebuild
    ? new Map<EdgeSnapshotSection, EdgeSnapshotSectionDescriptor>()
    : await readFreshSections(db, input.companyId, nowMs);

  for (const section of edgeSnapshotSections) {
    const cached = fresh.get(section);
    if (cached) {
      descriptors.push(cached);
      continue;
    }

    const built = await buildSectionData(db, input.companyId, section);
    const snapshotId = crypto.randomUUID();
    const rawChunks = chunkSectionRecords(built.records, built.summaries);
    const encoder = new TextEncoder();
    const encodedChunks: Array<{ payload: EdgeSnapshotChunkPayload; payloadJson: string; byteLength: number }> = [];

    for (let seq = 0; seq < rawChunks.length; seq += 1) {
      const part = rawChunks[seq]!;
      const unsignedPayload: Omit<EdgeSnapshotChunkPayload, "sha256"> = {
        protocolVersion: 1,
        cacheSchemaVersion: 1,
        companyId: input.companyId,
        section,
        snapshotId,
        sequence: seq,
        recordCount: part.records.length,
        records: part.records,
        summaries: part.summaries,
      };
      const chunkSha = await sha256Hex(canonicalizeEdgeSnapshotDocument(unsignedPayload));
      const payload: EdgeSnapshotChunkPayload = { ...unsignedPayload, sha256: chunkSha };
      const payloadJson = JSON.stringify(payload);
      encodedChunks.push({ payload, payloadJson, byteLength: encoder.encode(payloadJson).byteLength });
    }

    // Section integrity covers the ordered, complete chunk documents. Each document
    // omits only its own top-level sha256, so neither hash is self-referential.
    const contentSha256 = await sha256Hex(
      canonicalizeEdgeSnapshotDocument(encodedChunks.map(({ payload }) => edgeSnapshotUnsignedChunkDocument(payload))),
    );
    // Header first, completed last: a request cut short between batches leaves an incomplete snapshot, never a served one.
    const writes: SqliteBatchItem[] = [
      db.insert(edgeSnapshot).values({
        id: snapshotId,
        companyId: input.companyId,
        section,
        schemaVersion: 1,
        contentSha256,
        recordCount: built.records.length,
        chunkCount: rawChunks.length,
        complete: false,
        generatedAt: now,
      }),
      ...encodedChunks.map(({ payload, payloadJson, byteLength }) =>
        db.insert(edgeSnapshotChunk).values({
          id: crypto.randomUUID(),
          snapshotId,
          companyId: input.companyId,
          section,
          sequence: payload.sequence,
          sha256: payload.sha256,
          recordCount: payload.recordCount,
          byteLength,
          payloadJson,
          createdAt: now,
        }),
      ),
      db.update(edgeSnapshot).set({ complete: true }).where(eq(edgeSnapshot.id, snapshotId)),
      pruneOldSnapshotsStatement(db, input.companyId, section, nowMs),
    ];
    for (const part of chunk(writes, EDGE_SNAPSHOT_WRITE_BATCH)) await atomicBatch(db, part);

    descriptors.push({
      section,
      snapshotId,
      generatedAt: now.toISOString(),
      contentSha256,
      recordCount: built.records.length,
      chunkCount: rawChunks.length,
      complete: true,
      chunks: encodedChunks.map(({ payload, byteLength }) => ({
        sequence: payload.sequence,
        sha256: payload.sha256,
        recordCount: payload.recordCount,
        byteLength,
      })),
    });
  }

  return {
    protocolVersion: 1,
    cacheSchemaVersion: 1,
    companyId: input.companyId,
    minAgentVersion: EDGE_SNAPSHOT_MIN_AGENT_VERSION,
    generatedAt: now.toISOString(),
    sections: descriptors,
  };
}

/**
 * Retrieves a single snapshot chunk for an authenticated node, verifying company ownership.
 */
export async function getSnapshotChunkForNode(
  db: OrrnDb,
  input: {
    companyId: string;
    snapshotId: string;
    sequence: number;
  },
): Promise<
  | { ok: true; status: 200; body: EdgeSnapshotChunkPayload }
  | { ok: false; status: 403 | 404; body: { code: string; error: string } }
> {
  const snap = await db
    .select()
    .from(edgeSnapshot)
    .where(eq(edgeSnapshot.id, input.snapshotId))
    .get();

  if (!snap || !snap.complete) {
    return {
      ok: false,
      status: 404,
      body: { code: "snapshot_not_found", error: "Snapshot not found or incomplete" },
    };
  }

  if (snap.companyId !== input.companyId) {
    return {
      ok: false,
      status: 403,
      body: { code: "cross_company_denied", error: "Snapshot does not belong to this node's company" },
    };
  }

  const stored = await db
    .select()
    .from(edgeSnapshotChunk)
    .where(
      and(
        eq(edgeSnapshotChunk.snapshotId, input.snapshotId),
        eq(edgeSnapshotChunk.companyId, input.companyId),
        eq(edgeSnapshotChunk.sequence, input.sequence),
      ),
    )
    .get();

  if (!stored) {
    return {
      ok: false,
      status: 404,
      body: { code: "chunk_not_found", error: "Snapshot chunk not found" },
    };
  }

  const parsed = JSON.parse(stored.payloadJson) as EdgeSnapshotChunkPayload;
  return {
    ok: true,
    status: 200,
    body: parsed,
  };
}
