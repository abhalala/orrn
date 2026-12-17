import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { dieFile } from "@orrn/db/schema/dies";
import { bundle } from "@orrn/db/schema/inventory";
import { labelTemplate, printerProfile, printLog } from "@orrn/db/schema/printing";
import { salesOrder, salesOrderLine } from "@orrn/db/schema/sales";
import { edgeSnapshot, edgeSnapshotChunk } from "@orrn/db/schema/spool";

import {
  buildOrGetCompanySnapshotManifest,
  canonicalizeEdgeSnapshotDocument,
  edgeSnapshotUnsignedChunkDocument,
  getSnapshotChunkForNode,
} from "../src/lib/edge-snapshots";
import { createTestEnv, type TestEnv } from "./harness";

let env: TestEnv;

/** The same database through a binding that counts trips (a batch is one) and the most rows one statement returned. */
async function countingDb(d1: D1Database) {
  const { createDb } = await import("@orrn/db");
  const trips = { count: 0, mostRows: 0 };
  const seen = (rows: unknown) => {
    if (Array.isArray(rows)) trips.mostRows = Math.max(trips.mostRows, rows.length);
  };
  const real = new WeakMap<object, D1PreparedStatement>();
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        if (prop === "bind") return (...args: unknown[]) => wrap(target.bind(...args));
        return async (...args: unknown[]) => {
          trips.count += 1;
          const result = await value.apply(target, args);
          seen(Array.isArray(result) ? result : (result as { results?: unknown } | null)?.results);
          return result;
        };
      },
    });
    real.set(proxy, stmt);
    return proxy;
  };
  const binding = new Proxy(d1, {
    get(target, prop) {
      if (prop === "prepare") return (query: string) => wrap(target.prepare(query));
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          trips.count += 1;
          const results = await target.batch(statements.map((s) => real.get(s) ?? s));
          for (const r of results) seen(r.results);
          return results;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: createDb(binding), trips };
}

beforeAll(async () => {
  env = await createTestEnv();
});

afterAll(async () => {
  await env.dispose();
});

describe("edge company_format and the plant's unit choices", () => {
  test("a plant that saved the Units tab still sends the edge today's fixed units, and no units block", async () => {
    const { companyId } = await env.seedCompany({
      settings: { timezone: "Asia/Kolkata", units: { v: 1, units: { mass: "lb", length: "m", linear_mass: "lb_ft" }, number: { grouping: "international" }, clock: "h12" } },
    });
    const manifest = await buildOrGetCompanySnapshotManifest(env.db, { companyId, forceRebuild: true, nowMs: 1_700_000_000_000 });
    const sec = manifest.sections.find((x) => x.section === "company_format")!;
    const chunk = await getSnapshotChunkForNode(env.db, { companyId, snapshotId: sec.snapshotId, sequence: 0 });
    expect(chunk.ok).toBe(true);
    if (!chunk.ok) return;
    const raw = JSON.stringify(chunk.body);
    expect(raw).toContain('"units":{"weight":"kg","length":"ft"}');
    expect(raw).not.toContain("lb_ft");
    expect(raw).not.toContain("international");
    expect(raw).not.toContain("h12");
    expect(raw).toContain("Asia/Kolkata");
  });
});

describe("edge v1 sanitized snapshots", () => {
  test("builds all five sections, strips prices and label variables, and reflects hard deletes on next generation", async () => {
    const { companyId } = await env.seedCompany();
    const other = await env.seedCompany();
    const dieId = await env.seedDie(companyId, { drawingKey: "secret-r2-drawing-key" });
    const customerId = await env.seedCustomer(companyId);
    const [bundleRow] = await env.seedBundles(companyId, dieId, 1);

    await env.db.insert(dieFile).values({
      id: crypto.randomUUID(),
      companyId,
      sectionId: dieId,
      kind: "pdf",
      r2Key: "secret-r2-object-key-123",
      filename: "drawing.pdf",
      bytes: 12345,
      pressDrawing: true,
    });

    const orderId = crypto.randomUUID();
    await env.db.insert(salesOrder).values({
      id: orderId,
      companyId,
      period: "2026-27",
      number: "SO-1",
      customerId,
      orderDate: "2026-10-26",
      status: "confirmed",
    });

    await env.db.insert(salesOrderLine).values({
      id: crypto.randomUUID(),
      companyId,
      salesOrderId: orderId,
      lineNo: 1,
      dieId,
      cutLengthMm: 3658,
      pcs: 100,
      kgG: 250000,
      ratePaise: 24500, // Sensitive rate field that MUST be stripped
    });

    const templateId = crypto.randomUUID();
    const profileId = crypto.randomUUID();
    await env.db.insert(labelTemplate).values({
      id: templateId,
      companyId,
      name: "Bundle Label",
      kind: "bundle",
      schema: {},
    });
    await env.db.insert(printerProfile).values({
      id: profileId,
      companyId,
      name: "Packing Printer",
      spoolPrinterId: "tsc-1",
      templateId,
    });
    await env.db.insert(printLog).values({
      id: crypto.randomUUID(),
      companyId,
      bundleId: bundleRow!.id,
      templateId,
      profileId,
      status: "sent",
      variables: { secretPartyCode: "CONFIDENTIAL-LABEL-VAR" },
    });

    const manifest = await buildOrGetCompanySnapshotManifest(env.db, {
      companyId,
      forceRebuild: true,
      nowMs: 1_700_000_000_000,
    });

    expect(manifest.sections.map((s) => s.section)).toEqual([
      "stock",
      "orders",
      "dies",
      "print_status",
      "company_format",
    ]);

    for (const sec of manifest.sections) {
      expect(sec.complete).toBe(true);
      const chunk = await getSnapshotChunkForNode(env.db, {
        companyId,
        snapshotId: sec.snapshotId,
        sequence: 0,
      });
      expect(chunk.ok).toBe(true);
      if (!chunk.ok) continue;
      const raw = JSON.stringify(chunk.body);
      expect(raw).not.toContain("ratePaise");
      expect(raw).not.toContain("24500");
      expect(raw).not.toContain("sharedSecret");
      expect(raw).not.toContain("cfTunnelToken");
      expect(raw).not.toContain("CONFIDENTIAL-LABEL-VAR");
      expect(raw).not.toContain("secret-r2-drawing-key");
      expect(raw).not.toContain("secret-r2-object-key-123");

      // Cross-company access to this chunk is denied
      const crossCompany = await getSnapshotChunkForNode(env.db, {
        companyId: other.companyId,
        snapshotId: sec.snapshotId,
        sequence: 0,
      });
      expect(crossCompany.ok).toBe(false);
      if (!crossCompany.ok) {
        expect(crossCompany.status).toBe(403);
      }
    }

    // Within the cache TTL and without forceRebuild, the cached manifest returns the same snapshotIds
    const cachedManifest = await buildOrGetCompanySnapshotManifest(env.db, {
      companyId,
      forceRebuild: false,
      nowMs: 1_700_000_030_000,
    });
    expect(cachedManifest.sections.map((s) => s.snapshotId)).toEqual(
      manifest.sections.map((s) => s.snapshotId),
    );

    // Hard delete of bundle is reflected on the next rebuilt snapshot generation
    await env.db.delete(bundle).where(eq(bundle.id, bundleRow!.id));
    const manifestAfterDelete = await buildOrGetCompanySnapshotManifest(env.db, {
      companyId,
      forceRebuild: true,
      nowMs: 1_700_000_070_000,
    });
    const stockSection = manifestAfterDelete.sections.find((s) => s.section === "stock")!;
    expect(stockSection.recordCount).toBe(0);
  });

  test("stock carries only bundles still in the plant, while totals still count every status", async () => {
    const { companyId } = await env.seedCompany();
    const dieId = await env.seedDie(companyId);
    const inPlant = await env.seedBundles(companyId, dieId, 2);
    const gone = await env.seedBundles(companyId, dieId, 3, "dispatched");
    const manifest = await buildOrGetCompanySnapshotManifest(env.db, { companyId, forceRebuild: true });
    const stock = manifest.sections.find((s) => s.section === "stock")!;
    expect(stock.recordCount).toBe(2);
    const chunk = await getSnapshotChunkForNode(env.db, { companyId, snapshotId: stock.snapshotId, sequence: 0 });
    expect(chunk.ok).toBe(true);
    if (!chunk.ok) return;
    const serials = chunk.body.records.map((record) => (record.dto as { serial: string }).serial).sort();
    expect(serials).toEqual(inPlant.map((b) => b.serial).sort());
    expect(serials).not.toContain(gone[0]!.serial);
    expect(chunk.body.summaries[0]).toMatchObject({
      totalBundles: 5,
      inPlantBundles: 2,
      statusTotals: { available: { count: 2 }, dispatched: { count: 3 } },
    });
  });

  test("a large plant is rebuilt in few round trips to D1, and never reads every bundle ever made", async () => {
    const { companyId } = await env.seedCompany();
    const dieId = await env.seedDie(companyId);
    // 24 dies with 40 KB of notes: 24 chunks, one insert each before.
    for (let i = 0; i < 24; i += 1) await env.seedDie(companyId, { notes: `${i} ${"n".repeat(40_000)}` });
    const gone = await env.seedBundles(companyId, dieId, 60, "dispatched");
    const templateId = crypto.randomUUID();
    const profileId = crypto.randomUUID();
    await env.db.insert(labelTemplate).values({ id: templateId, companyId, name: "Bundle Label", kind: "bundle", schema: {} });
    await env.db.insert(printerProfile).values({ id: profileId, companyId, name: "Packing Printer", spoolPrinterId: "tsc-1", templateId });
    await env.db.insert(printLog).values({ id: crypto.randomUUID(), companyId, bundleId: gone[0]!.id, templateId, profileId, status: "sent", variables: {} });

    const { db, trips } = await countingDb(env.d1);
    const manifest = await buildOrGetCompanySnapshotManifest(db, { companyId });
    const dies = manifest.sections.find((s) => s.section === "dies")!;
    expect(dies.chunkCount).toBeGreaterThanOrEqual(24);
    // Each trip from the Worker to the database costs a network round trip; the agent waits 15 s in all.
    expect(trips.count).toBeLessThanOrEqual(22);
    // The 60 dispatched bundles are never sent to the Worker, not even to name one printed label.
    expect(trips.mostRows).toBeLessThan(60);

    for (const descriptor of dies.chunks) {
      const chunk = await getSnapshotChunkForNode(env.db, { companyId, snapshotId: dies.snapshotId, sequence: descriptor.sequence });
      expect(chunk.ok && chunk.body.sha256).toBe(descriptor.sha256);
    }
    const prints = manifest.sections.find((s) => s.section === "print_status")!;
    const printChunk = await getSnapshotChunkForNode(env.db, { companyId, snapshotId: prints.snapshotId, sequence: 0 });
    expect(printChunk.ok && (printChunk.body.records[0]!.dto as { bundleSerial: string }).bundleSerial).toBe(gone[0]!.serial);

    trips.count = 0;
    const cached = await buildOrGetCompanySnapshotManifest(db, { companyId });
    expect(cached.sections).toEqual(manifest.sections);
    expect(trips.count).toBeLessThanOrEqual(2);
  });

  test("old generations go after the retention hour, except the newest two complete ones of each section", async () => {
    const { companyId } = await env.seedCompany();
    const { companyId: otherId } = await env.seedCompany();
    const t0 = 1_700_000_000_000;
    const minute = 60_000;
    const rebuild = (id: string, nowMs: number) => buildOrGetCompanySnapshotManifest(env.db, { companyId: id, forceRebuild: true, nowMs });
    const idsOf = async (id: string) => (await env.db.select({ id: edgeSnapshot.id }).from(edgeSnapshot).where(eq(edgeSnapshot.companyId, id))).map((r) => r.id).sort();
    const sectionIds = (...manifests: Awaited<ReturnType<typeof rebuild>>[]) => manifests.flatMap((m) => m.sections.map((s) => s.snapshotId));

    const other = await rebuild(otherId, t0);
    const first = await rebuild(companyId, t0);
    const second = await rebuild(companyId, t0 + minute);
    const third = await rebuild(companyId, t0 + 2 * minute);
    // Within the hour a third generation stays: an agent may still be downloading it.
    expect(await idsOf(companyId)).toEqual(sectionIds(first, second, third).sort());

    // Requests cut short: one long ago, one that may still be writing.
    const cutShort = (id: string, at: number) => ({ id, companyId, section: "stock", contentSha256: "x", complete: false, generatedAt: new Date(at) });
    const [abandoned, writing] = [crypto.randomUUID(), crypto.randomUUID()];
    await env.db.insert(edgeSnapshot).values([cutShort(abandoned, t0), cutShort(writing, t0 + 175 * minute)]);

    const fourth = await rebuild(companyId, t0 + 180 * minute);
    expect(await idsOf(companyId)).toEqual([...sectionIds(third, fourth), writing].sort());
    expect(await idsOf(otherId)).toEqual(sectionIds(other).sort());
    // The chunks of a removed generation go with it.
    const chunkOwners = await env.db.select({ id: edgeSnapshotChunk.snapshotId }).from(edgeSnapshotChunk).where(eq(edgeSnapshotChunk.companyId, companyId));
    expect([...new Set(chunkOwners.map((c) => c.id))].sort()).toEqual(sectionIds(third, fourth).sort());
  });

  test("hashes the complete canonical wire documents without digest self-reference", async () => {
    const { companyId } = await env.seedCompany();
    const manifest = await buildOrGetCompanySnapshotManifest(env.db, { companyId, forceRebuild: true });
    const digest = async (value: unknown) => {
      const bytes = new TextEncoder().encode(canonicalizeEdgeSnapshotDocument(value));
      const hash = await crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    };

    for (const section of manifest.sections) {
      const unsignedChunks = [];
      for (const descriptor of section.chunks) {
        const result = await getSnapshotChunkForNode(env.db, {
          companyId,
          snapshotId: section.snapshotId,
          sequence: descriptor.sequence,
        });
        expect(result.ok).toBe(true);
        if (!result.ok) continue;
        const unsigned = edgeSnapshotUnsignedChunkDocument(result.body);
        unsignedChunks.push(unsigned);
        expect(result.body.sha256).toBe(await digest(unsigned));
        expect(result.body.sha256).toBe(descriptor.sha256);
        expect(await digest({ ...unsigned, companyId: crypto.randomUUID() })).not.toBe(result.body.sha256);
      }
      expect(section.contentSha256).toBe(await digest(unsignedChunks));
    }
  });

  test("matches the fixed Go snapshot digest vector", async () => {
    const unsigned = {
      protocolVersion: 1,
      cacheSchemaVersion: 1,
      companyId: "comp-1",
      section: "stock",
      snapshotId: "snap-fixed",
      sequence: 0,
      recordCount: 1,
      records: [{ entityId: "b-1", sortKey: "001", dto: { serial: "26I4086", html: "<b>&</b>", quantity: 1.2 } }],
      summaries: [],
    };
    const digest = async (value: unknown) => {
      const bytes = new TextEncoder().encode(canonicalizeEdgeSnapshotDocument(value));
      const hash = await crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
    };
    expect(await digest(unsigned)).toBe("c0f04cab73f8d6e75aa331f774a02e7274a7dacb7b1199905879daf45f384c43");
    expect(await digest([unsigned])).toBe("7f19b0f63e40ebdd2bf0fb99ea7beba16fad3722cf5e6863a10c3772bc57f6d9");
  });
});
