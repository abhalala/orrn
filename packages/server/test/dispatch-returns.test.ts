/**
 * Bundles back from a completed dispatch (`dispatch.returns`, migration 0072): stock and ledger, every
 * figure of dispatched weight, the packing list left as sent, undo, races, who may, and the plant wall.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import { auditLog, bundle, bundleStatusEvent, dieInstance, dispatchItem, dispatchReturn, labelTemplate, location, packingList, packingListLine, printerProfile, printLog, salesOrderLine, stockLedger } from "@orrn/db/schema";
import { spoolDeployment } from "@orrn/db/schema/spool";
import { and, eq, inArray } from "drizzle-orm";

import { setClockForTests } from "../src/lib/clock";
import { createEdgeEnrollmentNode, pollEdgeCommands } from "../src/lib/edge-v1";
import { DEV_MASTER_KEY } from "./env-mock";
import { createTestEnv, type TestEnv } from "./harness";
import { FT12, opHelpers } from "./orders-w1-fixture";
import { confirmOrder, ist, kg, NOON, ROLES, salesHelpers, SLOW, type SalesPlant } from "./sales-fixture";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
}, SLOW);
afterAll(async () => {
  await env.dispose();
});
afterEach(() => setClockForTests(null));

const helpers = salesHelpers(() => env);

const DAY = "2026-10-03";
/** Runs `first` just before the next write batch that holds a statement matching `has`: the race a read cannot see. */
function beforeBatch(has: RegExp, first: () => Promise<unknown>) {
  const db = env.db as unknown as { batch(s: readonly { toSQL(): { sql: string } }[]): Promise<unknown> };
  const own = Object.prototype.hasOwnProperty.call(db, "batch");
  const real = db.batch;
  const restore = () => {
    if (own) db.batch = real;
    else delete (db as { batch?: unknown }).batch;
  };
  let ran = false;
  db.batch = async function (statements) {
    if (!ran && statements.some((s) => has.test(s.toSQL().sql))) {
      ran = true;
      restore();
      await first();
    }
    return real.call(db, statements);
  };
  return { restore, ran: () => ran };
}
const refusal = (p: Promise<unknown>) => p.then(() => null, (e: { code?: string; message: string }) => ({ code: e.code, message: e.message }));

/** An order of 1,000 kg, four bundles (100, 200, 300, 400 kg) packed for it, all sent on one dispatch. */
async function sent(opts: { settings?: Record<string, unknown> } = {}) {
  setClockForTests(NOON);
  const p = await helpers.plant(opts);
  const o = await p.order([{ dieId: p.dieA, kg: 1_000 }]);
  await confirmOrder(p.owner, o.id);
  const serials = await p.pack(p.dieA, [{ kg: 100 }, { kg: 200 }, { kg: 300 }, { kg: 400 }], o.lineIds[0]);
  const id = await p.held(serials);
  await p.owner.dispatch.complete({ id });
  const items = await helpers.itemsOf(id);
  const b = (i: number) => items.find((it) => it.serial === serials[i])!.bundleId;
  return { p, o, lineId: o.lineIds[0]!, id, serials, b };
}

async function row(bundleId: string) {
  const [r] = await env.db.select().from(bundle).where(eq(bundle.id, bundleId));
  return r!;
}

/** Every screen's dispatched kg for this plant, in grams. They must all read the same. */
async function figures(p: SalesPlant, s: { id: string; lineId: string; orderId: string }) {
  const range = { from: DAY, to: DAY };
  const [list, detail, today, line, order, book, customer, board, customerKg, trends, volume, month, morning] = await Promise.all([
    p.owner.dispatch.listDispatches({}),
    p.owner.dispatch.getDispatch({ id: s.id }),
    p.owner.dashboard.today(),
    p.lineOf(s.lineId),
    p.owner.orders.get({ id: s.orderId }),
    p.owner.orders.list({}),
    p.owner.analytics.customerSummary({ customerId: p.customerId, bucket: "week", ...range }),
    p.owner.analytics.customerLeaderboard({ ...range }),
    p.owner.analytics.customerKg(range),
    p.owner.analytics.trends({ days: 7 }),
    p.owner.analytics.dispatchVolume({ months: 1 }),
    p.owner.reports.salesRegisterCsv({ month: DAY.slice(0, 7) }),
    p.owner.reports.morning({ day: DAY }),
  ]);
  const csv = month.csv.split("\r\n");
  const kgCol = csv[0]!.split(",").indexOf("Kg");
  const bookRow = (book.items as { id: string; bar: { dispatchedG: number } }[]).find((x) => x.id === s.orderId)!;
  return {
    "dispatch list": list.items.find((x) => x.id === s.id)!.totalWeightG,
    "dispatch detail": detail.totals.weightG,
    "dispatch POs": detail.pos.reduce((sum, x) => sum + x.weightG, 0),
    "Today KPI": today.dispatchedToday.weightG,
    "order line": line.dispatchedG,
    "order page": order.lines[0]!.dispatchedG,
    "order book": bookRow.bar.dispatchedG,
    "customer page": customer.totals.kgG,
    "customer page, recent": customer.recentDispatches[0]!.kgG,
    leaderboard: board.rows[0]?.kgG ?? 0,
    "customer list": customerKg.rows[0]?.kgG ?? 0,
    "Today chart": trends.reduce((sum, d) => sum + d.dispatchedKgG, 0),
    "dispatch volume": volume[0]!.kgG,
    "sales register": Math.round(Number(csv[1]!.split(",")[kgCol]) * 1000),
    "owner page": morning.dispatchedG,
  };
}
const allEqual = (f: Record<string, number>, g: number) => expect(f).toEqual(Object.fromEntries(Object.keys(f).map((k) => [k, g])));

