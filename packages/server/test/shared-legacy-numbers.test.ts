import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import { bundle, company, dieInstance, dispatchItem, docSeries, stockLedger } from "@orrn/db/schema";
import { and, eq } from "drizzle-orm";

import { createTestEnv, type TestEnv } from "./harness";

/**
 * FCMS gave some live bundles a number an older, sold bundle also has. A legacy bundle keeps the number
 * printed on its label, so two bundles of one plant may share a number: one live, the rest sold history.
 * Every number here is made up.
 */

let env: TestEnv;
let setClock: (at: Date | null) => void;
const SLOW = 60_000;

beforeAll(async () => {
  env = await createTestEnv();
  setClock = (await import("../src/lib/clock")).setClockForTests;
});
afterEach(() => setClock(null));
afterAll(async () => {
  await env.dispose();
});

const SHARED = "26A7";
const oldId = (n: string) => `c${n.padStart(24, "0")}`;
const LIVE_ID = oldId("11");
const SOLD_ID = oldId("12");
const LIVE_PACKED = Date.parse("2026-09-01T04:00:00.000Z");
const SOLD_PACKED = Date.parse("2026-01-05T04:00:00.000Z");
const row = (over: Record<string, unknown> = {}) => ({
  legacyId: LIVE_ID,
  serial: SHARED,
  dieSeries: "R",
  dieSectionCode: "D1",
  quantity: 20,
  weightG: 52_400,
  lengthMm: 3_658,
  createdAt: LIVE_PACKED,
  updatedAt: LIVE_PACKED,
  locationCode: "Y2",
  ...over,
});
const soldRow = (over: Record<string, unknown> = {}) =>
  row({ legacyId: SOLD_ID, dieSectionCode: "D2", quantity: 8, weightG: 31_000, lengthMm: 4_877, createdAt: SOLD_PACKED, updatedAt: SOLD_PACKED, locationCode: null, ...over });

async function plant() {
  const { companyId } = await env.seedCompany({ settings: { bundleNumbering: "plant" } });
  const owner = env.caller({ role: "owner", companyId });
  await owner.stock.locations.seedDefaults();
  const dieId = await env.seedDie(companyId, { series: "R", sectionCode: "D1" });
  await env.seedDie(companyId, { series: "R", sectionCode: "D2" });
  const customerId = await env.seedCustomer(companyId);
  return { companyId, owner, dieId, customerId };
}

/** A plant with one number on a live bundle and on a sold one, sold history imported first (as at the switch). */
async function shared() {
  const p = await plant();
  const sold = await p.owner.legacy.importHistory({ clientRequestId: `shared-history-${p.companyId}`, rows: [soldRow()] });
  const live = await p.owner.legacy.importLive({ clientRequestId: `shared-live-${p.companyId}`, rows: [row()] });
  return { ...p, soldId: sold.ids[0]!, liveId: live.ids[0]! };
}
const rowsOf = (companyId: string, serial: string) => env.db.select().from(bundle).where(and(eq(bundle.companyId, companyId), eq(bundle.serial, serial)));

