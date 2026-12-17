import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";

import { dieCopyNext } from "@orrn/domain";
import { auditLog, company, packingList, bundle, bundleGroup, bundleStatusEvent, die, dieInstance, dieWeightReading, dispatchItem, docSeries, legacyBundleMap, stockLedger } from "@orrn/db/schema";
import { and, eq, inArray } from "drizzle-orm";

import { createTestEnv, type TestEnv } from "./harness";

let env: TestEnv;
let setClock: (at: Date | null) => void;

beforeAll(async () => {
  env = await createTestEnv();
  // Lazy clock import is required by the D1 harness's cloudflare:workers mock.
  setClock = (await import("../src/lib/clock")).setClockForTests;
});

afterEach(() => setClock(null));

afterAll(async () => {
  await env.dispose();
});

const oldId = (suffix: string) => `c${suffix.padStart(24, "0")}`;
const sourceRow = (over: Record<string, unknown> = {}) => ({
  legacyId: oldId("1"),
  serial: "26I4086",
  dieSeries: "R",
  dieSectionCode: "D1",
  quantity: 20,
  weightG: 52_400,
  lengthMm: 3_658,
  poNumber: "PO-OLD",
  createdAt: Date.parse("2026-09-01T04:00:00.000Z"),
  updatedAt: Date.parse("2026-09-01T05:00:00.000Z"),
  locationCode: "Y2",
  ...over,
});

async function plant() {
  const { companyId } = await env.seedCompany({ settings: { bundleNumbering: "plant" } });
  const owner = env.caller({ role: "owner", companyId });
  await owner.stock.locations.seedDefaults();
  const dieId = await env.seedDie(companyId, { series: "R", sectionCode: "D1" });
  const customerId = await env.seedCustomer(companyId);
  const copyRequestId = `fcms-cutover-copies-${companyId}`;
  const copies = await owner.legacy.importDieCopies({
    clientRequestId: copyRequestId,
    rows: [{ dieSeries: "R", dieSectionCode: "D1", reviewReason: "brochure" }],
  });
  return { companyId, owner, dieId, customerId, copyId: copies.ids[0]!, copyRequestId };
}