describe("a return", () => {
  test("puts the bundles back in stock at their yard, posts the ledger, and every dispatched figure drops by them; the packing list stays", async () => {
    const { p, o, lineId, id, b, serials } = await sent();
    const s = { id, lineId, orderId: o.id };
    allEqual(await figures(p, s), kg(1_000));
    const plBefore = await helpers.plRow(id);

    const res = await p.as("supervisor").dispatch.returns.create({ dispatchId: id, bundleIds: [b(0), b(1)], returnedOn: DAY, reason: "Bent in transit" });
    expect(res).toMatchObject({ bundles: 2, weightG: kg(300), replayed: false });

    expect(await row(b(0))).toMatchObject({ status: "available", currentDispatchId: null, locationId: p.yard, salesOrderLineId: lineId });
    expect(await row(b(2))).toMatchObject({ status: "dispatched", currentDispatchId: id });

    const posted = await helpers.ledgerOf(p.companyId, res.returnId);
    expect(posted.map((r) => ({ type: r.voucherType, g: r.qtyG, at: r.locationId, line: r.line })).sort((x, y) => x.line - y.line)).toEqual([
      { type: "dispatch_return", g: kg(100), at: p.yard, line: 1 },
      { type: "dispatch_return", g: kg(200), at: p.yard, line: 2 },
    ]);
    const left = await helpers.ledgerOf(p.companyId, id);
    expect(new Set(posted.map((r) => r.reversalOf))).toEqual(new Set(left.filter((r) => [b(0), b(1)].includes(r.itemRef)).map((r) => r.id)));
    await helpers.expectLedgerConsistent(p);

    allEqual(await figures(p, s), kg(700));
    const detail = await p.owner.dispatch.getDispatch({ id });
    expect(detail.sent).toMatchObject({ bundles: 4, weightG: kg(1_000) });
    expect(detail.totals).toMatchObject({ bundles: 2, weightG: kg(700) });
    expect(detail.returned).toMatchObject({ bundles: 2, weightG: kg(300) });
    expect(detail.returns).toHaveLength(1);
    expect(detail.returns[0]).toMatchObject({ reason: "Bent in transit", returnedOn: DAY, bundles: 2, weightG: kg(300), undoneAt: null });
    expect(detail.returns[0]!.items.map((i) => i.serial)).toEqual([serials[0]!, serials[1]!]);

    // The line is open again by what came back, and the bundles are in stock on it.
    const line = await p.lineOf(lineId);
    expect(line).toMatchObject({ dispatchedG: kg(700), bakiG: kg(300), producedG: kg(1_000) });
    const strip = (await p.owner.orders.get({ id: o.id })).lineDetails.find((x) => x.lineId === lineId)!.strip;
    expect(strip).toMatchObject({ inStockG: kg(300) });

    // The packing list is the one that was sent: no new revision, same rows.
    expect(await helpers.plRow(id)).toEqual(plBefore);
    expect((await helpers.dispatchRow(id)).plNumber).toBe(plBefore!.code);
  }, SLOW);

  test("the sales register adds its return columns only in a month that has a return", async () => {
    const { p, id, b } = await sent();
    const before = (await p.owner.reports.salesRegisterCsv({ month: "2026-10" })).csv.split("\r\n");
    expect(before[0]!.endsWith("PO numbers,Dispatch")).toBe(true);
    await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(3)], returnedOn: DAY, reason: "Wrong length" });
    const after = (await p.owner.reports.salesRegisterCsv({ month: "2026-10" })).csv.split("\r\n");
    expect(after[0]!).toBe(`${before[0]!},Returned bundles,Returned kg`);
    expect(after[1]!.endsWith(",1,400.000")).toBe(true);
  }, SLOW);

  test("a late return: the ledger moves on the day they came back, the figures on the day they left", async () => {
    const { p, o, lineId, id, b } = await sent();
    setClockForTests(ist("2026-10-20T10:00:00"));
    const res = await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: "2026-10-18", reason: "Customer sent it back" });
    const [posted] = await helpers.ledgerOf(p.companyId, res.returnId);
    expect(posted!.postedAt).toEqual(ist("2026-10-18T12:00:00"));
    expect((await p.owner.analytics.customerKg({ from: DAY, to: DAY })).rows[0]!.kgG).toBe(kg(900));
    expect((await p.owner.analytics.customerKg({ from: "2026-10-18", to: "2026-10-20" })).rows).toEqual([]);
    expect((await p.lineOf(lineId)).dispatchedG).toBe(kg(900));
    expect(o.id).toBeTruthy();
  }, SLOW);

  test("the material reconciliation nets the return under dispatch and leaves no gap of its own", async () => {
    const { p, id, b } = await sent();
    const before = await p.owner.reports.materials({ from: DAY, to: DAY });
    await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" });
    const after = await p.owner.reports.materials({ from: DAY, to: DAY });
    expect(JSON.stringify(after)).not.toEqual(JSON.stringify(before));
    const gaps = (r: unknown) => (JSON.stringify(r).match(/"gapG":-?\d+/g) ?? []).sort();
    expect(gaps(after)).toEqual(gaps(before));
  }, SLOW);

  test("a returned bundle goes out again on a second dispatch, and each dispatch counts it once at most", async () => {
    const { p, o, lineId, id, b, serials } = await sent();
    await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Held at the gate" });
    const again = await p.held([serials[0]!]);
    await p.owner.dispatch.complete({ id: again });
    expect((await p.lineOf(lineId)).dispatchedG).toBe(kg(1_000));
    const { items } = await p.owner.dispatch.listDispatches({});
    expect(items.find((x) => x.id === id)!.totalWeightG).toBe(kg(900));
    expect(items.find((x) => x.id === again)!.totalWeightG).toBe(kg(100));
    await helpers.expectLedgerConsistent(p);
    expect((await p.owner.orders.get({ id: o.id })).order.status).toBe("dispatching");
    // The first return cannot be undone now: the bundle is out with the second load.
    const [r] = (await p.owner.dispatch.getDispatch({ id })).returns;
    expect(await refusal(p.owner.dispatch.returns.undo({ returnId: r!.id, reason: "Recorded by mistake" }))).toMatchObject({ code: "BAD_REQUEST" });
    // And after that load's own return it still cannot: it would jump back over the second dispatch.
    await p.owner.dispatch.returns.create({ dispatchId: again, bundleIds: [b(0)], returnedOn: DAY, reason: "Back once more" });
    expect((await refusal(p.owner.dispatch.returns.undo({ returnId: r!.id, reason: "Recorded by mistake" })))!.message).toContain("On another dispatch since");
  }, SLOW);

  test("a bundle that left before it was on the ledger is taken on by its return", async () => {
    const { p, id, b } = await sent();
    // As stock sold before the ledger knew it: the bundle has no rows at all.
    await env.db.delete(stockLedger).where(and(eq(stockLedger.companyId, p.companyId), eq(stockLedger.itemRef, b(0))));
    await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" });
    await helpers.expectLedgerConsistent(p);
  }, SLOW);

  test("refuses: not completed, not on the dispatch, twice, a day before it left, a day ahead, a day that does not exist, a yard not in use", async () => {
    const { p, id, b } = await sent();
    const other = await p.pack(p.dieA, [{ kg: 50 }]);
    const open = await p.held(other);
    const [spare] = await helpers.itemsOf(open);
    const r = p.owner.dispatch.returns;
    const base = { dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" };
    expect(await refusal(r.create({ ...base, dispatchId: open, bundleIds: [spare!.bundleId] }))).toMatchObject({ code: "BAD_REQUEST", message: "Only bundles of a completed dispatch can be returned" });
    expect(await refusal(r.create({ ...base, bundleIds: [b(0), spare!.bundleId] }))).toMatchObject({ code: "BAD_REQUEST" });
    expect((await refusal(r.create({ ...base, returnedOn: "2026-10-02" })))!.message).toContain("left on 2026-10-03");
    expect((await refusal(r.create({ ...base, returnedOn: "2026-10-04" })))!.message).toContain("future");
    expect(await refusal(r.create({ ...base, returnedOn: "2026-02-31" }))).toMatchObject({ code: "BAD_REQUEST" });
    expect(await refusal(r.create({ ...base, locationId: "nowhere" }))).toMatchObject({ code: "BAD_REQUEST" });
    expect(await refusal(r.create({ ...base, reason: "  " }))).toMatchObject({ code: "BAD_REQUEST" });
    await r.create(base);
    expect((await refusal(r.create(base)))!.message).toContain("Already returned");
    await helpers.expectLedgerConsistent(p);
  }, SLOW);

  test("a yard retired since the load left asks for a yard, and takes the one picked", async () => {
    const { p, id, b } = await sent();
    const y2 = (await p.owner.stock.locations.list()).items.find((l) => l.code === "Y2")!.id;
    await env.db.update(location).set({ active: false }).where(eq(location.id, p.yard));
    const base = { dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" };
    expect((await refusal(p.owner.dispatch.returns.create(base)))!.message).toContain("Pick the yard");
    await p.owner.dispatch.returns.create({ ...base, locationId: y2 });
    expect((await row(b(0))).locationId).toBe(y2);
    await helpers.expectLedgerConsistent(p);
  }, SLOW);

  test("no yard in use any more: the bundle is stock without a place, never in the retired yard; a yard opened meanwhile refuses", async () => {
    const { p, id, b } = await sent();
    await env.db.update(location).set({ active: false }).where(and(eq(location.companyId, p.companyId), eq(location.kind, "yard")));
    const base = { dispatchId: id, returnedOn: DAY, reason: "Bent in transit" };
    const { returnId } = await p.owner.dispatch.returns.create({ ...base, bundleIds: [b(0)] });
    expect((await row(b(0))).locationId).toBeNull();
    expect((await env.db.select().from(stockLedger).where(eq(stockLedger.voucherId, returnId))).map((r) => [r.locationId, r.qtyG])).toEqual([[null, 100_000]]);
    const race = beforeBatch(/dispatch_return/, () => env.db.update(location).set({ active: true }).where(eq(location.id, p.yard)));
    expect(await refusal(p.owner.dispatch.returns.create({ ...base, bundleIds: [b(1)] }))).toMatchObject({ code: "CONFLICT" });
    race.restore();
    expect(race.ran()).toBe(true);
    expect((await row(b(1))).status).toBe("dispatched");
    await helpers.expectLedgerConsistent(p);
  }, SLOW);

  test("two people returning the same bundle: one wins, the other changes nothing", async () => {
    const { p, id, b } = await sent();
    const base = { dispatchId: id, returnedOn: DAY, reason: "Bent in transit" };
    const res = await Promise.allSettled([
      p.as("supervisor").dispatch.returns.create({ ...base, bundleIds: [b(0), b(1)] }),
      p.as("manager").dispatch.returns.create({ ...base, bundleIds: [b(1), b(2)] }),
    ]);
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await env.db.select().from(dispatchReturn).where(eq(dispatchReturn.companyId, p.companyId))).toHaveLength(1);
    expect((await env.db.select().from(dispatchItem).where(eq(dispatchItem.dispatchId, id))).filter((i) => i.returnId)).toHaveLength(2);
    await helpers.expectLedgerConsistent(p);
  }, SLOW);

  test("the same request sent twice records one return; another request under its id is refused", async () => {
    const { p, id, b } = await sent();
    const req = { dispatchId: id, bundleIds: [b(0), b(1)], returnedOn: DAY, reason: "Bent in transit", clientRequestId: "return-request-1" };
    const first = await p.owner.dispatch.returns.create(req);
    const again = await p.owner.dispatch.returns.create({ ...req, bundleIds: [b(1), b(0)] });
    expect(again).toEqual({ ...first, replayed: true });
    expect(await refusal(p.owner.dispatch.returns.create({ ...req, bundleIds: [b(2)] }))).toMatchObject({ code: "CONFLICT" });
    expect((await p.owner.dispatch.getDispatch({ id })).returned).toMatchObject({ bundles: 2 });
  }, SLOW);

  test("the same request landing at once, in any order, answers both with the one return", async () => {
    const { p, id, b } = await sent();
    const req = { dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit", clientRequestId: "return-request-2" };
    const res = await Promise.all(Array.from({ length: 5 }, () => p.owner.dispatch.returns.create(req)));
    expect(new Set(res.map((r) => r.returnId)).size).toBe(1);
    expect(res.filter((r) => !r.replayed)).toHaveLength(1);
  }, SLOW);

  test("a request whose twin lands between its replay read and its bundle read answers the twin's return", async () => {
    const { p, id, b } = await sent();
    const req = { dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit", clientRequestId: "return-request-3" };
    const reads = env.db.query.dispatch as unknown as { findFirst: (...a: unknown[]) => Promise<unknown> };
    const real = reads.findFirst;
    let twin: { returnId: string } | null = null;
    reads.findFirst = async (...a) => {
      reads.findFirst = real;
      twin = await p.owner.dispatch.returns.create(req);
      return real.apply(reads, a);
    };
    try {
      const late = await p.owner.dispatch.returns.create(req);
      expect(late).toMatchObject({ returnId: twin!.returnId, replayed: true });
    } finally {
      reads.findFirst = real;
    }
  }, SLOW);

  test("a full load comes back in one go: more bundles than one statement holds", async () => {
    setClockForTests(NOON);
    const p = await helpers.plant();
    const serials = await p.pack(p.dieA, Array.from({ length: 130 }, () => ({ kg: 10 })));
    const id = await p.held(serials);
    await p.owner.dispatch.complete({ id });
    const items = await helpers.itemsOf(id);
    const res = await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: items.map((i) => i.bundleId), returnedOn: DAY, reason: "Truck turned back" });
    expect(res).toMatchObject({ bundles: 130, weightG: kg(1_300) });
    expect((await p.owner.dashboard.today()).dispatchedToday).toMatchObject({ weightG: 0, dispatches: 1 });
    await helpers.expectLedgerConsistent(p);
    expect(await p.owner.dispatch.returns.undo({ returnId: res.returnId, reason: "Recorded by mistake" })).toMatchObject({ bundles: 130, left: 0 });
    await helpers.expectLedgerConsistent(p);
  }, 2 * SLOW);
});

