/**
 * No live stock figure may count a bundle that is not in the yard: sold in the old system before
 * the plant moved to orrn, moved to sold history by hand, dispatched here, or voided.
 *
 * Every counter is read twice: with only the live bundles in the plant, then again after the same
 * die, lengths and months gain one of each bundle that is gone. The two reads must be equal, so a
 * counter that starts to count any of them fails here, whatever its shape. A new live stock figure
 * joins `counters` below.
 */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";

import { bundle, edgeSnapshotChunk } from "@orrn/db/schema";
import { eq, sql } from "drizzle-orm";

import { createTestEnv, type TestEnv } from "./harness";

let env: TestEnv;
let setClock: (at: Date | null) => void;
let snapshot: typeof import("../src/lib/edge-snapshots");

beforeAll(async () => {
  env = await createTestEnv();
  setClock = (await import("../src/lib/clock")).setClockForTests;
  snapshot = await import("../src/lib/edge-snapshots");
});
afterEach(() => setClock(null));
afterAll(async () => {
  await env.dispose();
});

const DAY = 86_400_000;
const NOW = new Date("2026-12-16T06:00:00.000Z");
const PACKED = Date.parse("2026-09-01T04:00:00.000Z");
const KG = { available: 50_000, reserved: 40_000 };

const sourceRow = (n: number, over: Record<string, unknown> = {}) => ({
  legacyId: `c${String(n).padStart(24, "0")}`,
  serial: `19C${700 + n}`,
  dieSeries: "R",
  dieSectionCode: "D1",
  quantity: 20,
  weightG: 30_000 + n,
  lengthMm: 3_658,
  poNumber: null,
  createdAt: PACKED,
  updatedAt: Date.parse("2026-12-01T05:00:00.000Z"),
  locationCode: "Y2",
  ...over,
});