describe("FCMS legacy cutover", () => {
  test("the gun takes imported stock with no order line, and the list bills 12 ft as 12 ft", async () => {
    const p = await plant();
    await env.db.update(company).set({ settings: { bundleNumbering: "plant", lengthUnit: "inch" } }).where(eq(company.id, p.companyId));
    // 20 pcs of 12 ft at 41.800 kg = 2.090 kg/12ft, the 2.1 boundary. 3658 mm as it is stored gives 2.0.
    await p.owner.legacy.importLive({ clientRequestId: "fcms-cutover-live-scan-0001", rows: [sourceRow({ weightG: 41_800 })] });
    const { id } = await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId: p.customerId });
    const packer = env.caller({ role: "packer", companyId: p.companyId });
    const report = await packer.dispatch.scan({ id, serials: [oldId("1")] });
    expect(report.results.map((r) => [r.outcome, r.note])).toEqual([["added", "unassigned"]]);
    const audits = await env.db.select().from(auditLog).where(and(eq(auditLog.companyId, p.companyId), eq(auditLog.action, "dispatch.add_unassigned")));
    expect(audits).toHaveLength(1);
    await p.owner.dispatch.reserve({ id });
    await p.owner.dispatch.complete({ id });
    const [list] = await env.db.select().from(packingList).where(eq(packingList.companyId, p.companyId));
    const text = JSON.stringify(list);
    expect(text).toContain("26I4086");
    expect(text.replaceAll("\\", "")).toMatch(/"kgPer12ftMilli":2090,"range12ft":2\.1/);
  });

  test("a packer voids a wrong weight with a reason and cannot bring it back", async () => {
    const p = await plant();
    const { ids } = await p.owner.legacy.importLive({ clientRequestId: "fcms-cutover-live-void-0001", rows: [sourceRow()] });
    const packer = env.caller({ role: "packer", companyId: p.companyId });
    const id = ids[0]!;
    await expect(packer.bundle.transitionStatus({ id, toStatus: "void" })).rejects.toThrow("Say why");
    await packer.bundle.transitionStatus({ id, toStatus: "void", reason: "Wrong weight" });
    const [ev] = await env.db.select().from(bundleStatusEvent).where(and(eq(bundleStatusEvent.bundleId, id), eq(bundleStatusEvent.toStatus, "void")));
    expect(ev).toMatchObject({ reason: "Wrong weight", fromStatus: "available" });
    expect(ev!.actorId).toBeTruthy();
    await expect(packer.bundle.transitionStatus({ id, toStatus: "available" })).rejects.toThrow("permission");
    await env.caller({ role: "supervisor", companyId: p.companyId }).bundle.transitionStatus({ id, toStatus: "available" });
  });

  test("sequential chunks with different sections allocate distinct legacy groups", async () => {
    const p = await plant();
    await env.seedDie(p.companyId, { series: "R", sectionCode: "D2" });
    await env.seedDie(p.companyId, { series: "R", sectionCode: "D3" });
    await p.owner.legacy.importLive({
      clientRequestId: "fcms-cutover-live-multiple-groups",
      rows: [
        sourceRow(),
        sourceRow({ legacyId: oldId("2"), serial: "26I4087", dieSectionCode: "D2", locationCode: null }),
      ],
    });
    await p.owner.legacy.importHistory({
      clientRequestId: "fcms-cutover-history-new-group",
      rows: [sourceRow({ legacyId: oldId("3"), serial: "25J540", dieSectionCode: "D3", locationCode: null })],
    });
    const groups = await env.db.select().from(bundleGroup).where(eq(bundleGroup.companyId, p.companyId));
    expect(groups).toHaveLength(3);
    expect(new Set(groups.map((row) => row.code)).size).toBe(3);
    expect((await env.db.select().from(bundle).where(eq(bundle.companyId, p.companyId))).length).toBe(3);
  });

  test("physical copies start pending, replay once, and release only after review", async () => {
    const p = await plant();
    const [copy] = await env.db.select().from(dieInstance).where(eq(dieInstance.id, p.copyId));
    expect(copy).toMatchObject({ sectionId: p.dieId, seqNo: 1, code: "D1-1", status: "pending", tierRank: null, trialKgPer12ftMilli: null });
    expect(copy!.notes).toContain("FCMS legacy seed; brochure section band");
    expect(dieCopyNext(copy!.status, "issue")).toBeNull();
    expect(dieCopyNext(copy!.status, "trialIssue")).toBeNull();

    const replay = await p.owner.legacy.importDieCopies({
      clientRequestId: p.copyRequestId,
      rows: [{ dieSeries: "R", dieSectionCode: "D1", reviewReason: "brochure" }],
    });
    expect(replay).toMatchObject({ replayed: true, copyCount: 1, ids: [p.copyId] });
    expect((await env.db.select().from(dieInstance).where(eq(dieInstance.companyId, p.companyId))).length).toBe(1);

    await expect(p.owner.dieInstance.releasePending({ id: p.copyId, reviewNote: "Checked physical card" })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await env.db.update(die).set({ cavityCount: 2 }).where(eq(die.id, p.dieId));
    await env.db.update(dieInstance).set({ tierRank: 2 }).where(eq(dieInstance.id, p.copyId));
    await env.db.insert(dieWeightReading).values({ id: crypto.randomUUID(), companyId: p.companyId, dieInstanceId: p.copyId, kgPer12ftMilli: 2_600, readAt: new Date() });
    await expect(p.owner.dieInstance.releasePending({ id: p.copyId, reviewNote: "Checked physical card" })).resolves.toEqual({ success: true });
    const [released] = await env.db.select().from(dieInstance).where(eq(dieInstance.id, p.copyId));
    expect(released!.status).toBe("available");
  });

  test("live rows preserve identity, section, dates and yard, resolve old QR, replay, and dispatch", async () => {
    const p = await plant();
    const input = {
      clientRequestId: "fcms-cutover-live-0001",
      rows: [sourceRow(), sourceRow({ legacyId: oldId("2"), serial: "OLD-NUMBER", locationCode: null, weightG: 25_000 })],
    };
    const result = await p.owner.legacy.importLive(input);
    expect(result).toMatchObject({ replayed: false, bundleCount: 2, historicalCount: 0, dieCount: 1 });

    const rows = await env.db.select().from(bundle).where(eq(bundle.companyId, p.companyId)).orderBy(bundle.serial);
    expect(rows.map((row) => [row.serial, row.status, row.historical, row.numberStyle, row.dieId])).toEqual([
      ["26I4086", "available", false, "plant", p.dieId],
      ["OLD-NUMBER", "available", false, "legacy", p.dieId],
    ]);
    expect(rows[0]!.createdAt.toISOString()).toBe("2026-09-01T04:00:00.000Z");
    expect(rows[0]!.updatedAt.toISOString()).toBe("2026-09-01T05:00:00.000Z");
    const locations = (await p.owner.stock.locations.list()).items;
    expect(rows[0]!.locationId).toBe(locations.find((row) => row.code === "Y2")!.id);
    expect(rows[1]!.locationId).toBeNull();

    const ledger = await env.db.select().from(stockLedger).where(eq(stockLedger.companyId, p.companyId)).orderBy(stockLedger.line);
    expect(ledger.map((row) => [row.voucherType, row.itemRef, row.locationId, row.qtyG])).toEqual([
      ["opening", result.ids[0]!, locations.find((row) => row.code === "Y2")!.id, 52_400],
      ["opening", result.ids[1]!, null, 25_000],
    ]);
    expect(await p.owner.resolve.byCode({ code: oldId("1") })).toEqual({ kind: "bundle", bundleId: result.ids[0]!, number: "26I4086", serial: "26I4086" });

    const replay = await p.owner.legacy.importLive(input);
    expect(replay).toMatchObject({ replayed: true, bundleCount: 2, ids: result.ids });
    expect((await env.db.select().from(bundle).where(eq(bundle.companyId, p.companyId))).length).toBe(2);
    expect((await env.db.select().from(legacyBundleMap).where(eq(legacyBundleMap.companyId, p.companyId))).length).toBe(2);

    const [series] = await env.db.select().from(docSeries).where(and(eq(docSeries.companyId, p.companyId), eq(docSeries.period, "2026-09")));
    expect(series!.value).toBe(4086);
    expect(rows.every((row) => row.dieInstanceId === null)).toBe(true);

    // Pending copies do not stop normal section-based ORRN packing or numbering.
    setClock(new Date("2026-09-15T04:00:00.000Z"));
    const receipt = await p.owner.bundle.createReceipt({
      dieId: p.dieId,
      unit: "pcs",
      locationId: locations.find((row) => row.code === "Y1")!.id,
      rows: [{ quantity: 10, weightG: 25_000, lengthMm: 3_658 }],
    });
    const [newBundle] = await env.db.select().from(bundle).where(eq(bundle.groupId, receipt.groupId));
    expect(newBundle).toMatchObject({ serial: "26I4087", numberStyle: "plant", dieInstanceId: null, status: "available" });
    expect((await env.db.select().from(legacyBundleMap).where(eq(legacyBundleMap.companyId, p.companyId))).length).toBe(2);

    const dispatch = await p.owner.dispatch.create({ customerId: p.customerId, vehicleNo: "GJ05AB1234" });
    await p.owner.dispatch.addBundle({ id: dispatch.id, bundleId: result.ids[0]!, allowUnassigned: true });
    await p.owner.dispatch.reserve({ id: dispatch.id });
    await p.owner.dispatch.complete({ id: dispatch.id });
    const [dispatched] = await env.db.select().from(bundle).where(eq(bundle.id, result.ids[0]!));
    expect(dispatched!.status).toBe("dispatched");
    const after = await env.db.select().from(stockLedger).where(and(eq(stockLedger.companyId, p.companyId), eq(stockLedger.itemRef, result.ids[0]!)));
    expect(after.reduce((sum, row) => sum + row.qtyG, 0)).toBe(0);
    expect(await p.owner.resolve.byCode({ code: oldId("1") })).toEqual({ kind: "bundle", bundleId: result.ids[0]!, number: "26I4086", serial: "26I4086" });
  });

  test("sold rows stay historical and dispatched with no stock ledger or synthetic dispatch", async () => {
    const p = await plant();
    const live = await p.owner.legacy.importLive({ clientRequestId: "fcms-cutover-live-0002", rows: [sourceRow()] });
    const history = await p.owner.legacy.importHistory({
      clientRequestId: "fcms-cutover-history-0001",
      rows: [sourceRow({ legacyId: oldId("3"), serial: "25J540", locationCode: null, createdAt: Date.parse("2025-10-02T04:00:00.000Z"), updatedAt: Date.parse("2025-10-03T04:00:00.000Z") })],
    });
    expect(history).toMatchObject({ replayed: false, bundleCount: 1, historicalCount: 1, openingVoucherId: null });

    const [old] = await env.db.select().from(bundle).where(eq(bundle.id, history.ids[0]!));
    expect(old).toMatchObject({ serial: "25J540", status: "dispatched", historical: true, locationId: null, currentDispatchId: null, dieId: p.dieId });
    expect(await env.db.select().from(stockLedger).where(eq(stockLedger.itemRef, old!.id))).toEqual([]);
    expect(await env.db.select().from(dispatchItem).where(eq(dispatchItem.bundleId, old!.id))).toEqual([]);
    const events = await env.db.select().from(bundleStatusEvent).where(eq(bundleStatusEvent.bundleId, old!.id)).orderBy(bundleStatusEvent.at);
    expect(events.map((row) => [row.fromStatus, row.toStatus, row.reason, row.actorId])).toEqual([
      [null, "available", "legacy-import", null],
      ["available", "dispatched", "legacy-import", null],
    ]);
    expect(await p.owner.resolve.byCode({ code: oldId("3") })).toEqual({ kind: "bundle", bundleId: old!.id, number: "25J540", serial: "25J540" });
    const [series] = await env.db.select().from(docSeries).where(and(eq(docSeries.companyId, p.companyId), eq(docSeries.period, "2025-10")));
    expect(series!.value).toBe(540);
    expect((await env.db.select().from(bundle).where(eq(bundle.companyId, p.companyId))).map((row) => row.id).sort()).toEqual([...live.ids, ...history.ids].sort());
    const reconciled = await p.owner.legacy.reconcile();
    const [liveRow] = await env.db.select().from(bundle).where(eq(bundle.id, live.ids[0]!));
    expect(reconciled.mapCount).toBe(2);
    expect(reconciled.bundleCount).toBe(2);
    expect(reconciled.legacyDieCopyCount).toBe(1);
    expect(reconciled.rows).toHaveLength(2);
    expect(reconciled.rows).toEqual(expect.arrayContaining([
      { historical: false, locationId: liveRow!.locationId, count: 1, weightG: 52_400 },
      { historical: true, locationId: null, count: 1, weightG: 52_400 },
    ]));
  });

  // Review of doc 13: sold history was refused only because its status is `dispatched`. Each case below
  // first moves the historical bundle to the status the path would accept, so only the explicit guard stops it.
  describe("historical bundles never go back to stock", () => {
    async function soldBundle() {
      const p = await plant();
      const history = await p.owner.legacy.importHistory({
        clientRequestId: `fcms-cutover-history-guard-${p.companyId}`,
        rows: [sourceRow({ legacyId: oldId("9"), serial: "25J541", locationCode: null })],
      });
      const id = history.ids[0]!;
      const force = (status: "available" | "void") => env.db.update(bundle).set({ status }).where(eq(bundle.id, id));
      const read = async () => (await env.db.select().from(bundle).where(eq(bundle.id, id)))[0]!;
      const dispatch = await p.owner.dispatch.create({ customerId: p.customerId, vehicleNo: "GJ05AB1234" });
      return { ...p, id, force, read, dispatch };
    }

    test("the floor scan and the office add by serial refuse it, also when its status reads available", async () => {
      const s = await soldBundle();
      await s.force("available");
      const scan = await s.owner.dispatch.scan({ id: s.dispatch.id, serials: ["25J541"] });
      expect(scan.added).toEqual([]);
      expect(scan.results.map((row) => row.outcome)).toEqual(["dispatched"]);
      const office = await s.owner.dispatch.addBundlesBySerial({ id: s.dispatch.id, serials: ["25J541"], allowUnassigned: true });
      expect(office.added).toEqual([]);
      expect(office.unavailable.map((row) => row.code)).toEqual(["dispatched"]);
      // By its old FCMS QR too.
      const byQr = await s.owner.dispatch.addBundlesBySerial({ id: s.dispatch.id, serials: [oldId("9")], allowUnassigned: true });
      expect(byQr.added).toEqual([]);
      expect(await env.db.select().from(dispatchItem).where(eq(dispatchItem.bundleId, s.id))).toEqual([]);
      expect((await s.read()).status).toBe("available");
    });

    test("the office add by id refuses it, also when its status reads available", async () => {
      const s = await soldBundle();
      await s.force("available");
      await expect(s.owner.dispatch.addBundle({ id: s.dispatch.id, bundleId: s.id, allowUnassigned: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await env.db.select().from(dispatchItem).where(eq(dispatchItem.bundleId, s.id))).toEqual([]);
    });

    test("reserve refuses a dispatch that lists it", async () => {
      const s = await soldBundle();
      await s.force("available");
      await env.db.insert(dispatchItem).values({ id: crypto.randomUUID(), companyId: s.companyId, dispatchId: s.dispatch.id, bundleId: s.id });
      await expect(s.owner.dispatch.reserve({ id: s.dispatch.id })).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await s.read()).status).toBe("available");
    });

    test("no status change applies to it: void to available, available to void, or out of dispatched", async () => {
      const s = await soldBundle();
      await expect(s.owner.bundle.transitionStatus({ id: s.id, toStatus: "available" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await s.force("void");
      await expect(s.owner.bundle.transitionStatus({ id: s.id, toStatus: "available", reason: "found it" })).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: expect.stringContaining("FCMS sold history"),
      });
      expect((await s.read()).status).toBe("void");
      await s.force("available");
      await expect(s.owner.bundle.transitionStatus({ id: s.id, toStatus: "void" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect((await s.read()).status).toBe("available");
      expect(await env.db.select().from(stockLedger).where(eq(stockLedger.itemRef, s.id))).toEqual([]);
    });
  });

  test("reconcile counts every bundle in the company, also bundles that have no old QR link", async () => {
    const p = await plant();
    await env.seedBundles(p.companyId, p.dieId, 3);
    const reconciled = await p.owner.legacy.reconcile();
    // The runner's empty-target guard needs this: a tenant packed in ORRN has bundles but no maps.
    expect(reconciled).toMatchObject({ rows: [], mapCount: 0, bundleCount: 3 });
    const other = await env.seedCompany();
    expect(await env.caller({ role: "owner", companyId: other.companyId }).legacy.reconcile()).toMatchObject({ bundleCount: 0 });
  });

  test("preflight rejects missing sections, serial/CUID conflicts and cross-mode duplicates without writes", async () => {
    const p = await plant();
    await expect(
      p.owner.legacy.importLive({ clientRequestId: "fcms-cutover-live-0003", rows: [sourceRow({ dieSectionCode: "MISSING" })] }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await env.db.select().from(bundle).where(eq(bundle.companyId, p.companyId))).toEqual([]);

    await p.owner.legacy.importLive({ clientRequestId: "fcms-cutover-live-0004", rows: [sourceRow()] });
    await expect(
      p.owner.legacy.importHistory({ clientRequestId: "fcms-cutover-history-0002", rows: [sourceRow({ legacyId: oldId("4"), locationCode: null })] }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      p.owner.legacy.importHistory({ clientRequestId: "fcms-cutover-history-0003", rows: [sourceRow({ serial: "26I4087", locationCode: null })] }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await env.db.select().from(bundle).where(eq(bundle.companyId, p.companyId))).length).toBe(1);
  });

  // CodeRabbit PR #35: the first answer is lost but the server commits it anyway. The commit lands after the
  // resend's replay probe and before its old-ID and serial lookups. Those lookups then find this request's own
  // rows. The resend must answer replayed, not CONFLICT.
  for (const mode of ["live", "history"] as const) {
    test(`a ${mode} resend whose first copy commits after its replay probe answers replayed`, async () => {
      const p = await plant();
      const input = {
        clientRequestId: `fcms-cutover-${mode}-probe-race`,
        rows: [sourceRow({ locationCode: mode === "live" ? "Y2" : null })],
      };
      const send = () => (mode === "live" ? p.owner.legacy.importLive(input) : p.owner.legacy.importHistory(input));
      const first = await send();
      expect(first.replayed).toBe(false);
      const importReplay = await import("../src/lib/importReplay");
      // The resend's first probe ran before the first copy committed, so it saw nothing.
      const spy = spyOn(importReplay, "replayState").mockImplementationOnce(() => "new");
      try {
        expect(await send()).toMatchObject({ replayed: true, bundleCount: 1, ids: first.ids });
      } finally {
        spy.mockRestore();
      }
      expect((await env.db.select().from(bundle).where(eq(bundle.companyId, p.companyId))).length).toBe(1);
      expect((await env.db.select().from(legacyBundleMap).where(eq(legacyBundleMap.companyId, p.companyId))).length).toBe(1);
    });
  }

  test("history refuses a stock location and duplicate serials inside one chunk", async () => {
    const p = await plant();
    await expect(
      p.owner.legacy.importHistory({ clientRequestId: "fcms-cutover-history-0004", rows: [sourceRow()] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      p.owner.legacy.importLive({
        clientRequestId: "fcms-cutover-live-0005",
        rows: [sourceRow(), sourceRow({ legacyId: oldId("2") })],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await env.db.select().from(bundle).where(eq(bundle.companyId, p.companyId))).toEqual([]);
  });

  test("tenant isolation: another plant's serial, CUID and section do not satisfy preflight", async () => {
    const a = await plant();
    const b = await plant();
    await a.owner.legacy.importLive({ clientRequestId: "fcms-cutover-live-0006", rows: [sourceRow()] });
    const other = await b.owner.legacy.importLive({ clientRequestId: "fcms-cutover-live-0006", rows: [sourceRow({ locationCode: "Y1" })] });
    expect(other.replayed).toBe(false);
    expect(await b.owner.resolve.byCode({ code: oldId("1") })).toEqual({ kind: "bundle", bundleId: other.ids[0]!, number: "26I4086", serial: "26I4086" });
    const maps = await env.db.select().from(legacyBundleMap).where(inArray(legacyBundleMap.companyId, [a.companyId, b.companyId]));
    expect(maps.length).toBe(2);
    expect(new Set(maps.map((row) => row.bundleId)).size).toBe(2);
  });
});
