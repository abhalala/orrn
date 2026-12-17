/**
 * Bundles sold in the old system (FCMS) before the plant moved to orrn:
 * - `legacy.markSoldBefore` moves a live one, or one the catch-up had to void, to sold history;
 * - `legacy.importSales` adds who bought it, when and on which invoice, as the old book has it;
 * - the bundle page and the scan say it is sold.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import { approval, auditLog, bundle, bundleStatusEvent, company, customer, customerAlias, legacySale, stockLedger } from "@orrn/db/schema";
import { and, asc, eq } from "drizzle-orm";

import { createTestEnv, type TestEnv } from "./harness";

const CATCH_UP = "Sold in FCMS before the switch to orrn";

let env: TestEnv;
let setClock: (at: Date | null) => void;

beforeAll(async () => {
  env = await createTestEnv();
  setClock = (await import("../src/lib/clock")).setClockForTests;
});
afterEach(() => setClock(null));
afterAll(async () => {
  await env.dispose();
});

const oldId = (n: number | string) => `c${String(n).padStart(24, "0")}`;
let seq = 0;
const rid = (what: string) => `old-sales-${what}-${String(++seq).padStart(6, "0")}`;
const sourceRow = (n: number, over: Record<string, unknown> = {}) => ({
  legacyId: oldId(n),
  serial: `19C${700 + n}`,
  dieSeries: "R",
  dieSectionCode: "D1",
  quantity: 20,
  weightG: 50_000 + n,
  lengthMm: 3_658,
  poNumber: null,
  createdAt: Date.parse("2026-09-01T04:00:00.000Z"),
  updatedAt: Date.parse("2026-12-01T05:00:00.000Z"),
  locationCode: "Y2",
  ...over,
});

async function plant() {
  setClock(new Date("2026-12-16T06:00:00.000Z"));
  const { companyId } = await env.seedCompany({ settings: { bundleNumbering: "plant" } });
  const owner = env.caller({ role: "owner", companyId });
  await owner.stock.locations.seedDefaults();
  const dieId = await env.seedDie(companyId, { series: "R", sectionCode: "D1" });
  const customerId = await env.seedCustomer(companyId);
  const live = async (...ns: number[]) => (await owner.legacy.importLive({ clientRequestId: rid("live"), rows: ns.map((n) => sourceRow(n)) })).ids;
  const sold = async (...ns: number[]) =>
    (await owner.legacy.importHistory({ clientRequestId: rid("sold"), rows: ns.map((n) => sourceRow(n, { locationCode: null })) })).ids;
  const balance = async (bundleId: string) =>
    (await env.db.select().from(stockLedger).where(and(eq(stockLedger.companyId, companyId), eq(stockLedger.itemRef, bundleId)))).reduce((s, r) => s + r.qtyG, 0);
  const row = async (id: string) => (await env.db.select().from(bundle).where(eq(bundle.id, id)))[0]!;
  return { companyId, owner, dieId, customerId, live, sold, balance, row };
}

type P = Awaited<ReturnType<typeof plant>>;
/** What a person does: check first, then send exactly what the check counted. */
async function mark(p: P, ids: string[], over: Record<string, unknown> = {}) {
  const { total } = await p.owner.legacy.soldBeforeCheck({ bundleIds: ids });
  return p.owner.legacy.markSoldBefore({
    clientRequestId: rid("mark"),
    reason: "Already sold in the old system",
    rows: ids.map((bundleId) => ({ bundleId })),
    expect: { count: total.count, weightG: total.weightG, fromStock: total.fromStock, fromVoid: total.fromVoid },
    ...over,
  });
}

