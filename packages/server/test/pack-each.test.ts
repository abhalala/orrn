/**
 * Packing one bundle at a time: `bundle.createReceipt` opens the session with the first bundle,
 * `bundle.addToReceipt` adds each next one to it, `bundle.correct` fixes the figures of a saved bundle.
 * A retry never makes a second bundle or number, and the ledger always equals what is in the yard.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import { auditLog, bundle, bundleGroup, location, packReject, stockLedger } from "@orrn/db/schema";
import { and, asc, eq, sql } from "drizzle-orm";

import { createTestEnv, type TestEnv } from "./harness";
import { kg, NOON, salesHelpers, SLOW, type SalesPlant } from "./sales-fixture";

let env: TestEnv;
let setClock: (at: Date | null) => void;

beforeAll(async () => {
  env = await createTestEnv();
  setClock = (await import("../src/lib/clock")).setClockForTests;
}, 60_000);
afterEach(() => setClock(null));
afterAll(async () => {
  await env.dispose();
});

const { plant, expectLedgerConsistent } = salesHelpers(() => env);

const key = () => crypto.randomUUID();
const row = (kgs: number, pcs = 10, mm = 3_658) => ({ quantity: pcs, weightG: kg(kgs), lengthMm: mm });
const base = (p: SalesPlant) => ({ dieId: p.dieA, unit: "pcs", locationId: p.yard, source: "plant_stock" as const });
const bundlesOf = (groupId: string) => env.db.select().from(bundle).where(eq(bundle.groupId, groupId)).orderBy(asc(bundle.serial));
const balance = async (id: string) => (await env.db.select({ g: sql<number>`coalesce(sum(${stockLedger.qtyG}), 0)` }).from(stockLedger).where(eq(stockLedger.itemRef, id)))[0]!.g;

const ledgerOf = (id: string) => env.db.select().from(stockLedger).where(eq(stockLedger.itemRef, id)).orderBy(asc(stockLedger.postedAt), asc(stockLedger.qtyG));

/** A released trolley line of `pcs` pieces. */
async function trolley(companyId: string, dieId: string, pcs: number) {
  const [id, trolleyId, batchId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await env.db.run(sql`insert into trolley (id, company_id, code, status) values (${trolleyId}, ${companyId}, ${`T-${trolleyId.slice(0, 6)}`}, 'active')`);
  await env.db.run(sql`insert into ageing_batch (id, company_id, number, status, trolley_id) values (${batchId}, ${companyId}, ${`AG-${batchId.slice(0, 6)}`}, 'released', ${trolleyId})`);
  await env.db.run(sql`insert into ageing_row (id, company_id, batch_id, die_id, length_mm, pcs, status) values (${id}, ${companyId}, ${batchId}, ${dieId}, 3658, ${pcs}, 'released')`);
  return id;
}
const packed = async (id: string) => Number((await env.db.all<{ n: number }>(sql`select packed_pcs as n from ageing_row where id = ${id}`))[0]!.n);

describe("addToReceipt", () => {
  test("bundles saved one by one share the session, number on and stand in the ledger", async () => {
    setClock(NOON);
    const p = await plant();
    const packer = p.as("packer");
    const first = await packer.bundle.createReceipt({ ...base(p), rows: [row(40)], clientRequestId: key() });
    const second = await packer.bundle.addToReceipt({ ...base(p), groupId: first.groupId, rows: [row(41)], clientRequestId: key() });
    const third = await packer.bundle.addToReceipt({ ...base(p), groupId: first.groupId, rows: [row(42)], clientRequestId: key() });
    expect([second.groupId, third.groupId]).toEqual([first.groupId, first.groupId]);
    expect([first, second, third].map((r) => r.bundles.map((b) => b.serial)).flat()).toEqual([1, 2, 3].map((n) => `${first.code}-B00${n}`));
    const rows = await bundlesOf(first.groupId);
    expect(rows.map((b) => b.weightG)).toEqual([kg(40), kg(41), kg(42)]);
    for (const b of rows) expect(await balance(b.id)).toBe(b.weightG);
    const audits = await env.db.select({ action: auditLog.action }).from(auditLog).where(and(eq(auditLog.companyId, p.companyId), eq(auditLog.subjectId, first.groupId)));
    expect(audits.map((a) => a.action).sort()).toEqual(["bundle.receipt.add", "bundle.receipt.add", "bundle.receipt.create"]);
  }, SLOW);

  test("plant numbers run on from the monthly series", async () => {
    setClock(NOON);
    const p = await plant();
    await p.owner.company.updateSettings({ bundleNumbering: "plant" });
    const a = await p.owner.bundle.createReceipt({ ...base(p), rows: [row(40)] });
    const b = await p.owner.bundle.addToReceipt({ ...base(p), groupId: a.groupId, rows: [row(41)] });
    const n = (s: string) => Number(/(\d+)$/.exec(s)![1]);
    expect(n(b.bundles[0]!.serial)).toBe(n(a.bundles[0]!.serial) + 1);
  }, SLOW);

  test("a save sent again, or twice at once, makes one bundle and answers only that bundle", async () => {
    setClock(NOON);
    const p = await plant();
    const first = await p.owner.bundle.createReceipt({ ...base(p), rows: [row(40)] });
    const again = { ...base(p), groupId: first.groupId, rows: [row(41)], clientRequestId: key() };
    const [x, y] = await Promise.all([p.owner.bundle.addToReceipt(again), p.owner.bundle.addToReceipt(again)]);
    const z = await p.owner.bundle.addToReceipt(again);
    expect(y.bundles).toEqual(x.bundles);
    expect(z).toMatchObject({ replayed: true, bundleCount: 1, bundles: x.bundles });
    expect(await bundlesOf(first.groupId)).toHaveLength(2);
    await expect(p.owner.bundle.addToReceipt({ ...again, rows: [row(50)] })).rejects.toMatchObject({ code: "CONFLICT" });
  }, SLOW);

  test("two different saves at once never share a number; a refused one can be sent again", async () => {
    setClock(NOON);
    const p = await plant();
    const first = await p.owner.bundle.createReceipt({ ...base(p), rows: [row(40)] });
    const sends = [41, 42].map((w) => ({ ...base(p), groupId: first.groupId, rows: [row(w)], clientRequestId: key() }));
    const got = await Promise.allSettled(sends.map((s) => p.owner.bundle.addToReceipt(s)));
    for (const [i, g] of got.entries()) {
      if (g.status === "rejected") expect(g.reason).toMatchObject({ code: "CONFLICT" });
      await p.owner.bundle.addToReceipt(sends[i]!);
    }
    const rows = await bundlesOf(first.groupId);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((b) => b.serial)).size).toBe(3);
  }, SLOW);

  test("only the packer's own session of the same section, in this plant; a viewer cannot add", async () => {
    setClock(NOON);
    const p = await plant();
    const other = await plant();
    const first = await p.as("packer").bundle.createReceipt({ ...base(p), rows: [row(40)] });
    const add = { groupId: first.groupId, rows: [row(41)] };
    await expect(p.as("operator").bundle.addToReceipt({ ...base(p), ...add })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(other.owner.bundle.addToReceipt({ ...base(other), ...add })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(p.as("viewer").bundle.addToReceipt({ ...base(p), ...add })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(p.as("packer").bundle.addToReceipt({ ...base(p), ...add, dieId: p.dieB })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await bundlesOf(first.groupId)).toHaveLength(1);
  }, SLOW);

  test("a session holds 200 bundles in all", async () => {
    setClock(NOON);
    const p = await plant();
    const first = await p.owner.bundle.createReceipt({ ...base(p), rows: Array.from({ length: 199 }, () => row(40)) });
    const last = await p.owner.bundle.addToReceipt({ ...base(p), groupId: first.groupId, rows: [row(41)] });
    expect(last.bundles[0]!.serial).toBe(`${first.code}-B200`);
    await expect(p.owner.bundle.addToReceipt({ ...base(p), groupId: first.groupId, rows: [row(41)] })).rejects.toThrow(/session is full/);
  }, SLOW);

  test("a save landing while another is being checked never takes the session past 200", async () => {
    setClock(NOON);
    const p = await plant();
    const first = await p.owner.bundle.createReceipt({ ...base(p), rows: Array.from({ length: 199 }, () => row(40)) });
    const add = (w: number) => p.owner.bundle.addToReceipt({ ...base(p), groupId: first.groupId, rows: [row(w)], clientRequestId: key() });
    // The other save runs right after this one's first look at the session (its count, or its last ledger line).
    const db = env.db as unknown as { select: (...a: unknown[]) => unknown };
    const real = db.select;
    let landed = false;
    db.select = function (this: unknown, ...args: unknown[]) {
      const q = real.apply(this, args) as { from(t: unknown): { where(w: unknown): Promise<unknown> } };
      const cols = Object.keys((args[0] as object | undefined) ?? {}).join();
      if (landed || (cols !== "n" && cols !== "last")) return q;
      return {
        from: (t: unknown) => ({
          where: async (w: unknown) => {
            const seen = await q.from(t).where(w);
            if (!landed && (t === bundle || t === stockLedger)) {
              landed = true;
              await add(41);
            }
            return seen;
          },
        }),
      };
    };
    try {
      await expect(add(42)).rejects.toBeDefined();
    } finally {
      db.select = real;
    }
    expect(landed).toBe(true);
    expect(await bundlesOf(first.groupId)).toHaveLength(200);
  }, SLOW);

  test("a yard closed mid session takes no more bundles", async () => {
    setClock(NOON);
    const p = await plant();
    const first = await p.owner.bundle.createReceipt({ ...base(p), rows: [row(40)] });
    await env.db.update(location).set({ active: false }).where(eq(location.id, p.yard));
    await expect(p.owner.bundle.addToReceipt({ ...base(p), groupId: first.groupId, rows: [row(41)] })).rejects.toThrow();
    expect(await bundlesOf(first.groupId)).toHaveLength(1);
  }, SLOW);

  test("rejects go in at the end without a bundle, once, and draw the trolley line", async () => {
    setClock(NOON);
    const p = await plant();
    const line = await trolley(p.companyId, p.dieA, 40);
    const src = { ...base(p), ageingRowId: line };
    const first = await p.owner.bundle.createReceipt({ ...src, rows: [row(40, 10)] });
    await p.owner.bundle.addToReceipt({ ...src, groupId: first.groupId, rows: [row(41, 12)] });
    const end = { ...src, groupId: first.groupId, rows: [], rejects: [{ pcs: 3, reasonCode: "bend" }], clientRequestId: key() };
    const done = await p.owner.bundle.addToReceipt(end);
    const again = await p.owner.bundle.addToReceipt(end);
    expect(done).toMatchObject({ bundleCount: 0, rejectCount: 1, replayed: false });
    expect(again).toMatchObject({ bundleCount: 0, rejectCount: 1, replayed: true });
    expect(await packed(line)).toBe(25);
    expect(await env.db.select().from(packReject).where(eq(packReject.groupId, first.groupId))).toHaveLength(1);
    expect(await env.db.select().from(bundleGroup).where(eq(bundleGroup.companyId, p.companyId))).toHaveLength(1);
    await expect(p.owner.bundle.addToReceipt({ ...src, groupId: first.groupId, rows: [] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }, SLOW);
});

describe("bundle.correct", () => {
  test("the packer fixes their own bundle: same number, new figures, ledger follows, label is stale", async () => {
    setClock(NOON);
    const p = await plant();
    const made = await p.as("packer").bundle.createReceipt({ ...base(p), rows: [row(40)] });
    const { id, serial } = made.bundles[0]!;
    const fix = { id, ...row(45.5, 11, 3_000) };
    const r = await p.as("packer").bundle.correct(fix);
    expect(r).toMatchObject({ id, serial, changed: true });
    const [b] = await bundlesOf(made.groupId);
    expect(b).toMatchObject({ serial, weightG: kg(45.5), quantity: 11, lengthMm: 3_000, status: "available", stickerStale: true, kgPer12ftMilli: r.kgPer12ftMilli });
    expect(await balance(id)).toBe(kg(45.5));
    const ledger = await ledgerOf(id);
    expect(ledger.map((l) => l.qtyG)).toEqual([kg(40), -kg(40), kg(45.5)]);

    // Sent again: nothing more is written.
    expect(await p.as("packer").bundle.correct(fix)).toMatchObject({ changed: false });
    expect(await ledgerOf(id)).toHaveLength(3);

    // A second fix and then a void still balance.
    await p.as("packer").bundle.correct({ id, ...row(44) });
    expect(await balance(id)).toBe(kg(44));
    await p.as("packer").bundle.transitionStatus({ id, toStatus: "void", reason: "Wrong die" });
    expect(await balance(id)).toBe(0);
    await expectLedgerConsistent(p);
    await expect(p.as("packer").bundle.correct({ id, ...row(43) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }, SLOW);

  test("another packer's bundle needs a supervisor; another plant's is not found", async () => {
    setClock(NOON);
    const p = await plant();
    const other = await plant();
    const made = await p.as("packer").bundle.createReceipt({ ...base(p), rows: [row(40)] });
    const fix = { id: made.bundles[0]!.id, ...row(41) };
    await expect(p.as("operator").bundle.correct(fix)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(p.as("viewer").bundle.correct(fix)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(other.owner.bundle.correct(fix)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await p.as("supervisor").bundle.correct(fix)).toMatchObject({ changed: true });
  }, SLOW);

  test("a bundle on a load being built is not changed", async () => {
    setClock(NOON);
    const p = await plant();
    const made = await p.owner.bundle.createReceipt({ ...base(p), rows: [row(40)] });
    const { id: load } = await p.owner.dispatch.create({ customerId: p.customerId });
    await p.owner.dispatch.addBundlesBySerial({ id: load, serials: [made.bundles[0]!.serial] });
    await expect(p.owner.bundle.correct({ id: made.bundles[0]!.id, ...row(41) })).rejects.toThrow(/on a dispatch/);
    expect(await balance(made.bundles[0]!.id)).toBe(kg(40));
  }, SLOW);

  test("a bundle held for an order is not changed until the hold is released", async () => {
    setClock(NOON);
    const p = await plant();
    const { id } = (await p.owner.bundle.createReceipt({ ...base(p), rows: [row(40)] })).bundles[0]!;
    const lineId = (await p.order([{ dieId: p.dieA, kg: 100 }])).lineIds[0]!;
    await env.db.update(bundle).set({ heldForLineId: lineId, heldAt: NOON }).where(eq(bundle.id, id));
    await expect(p.owner.bundle.correct({ id, ...row(41) })).rejects.toThrow(/held for an order/);
    expect(await balance(id)).toBe(kg(40));
    await env.db.update(bundle).set({ heldForLineId: null, heldAt: null }).where(eq(bundle.id, id));
    expect(await p.owner.bundle.correct({ id, ...row(41) })).toMatchObject({ changed: true });
  }, SLOW);

  test("pieces fixed on a trolley bundle come off, or go back on, its line", async () => {
    setClock(NOON);
    const p = await plant();
    const line = await trolley(p.companyId, p.dieA, 20);
    const made = await p.owner.bundle.createReceipt({ ...base(p), ageingRowId: line, rows: [row(40, 20)] });
    const id = made.bundles[0]!.id;
    expect(await packed(line)).toBe(20);
    await expect(p.owner.bundle.correct({ id, ...row(40, 21) })).rejects.toThrow();
    expect((await bundlesOf(made.groupId))[0]!.quantity).toBe(20);
    expect(await balance(id)).toBe(kg(40));

    const second = await trolley(p.companyId, p.dieA, 20);
    const b2 = (await p.owner.bundle.createReceipt({ ...base(p), ageingRowId: second, rows: [row(40, 10)] })).bundles[0]!.id;
    await p.owner.bundle.correct({ id: b2, ...row(40, 8) });
    expect(await packed(second)).toBe(8);
    await p.owner.bundle.correct({ id: b2, ...row(40, 15) });
    expect(await packed(second)).toBe(15);
    await expect(p.owner.bundle.correct({ id: b2, ...row(40, 15, 4_000) })).rejects.toThrow(/longer than/);
  }, SLOW);
});