describe("undoing a wrong return", () => {
  test("the bundles are on the dispatch again and every figure is what it was", async () => {
    const { p, o, lineId, id, b } = await sent();
    const s = { id, lineId, orderId: o.id };
    const { returnId } = await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0), b(1)], returnedOn: DAY, reason: "Bent in transit" });
    const res = await p.as("manager").dispatch.returns.undo({ returnId, reason: "Wrong dispatch picked" });
    expect(res).toEqual({ returnId, bundles: 2, weightG: kg(300), left: 0 });
    expect(await row(b(0))).toMatchObject({ status: "dispatched", currentDispatchId: id });
    allEqual(await figures(p, s), kg(1_000));
    await helpers.expectLedgerConsistent(p);
    const [r] = (await p.owner.dispatch.getDispatch({ id })).returns;
    expect(r).toMatchObject({ undoReason: "Wrong dispatch picked", items: [] });
    expect(r!.undoneAt).not.toBeNull();
    expect(await refusal(p.owner.dispatch.returns.undo({ returnId, reason: "Again" }))).toMatchObject({ code: "CONFLICT" });
    // Corrected = recorded again.
    await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(1)], returnedOn: DAY, reason: "Bent in transit" });
    allEqual(await figures(p, s), kg(800));
    await helpers.expectLedgerConsistent(p);
  }, SLOW);

  test("one bundle of a return can be undone alone, then the rest", async () => {
    const { p, id, b } = await sent();
    const { returnId } = await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0), b(1), b(2)], returnedOn: DAY, reason: "Bent in transit" });
    expect(await p.owner.dispatch.returns.undo({ returnId, bundleIds: [b(1)], reason: "Not this one" })).toMatchObject({ bundles: 1, left: 2 });
    expect((await p.owner.dispatch.getDispatch({ id })).returns[0]).toMatchObject({ undoneAt: null });
    await helpers.expectLedgerConsistent(p);
    expect(await p.owner.dispatch.returns.undo({ returnId, reason: "None of them" })).toMatchObject({ bundles: 2, left: 0 });
    await helpers.expectLedgerConsistent(p);
  }, SLOW);

  test("refused once a bundle has moved on, by name; nothing changes", async () => {
    const { p, o, lineId, id, b, serials } = await sent();
    const { returnId } = await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0), b(1)], returnedOn: DAY, reason: "Bent in transit" });
    const undo = () => refusal(p.owner.dispatch.returns.undo({ returnId, reason: "Wrong one" }));

    const { id: draft } = await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId: p.customerId });
    await p.owner.dispatch.addBundlesBySerial({ id: draft, serials: [serials[0]!] });
    expect((await undo())!.message).toBe(`Cannot undo. On another dispatch since: ${serials[0]}`);
    await p.owner.dispatch.cancel({ id: draft });

    await p.owner.orders.hold({ lineId, bundleIds: [b(0)] });
    expect((await undo())!.message).toContain("Held for an order");
    await env.db.update(bundle).set({ heldForLineId: null, heldAt: null }).where(eq(bundle.id, b(0)));

    await env.db.update(bundle).set({ salesOrderLineId: null }).where(eq(bundle.id, b(0)));
    expect((await undo())!.message).toContain("Moved to another order");
    await env.db.update(bundle).set({ salesOrderLineId: lineId }).where(eq(bundle.id, b(0)));

    await env.db.update(bundle).set({ status: "void" }).where(eq(bundle.id, b(0)));
    expect((await undo())!.message).toContain("Void now");
    await env.db.update(bundle).set({ status: "available" }).where(eq(bundle.id, b(0)));

    expect((await p.owner.dispatch.getDispatch({ id })).returned).toMatchObject({ bundles: 2 });
    expect(await undo()).toBeNull();
    expect(o.id).toBeTruthy();
  }, SLOW);

  test("recorded again with an earlier day: the return keeps the day typed, its ledger row stands just after the undo, and the balance is right", async () => {
    const { p, o, lineId, id, b } = await sent();
    const s = { id, lineId, orderId: o.id };
    setClockForTests(ist("2026-10-06T12:00:00"));
    const back = (returnedOn: string) => p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn, reason: "Bent in transit" });
    const first = await back("2026-10-05");
    await p.owner.dispatch.returns.undo({ returnId: first.returnId, reason: "Wrong day" });
    const second = await back("2026-10-04");

    const detail = await p.owner.dispatch.getDispatch({ id });
    expect(detail.returns.find((r) => r.id === second.returnId)).toMatchObject({ returnedOn: "2026-10-04", undoneAt: null });
    const rows = (await env.db.select().from(stockLedger).where(and(eq(stockLedger.companyId, p.companyId), eq(stockLedger.itemRef, b(0))))).sort((x, y) => x.postedAt.getTime() - y.postedAt.getTime());
    expect(rows.map((r) => [r.voucherType, r.qtyG])).toEqual([
      ["pack", kg(100)],
      ["dispatch", -kg(100)],
      ["dispatch_return", kg(100)],
      ["dispatch_return_undo", -kg(100)],
      ["dispatch_return", kg(100)],
    ]);
    // Rows are never dated before the one they follow, so stock of 4 and 5 October does not show the second return.
    expect(rows[4]!.postedAt.getTime()).toBe(rows[3]!.postedAt.getTime() + 1);
    expect(rows[4]!.postedAt.getTime()).toBeGreaterThanOrEqual(ist("2026-10-06T00:00:00").getTime());
    expect((await row(b(0))).status).toBe("available");
    expect((await p.lineOf(lineId)).dispatchedG).toBe(kg(900));
    expect((await p.owner.dispatch.getDispatch(s)).totals).toMatchObject({ bundles: 3, weightG: kg(900) });
    await helpers.expectLedgerConsistent(p);
  }, SLOW);
});