describe("import and the index", () => {
  test("a live bundle keeps a number only sold history has, unchanged, and replays", async () => {
    const p = await shared();
    const rows = await rowsOf(p.companyId, SHARED);
    expect(rows.map((b) => [b.id, b.historical, b.status]).sort()).toEqual([[p.liveId, false, "available"], [p.soldId, true, "dispatched"]].sort());
    const again = await p.owner.legacy.importLive({ clientRequestId: `shared-live-${p.companyId}`, rows: [row()] });
    expect(again).toMatchObject({ replayed: true, ids: [p.liveId] });
    // The live bundle is stock: its kg are on the ledger; the sold one has no row.
    const kg = async (id: string) => (await env.db.select().from(stockLedger).where(eq(stockLedger.itemRef, id))).reduce((s, r) => s + r.qtyG, 0);
    expect(await kg(p.liveId)).toBe(52_400);
    expect(await kg(p.soldId)).toBe(0);
  }, SLOW);

  test("sold history may share its number with older sold history", async () => {
    const p = await shared();
    const more = await p.owner.legacy.importHistory({ clientRequestId: `shared-history-2-${p.companyId}`, rows: [soldRow({ legacyId: oldId("13"), serial: "26A8" })] });
    expect(more.replayed).toBe(false);
    const twin = await p.owner.legacy.importHistory({ clientRequestId: `shared-history-3-${p.companyId}`, rows: [soldRow({ legacyId: oldId("14"), serial: "26A8" })] });
    expect(twin.replayed).toBe(false);
    expect(await rowsOf(p.companyId, "26A8")).toHaveLength(2);
  }, SLOW);

  test("a number a live bundle has is still taken, for live and for history, and nothing is written", async () => {
    const p = await shared();
    await expect(p.owner.legacy.importLive({ clientRequestId: `shared-live-2-${p.companyId}`, rows: [row({ legacyId: oldId("15") })] })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      p.owner.legacy.importHistory({ clientRequestId: `shared-history-4-${p.companyId}`, rows: [soldRow({ legacyId: oldId("16") })] }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await rowsOf(p.companyId, SHARED)).toHaveLength(2);
  }, SLOW);

  test("the database itself refuses a second live bundle with a number, and takes the number in another plant", async () => {
    const p = await shared();
    const [live] = await env.db.select().from(bundle).where(eq(bundle.id, p.liveId));
    await expect((async () => env.db.insert(bundle).values({ ...live!, id: crypto.randomUUID() }))()).rejects.toThrow();
    const other = await plant();
    const there = await other.owner.legacy.importLive({ clientRequestId: `shared-live-${other.companyId}`, rows: [row()] });
    expect(there.replayed).toBe(false);
    // The other plant has one bundle with that number: no question there.
    expect(await other.owner.resolve.byCode({ code: SHARED })).toEqual({ kind: "bundle", bundleId: there.ids[0]!, number: SHARED, serial: SHARED });
  }, SLOW);
});

describe("new numbers", () => {
  test("a packed bundle skips numbers sold history has, even when the counter is behind them", async () => {
    const p = await plant();
    await p.owner.legacy.importHistory({ clientRequestId: `new-history-${p.companyId}`, rows: [soldRow({ serial: "26I5", createdAt: LIVE_PACKED, updatedAt: LIVE_PACKED })] });
    await env.db.update(docSeries).set({ value: 4 }).where(and(eq(docSeries.companyId, p.companyId), eq(docSeries.docType, "bundle")));
    setClock(new Date("2026-09-15T04:00:00.000Z"));
    const yard = (await p.owner.stock.locations.list()).items.find((l) => l.code === "Y1")!.id;
    const pack = () => p.owner.bundle.createReceipt({ dieId: p.dieId, unit: "pcs", locationId: yard, rows: [{ quantity: 10, weightG: 25_000, lengthMm: 3_658 }] });
    const first = await pack();
    expect(first.bundles.map((b) => b.serial)).toEqual(["26I6"]);
    expect((await pack()).bundles.map((b) => b.serial)).toEqual(["26I7"]);
  }, SLOW);

  test("the write itself refuses a number that history took after it was picked", async () => {
    const p = await plant();
    await p.owner.legacy.importHistory({ clientRequestId: `race-history-${p.companyId}`, rows: [soldRow({ serial: "26I9" })] });
    const { newNumbersGuard, isNumberTaken } = await import("../src/lib/bundleNumbers");
    const { atomicBatch } = await import("../src/lib/atomic");
    const [old] = await rowsOf(p.companyId, "26I9");
    const write = (serial: string, seq: number) =>
      atomicBatch(env.db, [
        env.db.insert(bundle).values({ ...old!, id: crypto.randomUUID(), serial, serverSeq: seq, historical: false, status: "available" }),
        newNumbersGuard(env.db, p.companyId, seq),
      ]);
    const error = await write("26I9", 9001).then(() => null, (e: unknown) => e);
    expect(isNumberTaken(error)).toBe(true);
    expect(await rowsOf(p.companyId, "26I9")).toHaveLength(1);
    await write("26I10", 9002);
    expect(await rowsOf(p.companyId, "26I10")).toHaveLength(1);
  }, SLOW);
});

describe("finding a bundle", () => {
  test("a number on two bundles that is also a section and a die: both lookups name every one of them", async () => {
    const p = await plant();
    const CLASH = "90001-1";
    const series = await env.seedDie(p.companyId, { series: "ALPHA", sectionCode: "90001", weightMinG: 5_900, weightMaxG: 6_200 });
    const section = await env.seedDie(p.companyId, { series: "", sectionCode: CLASH, weightMinG: 5_900, weightMaxG: 6_200 });
    const copy = crypto.randomUUID();
    await env.db.insert(dieInstance).values({ id: copy, companyId: p.companyId, sectionId: series, seqNo: 1, code: CLASH, status: "available" });
    const sold = await p.owner.legacy.importHistory({ clientRequestId: `clash-history-${p.companyId}`, rows: [soldRow({ serial: CLASH })] });
    const live = await p.owner.legacy.importLive({ clientRequestId: `clash-live-${p.companyId}`, rows: [row({ serial: CLASH })] });

    const bundles = await p.owner.resolve.byCode({ code: CLASH });
    expect(bundles.kind === "ambiguous" && bundles.candidates.map((c) => c.bundleId)).toEqual([live.ids[0]!, sold.ids[0]!]);
    expect((await p.owner.resolve.dieCode({ code: CLASH })).map((m) => [m.kind, m.id])).toEqual([["die", copy], ["section", section]]);
  }, SLOW);

  test("the old QR goes straight to its own bundle", async () => {
    const p = await shared();
    expect(await p.owner.resolve.byCode({ code: LIVE_ID })).toEqual({ kind: "bundle", bundleId: p.liveId, number: LIVE_ID, serial: SHARED });
    expect(await p.owner.resolve.byCode({ code: SOLD_ID })).toEqual({ kind: "bundle", bundleId: p.soldId, number: SOLD_ID, serial: SHARED });
    // A bundle's own id does too, and a number nothing shares stays the number.
    expect(await p.owner.resolve.byCode({ code: p.liveId })).toMatchObject({ bundleId: p.liveId, number: LIVE_ID });
  }, SLOW);

  test("the typed number shows both, in stock first, with what tells them apart", async () => {
    const p = await shared();
    const hit = await p.owner.resolve.byCode({ code: SHARED.toLowerCase() });
    expect(hit).toEqual({
      kind: "ambiguous",
      candidates: [
        { bundleId: p.liveId, number: LIVE_ID, serial: SHARED, year: 2026, section: "R D1", weightG: 52_400, pieces: 20, lengthMm: 3_658, packedAt: LIVE_PACKED, status: "available" },
        { bundleId: p.soldId, number: SOLD_ID, serial: SHARED, year: 2026, section: "R D2", weightG: 31_000, pieces: 8, lengthMm: 4_877, packedAt: SOLD_PACKED, status: "dispatched" },
      ],
    });
  }, SLOW);

  test("each has its own page address; the bare number is never a silent pick", async () => {
    const p = await shared();
    expect((await p.owner.bundle.getBySerial({ serial: LIVE_ID })).bundle.id).toBe(p.liveId);
    expect((await p.owner.bundle.getBySerial({ serial: SOLD_ID })).bundle.id).toBe(p.soldId);
    expect((await p.owner.bundle.getBySerial({ serial: p.soldId })).bundle).toMatchObject({ id: p.soldId, serial: SHARED });
    await expect(p.owner.bundle.getBySerial({ serial: SHARED })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "More than one bundle has that number. Scan the bundle QR." });
    const list = await p.owner.bundle.listBundles({ search: SHARED });
    expect(list.items.map((b) => [b.id, b.serial, b.code]).sort()).toEqual([[p.liveId, SHARED, LIVE_ID], [p.soldId, SHARED, SOLD_ID]].sort());
  }, SLOW);

  test("another plant's shared number and old ids are not found", async () => {
    await shared();
    const other = await plant();
    for (const code of [SHARED, LIVE_ID, SOLD_ID]) expect(await other.owner.resolve.byCode({ code })).toEqual({ kind: "not_found" });
  }, SLOW);

  test("a signed-out scan reads the number and the sections, nothing else", async () => {
    const p = await shared();
    const [co] = await env.db.select({ slug: company.slug }).from(company).where(eq(company.id, p.companyId));
    const anon = env.caller(null);
    expect(await anon.resolve.publicBundle({ code: SHARED, companyHost: co!.slug })).toEqual({ number: SHARED, section: "R D1 / R D2" });
    expect(await anon.resolve.publicBundle({ code: SOLD_ID, companyHost: co!.slug })).toEqual({ number: SHARED, section: "R D2" });
  }, SLOW);
});

