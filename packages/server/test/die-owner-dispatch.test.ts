/**
 * The die's owner is checked again when a dispatch's customer changes and at Complete, and a customer's copy
 * counts for a bundle packed with no copy named (the copy may still wait for review). None of it stops packing.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { approval, bundle, dieInstance, dispatch, dispatchItem } from "@orrn/db/schema";
import { eq, sql } from "drizzle-orm";

import { createTestEnv, type TestEnv } from "./harness";
import { FT12, opHelpers, setSectionOwner, type OpPlant } from "./orders-w1-fixture";
import { kg, SLOW } from "./sales-fixture";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
}, 60_000);
afterAll(async () => {
  await env.dispose();
});

const { opPlant } = opHelpers(() => env);
const OTHERS = /the die belongs to another customer/;
const setCopy = (id: string, set: Partial<typeof dieInstance.$inferInsert>) => env.db.update(dieInstance).set(set).where(eq(dieInstance.id, id));

async function pack(p: OpPlant, sectionId: string, over: { dieInstanceId?: string; salesOrderLineId?: string } = {}, kilos = 60) {
  const made = await p.owner.bundle.createReceipt({
    dieId: sectionId, unit: "pcs", locationId: p.yard, rows: [{ quantity: 5, lengthMm: FT12, weightG: kg(kilos) }],
    ...(over.salesOrderLineId ? {} : { source: "plant_stock" as const }), ...over,
  });
  const [row] = await env.db.select({ id: bundle.id }).from(bundle).where(eq(bundle.groupId, made.groupId));
  return { id: row!.id, serial: made.bundles[0]!.serial };
}
const newDispatch = async (p: OpPlant, customerId: string) => (await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId })).id;
const scan = (p: OpPlant, id: string, serial: string) => p.as("packer").dispatch.scan({ id, serials: [serial] });
const complete = async (p: OpPlant, id: string) => {
  await p.owner.dispatch.reserve({ id });
  return p.owner.dispatch.complete({ id });
};
async function grant(p: OpPlant, dieInstanceId: string, customerId: string) {
  const { approvalId } = await p.as("office").dieInstance.requestOwnerOverride({ dieInstanceId, customerId, purpose: "dispatch", note: "Owner agreed" });
  await p.owner.approval.decide({ id: approvalId, decision: "approved" });
}

describe("after the scan", () => {
  test("a customer change is refused while a bundle on the load is the old customer's die", async () => {
    const p = await opPlant();
    const s = await p.section();
    const owned = await p.copy(s, { milli: 12_000, ownerCustomerId: p.customerId });
    const plain = await p.copy(s, { milli: 12_000 });
    const o = await p.confirmedOrder([{ sectionId: s, pcs: 100, dieInstanceId: owned }]);
    const b = await pack(p, s, { dieInstanceId: owned, salesOrderLineId: o.lineIds[0] });
    const free = await pack(p, s, { dieInstanceId: plain });
    await p.owner.orders.reallocate({ bundleIds: [b.id], toLineId: null, reason: "Order cut" });
    await p.owner.orders.cancel({ id: o.id, reason: "Cancelled" });
    const id = await newDispatch(p, p.customerId);
    const rep = await p.owner.dispatch.addBundlesBySerial({ id, serials: [b.serial, free.serial], allowUnassigned: true });
    expect(rep.added.sort()).toEqual([b.serial, free.serial].sort());
    await expect(p.owner.dispatch.update({ id, customerId: p.otherCustomer })).rejects.toThrow(new RegExp(`^${b.serial}: the die belongs to another customer`));
    // Without it the change goes through, and the plant's own die still leaves.
    await p.owner.dispatch.removeBundle({ id, bundleId: b.id });
    await p.owner.dispatch.update({ id, customerId: p.otherCustomer });
    expect(await complete(p, id)).toMatchObject({ success: true });
  }, SLOW);

  test("Complete reads the owner again: named since, marked without a name, an exception, the customer's own", async () => {
    const p = await opPlant();
    const s = await p.section();
    const c = await p.copy(s, { milli: 12_000 });
    const b = await pack(p, s, { dieInstanceId: c });
    const id = await newDispatch(p, p.customerId);
    expect((await scan(p, id, b.serial)).added).toEqual([b.serial]);
    await p.owner.dispatch.reserve({ id });
    const finish = () => p.owner.dispatch.complete({ id });

    await setCopy(c, { ownerCustomerId: p.otherCustomer });
    await expect(finish()).rejects.toThrow(OTHERS);
    await setCopy(c, { ownerCustomerId: null, ownerUnknown: true });
    await expect(finish()).rejects.toThrow(OTHERS);
    await setCopy(c, { ownerCustomerId: null, ownerUnknown: false });
    await setSectionOwner(env, s, p.otherCustomer);
    await expect(finish()).rejects.toThrow(OTHERS);
    await grant(p, c, p.customerId);
    expect(await finish()).toMatchObject({ success: true });
  }, SLOW);
});

describe("between the owner check and the write", () => {
  const bump = sql`server_seq + 1000000`;
  async function loaded() {
    const p = await opPlant();
    const s = await p.section();
    const c = await p.copy(s, { milli: 12_000 });
    const b = await pack(p, s, { dieInstanceId: c });
    const id = await newDispatch(p, p.customerId);
    expect((await scan(p, id, b.serial)).added).toEqual([b.serial]);
    const header = async () => (await env.db.select({ status: dispatch.status, customerId: dispatch.customerId }).from(dispatch).where(eq(dispatch.id, id)))[0];
    return { p, s, c, id, header };
  }

  test("an owner named while the customer changes: the change does not land", async () => {
    const { p, c, id, header } = await loaded();
    env.beforeNextBatch(() => env.db.update(dieInstance).set({ ownerCustomerId: p.customerId, serverSeq: bump }).where(eq(dieInstance.id, c)));
    await expect(p.owner.dispatch.update({ id, customerId: p.otherCustomer })).rejects.toThrow(OTHERS);
    expect(await header()).toMatchObject({ customerId: p.customerId });
  }, SLOW);

  test("a bundle swapped for the old customer's own of the same section while the customer changes: the change does not land", async () => {
    const { p, s, id, header } = await loaded();
    const owned = await p.copy(s, { milli: 12_000, ownerCustomerId: p.customerId });
    const o = await p.confirmedOrder([{ sectionId: s, pcs: 100, dieInstanceId: owned }]);
    const b = await pack(p, s, { dieInstanceId: owned, salesOrderLineId: o.lineIds[0] });
    env.beforeNextBatch(() => env.db.update(dispatchItem).set({ bundleId: b.id }).where(eq(dispatchItem.dispatchId, id)));
    await expect(p.owner.dispatch.update({ id, customerId: p.otherCustomer })).rejects.toThrow(OTHERS);
    expect(await header()).toMatchObject({ customerId: p.customerId });
  }, SLOW);

  test("an owner named, or the exception closed, while completing: nothing leaves; a change that names nobody only asks to try again", async () => {
    const { p, c, id, header } = await loaded();
    await p.owner.dispatch.reserve({ id });
    const finish = () => p.owner.dispatch.complete({ id });
    env.beforeNextBatch(() => env.db.update(dieInstance).set({ ownerCustomerId: p.otherCustomer, serverSeq: bump }).where(eq(dieInstance.id, c)));
    await expect(finish()).rejects.toThrow(OTHERS);
    await grant(p, c, p.customerId);
    env.beforeNextBatch(() => env.db.update(approval).set({ meta: sql`json_set(meta, '$.closedAt', 1)`, serverSeq: bump }).where(eq(approval.subjectId, c)));
    await expect(finish()).rejects.toThrow(OTHERS);
    expect(await header()).toMatchObject({ status: "reserved" });
    await setCopy(c, { ownerCustomerId: null });
    env.beforeNextBatch(() => env.db.update(dieInstance).set({ serverSeq: bump }).where(eq(dieInstance.id, c)));
    await expect(finish()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await finish()).toMatchObject({ success: true });
  }, SLOW);

  test("another customer's bundle scanned on while completing: the load leaves without it, and it is free again", async () => {
    const { p, id, header } = await loaded();
    const other = await p.section();
    const copy = await p.copy(other, { milli: 12_000 });
    const late = await pack(p, other, { dieInstanceId: copy });
    await setCopy(copy, { ownerCustomerId: p.otherCustomer });
    await p.owner.dispatch.reserve({ id });
    env.beforeNextBatch(async () => {
      await env.db.insert(dispatchItem).values({ id: crypto.randomUUID(), companyId: p.companyId, dispatchId: id, bundleId: late.id });
      await env.db.update(bundle).set({ status: "reserved", currentDispatchId: id }).where(eq(bundle.id, late.id));
    });
    expect(await p.owner.dispatch.complete({ id })).toMatchObject({ success: true });
    expect(await header()).toMatchObject({ status: "completed" });
    const [row] = await env.db.select({ status: bundle.status, on: bundle.currentDispatchId }).from(bundle).where(eq(bundle.id, late.id));
    expect(row).toEqual({ status: "available", on: null });
    expect(await env.db.select({ id: dispatchItem.bundleId }).from(dispatchItem).where(eq(dispatchItem.dispatchId, id))).toHaveLength(1);
  }, SLOW);
});

describe("no copy named, and a copy of the section is a customer's", () => {
  const waiting = async (owner: "named" | "unnamed") => {
    const p = await opPlant();
    const s = await p.section();
    const c = await p.copy(s, { milli: 12_000 });
    await setCopy(c, { status: "pending", ...(owner === "named" ? { ownerCustomerId: p.otherCustomer } : { ownerUnknown: true }) });
    const ask = (customerId: string | null) => p.as("packer").dieInstance.ownerCheck({ dieId: s, customerId, purpose: "pack" });
    return { p, s, c, ask };
  };

  test("waiting for review: packing warns and goes on; only the owner's load takes it", async () => {
    const { p, s, c, ask } = await waiting("named");
    expect(await ask(null)).toMatchObject({ ok: true, unnamedCopyOwner: { name: expect.any(String) } });
    expect(await ask(p.customerId)).toMatchObject({ ok: true, unnamedCopyOwner: { name: expect.any(String) } });
    expect((await ask(p.otherCustomer)).unnamedCopyOwner).toBeUndefined();
    const [a, b] = [await pack(p, s, {}, 59), await pack(p, s, {}, 59)]; // 59 kg: the start of the weight range, as the order line below takes

    const wrong = await newDispatch(p, p.customerId);
    const refused = await scan(p, wrong, a.serial);
    expect(refused.added).toEqual([]);
    expect(refused.results[0]).toMatchObject({ outcome: "owned_die", customerName: expect.any(String) });
    expect((await p.owner.dispatch.addBundlesBySerial({ id: wrong, serials: [a.serial], allowUnassigned: true })).added).toEqual([]);
    await expect(p.owner.dispatch.addBundle({ id: wrong, bundleId: a.id, allowUnassigned: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const o = await p.confirmedOrder([{ sectionId: s, pcs: 100 }]);
    await expect(p.owner.orders.hold({ lineId: o.lineIds[0]!, bundleIds: [a.id] })).rejects.toThrow(/belongs to/);
    await expect(p.owner.orders.reallocate({ bundleIds: [a.id], toLineId: o.lineIds[0]!, reason: "Sooner" })).rejects.toThrow(/belongs to/);

    const right = await newDispatch(p, p.otherCustomer);
    expect((await scan(p, right, b.serial)).added).toEqual([b.serial]);
    await expect(p.owner.dispatch.update({ id: right, customerId: p.customerId })).rejects.toThrow(OTHERS);
    expect(await complete(p, right)).toMatchObject({ success: true });

    // The same way out as any customer's die: an approved exception on the copy.
    await grant(p, c, p.customerId);
    expect((await ask(p.customerId)).unnamedCopyOwner).toBeUndefined();
    expect((await scan(p, wrong, a.serial)).added).toEqual([a.serial]);
    expect(await complete(p, wrong)).toMatchObject({ success: true });
  }, SLOW);

  test("packed for an order of another customer: packing goes on, the load refuses it until the owner is taken off", async () => {
    const { p, s, c } = await waiting("unnamed");
    const o = await p.confirmedOrder([{ sectionId: s, pcs: 100 }]);
    const b = await pack(p, s, { salesOrderLineId: o.lineIds[0] }, 59); // the line takes the start of the weight range
    expect(await p.as("packer").dieInstance.ownerCheck({ dieId: s, customerId: null, purpose: "pack" })).toMatchObject({ ok: true, unnamedCopyOwner: { name: null } });
    const id = await newDispatch(p, p.customerId);
    expect((await scan(p, id, b.serial)).results[0]).toMatchObject({ outcome: "owned_die", customerName: null });
    await setCopy(c, { ownerUnknown: false });
    expect((await scan(p, id, b.serial)).added).toEqual([b.serial]);
    expect(await complete(p, id)).toMatchObject({ success: true });
  }, SLOW);

  test("no warning and no refusal for the plant's own die, a retired or returned copy, or a copy that was named", async () => {
    const { p, s, c, ask } = await waiting("named");
    const own = await p.copy(s, { milli: 12_000 });
    const named = await pack(p, s, { dieInstanceId: own });
    const id = await newDispatch(p, p.customerId);
    expect((await scan(p, id, named.serial)).added).toEqual([named.serial]);
    const b = await pack(p, s);
    await setCopy(c, { status: "returned_to_party" });
    expect((await p.as("packer").dieInstance.ownerCheck({ dieId: s, customerId: p.customerId, purpose: "dispatch" })).ok).toBe(true);
    await setCopy(c, { status: "retired" });
    expect((await ask(null)).unnamedCopyOwner).toBeUndefined();
    expect((await scan(p, id, b.serial)).added).toEqual([b.serial]);
    expect(await complete(p, id)).toMatchObject({ success: true });
  }, SLOW);
});