describe("changing a bundle that left and came back", () => {
  const LEFT = (serial: string) => `Bundle ${serial} left on a dispatch and came back. Void it and pack it again to change its figures.`;
  const figuresOf = (kgs: number) => ({ quantity: 10, weightG: kg(kgs), lengthMm: 3_658 });

  test("its figures are what the packing list says, so they can't be corrected; the old dispatch and its list stay", async () => {
    const { p, id, b, serials } = await sent();
    const { returnId } = await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" });
    const said = await refusal(p.owner.bundle.correct({ id: b(0), ...figuresOf(90) }));
    const detail = await p.owner.dispatch.getDispatch({ id });
    const next = await p.owner.packingList.regenerate({ id: (await helpers.plRow(id))!.id });
    const undone = await p.owner.dispatch.returns.undo({ returnId, reason: "Wrong one" });
    expect({
      sent: detail.sent.weightG,
      returned: detail.returned.weightG,
      list: (next.snapshot.summary as { weightG: number }).weightG,
      undone: undone.weightG,
      said,
    }).toEqual({ sent: kg(1_000), returned: kg(100), list: kg(1_000), undone: kg(100), said: { code: "BAD_REQUEST", message: LEFT(serials[0]!) } });
    await helpers.expectLedgerConsistent(p);
  }, SLOW);

  test("the WhatsApp bot's YES runs the same rule: a bundle that came back, or a void one, is refused in the screen's words", async () => {
    const { p, id, b } = await sent();
    await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" });
    const [voidSerial] = await p.pack(p.dieA, [{ kg: 50 }]);
    const [gone] = await env.db.select().from(bundle).where(and(eq(bundle.companyId, p.companyId), eq(bundle.serial, voidSerial!)));
    await p.owner.bundle.transitionStatus({ id: gone!.id, toStatus: "void", reason: "Scrapped" });

    const { company } = await import("@orrn/db/schema");
    const { workersEnv } = await import("./env-mock");
    const wa = await import("../src/lib/whatsapp/http");
    const KEY = "test-bot-key-returns-0123456789-0123456789";
    const phone = "919800000072";
    const slug = (await env.db.select({ slug: company.slug }).from(company).where(eq(company.id, p.companyId)).get())!.slug;
    Object.assign(workersEnv, { WHATSAPP_BOT_KEY: KEY, WHATSAPP_COMPANIES: slug, WHATSAPP_BOT_NUMBER: "+91 98000 00000" });
    try {
      const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
        new Request(`https://api.test${path}`, { method: "POST", headers: { "content-type": "application/json", "x-orrn-bot-key": KEY, ...headers }, body: JSON.stringify(body) });
      const { code } = await p.owner.whatsapp.code({ phone: `+${phone}` });
      const linked = (await (await wa.handleWhatsappLink(post("/mcp/whatsapp/link", { code, phone, account: `7${phone}` }), { db: env.db })).json()) as {
        linkId: string;
        me: { userId: string };
      };
      const who = { "x-orrn-phone": phone, "x-orrn-account": `7${phone}`, "x-orrn-user": linked.me.userId, "x-orrn-link": linked.linkId };
      const tool = async (name: string, args: Record<string, unknown>) => {
        const res = await wa.handleWhatsappMcp(post("/mcp/whatsapp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, who), { db: env.db });
        const body = (await res.json()) as { result: { content: { text: string }[] } };
        return JSON.parse(body.result.content[0]!.text) as { status: string; message?: string; data?: { confirmId: string } };
      };
      /** Asked, then the person's YES: the confirm runs the procedure as them. */
      const askAndYes = async (input: Record<string, unknown>) => {
        const asked = await tool("orrn_change", { path: "bundle.correct", input });
        expect(asked.status).toBe("needs_confirm");
        return tool("orrn_confirm", { confirmId: asked.data!.confirmId, path: "bundle.correct", input });
      };
      for (const bundleId of [b(0), gone!.id]) {
        const input = { id: bundleId, ...figuresOf(90) };
        const screen = await refusal(p.owner.bundle.correct(input));
        const bot = await askAndYes(input);
        expect(bot.status).not.toBe("ok");
        expect(bot.message).toBe(screen!.message);
      }
      expect((await row(b(0))).weightG).toBe(kg(100));
      expect((await row(gone!.id))).toMatchObject({ status: "void", weightG: kg(50) });
      // Adding to a packing session from a chat is not offered at all: it is made on the pack screen.
      const { ownerCatalogue } = await import("../src/lib/ownerMcp/catalogue");
      const { canConfirmInChat } = await import("../src/lib/whatsapp/rules");
      const cat = await ownerCatalogue();
      expect(canConfirmInChat(cat.get("bundle.addToReceipt")!)).toBe(false);
      // Nor is a return recorded or undone from a chat (the same rule as the buddy).
      expect(cat.has("dispatch.returns.create") || cat.has("dispatch.returns.undo")).toBe(false);
    } finally {
      for (const v of ["WHATSAPP_BOT_KEY", "WHATSAPP_COMPANIES", "WHATSAPP_BOT_NUMBER"]) delete (workersEnv as Record<string, unknown>)[v];
    }
    await helpers.expectLedgerConsistent(p);
  }, SLOW);

  test("the WhatsApp bot's packing list calls on a dispatch with a bundle back read and write as the screens do", async () => {
    const { p, id, b, serials } = await sent();
    await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" });
    const pl = (await helpers.plRow(id))!;
    const other = await p.held(await p.pack(p.dieA, [{ kg: 50 }]));
    await p.owner.dispatch.complete({ id: other });
    const otherPl = (await helpers.plRow(other))!;

    const { company } = await import("@orrn/db/schema");
    const { workersEnv } = await import("./env-mock");
    const wa = await import("../src/lib/whatsapp/http");
    const KEY = "test-bot-key-returns-pl-0123456789-012345";
    const phone = "919800000073";
    const slug = (await env.db.select({ slug: company.slug }).from(company).where(eq(company.id, p.companyId)).get())!.slug;
    Object.assign(workersEnv, { WHATSAPP_BOT_KEY: KEY, WHATSAPP_COMPANIES: slug, WHATSAPP_BOT_NUMBER: "+91 98000 00000" });
    try {
      const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
        new Request(`https://api.test${path}`, { method: "POST", headers: { "content-type": "application/json", "x-orrn-bot-key": KEY, ...headers }, body: JSON.stringify(body) });
      const { code } = await p.owner.whatsapp.code({ phone: `+${phone}` });
      const linked = (await (await wa.handleWhatsappLink(post("/mcp/whatsapp/link", { code, phone, account: `7${phone}` }), { db: env.db })).json()) as {
        linkId: string;
        me: { userId: string };
      };
      const who = { "x-orrn-phone": phone, "x-orrn-account": `7${phone}`, "x-orrn-user": linked.me.userId, "x-orrn-link": linked.linkId };
      type Answer = { status: string; message?: string; data?: Record<string, unknown> & { confirmId?: string } };
      const tool = async (name: string, args: Record<string, unknown>) => {
        const res = await wa.handleWhatsappMcp(post("/mcp/whatsapp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, who), { db: env.db });
        const body = (await res.json()) as { result: { content: { text: string }[] } };
        return JSON.parse(body.result.content[0]!.text) as Answer;
      };
      const askAndYes = async (path: string, input: Record<string, unknown>) => {
        const asked = await tool("orrn_change", { path, input });
        expect(asked).toMatchObject({ status: "needs_confirm" });
        return tool("orrn_confirm", { confirmId: asked.data!.confirmId, path, input });
      };

      // Read: the POs leave the bundle that came back out, like the dispatch page.
      const read = await tool("orrn_read", { path: "dispatch.getDispatch", input: { id } });
      expect(read.status).toBe("ok");
      const screen = await p.owner.dispatch.getDispatch({ id });
      expect((read.data as { pos: unknown }).pos).toEqual(JSON.parse(JSON.stringify(screen.pos)));
      expect(screen.pos.reduce((sum, x) => sum + x.weightG, 0)).toBe(kg(900));

      // The list's own choice, then a regenerate: what left on the truck, with the choice carried over.
      expect((await askAndYes("packingList.setPrintParts", { listId: pl.id, hide: ["notes"] })).status).toBe("ok");
      expect((await p.owner.packingList.printParts({ listId: pl.id })).hide).toEqual(["notes"]);
      const regen = await askAndYes("packingList.regenerate", { id: pl.id });
      expect(regen.status).toBe("ok");
      const now = regen.data as { id: string; snapshot: { summary: unknown } };
      expect(now.id).not.toBe(pl.id);
      expect(now.snapshot.summary).toMatchObject({ weightG: kg(1_000) });
      expect(JSON.stringify(now.snapshot)).toContain(serials[0]!);
      expect((await p.owner.packingList.printParts({ listId: now.id })).hide).toEqual(["notes"]);

      // Combining a list with a bundle back: the screen refuses it, and a chat is never offered a combine at all.
      expect(await refusal(p.owner.packingList.combine({ ids: [now.id, otherPl.id] }))).not.toBeNull();
      const botNo = await tool("orrn_change", { path: "packingList.combine", input: { ids: [now.id, otherPl.id] } });
      expect(botNo).toMatchObject({ status: "invalid", message: expect.stringContaining("own screen") });
      const lists = await env.db.select({ id: packingList.id, combinedInto: packingList.combinedIntoId }).from(packingList).where(eq(packingList.companyId, p.companyId));
      expect(lists.every((l) => l.combinedInto === null)).toBe(true);
    } finally {
      for (const v of ["WHATSAPP_BOT_KEY", "WHATSAPP_COMPANIES", "WHATSAPP_BOT_NUMBER"]) delete (workersEnv as Record<string, unknown>)[v];
    }
    await helpers.expectLedgerConsistent(p);
  }, SLOW);

  test("a bundle that never left, and one only taken off a load, can still be corrected", async () => {
    setClockForTests(NOON);
    const p = await helpers.plant();
    const [serial] = await p.pack(p.dieA, [{ kg: 100 }]);
    const { id: draft } = await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId: p.customerId });
    await p.owner.dispatch.addBundlesBySerial({ id: draft, serials: [serial!], allowUnassigned: true });
    await p.owner.dispatch.cancel({ id: draft });
    const [made] = await env.db.select().from(bundle).where(and(eq(bundle.companyId, p.companyId), eq(bundle.serial, serial!)));
    expect(await p.owner.bundle.correct({ id: made!.id, ...figuresOf(90) })).toMatchObject({ changed: true });
    await helpers.expectLedgerConsistent(p);
  }, SLOW);

  test("leaving and coming back between the read and the write stops the correction too, in the same words", async () => {
    setClockForTests(NOON);
    const p = await helpers.plant();
    const serials = await p.pack(p.dieA, [{ kg: 100 }]);
    const [made] = await env.db.select().from(bundle).where(and(eq(bundle.companyId, p.companyId), eq(bundle.serial, serials[0]!)));
    const race = beforeBatch(/sticker_stale/, async () => {
      const id = await p.held(serials);
      await p.owner.dispatch.complete({ id });
      await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [made!.id], returnedOn: DAY, reason: "Bent in transit" });
      // The version the correction read, so only the rule itself can stop it.
      await env.db.update(bundle).set({ serverSeq: made!.serverSeq }).where(eq(bundle.id, made!.id));
    });
    const said = await refusal(p.owner.bundle.correct({ id: made!.id, ...figuresOf(90) }));
    race.restore();
    expect(race.ran()).toBe(true);
    expect(said).toEqual({ code: "BAD_REQUEST", message: LEFT(serials[0]!) });
    expect(await row(made!.id)).toMatchObject({ status: "available", weightG: kg(100) });
    await helpers.expectLedgerConsistent(p);
  }, SLOW);

  const reversed = async (bundleId: string) => {
    const rows = await env.db.select().from(stockLedger).where(eq(stockLedger.itemRef, bundleId));
    const gone = rows.filter((r) => r.voucherType === "void");
    expect(gone).toHaveLength(1);
    return rows.find((r) => r.id === gone[0]!.reversalOf);
  };

  test("a void reverses the row that put the bundle in stock: its return when it came back, its pack row when it never left", async () => {
    const { p, id, b } = await sent();
    const { returnId } = await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" });
    const [serial] = await p.pack(p.dieA, [{ kg: 50 }]);
    const [stayed] = await env.db.select().from(bundle).where(and(eq(bundle.companyId, p.companyId), eq(bundle.serial, serial!)));
    for (const bundleId of [b(0), stayed!.id]) await p.owner.bundle.transitionStatus({ id: bundleId, toStatus: "void", reason: "Scrapped" });
    expect(await reversed(b(0))).toMatchObject({ voucherType: "dispatch_return", voucherId: returnId, qtyG: kg(100) });
    expect(await reversed(stayed!.id)).toMatchObject({ voucherType: "pack", qtyG: kg(50) });
    await helpers.expectLedgerConsistent(p);
  }, SLOW);

  test("the same for bundles a stock count did not find", async () => {
    const { p, id, b } = await sent();
    const { returnId } = await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" });
    const serials = await p.pack(p.dieA, [{ kg: 50 }, { kg: 60 }]);
    const [stayed] = await env.db.select().from(bundle).where(and(eq(bundle.companyId, p.companyId), eq(bundle.serial, serials[0]!)));
    const counter = p.as("supervisor");
    const count = await counter.count.start({ locationIds: [p.yard] });
    await counter.count.scan({ sessionId: count.id, codes: [serials[1]!] });
    const report = await counter.count.close({ sessionId: count.id });
    expect(report.phantom.map((x) => x.bundleId).sort()).toEqual([b(0), stayed!.id].sort());
    const asked = await counter.count.resolve({ sessionId: count.id, action: "void_phantom", bundleIds: [b(0), stayed!.id] });
    if (asked.action !== "void_phantom") throw new Error("expected a void request");
    await p.as("manager").approval.decide({ id: asked.approvalId, decision: "approved" });
    expect((await row(b(0))).status).toBe("void");
    expect(await reversed(b(0))).toMatchObject({ voucherType: "dispatch_return", voucherId: returnId, qtyG: kg(100) });
    expect(await reversed(stayed!.id)).toMatchObject({ voucherType: "pack", qtyG: kg(50) });
    expect((await p.owner.dispatch.getDispatch({ id })).returned).toMatchObject({ bundles: 1, weightG: kg(100) });
    await helpers.expectLedgerConsistent(p);
  }, SLOW);

  test("void it and pack it again works: the ledger balances and the old dispatch reads as before", async () => {
    const { p, o, lineId, id, b } = await sent();
    const s = { id, lineId, orderId: o.id };
    await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" });
    const before = await p.owner.dispatch.getDispatch({ id });
    const pl = await helpers.plRow(id);

    await p.owner.bundle.transitionStatus({ id: b(0), toStatus: "void", reason: "Weighed again" });
    const same = async () => {
      const now = await p.owner.dispatch.getDispatch({ id });
      expect({ sent: now.sent, totals: now.totals, returned: now.returned }).toEqual({ sent: before.sent, totals: before.totals, returned: before.returned });
      allEqual(await figures(p, s), kg(900));
      await helpers.expectLedgerConsistent(p);
    };
    await same();

    const [again] = await p.pack(p.dieA, [{ kg: 90 }], lineId);
    await same();
    expect(await helpers.plRow(id)).toEqual(pl);
    expect(await p.lineOf(lineId)).toMatchObject({ dispatchedG: kg(900), producedG: kg(990) });

    // The new bundle goes out on its own load, and a regenerated old list still carries the one that left.
    const next = await p.held([again!]);
    await p.owner.dispatch.complete({ id: next });
    expect((await p.lineOf(lineId)).dispatchedG).toBe(kg(990));
    expect((await p.owner.packingList.regenerate({ id: pl!.id })).snapshot.summary).toMatchObject({ weightG: kg(1_000) });
    await helpers.expectLedgerConsistent(p);
  }, SLOW);

  test("a voided bundle never goes back on the dispatch: the undo refuses, also when the void lands after its read", async () => {
    const { p, id, b, serials } = await sent();
    const { returnId } = await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0), b(1)], returnedOn: DAY, reason: "Bent in transit" });
    const undo = () => refusal(p.owner.dispatch.returns.undo({ returnId, reason: "Wrong one" }));
    const voidIt = (i: number) => p.owner.bundle.transitionStatus({ id: b(i), toStatus: "void", reason: "Scrapped" });
    const unchanged = async () => {
      expect((await row(b(0))).status).toBe("void");
      expect(await row(b(1))).toMatchObject({ status: "available", currentDispatchId: null });
      expect((await p.owner.dispatch.getDispatch({ id })).returned).toMatchObject({ bundles: 2, weightG: kg(300) });
      await helpers.expectLedgerConsistent(p);
    };

    const race = beforeBatch(/"undo_reason"/, () => voidIt(0));
    expect(await undo()).toMatchObject({ code: "CONFLICT" });
    race.restore();
    expect(race.ran()).toBe(true);
    await unchanged();

    expect((await undo())!.message).toBe(`Cannot undo. Void now, restore first: ${serials[0]}`);
    await unchanged();

    // Restored, the whole return can be undone, as the words say.
    await p.owner.bundle.transitionStatus({ id: b(0), toStatus: "available", reason: "Not scrap" });
    expect(await undo()).toBeNull();
    expect((await p.owner.dispatch.getDispatch({ id })).totals).toMatchObject({ bundles: 4, weightG: kg(1_000) });
    await helpers.expectLedgerConsistent(p);
  }, SLOW);
});