describe("dispatch", () => {
  test("a typed shared number asks, the picked live bundle goes on, and the sold one never does", async () => {
    const p = await shared();
    const { id } = await p.owner.dispatch.create({ customerId: p.customerId, vehicleNo: "GJ05AB1234" });
    const add = (code: string) => p.owner.dispatch.addBundlesBySerial({ id, serials: [code], allowUnassigned: true });

    const asked = await p.owner.dispatch.scan({ id, serials: [SHARED] });
    expect(asked.results[0]).toMatchObject({ outcome: "ambiguous", candidates: [LIVE_ID, SOLD_ID] });
    expect(asked.results[0]!.choices!.map((c) => [c.bundleId, c.serial, c.status])).toEqual([
      [p.liveId, SHARED, "available"],
      [p.soldId, SHARED, "dispatched"],
    ]);
    expect(asked.refused[0]!.choices).toHaveLength(2);
    expect(asked.results[0]!.message).toContain(SHARED);
    expect(asked.results[0]!.message).not.toContain(LIVE_ID);
    // The office add asks the same way: the phone's bundle page and the web's Undo then send the bundle's own id.
    const officeAsked = await add(SHARED);
    expect(officeAsked.added).toEqual([]);
    expect(officeAsked.results[0]).toMatchObject({ outcome: "ambiguous", candidates: [LIVE_ID, SOLD_ID] });
    expect(officeAsked.refused[0]).toMatchObject({ serial: SHARED, code: "ambiguous" });

    // The sold bundle, by its QR and by its own id, also when its status reads available.
    await env.db.update(bundle).set({ status: "available" }).where(eq(bundle.id, p.soldId));
    for (const code of [SOLD_ID, p.soldId]) {
      const r = await add(code);
      expect(r.added).toEqual([]);
      expect(r.unavailable.map((x) => x.code)).toEqual(["dispatched"]);
      expect((await p.owner.dispatch.scan({ id, serials: [code] })).added).toEqual([]);
    }
    await expect(p.owner.dispatch.addBundle({ id, bundleId: p.soldId, allowUnassigned: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await env.db.select().from(dispatchItem).where(eq(dispatchItem.dispatchId, id))).toEqual([]);

    const added = await add(p.liveId);
    expect(added.added).toEqual([SHARED]);
    const items = await env.db.select().from(dispatchItem).where(eq(dispatchItem.dispatchId, id));
    expect(items.map((i) => i.bundleId)).toEqual([p.liveId]);

    // The packing list bills the live one's weight.
    await p.owner.dispatch.reserve({ id });
    await p.owner.dispatch.complete({ id });
    const detail = await p.owner.dispatch.getDispatch({ id });
    expect(detail.totals.weightG).toBe(52_400);
    // Both are out now, and the number still asks.
    expect(await p.owner.resolve.byCode({ code: SHARED })).toMatchObject({ kind: "ambiguous" });
  }, SLOW);
});

describe("work that only stock can take", () => {
  test("a yard move by number moves the live bundle", async () => {
    const p = await shared();
    const yard = (await p.owner.stock.locations.list()).items.find((l) => l.code === "Y1")!.id;
    const moved = await p.owner.stock.move({ codes: [SHARED], toLocationId: yard });
    expect(moved.moved).toBe(1);
    expect((await env.db.select().from(bundle).where(eq(bundle.id, p.liveId)))[0]!.locationId).toBe(yard);
    expect((await env.db.select().from(bundle).where(eq(bundle.id, p.soldId)))[0]!.locationId).toBeNull();
  }, SLOW);

  test("a stock count by typed number counts the live bundle, so it is never listed as missing", async () => {
    const p = await shared();
    const yard = (await p.owner.stock.locations.list()).items.find((l) => l.code === "Y2")!.id;
    const s = await p.owner.count.start({ locationIds: [yard] });
    const scan = await p.owner.count.scan({ sessionId: s.id, codes: [SHARED] });
    expect(scan.results[0]).toMatchObject({ outcome: "recorded", match: "here", bundle: { id: p.liveId } });
    const report = await p.owner.count.close({ sessionId: s.id });
    expect(report.phantom).toEqual([]);
  }, SLOW);

  test("a trace and a quality hold by number take the live bundle", async () => {
    const p = await shared();
    const { bundleBySerial } = await import("../src/lib/codeResolver");
    expect((await bundleBySerial(env.db, p.companyId, SHARED, { live: true }))!.id).toBe(p.liveId);
    expect((await bundleBySerial(env.db, p.companyId, SOLD_ID, { live: true }))!.id).toBe(p.soldId);
    const trace = await p.owner.foundry.casts.traceBundle({ serial: SHARED });
    expect(trace.bundle.id).toBe(p.liveId);
  }, SLOW);

  test("a complaint never guesses which bundle a shared number means", async () => {
    const p = await shared();
    await expect(p.owner.complaints.open({ serial: SHARED, kind: "other", description: "Scratched" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }, SLOW);
});

describe("labels", () => {
  test("a reprinted label shows the printed number and its QR finds that one bundle", async () => {
    const p = await shared();
    for (const [id, old] of [[p.liveId, LIVE_ID], [p.soldId, SOLD_ID]] as const) {
      const sheet = await p.owner.bundle.labelSheet({ bundleIds: [id] });
      expect(sheet.labels[0]!.serial).toBe(SHARED);
      const code = decodeURIComponent(new URL(sheet.labels[0]!.qr).pathname.replace(/^\/b\//, ""));
      expect(code).toBe(old);
      expect(await p.owner.resolve.byCode({ code: sheet.labels[0]!.qr })).toMatchObject({ kind: "bundle", bundleId: id, serial: SHARED });
    }
    // A number nothing shares keeps its own QR.
    const alone = await p.owner.legacy.importLive({ clientRequestId: `shared-live-3-${p.companyId}`, rows: [row({ legacyId: oldId("17"), serial: "26A9" })] });
    const sheet = await p.owner.bundle.labelSheet({ bundleIds: alone.ids });
    expect(new URL(sheet.labels[0]!.qr).pathname).toBe("/b/26A9");
  }, SLOW);

  test("the label printer's job key differs for two bundles with one number", async () => {
    const p = await shared();
    const { bundleCodes } = await import("../src/lib/codeResolver");
    const rows = await rowsOf(p.companyId, SHARED);
    const codes = await bundleCodes(env.db, p.companyId, rows);
    expect(new Set(codes.values()).size).toBe(2);
  }, SLOW);
});