test("sold history, dispatched and void bundles are in no live stock figure", async () => {
  setClock(NOW);
  const { companyId } = await env.seedCompany({ settings: { bundleNumbering: "plant" } });
  const owner = env.caller({ role: "owner", companyId });
  await owner.stock.locations.seedDefaults();
  const dieId = await env.seedDie(companyId, { series: "R", sectionCode: "D1" });
  const customerId = await env.seedCustomer(companyId);
  const yard = (await owner.stock.locations.list()).items.find((l) => l.code === "Y2")!.id;
  let call = 0;
  const live = async (n: number, over: Record<string, unknown> = {}) =>
    (await owner.legacy.importLive({ clientRequestId: `counters-live-${String(++call).padStart(6, "0")}`, rows: [sourceRow(n, over)] })).ids[0]!;
  const load = async (bundleId: string, vehicleNo: string) => {
    const d = await owner.dispatch.create({ customerId, vehicleNo });
    await owner.dispatch.addBundle({ id: d.id, bundleId, allowUnassigned: true });
    await owner.dispatch.reserve({ id: d.id });
    return d.id;
  };

  await live(1, { weightG: KG.available });
  await load(await live(2, { weightG: KG.reserved }), "GJ05AB1234");

  /** Each live stock figure, named by the screen that shows it. */
  const counters = async () => {
    const today = await owner.dashboard.today();
    if (!("kpis" in today)) throw new Error("no figures on Today");
    const ageing = await owner.analytics.stockAge({});
    const sections = async (status?: "available" | "reserved") =>
      (await owner.bundle.stockSummary(status ? { status } : {})).items.map((i) => [i.dieId, Number(i.bundleCount), Number(i.totalWeightG)]);
    const list = async (status: "available" | "reserved") => {
      const l = await owner.bundle.listBundles({ status });
      return { rows: l.items.map((r) => r.serial), total: Number(l.total), totals: l.totals, stock: l.stock };
    };
    // What the plant's print computer keeps for when the internet is down: the bundles themselves.
    const manifest = await snapshot.buildOrGetCompanySnapshotManifest(env.db, { companyId, forceRebuild: true });
    const kept = manifest.sections.find((s) => s.section === "stock")!.snapshotId;
    const chunks = await env.db.select().from(edgeSnapshotChunk).where(eq(edgeSnapshotChunk.snapshotId, kept));
    const months = await owner.reports.materials({ from: "2026-12-01", to: "2026-12-16" });
    return {
      today: { g: today.kpis.inStockG, bundles: today.kpis.inStockBundles, available: today.stock.available, reserved: today.stock.reserved },
      stockScreen: { default: await sections(), available: await sections("available"), held: await sections("reserved") },
      lengths: await owner.stock.byDieLength({}),
      yards: await owner.stock.byYard({}),
      bundlesList: { available: await list("available"), held: await list("reserved"), anyStatusStock: (await owner.bundle.listBundles({})).stock },
      ledger: {
        balance: (await owner.stock.balance({ itemKind: "bundle" })).items.filter((r) => r.qtyG !== 0).map((r) => [r.locationId, r.qtyG]).sort(),
        byLocation: await owner.stock.byLocation({}),
      },
      ageingChart: await owner.analytics.stockAgeing(),
      ageingReport: ageing,
      materialsClosing: months.classes.find((c) => c.class === "bundle")?.closingG,
      plantStock: (await owner.orders.plantStock({ includeUnassigned: true })).total,
      matchStock: (await owner.orders.matchStock({ sectionId: dieId })).items.length,
      edgeBundles: [...new Set(chunks.flatMap((c) => JSON.stringify(c).match(/19C7\d\d/g) ?? []))].sort(),
    };
  };

  const before = await counters();
  expect(before.today).toEqual({
    g: KG.available,
    bundles: 1,
    available: { bundles: 1, weightG: KG.available },
    reserved: { bundles: 1, weightG: KG.reserved },
  });
  expect(before.stockScreen).toEqual({
    default: [[dieId, 1, KG.available]],
    available: [[dieId, 1, KG.available]],
    held: [[dieId, 1, KG.reserved]],
  });
  expect(before.bundlesList.available).toMatchObject({ rows: ["19C701"], total: 1 });
  expect(before.materialsClosing).toBe(KG.available + KG.reserved);
  expect(before.ageingReport.totals).toMatchObject({ bundles: 1 });
  expect(before.edgeBundles).toEqual(["19C701", "19C702"]);
  expect(before.ledger.balance.reduce((s, r) => s + Number(r[1]), 0)).toBe(KG.available + KG.reserved);

  // One of each bundle that is gone, of the same die, length and month.
  const soldBefore = await live(3);
  const check = await owner.legacy.soldBeforeCheck({ bundleIds: [soldBefore] });
  await owner.legacy.markSoldBefore({
    clientRequestId: "counters-mark-000001",
    reason: "Already sold in the old system",
    rows: [{ bundleId: soldBefore }],
    expect: check.total,
  });
  await owner.legacy.importHistory({
    clientRequestId: "counters-sold-000001",
    rows: [sourceRow(4, { locationCode: null }), sourceRow(5, { locationCode: null })],
  });
  await owner.bundle.transitionStatus({ id: await live(6), toStatus: "void", reason: "Wrong weight" });
  await owner.dispatch.complete({ id: await load(await live(7), "GJ05AB1235") });

  const statuses = await env.db
    .select({ status: bundle.status, historical: bundle.historical, n: sql<number>`count(*)` })
    .from(bundle)
    .where(eq(bundle.companyId, companyId))
    .groupBy(bundle.status, bundle.historical);
  expect(Object.fromEntries(statuses.map((s) => [`${s.status}${s.historical ? " history" : ""}`, Number(s.n)]))).toEqual({
    available: 1,
    reserved: 1,
    dispatched: 1,
    "dispatched history": 3,
    void: 1,
  });

  expect(await counters()).toEqual(before);

  // A stock count expects only what is in the yard: closed with nothing scanned, two are missing.
  setClock(new Date(NOW.getTime() + DAY));
  const started = await owner.count.start({ locationIds: [yard] });
  const { report } = await owner.count.get({ sessionId: started.id });
  expect(report.phantom.map((r) => r.serial).sort()).toEqual(["19C701", "19C702"]);
  // Nothing is left for the opening balance to take on.
  expect(await owner.stock.openingBalance()).toMatchObject({ posted: 0, qtyG: 0 });
});