describe("a returned bundle is ordinary stock again", () => {
  const { opPlant } = opHelpers(() => env);
  const OTHERS = /the die belongs to another customer/;

  /** One plant-stock bundle of a copy, sent to the plant's first customer and brought back. */
  async function cameBack(ownedByCustomer: boolean) {
    const p = await opPlant();
    const section = await p.section();
    const copy = await p.copy(section, { milli: 12_000 });
    const made = await p.owner.bundle.createReceipt({
      dieId: section, dieInstanceId: copy, unit: "pcs", locationId: p.yard, source: "plant_stock", rows: [{ quantity: 5, lengthMm: FT12, weightG: kg(60) }],
    });
    // A customer's own die is never packed as plant stock, so its owner is named after the packing.
    if (ownedByCustomer) await env.db.update(dieInstance).set({ ownerCustomerId: p.customerId }).where(eq(dieInstance.id, copy));
    const serial = made.bundles[0]!.serial;
    const load = async (customerId: string) => (await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId })).id;
    const add = (id: string) => p.owner.dispatch.addBundlesBySerial({ id, serials: [serial], allowUnassigned: true });
    const first = await load(p.customerId);
    expect((await add(first)).added).toEqual([serial]);
    await p.owner.dispatch.reserve({ id: first });
    await p.owner.dispatch.complete({ id: first });
    const [b] = await env.db.select({ id: bundle.id }).from(bundle).where(and(eq(bundle.companyId, p.companyId), eq(bundle.serial, serial)));
    const returnedOn = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10); // today on the plant's clock
    await p.owner.dispatch.returns.create({ dispatchId: first, bundleIds: [b!.id], returnedOn, reason: "Wrong size" });
    return { p, copy, serial, first, load, add, bundleId: b!.id };
  }

  test("off a customer's own die: another customer's load refuses it at the scan and at a change of customer; the owner's takes it", async () => {
    const { p, serial, load, add, bundleId } = await cameBack(true);
    expect((await add(await load(p.otherCustomer))).results[0]).toMatchObject({ outcome: "owned_die" });
    const id = await load(p.customerId);
    expect((await add(id)).added).toEqual([serial]);
    const changed = await refusal(p.owner.dispatch.update({ id, customerId: p.otherCustomer }));
    expect(changed!.message).toMatch(OTHERS);
    expect(changed!.message).toStartWith(`${serial}:`);
    await p.owner.dispatch.reserve({ id });
    expect(await p.owner.dispatch.complete({ id })).toMatchObject({ success: true });
    expect(await row(bundleId)).toMatchObject({ status: "dispatched", currentDispatchId: id });
  }, SLOW);

  test("an owner named after it was put on another customer's load: Complete refuses it, and the first dispatch is left as it was", async () => {
    const { p, copy, serial, first, load, add, bundleId } = await cameBack(false);
    const id = await load(p.otherCustomer);
    expect((await add(id)).added).toEqual([serial]);
    await p.owner.dispatch.reserve({ id });
    const name = (ownerCustomerId: string | null) => env.db.update(dieInstance).set({ ownerCustomerId }).where(eq(dieInstance.id, copy));
    await name(p.customerId);
    expect((await refusal(p.owner.dispatch.complete({ id })))!.message).toMatch(OTHERS);
    expect(await row(bundleId)).toMatchObject({ status: "reserved", currentDispatchId: id });
    expect((await p.owner.dispatch.getDispatch({ id: first })).totals).toMatchObject({ bundles: 0, weightG: 0 });
    await name(null);
    expect(await p.owner.dispatch.complete({ id })).toMatchObject({ success: true });
  }, SLOW);

  test("its label prints: one still waiting is handed over, a reprint is a new label; only once it is void is it refused and cancelled", async () => {
    const { p, serial, bundleId } = await cameBack(false);
    const { deploymentId } = await createEdgeEnrollmentNode(env.db, { companyId: p.companyId, nodeName: "Plant Edge", siteLabel: "Main", masterKey: DEV_MASTER_KEY });
    await env.db.update(spoolDeployment).set({ installId: crypto.randomUUID(), status: "active" }).where(eq(spoolDeployment.id, deploymentId));
    const [templateId, profileId] = [crypto.randomUUID(), crypto.randomUUID()];
    await env.db.insert(labelTemplate).values({ id: templateId, companyId: p.companyId, name: "Label", kind: "bundle", schema: {}, version: 1 });
    await env.db.insert(printerProfile).values({ id: profileId, companyId: p.companyId, name: "Printer", spoolPrinterId: "tsc", deploymentId, templateId });
    const poll = async () => (await pollEdgeCommands(env.db, { companyId: p.companyId, deploymentId })).commands;
    const log = async (id: string) => (await env.db.select().from(printLog).where(eq(printLog.id, id)).get())!;

    const job = await p.owner.spool.printBundleLabel({ bundleId });
    expect((await poll()).map((c) => [c.kind, c.commandId])).toEqual([["print_job", job.commandId!]]);
    await env.db.update(printLog).set({ status: "sent", spoolJobId: "agent-1" }).where(eq(printLog.id, job.id));
    const again = await p.owner.spool.printBundleLabel({ bundleId, reprint: true });
    expect((await log(again.id)).attempt).toBe(2);

    await p.owner.bundle.transitionStatus({ id: bundleId, toStatus: "void", reason: "Bent" });
    expect(await refusal(p.owner.spool.printBundleLabel({ bundleId }))).toEqual({ code: "CONFLICT", message: `Bundle ${serial} is void; no label is printed for it` });
    expect((await poll()).some((c) => c.commandId === again.commandId)).toBe(false);
    expect(await log(again.id)).toMatchObject({ status: "cancelled" });
    expect(await log(job.id)).toMatchObject({ status: "sent" });
  }, SLOW);
});