describe("legacy.markSoldBefore", () => {
  test("a live old bundle becomes sold history: off the ledger, out of the yard, with who and why", async () => {
    const p = await plant();
    const [a, b] = await p.live(1, 2);
    const yard = (await p.row(a!)).locationId;
    expect(await mark(p, [a!])).toMatchObject({ success: true, replayed: false, count: 1, weightG: 50_001, fromStock: 1, fromVoid: 0 });

    expect(await p.row(a!)).toMatchObject({ status: "dispatched", historical: true, locationId: null, currentDispatchId: null });
    expect(await p.balance(a!)).toBe(0);
    const ledger = await env.db.select().from(stockLedger).where(and(eq(stockLedger.companyId, p.companyId), eq(stockLedger.itemRef, a!))).orderBy(asc(stockLedger.postedAt));
    expect(ledger.map((r) => [r.voucherType, r.qtyG, r.locationId])).toEqual([
      ["opening", 50_001, yard],
      ["sold_before", -50_001, yard],
    ]);
    expect(ledger[1]).toMatchObject({ reversalOf: ledger[0]!.id, reason: "Already sold in the old system" });

    const [event] = await env.db.select().from(bundleStatusEvent).where(and(eq(bundleStatusEvent.bundleId, a!), eq(bundleStatusEvent.toStatus, "dispatched")));
    expect(event).toMatchObject({ fromStatus: "available", reason: "Already sold in the old system", dispatchId: null });
    expect(event!.actorId).toBeTruthy();
    const audits = await env.db.select().from(auditLog).where(and(eq(auditLog.companyId, p.companyId), eq(auditLog.action, "legacy.markSoldBefore")));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ subjectType: "bundle", subjectId: a! });

    // The other bundle is untouched.
    expect(await p.row(b!)).toMatchObject({ status: "available", historical: false });
    expect(await p.balance(b!)).toBe(50_002);
    // It is final, like the rest of the sold history.
    await expect(p.owner.bundle.transitionStatus({ id: a!, toStatus: "available" })).rejects.toThrow("never changes");
  });

  test("a bundle the catch-up voided goes to sold, and the void is undone on the ledger first", async () => {
    const p = await plant();
    const [a] = await p.live(1);
    await p.owner.bundle.transitionStatus({ id: a!, toStatus: "void", reason: CATCH_UP });
    const list = await p.owner.legacy.soldBeforeCatchUp({});
    expect(list.rows.map((r) => [r.bundleId, r.from, r.blocked])).toEqual([[a!, "catch_up_void", null]]);
    expect(list).toMatchObject({ total: { count: 1, weightG: 50_001 }, nextCursor: null });

    expect(await mark(p, [a!])).toMatchObject({ count: 1, fromStock: 0, fromVoid: 1 });
    expect(await p.row(a!)).toMatchObject({ status: "dispatched", historical: true, locationId: null });
    const ledger = await env.db.select().from(stockLedger).where(and(eq(stockLedger.companyId, p.companyId), eq(stockLedger.itemRef, a!))).orderBy(asc(stockLedger.postedAt));
    expect(ledger.map((r) => [r.voucherType, r.qtyG])).toEqual([
      ["opening", 50_001],
      ["void", -50_001],
      ["restore", 50_001],
      ["sold_before", -50_001],
    ]);
    expect(ledger[2]!.reversalOf).toBe(ledger[1]!.id);
    expect(ledger[3]!.reversalOf).toBe(ledger[2]!.id);
    expect((await p.owner.legacy.soldBeforeCatchUp({})).total).toEqual({ count: 0, weightG: 0 });
  });

  test("only bundles from the old system, in stock or voided by the catch-up, with nothing pending on them", async () => {
    const p = await plant();
    const [wrongWeight, held, loaded, history] = [...(await p.live(1, 2, 3)), ...(await p.sold(4))];
    await p.owner.bundle.transitionStatus({ id: wrongWeight!, toStatus: "void", reason: "Wrong weight" });
    const d1 = await p.owner.dispatch.create({ customerId: p.customerId, vehicleNo: "GJ05AB1234" });
    await p.owner.dispatch.addBundle({ id: d1.id, bundleId: held!, allowUnassigned: true });
    await p.owner.dispatch.reserve({ id: d1.id });
    const d2 = await p.owner.dispatch.create({ customerId: p.customerId, vehicleNo: "GJ05AB1235" });
    await p.owner.dispatch.addBundle({ id: d2.id, bundleId: loaded!, allowUnassigned: true });
    const receipt = await p.owner.bundle.createReceipt({
      dieId: p.dieId,
      unit: "pcs",
      locationId: (await p.owner.stock.locations.list()).items.find((l) => l.code === "Y1")!.id,
      rows: [{ quantity: 10, weightG: 25_000, lengthMm: 3_658 }],
    });
    const [packedHere] = await env.db.select().from(bundle).where(eq(bundle.groupId, receipt.groupId));

    const ids = [wrongWeight!, held!, loaded!, history!, packedHere!.id];
    const check = await p.owner.legacy.soldBeforeCheck({ bundleIds: ids });
    expect(Object.fromEntries(check.rows.map((r) => [r.bundleId, r.blocked]))).toEqual({
      [wrongWeight!]: "voided_by_hand",
      [held!]: "on_dispatch",
      [loaded!]: "on_dispatch",
      [history!]: "already_sold",
      [packedHere!.id]: "not_from_old_system",
    });
    expect(check.total).toEqual({ count: 0, weightG: 0, fromStock: 0, fromVoid: 0, blocked: 5 });
    for (const id of ids) {
      await expect(
        p.owner.legacy.markSoldBefore({
          clientRequestId: rid("blocked"),
          reason: "Already sold in the old system",
          rows: [{ bundleId: id }],
          expect: { count: 1, weightG: (await p.row(id)).weightG, fromStock: 1, fromVoid: 0 },
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect((await p.row(packedHere!.id)).status).toBe("available");
  });

  test("a request that does not match the check writes nothing, and a resend answers the first result", async () => {
    const p = await plant();
    const [a, b] = await p.live(1, 2);
    const base = { reason: "Already sold in the old system", rows: [{ bundleId: a! }, { bundleId: b! }] };
    for (const expectation of [
      { count: 1, weightG: 100_003, fromStock: 2, fromVoid: 0 },
      { count: 2, weightG: 100_004, fromStock: 2, fromVoid: 0 },
      { count: 2, weightG: 100_003, fromStock: 1, fromVoid: 1 },
    ]) {
      await expect(p.owner.legacy.markSoldBefore({ ...base, clientRequestId: rid("wrong"), expect: expectation })).rejects.toMatchObject({ code: "CONFLICT" });
    }
    expect((await p.row(a!)).status).toBe("available");

    const good = { ...base, clientRequestId: rid("again"), expect: { count: 2, weightG: 100_003, fromStock: 2, fromVoid: 0 } };
    expect(await p.owner.legacy.markSoldBefore(good)).toMatchObject({ replayed: false, count: 2 });
    expect(await p.owner.legacy.markSoldBefore(good)).toMatchObject({ replayed: true, count: 2, weightG: 100_003 });
    expect(await env.db.select().from(stockLedger).where(and(eq(stockLedger.companyId, p.companyId), eq(stockLedger.voucherType, "sold_before")))).toHaveLength(2);
    await expect(p.owner.legacy.markSoldBefore({ ...good, reason: "Something else" })).rejects.toMatchObject({ code: "CONFLICT" });
  });

  test("owner and admin only, with a reason, and never another plant's bundle", async () => {
    const p = await plant();
    const other = await plant();
    const [a] = await p.live(1);
    const input = { clientRequestId: rid("role"), reason: "Already sold in the old system", rows: [{ bundleId: a! }], expect: { count: 1, weightG: 50_001, fromStock: 1, fromVoid: 0 } };
    for (const role of ["manager", "supervisor", "packer", "office", "operator", "viewer"] as const) {
      await expect(env.caller({ role, companyId: p.companyId }).legacy.markSoldBefore(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(p.owner.legacy.markSoldBefore({ ...input, reason: "  " })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(other.owner.legacy.markSoldBefore(input)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(other.owner.legacy.soldBeforeCheck({ bundleIds: [a!] })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await env.caller({ role: "admin", companyId: p.companyId }).legacy.markSoldBefore(input)).toMatchObject({ success: true });
  });

  test("a bundle put on a load after the check stops the whole request at write time", async () => {
    const p = await plant();
    const [a, b] = await p.live(1, 2);
    const { atomicBatch } = await import("../src/lib/atomic");
    const { soldBeforeStatements } = await import("../src/lib/oldSales");
    const d = await p.owner.dispatch.create({ customerId: p.customerId, vehicleNo: "GJ05AB1234" });
    await p.owner.dispatch.addBundle({ id: d.id, bundleId: b!, allowUnassigned: true });
    const statements = soldBeforeStatements(
      { db: env.db, companyId: p.companyId, userId: null, seq: 999_999, postedAt: new Date() },
      { voucherId: crypto.randomUUID(), fromStock: [a!, b!], fromVoid: [], reason: "x", at: new Date() },
    );
    await expect(atomicBatch(env.db, statements)).rejects.toThrow();
    expect((await p.row(a!)).status).toBe("available");
    expect(await p.balance(a!)).toBe(50_001);
  });

  test("a catch-up void that a person restored and voided again between the check and the write stays a void", async () => {
    const p = await plant();
    const [a] = await p.live(1);
    await p.owner.bundle.transitionStatus({ id: a!, toStatus: "void", reason: CATCH_UP });
    const { total } = await p.owner.legacy.soldBeforeCheck({ bundleIds: [a!] });
    expect(total).toMatchObject({ count: 1, fromVoid: 1 });
    // The status reads void again; only the last reason tells it apart.
    env.beforeNextBatch(async () => {
      await p.owner.bundle.transitionStatus({ id: a!, toStatus: "available", reason: "Found in the yard" });
      await p.owner.bundle.transitionStatus({ id: a!, toStatus: "void", reason: "Wrong weight" });
    });
    await expect(
      p.owner.legacy.markSoldBefore({
        clientRequestId: rid("revoid"),
        reason: "Already sold in the old system",
        rows: [{ bundleId: a! }],
        expect: { count: 1, weightG: total.weightG, fromStock: 0, fromVoid: 1 },
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await p.row(a!)).toMatchObject({ status: "void", historical: false });
    expect((await p.owner.legacy.soldBeforeCheck({ bundleIds: [a!] })).rows[0]!.blocked).toBe("voided_by_hand");
    expect(await env.db.select().from(stockLedger).where(and(eq(stockLedger.companyId, p.companyId), eq(stockLedger.voucherType, "sold_before")))).toHaveLength(0);
  });

  test("a reallocation asked between the check and the write stops it", async () => {
    const p = await plant();
    const [a] = await p.live(1);
    env.beforeNextBatch(() =>
      env.db.insert(approval).values({
        id: crypto.randomUUID(),
        companyId: p.companyId,
        kind: "order_reallocate",
        subjectId: rid("ask"),
        meta: { bundleIds: [a!] },
      }),
    );
    await expect(mark(p, [a!])).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await p.row(a!)).toMatchObject({ status: "available", historical: false });
    expect(await p.balance(a!)).toBe(50_001);
    expect((await p.owner.legacy.soldBeforeCheck({ bundleIds: [a!] })).rows[0]!.blocked).toBe("reallocation_pending");
  });

  test.each(["draft", "held"] as const)("a bundle marked sold while it is being added to a %s load is refused, not listed", async (state) => {
    const p = await plant();
    const [first, a, b, c] = await p.live(1, 2, 3, 4);
    const { id } = await p.owner.dispatch.create({ customerId: p.customerId, vehicleNo: "GJ05AB1234" });
    await p.owner.dispatch.addBundle({ id, bundleId: first!, allowUnassigned: true });
    if (state === "held") await p.owner.dispatch.reserve({ id });

    env.beforeNextBatch(() => mark(p, [a!]));
    await expect(p.owner.dispatch.addBundle({ id, bundleId: a!, allowUnassigned: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // By label: the sold one is named, the other one still goes on.
    env.beforeNextBatch(() => mark(p, [b!]));
    const report = await env.caller({ role: "packer", companyId: p.companyId }).dispatch.scan({ id, serials: [oldId(3), oldId(4)] });
    expect(report.results.map((r) => r.outcome)).toEqual(["dispatched", "added"]);

    const load = await p.owner.dispatch.getDispatch({ id });
    expect(load.items.map((i) => i.bundleId).sort()).toEqual([first!, c!].sort());
    for (const sold of [a!, b!]) expect(await p.row(sold)).toMatchObject({ status: "dispatched", historical: true, currentDispatchId: null });
  });

  test("the sale typed with it is kept; a date before packing or in the future is refused", async () => {
    const p = await plant();
    const [a, b] = await p.live(1, 2);
    await env.db.update(company).set({ name: "Plant" }).where(eq(company.id, p.companyId));
    for (const soldOn of ["2026-08-31", "2026-12-17", "2026-02-30"]) {
      await expect(mark(p, [a!], { rows: [{ bundleId: a!, soldOn }] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    await mark(p, [a!], { rows: [{ bundleId: a!, soldOn: "2026-12-14", customer: " Example Windows ", invoice: "412" }] });
    const detail = await p.owner.bundle.getBySerial({ serial: "19C701" });
    expect(detail.sale).toEqual({ beforeOrrn: true, soldOn: "2026-12-14", customerName: "Example Windows", customerId: null, invoice: "412" });
    // Nothing typed: sold, with every unknown left unknown (never the day of the correction).
    await mark(p, [b!]);
    expect((await p.owner.bundle.getBySerial({ serial: "19C702" })).sale).toEqual({ beforeOrrn: true, soldOn: null, customerName: null, customerId: null, invoice: null });
  });
});

describe("legacy.importSales", () => {
  const sale = (n: number, over: Record<string, unknown> = {}) => ({
    legacyId: oldId(n),
    serial: `19C${700 + n}`,
    soldOn: "2026-10-05" as string | null,
    customer: "Example Windows" as string | null,
    invoice: "101" as string | null,
    ...over,
  });

  test("a dry run counts and writes nothing; the same rows then land once and read the same again", async () => {
    const p = await plant();
    await p.sold(1, 2);
    const rows = [sale(1), sale(2, { soldOn: null, invoice: null })];
    const dry = await p.owner.legacy.importSales({ dryRun: true, rows });
    expect(dry.counts).toMatchObject({ add: 2 });
    expect(await env.db.select().from(legacySale).where(eq(legacySale.companyId, p.companyId))).toHaveLength(0);
    expect(await env.db.select().from(auditLog).where(and(eq(auditLog.companyId, p.companyId), eq(auditLog.action, "legacy.importSales")))).toHaveLength(0);

    expect((await p.owner.legacy.importSales({ dryRun: false, rows })).counts).toMatchObject({ add: 2 });
    expect((await p.owner.legacy.importSales({ dryRun: false, rows })).counts).toMatchObject({ add: 0, same: 2 });
    expect(await env.db.select().from(legacySale).where(eq(legacySale.companyId, p.companyId))).toHaveLength(2);
    expect((await p.owner.bundle.getBySerial({ serial: "19C701" })).sale).toEqual({ beforeOrrn: true, soldOn: "2026-10-05", customerName: "Example Windows", customerId: null, invoice: "101" });
    expect((await p.owner.bundle.getBySerial({ serial: "19C702" })).sale).toMatchObject({ soldOn: null, invoice: null });
  });

  test("rows that do not fit are named, not written", async () => {
    const p = await plant();
    await p.sold(1, 5);
    const [inStock, caught] = await p.live(2, 3);
    await p.owner.bundle.transitionStatus({ id: caught!, toStatus: "void", reason: CATCH_UP });
    const r = await p.owner.legacy.importSales({
      dryRun: false,
      rows: [sale(1, { serial: "19C999" }), sale(2), sale(3), sale(4), sale(5, { soldOn: "2026-03-09" })],
    });
    expect(r.results.map((x) => [x.legacyId, x.outcome, x.dateDropped])).toEqual([
      [oldId(1), "number_differs", false],
      [oldId(2), "in_stock", false],
      [oldId(3), "catch_up_void", false],
      [oldId(4), "unknown_id", false],
      // Packed on 1 Sep, so 9 Mar cannot be the day it was sold: kept without a date.
      [oldId(5), "add", true],
    ]);
    const saved = await env.db.select().from(legacySale).where(eq(legacySale.companyId, p.companyId));
    expect(saved.map((s) => [s.soldOn, s.customerText])).toEqual([[null, "Example Windows"]]);
    expect((await p.row(inStock!)).status).toBe("available");
  });

  test("a changed row waits for replaceExisting; what a person typed is never replaced", async () => {
    const p = await plant();
    const [a] = await p.live(1);
    await p.sold(2);
    await mark(p, [a!], { rows: [{ bundleId: a!, customer: "Typed by the owner" }] });
    await p.owner.legacy.importSales({ dryRun: false, rows: [sale(2)] });
    const rows = [sale(1), sale(2, { invoice: "102" })];
    expect((await p.owner.legacy.importSales({ dryRun: false, rows })).counts).toMatchObject({ change: 1, kept_manual: 1, written: 0 });
    expect((await p.owner.bundle.getBySerial({ serial: "19C702" })).sale?.invoice).toBe("101");
    expect((await p.owner.legacy.importSales({ dryRun: false, replaceExisting: true, rows })).counts).toMatchObject({ change: 1, kept_manual: 1, written: 1 });
    expect((await p.owner.bundle.getBySerial({ serial: "19C702" })).sale?.invoice).toBe("102");
    expect((await p.owner.bundle.getBySerial({ serial: "19C701" })).sale?.customerName).toBe("Typed by the owner");
  });

  test("a customer is linked only when the name is certain; the book's words stay", async () => {
    const p = await plant();
    await p.sold(1, 2, 3, 4);
    const named = async (name: string) => {
      const customerId = crypto.randomUUID();
      await env.db.insert(customer).values({ id: customerId, companyId: p.companyId, name });
      return customerId;
    };
    const id = await named("Example Windows");
    await named("Twin Traders");
    await named("TWIN TRADERS");
    await env.db.insert(customerAlias).values({ id: crypto.randomUUID(), companyId: p.companyId, customerId: id, alias: "EX WIN", aliasKey: "exwin" });
    const r = await p.owner.legacy.importSales({
      dryRun: false,
      rows: [
        sale(1, { customer: "EXAMPLE  WINDOWS " }),
        sale(2, { customer: "Exmple Windws", matchAs: "Ex Win" }),
        sale(3, { customer: "Twin traders" }),
        sale(4, { customer: "Exmple Windws" }),
      ],
    });
    expect(r.results.map((x) => x.customerId)).toEqual([id, id, null, null]);
    expect((await p.owner.bundle.getBySerial({ serial: "19C702" })).sale).toMatchObject({ customerName: "Exmple Windws", customerId: id });
  });

  test("owner and admin only", async () => {
    const p = await plant();
    await p.sold(1);
    await expect(env.caller({ role: "manager", companyId: p.companyId }).legacy.importSales({ dryRun: true, rows: [sale(1)] })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("a scanned old label", () => {
  test("a sold bundle says when and to whom; one sold from orrn says the same; a live one still loads", async () => {
    const p = await plant();
    await p.sold(1, 2);
    const [left] = await p.live(3, 4);
    await p.owner.legacy.importSales({ dryRun: false, rows: [{ legacyId: oldId(1), serial: "19C701", soldOn: "2026-10-05", customer: "Example Windows", invoice: "101" }] });
    const gone = await p.owner.dispatch.create({ customerId: p.customerId, vehicleNo: "GJ05AB1234" });
    await p.owner.dispatch.addBundle({ id: gone.id, bundleId: left!, allowUnassigned: true });
    await p.owner.dispatch.reserve({ id: gone.id });
    await p.owner.dispatch.complete({ id: gone.id });

    const { id } = await p.owner.dispatch.create({ customerId: p.customerId, vehicleNo: "GJ05AB1235" });
    const report = await env.caller({ role: "packer", companyId: p.companyId }).dispatch.scan({ id, serials: [1, 2, 3, 4].map(oldId) });
    expect(report.results.map((r) => r.outcome)).toEqual(["dispatched", "dispatched", "dispatched", "added"]);
    const [known, unknown, ours] = report.results;
    expect(known!.sale).toEqual({ beforeOrrn: true, soldOn: "2026-10-05", customerName: "Example Windows", customerId: null, invoice: "101" });
    expect(known!.message).toBe("Bundle is already dispatched: sold before orrn on 2026-10-05 to Example Windows");
    expect(unknown!.sale).toEqual({ beforeOrrn: true, soldOn: null, customerName: null, customerId: null, invoice: null });
    expect(unknown!.message).toBe("Bundle is already dispatched: sold before orrn");
    expect(ours!.sale).toMatchObject({ beforeOrrn: false, soldOn: "2026-12-16", customerId: p.customerId });
    expect(report.refused!.map((r) => r.sale?.beforeOrrn)).toEqual([true, true, false]);
    // The bundle page of a load that left from orrn says it too.
    expect((await p.owner.bundle.getBySerial({ serial: "19C703" })).sale).toMatchObject({ beforeOrrn: false, soldOn: "2026-12-16" });
    expect((await p.owner.bundle.getBySerial({ serial: "19C704" })).sale).toBeNull();
  });

  test("one number on a live and a sold bundle: a scan asks which, and the live one marked sold opens at its own address", async () => {
    const p = await plant();
    // Both labels read 19C701; the sold one came first.
    const history = await p.owner.legacy.importHistory({ clientRequestId: rid("twin"), rows: [sourceRow(1, { legacyId: oldId(90), weightG: 31_000, locationCode: null })] });
    const soldId = history.ids[0]!;
    const [liveId] = await p.live(1);
    await p.owner.legacy.importSales({ dryRun: false, rows: [{ legacyId: oldId(90), serial: "19C701", soldOn: "2026-10-05", customer: "Example Windows", invoice: "101" }] });
    const { id } = await p.owner.dispatch.create({ customerId: p.customerId, vehicleNo: "GJ05AB1234" });
    const scan = (code: string) => env.caller({ role: "packer", companyId: p.companyId }).dispatch.scan({ id, serials: [code] });

    const asked = await scan("19C701");
    expect(asked.added).toEqual([]);
    expect(asked.results[0]).toMatchObject({ outcome: "ambiguous", candidates: [oldId(1), oldId(90)], sale: null });
    expect(asked.refused![0]!.choices!.map((c) => [c.bundleId, c.serial, c.status])).toEqual([
      [liveId!, "19C701", "available"],
      [soldId, "19C701", "dispatched"],
    ]);
    // Picking the sold one says when and to whom.
    expect((await scan(oldId(90))).refused![0]).toMatchObject({ code: "dispatched", sale: { beforeOrrn: true, soldOn: "2026-10-05", customerName: "Example Windows" } });

    await mark(p, [liveId!], { rows: [{ bundleId: liveId!, soldOn: "2026-12-14", customer: "Second Example" }] });
    const page = async (code: string) => {
      const d = await p.owner.bundle.getBySerial({ serial: code });
      return [d.bundle.id, d.bundle.serial, d.sale?.soldOn, d.sale?.customerName];
    };
    expect(await page(oldId(1))).toEqual([liveId!, "19C701", "2026-12-14", "Second Example"]);
    expect(await page(oldId(90))).toEqual([soldId, "19C701", "2026-10-05", "Example Windows"]);
    // The bare number still asks, and neither loads.
    await expect(p.owner.bundle.getBySerial({ serial: "19C701" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await scan("19C701")).results[0]!.choices.map((c) => c.status)).toEqual(["dispatched", "dispatched"]);
    expect((await scan(oldId(1))).refused![0]).toMatchObject({ code: "dispatched", sale: { soldOn: "2026-12-14", customerName: "Second Example" } });
    expect(await p.balance(liveId!)).toBe(0);
  });

  test("the signed-out label page still gives the number and the section, nothing about the sale", async () => {
    const p = await plant();
    await p.sold(1);
    await p.owner.legacy.importSales({ dryRun: false, rows: [{ legacyId: oldId(1), serial: "19C701", soldOn: "2026-10-05", customer: "Example Windows", invoice: "101" }] });
    const [co] = await env.db.select().from(company).where(eq(company.id, p.companyId));
    const open = await p.owner.resolve.publicBundle({ companyHost: `${co!.slug}.orrn.in`, code: "19C701" });
    expect(JSON.stringify(open)).not.toContain("Example Windows");
    expect(JSON.stringify(open)).not.toContain("2026-10-05");
  });
});
