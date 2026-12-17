/**
 * The kg/12ft a customer wants on an order line (migration 0073): kept, shown on the order, pack and
 * press reads, and information only. No weight, approval or pack rule may read it.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";

import { approval, salesOrderLine } from "@orrn/db/schema";
import { eq } from "drizzle-orm";

import { createTestEnv, type TestEnv } from "./harness";
import { FT12 } from "./orders-w1-fixture";
import { pressHelpers, type PressPlant } from "./press-w2-fixture";

setDefaultTimeout(30_000);

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
}, 60_000);
afterAll(async () => {
  await env.dispose();
});

const { pressPlant } = pressHelpers(() => env);

/** Re-sends the order's lines as the edit form does, with the given wanted figure on the first. */
async function editWanted(p: PressPlant, orderId: string, pcs: number, patch: { wantedKgPer12ftMilli?: number | null }) {
  const got = await p.owner.orders.get({ id: orderId });
  await p.owner.orders.update({
    id: orderId,
    serverSeq: got.order.serverSeq,
    lines: got.lines.map((l) => ({ id: l.lineId, sectionId: l.sectionId, cutLengthMm: l.cutLengthMm, qtyBasis: "pcs" as const, pcs, weightBasis: "copy_current" as const, ...patch })),
  });
  return (await p.owner.orders.get({ id: orderId })).lines[0]!;
}

describe("wanted kg/12ft on an order line", () => {
  test("create keeps it beside the locked basis and it changes no figure", async () => {
    const p = await pressPlant();
    const s = await p.section();
    await p.copy(s, { milli: 12_000 });
    const line = { sectionId: s, cutLengthMm: FT12, qtyBasis: "pcs" as const, pcs: 10 };
    const o = await p.owner.orders.create({ customerId: p.customerId, lines: [{ ...line, wantedKgPer12ftMilli: 11_000 }, line] });
    const { lines } = await p.owner.orders.get({ id: o.id });
    expect(lines.map((l) => [l.wantedKgPer12ftMilli, l.kgPer12ftMilli, l.orderedG])).toEqual([
      [11_000, 12_000, 120_000],
      [null, 12_000, 120_000],
    ]);
    const open = await p.owner.orders.openLines({ dieId: s });
    expect(open.map((l) => l.wantedKgPer12ftMilli).sort()).toEqual([11_000, null]);
    for (const bad of [0, 2.5, 500_001]) {
      await expect(p.owner.orders.create({ customerId: p.customerId, lines: [{ ...line, wantedKgPer12ftMilli: bad }] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  test("a full order of lines still saves (D1's 100 parameters a statement)", async () => {
    const p = await pressPlant();
    const s = await p.section();
    const o = await p.owner.orders.create({
      customerId: p.customerId,
      lines: Array.from({ length: 30 }, (_, i) => ({ sectionId: s, cutLengthMm: FT12 + i, kgG: 5_000, wantedKgPer12ftMilli: 11_000 + i })),
    });
    const { lines } = await p.owner.orders.get({ id: o.id });
    expect(lines.map((l) => l.wantedKgPer12ftMilli)).toEqual(Array.from({ length: 30 }, (_, i) => 11_000 + i));
  });

  test("an edit that leaves it out keeps it, null clears it, and a released plan does not lock it", async () => {
    const p = await pressPlant();
    const run = await p.queuedRun({ pcs: 10 });
    expect((await editWanted(p, run.orderId, 20, { wantedKgPer12ftMilli: 11_500 })).wantedKgPer12ftMilli).toBe(11_500);
    const kept = await editWanted(p, run.orderId, 20, {});
    expect(kept).toMatchObject({ wantedKgPer12ftMilli: 11_500, kgPer12ftMilli: 12_000, orderedPcs: 20 });

    const queue = await p.as("press").press.queue.list({ pressLineId: p.pressLineId });
    expect(queue.cards[0]!.lines[0]!.wantedKgPer12ftMilli).toBe(11_500);
    expect((await p.as("press").press.runs.get({ id: run.runId })).planLines[0]!.wantedKgPer12ftMilli).toBe(11_500);

    expect((await editWanted(p, run.orderId, 20, { wantedKgPer12ftMilli: null })).wantedKgPer12ftMilli).toBeNull();
  });

  test("a replay answers the first order; another wanted figure under the same key is refused", async () => {
    const p = await pressPlant();
    const s = await p.section();
    const ask = (wanted?: number) =>
      p.owner.orders.create({ customerId: p.customerId, clientRequestId: "wanted-1", lines: [{ sectionId: s, cutLengthMm: FT12, kgG: 5_000, wantedKgPer12ftMilli: wanted }] });
    const first = await ask(11_000);
    expect(await ask(11_000)).toMatchObject({ id: first.id, replayed: true });
    await expect(ask(11_100)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(ask()).rejects.toMatchObject({ code: "CONFLICT" });
  });

  test("a bundle far from it packs and goes on a dispatch with no warning or approval", async () => {
    const p = await pressPlant();
    const s = await p.section();
    const copyId = await p.copy(s, { milli: 12_000 });
    const o = await p.confirmedOrder([{ sectionId: s, pcs: 10 }]);
    await env.db.update(salesOrderLine).set({ wantedKgPer12ftMilli: 6_000 }).where(eq(salesOrderLine.id, o.lineIds[0]!));
    const serials = await p.pack(s, [{ kg: 120, pcs: 10, mm: FT12 }], o.lineIds[0]!, copyId);
    const d = await p.owner.dispatch.create({ customerId: p.customerId });
    const added = await p.owner.dispatch.addBundlesBySerial({ id: d.id, serials });
    expect(added.warnings ?? []).toEqual([]);
    expect(await env.db.select().from(approval).where(eq(approval.companyId, p.companyId))).toEqual([]);
  });
});