describe("who, and whose", () => {
  test("supervisor, manager, admin and owner; nobody else", async () => {
    const { p, id, b } = await sent();
    const allowed = new Set(["owner", "admin", "manager", "supervisor"]);
    for (const role of ROLES) {
      const res = await refusal(p.as(role).dispatch.returns.create({ dispatchId: id, bundleIds: ["not-a-bundle"], returnedOn: DAY, reason: "Bent in transit" }));
      expect({ role, code: res?.code }).toEqual({ role, code: allowed.has(role) ? "BAD_REQUEST" : "FORBIDDEN" });
    }
    const { returnId } = await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" });
    expect(await refusal(p.as("packer").dispatch.returns.undo({ returnId, reason: "Wrong one" }))).toMatchObject({ code: "FORBIDDEN" });
  }, SLOW);

  test("another plant can neither see, match, return nor undo", async () => {
    const { p, id, b, serials } = await sent();
    const { returnId } = await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" });
    const q = await helpers.plant();
    for (const call of [
      () => q.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(1)], returnedOn: DAY, reason: "Bent in transit" }),
      () => q.owner.dispatch.returns.match({ dispatchId: id, codes: [serials[1]!] }),
      () => q.owner.dispatch.returns.undo({ returnId, reason: "Wrong one" }),
    ]) {
      expect(await refusal(call())).toMatchObject({ code: "NOT_FOUND" });
    }
  }, SLOW);

  test("scanned codes are sorted into on this dispatch, already back, not on it, unknown; a party number two bundles share picks the one on the load", async () => {
    const { p, id, b, serials } = await sent();
    const [stray] = await p.pack(p.dieA, [{ kg: 50 }]);
    await env.db.update(bundle).set({ partyNo: "77" }).where(inArray(bundle.serial, [serials[2]!, stray!]));
    await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" });
    const res = await p.owner.dispatch.returns.match({ dispatchId: id, codes: [serials[0]!, ` ${serials[1]!.toLowerCase()} `, stray!, "NO-SUCH", "77"] });
    expect(res.map((r) => [r.outcome, r.bundleId])).toEqual([
      ["already_returned", b(0)],
      ["on_dispatch", b(1)],
      ["not_on_dispatch", null],
      ["not_found", null],
      ["on_dispatch", b(2)],
    ]);
  }, SLOW);

  test("one bundle's serial that is another's party number, both on the load, is ambiguous", async () => {
    const { p, id, serials, b } = await sent();
    await env.db.update(bundle).set({ partyNo: serials[0]! }).where(eq(bundle.id, b(1)));
    expect((await p.owner.dispatch.returns.match({ dispatchId: id, codes: [serials[0]!] })).map((r) => [r.outcome, r.bundleId])).toEqual([["ambiguous", null]]);
  }, SLOW);

  test("a number sold FCMS history also has (migration 0065) finds the bundle that is on the load", async () => {
    const { p, id, serials, b } = await sent();
    await env.db.insert(bundle).values({ ...(await row(b(0))), id: crypto.randomUUID(), historical: true, status: "dispatched" });
    expect(await p.owner.dispatch.returns.match({ dispatchId: id, codes: [serials[0]!] })).toEqual([
      { code: serials[0]!, outcome: "on_dispatch", bundleId: b(0), serial: serials[0]!, weightG: 100_000 },
    ]);
  }, SLOW);

  test("the order's timeline and the audit log name the return and the undo", async () => {
    const { p, o, id, b } = await sent();
    const { returnId } = await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" });
    await p.owner.dispatch.returns.undo({ returnId, reason: "Wrong one" });
    const actions = (await env.db.select().from(auditLog).where(and(eq(auditLog.companyId, p.companyId), eq(auditLog.subjectId, id)))).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["dispatch.return", "dispatch.return.undo"]));
    // The order was made on the pinned clock, the audit rows on the machine's: compare by the order's own start.
    const { events } = await p.owner.orders.timeline({ id: o.id });
    expect(events.map((e) => e.action)).toEqual(expect.arrayContaining(["dispatch.return", "dispatch.return.undo"]));
    // The bundle's own history carries the words the person typed, not a system code.
    const steps = await env.db.select().from(bundleStatusEvent).where(and(eq(bundleStatusEvent.companyId, p.companyId), eq(bundleStatusEvent.bundleId, b(0))));
    expect(steps.filter((x) => x.fromStatus === "dispatched" && x.toStatus === "available").map((x) => x.reason)).toEqual(["Bent in transit"]);
    expect(steps.filter((x) => x.fromStatus === "available" && x.toStatus === "dispatched").map((x) => x.reason)).toEqual(["Wrong one"]);
  }, SLOW);

  test("a load of two orders: each order's timeline shows its own share, and an order nothing came back for shows none", async () => {
    setClockForTests(NOON);
    const p = await helpers.plant();
    const orders: { id: string; serials: string[] }[] = [];
    for (let i = 0; i < 3; i += 1) {
      const o = await p.order([{ dieId: p.dieA, kg: 500 }]);
      await confirmOrder(p.owner, o.id);
      orders.push({ id: o.id, serials: await p.pack(p.dieA, [{ kg: 100 + i * 10 }], o.lineIds[0]) });
    }
    const id = await p.held(orders.flatMap((o) => o.serials));
    await p.owner.dispatch.complete({ id });
    const items = await helpers.itemsOf(id);
    const of = (i: number) => items.find((it) => it.serial === orders[i]!.serials[0])!.bundleId;
    const { returnId } = await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [of(0), of(1)], returnedOn: DAY, reason: "Bent in transit" });
    await p.owner.dispatch.returns.undo({ returnId, bundleIds: [of(1)], reason: "Wrong one" });
    const told = async (i: number) =>
      (await p.owner.orders.timeline({ id: orders[i]!.id })).events
        .filter((e) => e.action.startsWith("dispatch.return"))
        .map((e) => [e.action, (e.meta as { bundles: number }).bundles, (e.meta as { weightG: number }).weightG]);
    expect(await told(0)).toEqual([["dispatch.return", 1, 100_000]]);
    expect(await told(1)).toEqual([["dispatch.return", 1, 110_000], ["dispatch.return.undo", 1, 110_000]]);
    expect(await told(2)).toEqual([]);
  }, SLOW);

  test("a scan resent after part of the load came back weighs the line without it", async () => {
    setClockForTests(NOON);
    const p = await helpers.plant();
    const o = await p.order([{ dieId: p.dieA, kg: 100 }]);
    await confirmOrder(p.owner, o.id);
    const [serial] = await p.pack(p.dieA, [{ kg: 100 }], o.lineIds[0]);
    const { id } = await p.owner.dispatch.create({ customerId: p.customerId, vehicleNo: "GJ05AB1234" });
    const add = { id, serials: [serial!], clientRequestId: "scan-before-return" };
    await p.owner.dispatch.scan(add);
    await p.owner.dispatch.reserve({ id });
    await p.owner.dispatch.complete({ id });
    const item = (await helpers.itemsOf(id))[0]!;
    await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [item.bundleId], returnedOn: DAY, reason: "Bent in transit" });
    const again = await p.held(await p.pack(p.dieA, [{ kg: 100 }], o.lineIds[0]));
    await p.owner.dispatch.complete({ id: again });
    const resent = await p.owner.dispatch.scan(add);
    expect([resent.replayed, resent.overTolerance]).toEqual([true, []]);
  }, SLOW);

  test("value: a dispatch with rates drops by the returned kg", async () => {
    const { p, lineId, id, b } = await sent({ settings: { priceOnSalesOrder: true } });
    await env.db.update(salesOrderLine).set({ ratePaise: 30_000 }).where(eq(salesOrderLine.id, lineId));
    expect((await p.owner.dispatch.getDispatch({ id })).value).toMatchObject({ valuePaise: 30_000_000 });
    await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" });
    expect((await p.owner.dispatch.getDispatch({ id })).value).toMatchObject({ valuePaise: 27_000_000 });
  }, SLOW);
});

describe("packing lists after a return", () => {
  test("a regenerated list still carries every bundle that left; combining a dispatch with a return is refused", async () => {
    const { p, id, b } = await sent();
    await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" });
    const pl = await helpers.plRow(id);
    const next = await p.owner.packingList.regenerate({ id: pl!.id });
    expect(next.snapshot.summary).toMatchObject({ weightG: kg(1_000) });
    const second = await p.held(await p.pack(p.dieA, [{ kg: 60 }]));
    await p.owner.dispatch.complete({ id: second });
    const pl2 = await helpers.plRow(second);
    expect((await refusal(p.owner.packingList.combine({ ids: [next.id, pl2!.id] })))!.message).toContain("came back");
  }, SLOW);

  test("a return landing while two lists are being combined stops the combine, by name", async () => {
    const { p, id, b } = await sent();
    const second = await p.held(await p.pack(p.dieB, [{ kg: 60 }]));
    await p.owner.dispatch.complete({ id: second });
    const ids = [(await helpers.plRow(id))!.id, (await helpers.plRow(second))!.id];
    const race = beforeBatch(/combined_into_id/, () => p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" }));
    expect((await refusal(p.owner.packingList.combine({ ids })))!.message).toContain("came back");
    race.restore();
    expect(race.ran()).toBe(true);
    expect((await helpers.plRow(id))!.combinedIntoId).toBeNull();
  }, SLOW);

  test("a bundle that left twice under two party numbers keeps each on its own dispatch's regenerated list", async () => {
    const { p, id, b } = await sent();
    const back = (dispatchId: string) => p.owner.dispatch.returns.create({ dispatchId, bundleIds: [b(0)], returnedOn: DAY, reason: "Bent in transit" });
    const sentAs = async (dispatchId: string) => {
      const next = await p.owner.packingList.regenerate({ id: (await helpers.plRow(dispatchId))!.id });
      return JSON.stringify(next.snapshot);
    };
    await env.db.update(packingListLine).set({ partyNo: "A1" }).where(eq(packingListLine.bundleId, b(0)));
    await back(id);
    await env.db.update(bundle).set({ partyNo: "B1" }).where(eq(bundle.id, b(0)));
    const second = await p.held([(await row(b(0))).serial]);
    await p.owner.dispatch.complete({ id: second });
    await back(second);
    await env.db.update(bundle).set({ partyNo: "C1" }).where(eq(bundle.id, b(0)));
    const [one, two] = [await sentAs(id), await sentAs(second)];
    expect([one.includes('"A1"'), one.includes('"B1"'), two.includes('"B1"'), two.includes('"A1"')]).toEqual([true, false, true, false]);
  }, SLOW);
});
