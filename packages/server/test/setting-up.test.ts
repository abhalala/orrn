/**
 * `company.settings.settingUp`: work that only missing master data would stop goes through, with a note.
 * Off, every one of these is refused as before. (Pending die copies: `pack-w1-pack`, `orders-w1-lines`.)
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { approval, auditLog, bundle, cast, die, dieInstance, dispatchItem, melt, salesOrderLine } from "@orrn/db/schema";
import { and, eq } from "drizzle-orm";

import { OWNER_ANSWER_ON_SCREEN } from "../src/lib/dispatchOwners";
import { createTestEnv, type TestEnv } from "./harness";
import { FT12, opHelpers, type OpPlant } from "./orders-w1-fixture";
import { kg, SLOW } from "./sales-fixture";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
}, 60_000);
afterAll(async () => {
  await env.dispose();
});

const { opPlant, itemsOf } = opHelpers(() => env);
const setup = (p: OpPlant, settingUp: boolean) => p.owner.company.updateSettings({ settingUp });
const row = { quantity: 5, lengthMm: FT12, weightG: kg(60) };
const audits = (companyId: string, action: string) =>
  env.db.select().from(auditLog).where(and(eq(auditLog.companyId, companyId), eq(auditLog.action, action)));
const outcomes = (r: { results: { outcome: string }[] }) => r.results.map((x) => x.outcome);

describe("a customer's die packed without an order", () => {
  test("keeps its owner: only the owner's dispatch takes it", async () => {
    const p = await opPlant();
    const s = await p.section();
    const c = await p.copy(s, { milli: 12_000, ownerCustomerId: p.otherCustomer });
    const pack = () => p.owner.bundle.createReceipt({ dieId: s, dieInstanceId: c, unit: "pcs", locationId: p.yard, source: "plant_stock", rows: [row] });
    await expect(pack()).rejects.toThrow(/belongs to/);
    await setup(p, true);
    const made = await pack();
    const serial = made.bundles[0]!.serial;
    const [b] = await env.db.select().from(bundle).where(eq(bundle.groupId, made.groupId));
    expect(b!.dieInstanceId).toBe(c);
    expect((await audits(p.companyId, "bundle.receipt.create"))[0]!.meta).toMatchObject({ setupSkipped: ["no_order"] });

    const wrong = await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId: p.customerId });
    const refused = await p.owner.dispatch.scan({ id: wrong.id, serials: [serial], confirmUnknownOwner: true });
    expect(outcomes(refused)).toEqual(["owned_die"]);
    expect(refused.refused![0]!.confirmFor).toBeUndefined();
    expect((await p.owner.dispatch.addBundlesBySerial({ id: wrong.id, serials: [serial], allowUnassigned: true, confirmUnknownOwner: true })).added).toEqual([]);

    const right = await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId: p.otherCustomer });
    expect((await p.owner.dispatch.scan({ id: right.id, serials: [serial] })).added).toEqual([serial]);
    // The load can't be handed to another customer either.
    await expect(p.owner.dispatch.update({ id: right.id, customerId: p.customerId })).rejects.toThrow(/belongs to another customer/);
  }, SLOW);
});

describe("no copy named, the plant's own die, and another copy is a customer's", () => {
  const OTHERS = /the die belongs to another customer/;
  type Ready = "pending" | "available";
  async function load(status: Ready, mark = true) {
    const p = await opPlant();
    const s = await p.section();
    const c = await p.copy(s, { milli: 12_000 });
    const owner = (set: { ownerUnknown: boolean; ownerCustomerId?: string | null }) =>
      env.db.update(dieInstance).set({ ownerCustomerId: null, ...set, status }).where(eq(dieInstance.id, c));
    const made = await p.owner.bundle.createReceipt({ dieId: s, unit: "pcs", locationId: p.yard, source: "plant_stock", rows: [row, row] });
    if (mark) await owner({ ownerUnknown: true });
    const [a, b] = made.bundles.map((x) => x.serial) as [string, string];
    const { id } = await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId: p.customerId });
    const log = async () => (await audits(p.companyId, "dispatch.add_owner_unknown")).map((x): Record<string, unknown> => ({ who: x.actorId, ...(x.meta as Record<string, unknown>) }));
    const header = () => p.owner.dispatch.getDispatch({ id });
    return { p, s, c, a, b, id, owner, log, header };
  }
  const why = { setupSkipped: ["no_copy", "owner_unknown"] };

  for (const status of ["pending", "available"] as const) {
    test(`add (copy ${status}): off refuses; on asks, then logs who and why; a named other customer is refused in both`, async () => {
      const { p, a, b, id, owner, log } = await load(status);
      const packer = p.as("packer");
      const yes = { id, serials: [a], confirmUnknownOwner: true };
      const off = await packer.dispatch.scan(yes);
      expect(outcomes(off)).toEqual(["owned_die"]);
      expect(off.refused![0]!.confirmFor).toBeUndefined();

      await setup(p, true);
      const asked = await packer.dispatch.scan({ id, serials: [a] });
      expect(asked.added).toEqual([]);
      expect(asked.refused![0]!.confirmFor).toBeTruthy();
      expect(await log()).toEqual([]);
      expect((await packer.dispatch.scan(yes)).added).toEqual([a]);
      expect(await log()).toEqual([expect.objectContaining({ who: p.users.packer.id, serial: a, customerId: p.customerId, askedAt: "add", ...why })]);

      await owner({ ownerUnknown: false, ownerCustomerId: p.otherCustomer });
      for (const on of [true, false]) {
        await setup(p, on);
        const r = await packer.dispatch.scan({ id, serials: [b], confirmUnknownOwner: true });
        expect(outcomes(r)).toEqual(["owned_die"]);
        expect(r.refused![0]!.confirmFor).toBeUndefined();
      }
    }, SLOW);

    test(`Complete (copy ${status} marked after the scan): the same, and a bundle asked about already is not asked again`, async () => {
      const { p, a, b, id, owner, log, header } = await load(status, false);
      // The copy is nobody's yet: both go on without a question.
      expect((await p.as("packer").dispatch.scan({ id, serials: [a] })).added).toEqual([a]);
      await setup(p, true);
      await owner({ ownerUnknown: true });
      expect((await p.as("packer").dispatch.scan({ id, serials: [b], confirmUnknownOwner: true })).added).toEqual([b]);
      await p.owner.dispatch.reserve({ id });
      const finish = (confirmUnknownOwner?: boolean) => p.owner.dispatch.complete({ id, confirmUnknownOwner });

      await setup(p, false);
      await expect(finish(true)).rejects.toThrow(OTHERS);
      await owner({ ownerUnknown: false, ownerCustomerId: p.otherCustomer });
      await expect(finish(true)).rejects.toThrow(OTHERS);
      await setup(p, true);
      await expect(finish(true)).rejects.toThrow(OTHERS);
      await owner({ ownerUnknown: true });
      await expect(finish()).rejects.toMatchObject({ code: "BAD_REQUEST", meta: { confirmFor: expect.any(String), serials: [a] } });
      expect((await header()).dispatch.status).toBe("reserved");
      expect(await log()).toHaveLength(1);
      // Switched off between the check and the write: nothing leaves.
      env.beforeNextBatch(() => setup(p, false));
      await expect(finish(true)).rejects.toThrow(OTHERS);
      await setup(p, true);
      expect(await finish(true)).toMatchObject({ success: true });
      expect((await log()).find((x) => x.askedAt === "complete")).toMatchObject({ who: p.users.owner.id, serial: a, customerId: p.customerId, ...why });
      expect(await log()).toHaveLength(2);
    }, SLOW);

    test(`customer change (copy ${status}): the same, and Complete does not ask again`, async () => {
      const { p, a, id, owner, log, header } = await load(status);
      await setup(p, true);
      expect((await p.as("packer").dispatch.scan({ id, serials: [a], confirmUnknownOwner: true })).added).toEqual([a]);
      const change = (confirmUnknownOwner?: boolean) => p.owner.dispatch.update({ id, customerId: p.otherCustomer, confirmUnknownOwner });

      await setup(p, false);
      await expect(change(true)).rejects.toThrow(OTHERS);
      await owner({ ownerUnknown: false, ownerCustomerId: p.customerId });
      await expect(change(true)).rejects.toThrow(OTHERS);
      await setup(p, true);
      await expect(change(true)).rejects.toThrow(OTHERS);
      await owner({ ownerUnknown: true });
      await expect(change()).rejects.toMatchObject({ code: "BAD_REQUEST", meta: { confirmFor: expect.any(String), serials: [a] } });
      expect((await header()).dispatch.customerId).toBe(p.customerId);
      await change(true);
      expect((await header()).dispatch.customerId).toBe(p.otherCustomer);
      expect((await log()).find((x) => x.askedAt === "customer")).toMatchObject({ who: p.users.owner.id, serial: a, customerId: p.otherCustomer, ...why });
      await p.owner.dispatch.reserve({ id });
      expect(await p.owner.dispatch.complete({ id })).toMatchObject({ success: true });
    }, SLOW);
  }

  for (const [unnamed, named] of [["pending", "pending"], ["pending", "available"], ["available", "pending"], ["available", "available"]] as const) {
    test(`a copy with no name (${unnamed}) and one of a named other customer (${named}): refused, never asked, at all three points`, async () => {
      const { p, s, a, b, id, log } = await load(unnamed);
      await setup(p, true);
      // Said yes to while the other copy was still the plant's own.
      const other = await p.copy(s, { milli: 12_000 });
      const belongsTo = (ownerCustomerId: string | null) => env.db.update(dieInstance).set({ ownerCustomerId, status: named }).where(eq(dieInstance.id, other));
      expect((await p.owner.dispatch.scan({ id, serials: [a], confirmUnknownOwner: true })).added).toEqual([a]);

      await belongsTo(p.otherCustomer);
      for (const confirmUnknownOwner of [undefined, true]) {
        const r = await p.owner.dispatch.scan({ id, serials: [b], confirmUnknownOwner });
        expect(outcomes(r)).toEqual(["owned_die"]);
        expect(r.refused![0]!.confirmFor).toBeUndefined();
      }
      await belongsTo(p.customerId);
      for (const confirmUnknownOwner of [undefined, true]) {
        await expect(p.owner.dispatch.update({ id, customerId: p.otherCustomer, confirmUnknownOwner })).rejects.toThrow(OTHERS);
      }
      await belongsTo(p.otherCustomer);
      await p.owner.dispatch.reserve({ id });
      for (const confirmUnknownOwner of [undefined, true]) {
        await expect(p.owner.dispatch.complete({ id, confirmUnknownOwner })).rejects.toThrow(OTHERS);
      }
      expect(await log()).toHaveLength(1);
      // The same load leaves, with no second question, once that copy is nobody else's.
      await belongsTo(null);
      expect(await p.owner.dispatch.complete({ id })).toMatchObject({ success: true });
    }, SLOW);
  }

  test("the die is listed as needing its owner until the name is filled in", async () => {
    const { p, s, c, owner } = await load("available");
    await p.section();
    const sections = async () => (await p.owner.die.list({ owner: "unnamed" })).items.map((d) => [d.id, d.ownerToFillCopyCount]);
    const copies = async () => (await p.owner.dieInstance.list({ owner: "unnamed" })).items.map((x) => x.id);
    expect(await sections()).toEqual([[s, 1]]);
    expect(await copies()).toEqual([c]);
    await owner({ ownerUnknown: false, ownerCustomerId: p.otherCustomer });
    expect(await sections()).toEqual([]);
    expect(await copies()).toEqual([]);
  }, SLOW);
});

describe("a die whose owner has no name filled in", () => {
  async function unknown() {
    const p = await opPlant();
    const s = await p.section();
    const c = await p.copy(s, { milli: 12_000 });
    await env.db.update(dieInstance).set({ ownerUnknown: true }).where(eq(dieInstance.id, c));
    const line = { sectionId: s, cutLengthMm: FT12, qtyBasis: "pcs" as const, pcs: 100, dieInstanceId: c };
    return { p, s, c, line };
  }

  test("off: refused at order confirm and at pack", async () => {
    const { p, s, c, line } = await unknown();
    const o = await p.owner.orders.create({ customerId: p.customerId, poNumber: "U-1", lines: [line] });
    await expect(p.owner.orders.confirm({ id: o.id })).rejects.toThrow(/name is not filled in/);
    await expect(p.owner.bundle.createReceipt({ dieId: s, dieInstanceId: c, unit: "pcs", locationId: p.yard, source: "plant_stock", rows: [row] })).rejects.toThrow(/name is not filled in/);
  }, SLOW);

  test("on: order, confirm, pack and hold go through with a note; a dispatch asks, and logs who said yes", async () => {
    const { p, s, c, line } = await unknown();
    await setup(p, true);
    const o = await p.owner.orders.create({ customerId: p.customerId, poNumber: "U-1", lines: [line] });
    expect(await p.owner.orders.confirm({ id: o.id })).toMatchObject({ setupNotes: ["owner_unknown"] });
    expect((await audits(p.companyId, "order.confirm"))[0]!.meta).toMatchObject({ setupSkipped: ["owner_unknown"] });
    const lineId = (await p.owner.orders.get({ id: o.id })).lines[0]!.lineId;
    const made = await p.owner.bundle.createReceipt({ dieId: s, dieInstanceId: c, unit: "pcs", locationId: p.yard, salesOrderLineId: lineId, rows: [row, row] });
    const [a, b] = made.bundles.map((x) => x.serial) as [string, string];
    const rows = await env.db.select().from(bundle).where(eq(bundle.groupId, made.groupId));
    expect(await p.owner.orders.hold({ lineId, bundleIds: [rows[0]!.id] })).toMatchObject({ setupNotes: ["owner_unknown"] });

    // Moved to the same customer's other order: the skip is kept with the move.
    const o2 = await p.owner.orders.create({ customerId: p.customerId, poNumber: "U-2", lines: [line] });
    const line2 = (await p.owner.orders.get({ id: o2.id })).lines[0]!.lineId;
    await p.owner.orders.reallocate({ bundleIds: [rows[1]!.id], toLineId: line2, reason: "Sooner" });
    expect((await audits(p.companyId, "order.reallocate"))[0]!.meta).toMatchObject({ setupSkipped: ["owner_unknown"] });

    const d = await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId: p.customerId });
    const packer = p.as("packer");
    const asked = await packer.dispatch.scan({ id: d.id, serials: [a, b] });
    expect(asked.added).toEqual([]);
    expect(asked.refused!.map((r) => r.code)).toEqual(["owned_die", "owned_die"]);
    expect(asked.refused![0]!.confirmFor).toBeTruthy();
    // Switched off between the question and the tap: refused again.
    await setup(p, false);
    expect((await packer.dispatch.scan({ id: d.id, serials: [a], confirmUnknownOwner: true })).added).toEqual([]);
    await setup(p, true);
    expect((await packer.dispatch.scan({ id: d.id, serials: [a, b], confirmUnknownOwner: true })).added.sort()).toEqual([a, b].sort());
    const log = await audits(p.companyId, "dispatch.add_owner_unknown");
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ actorId: p.users.packer.id, meta: { customerId: p.customerId } });
    await p.owner.dispatch.reserve({ id: d.id });
    // The name is filled in while the load waits, and it is someone else.
    await env.db.update(dieInstance).set({ ownerUnknown: false, ownerCustomerId: p.otherCustomer }).where(eq(dieInstance.id, c));
    await expect(p.owner.dispatch.complete({ id: d.id })).rejects.toThrow(/belongs to another customer/);
    await env.db.update(dieInstance).set({ ownerUnknown: true, ownerCustomerId: null }).where(eq(dieInstance.id, c));
    expect(await p.owner.dispatch.complete({ id: d.id })).toMatchObject({ success: true });
  }, SLOW);

  test("an AI client (the WhatsApp bot, the owner MCP, a buddy draft) cannot answer the question; it is still asked", async () => {
    const { p, s, c, line } = await unknown();
    await setup(p, true);
    const o = await p.owner.orders.create({ customerId: p.customerId, poNumber: "U-AI", lines: [line] });
    await p.owner.orders.confirm({ id: o.id });
    const lineId = (await p.owner.orders.get({ id: o.id })).lines[0]!.lineId;
    const made = await p.owner.bundle.createReceipt({ dieId: s, dieInstanceId: c, unit: "pcs", locationId: p.yard, salesOrderLineId: lineId, rows: [row] });
    const a = made.bundles[0]!.serial;
    const d = await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId: p.customerId });
    const bundleId = (await env.db.select().from(bundle).where(eq(bundle.groupId, made.groupId)))[0]!.id;
    const ais = [
      env.callerForUser(p.users.owner.id, { extra: { via: "mcp", mcpGrantId: "grant-test" } }),
      env.callerForUser(p.users.owner.id, { extra: { buddyDraftId: "draft-test" } }),
      env.callerForUser(p.users.owner.id, { extra: { via: "buddy" } }),
    ];
    for (const ai of ais) {
      await expect(ai.dispatch.scan({ id: d.id, serials: [a], confirmUnknownOwner: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: OWNER_ANSWER_ON_SCREEN });
      await expect(ai.dispatch.addBundlesBySerial({ id: d.id, serials: [a], confirmUnknownOwner: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: OWNER_ANSWER_ON_SCREEN });
      await expect(ai.dispatch.addBundle({ id: d.id, bundleId, confirmUnknownOwner: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: OWNER_ANSWER_ON_SCREEN });
      await expect(ai.dispatch.update({ id: d.id, customerId: p.customerId, confirmUnknownOwner: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: OWNER_ANSWER_ON_SCREEN });
      await expect(ai.dispatch.complete({ id: d.id, confirmUnknownOwner: true })).rejects.toMatchObject({ code: "PRECONDITION_FAILED", message: OWNER_ANSWER_ON_SCREEN });
      // Without the answer the question is asked as for anyone, and nothing goes on.
      const asked = await ai.dispatch.scan({ id: d.id, serials: [a] });
      expect(asked.added).toEqual([]);
      expect(asked.refused![0]).toMatchObject({ code: "owned_die" });
      expect(asked.refused![0]!.confirmFor).toBeTruthy();
    }
    expect(await audits(p.companyId, "dispatch.add_owner_unknown")).toHaveLength(0);
    expect(await itemsOf(d.id)).toHaveLength(0);
    // A person answers on the screen; the record is theirs.
    expect((await p.owner.dispatch.scan({ id: d.id, serials: [a], confirmUnknownOwner: true })).added).toEqual([a]);
    expect(await audits(p.companyId, "dispatch.add_owner_unknown")).toHaveLength(1);
  }, SLOW);
});

test("one bundle at a time: a bundle added to an open session skips the same checks, and off refuses them again", async () => {
  const p = await opPlant();
  const s = await p.section();
  const plain = await p.copy(s, { milli: 12_000 });
  const pending = await p.copy(s, { milli: 12_000 });
  const owned = await p.copy(s, { milli: 12_000, ownerCustomerId: p.otherCustomer });
  const unnamed = await p.copy(s, { milli: 12_000 });
  await env.db.update(dieInstance).set({ status: "pending" }).where(eq(dieInstance.id, pending));
  await env.db.update(dieInstance).set({ ownerUnknown: true }).where(eq(dieInstance.id, unnamed));
  const base = { dieId: s, unit: "pcs" as const, locationId: p.yard, source: "plant_stock" as const, rows: [row] };
  const { groupId } = await p.owner.bundle.createReceipt({ ...base, dieInstanceId: plain });
  await lockedMelt(p.companyId);
  const add = (dieInstanceId: string) => p.owner.bundle.addToReceipt({ ...base, dieInstanceId, groupId });

  await setup(p, true);
  const made = [await add(pending), await add(owned), await add(unnamed)];
  expect(made.every((r) => r.groupId === groupId && r.bundles.length === 1)).toBe(true);
  const skipped = (await audits(p.companyId, "bundle.receipt.add")).map((a) => (a.meta as { setupSkipped: string[] }).setupSkipped.join()).sort();
  expect(skipped).toEqual(["copy_pending,no_cast", "no_order,no_cast", "owner_unknown,no_cast"].sort());
  // Each keeps its own copy, so the owner's bundle still goes to no one else.
  const d = await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId: p.customerId });
  expect(outcomes(await p.owner.dispatch.scan({ id: d.id, serials: [made[1]!.bundles[0]!.serial] }))).toEqual(["owned_die"]);

  await setup(p, false);
  await expect(add(pending)).rejects.toThrow(/pending catalogue review/);
  await expect(add(owned)).rejects.toThrow(/belongs to/);
  await expect(add(unnamed)).rejects.toThrow(/name is not filled in/);
}, SLOW);

test("the cast: asked for by itself after the first melt only while not setting up; the plant's own switch stays", async () => {
  const p = await opPlant();
  const s = await p.section();
  await p.copy(s, { milli: 12_000 });
  const pack = () => p.owner.bundle.createReceipt({ dieId: s, unit: "pcs", locationId: p.yard, source: "plant_stock", rows: [row] });
  await lockedMelt(p.companyId);
  await expect(pack()).rejects.toThrow("Pick the cast these bundles came from");
  await setup(p, true);
  const made = await pack();
  expect((await audits(p.companyId, "bundle.receipt.create")).find((a) => a.subjectId === made.groupId)!.meta).toMatchObject({ setupSkipped: ["no_cast"] });
  await p.owner.company.updateSettings({ requireCastOnBundle: true });
  await expect(pack()).rejects.toThrow("Pick the cast these bundles came from");
}, SLOW);

async function lockedMelt(companyId: string) {
  const castId = crypto.randomUUID();
  const at = new Date("2026-10-03T06:30:00.000Z");
  await env.db.insert(cast).values({ id: castId, companyId, number: "K1", period: "2026-10", year: 2026, month: 10, seq: 1, alloy: "6063", openedAt: at });
  await env.db.insert(melt).values({
    id: crypto.randomUUID(), companyId, castId, seq: 1, alloy: "6063", preheatStartAt: at, chargingStartAt: at, chargingEndAt: at,
    castingStartAt: at, castingEndAt: at, ldoStartTenthIn: 0, ldoEndTenthIn: 0, inputG: kg(1000), logsPcs: 10, logsLengthMm: 6_000,
    logsG: kg(950), outputG: kg(950), lossG: kg(50), lossBp: 500, allowedBurnG: kg(30),
  });
}

test("order confirm: no die copy or tier picked", async () => {
  const p = await opPlant({ settings: { dieRequired: true } });
  const s = await p.section();
  const line = { sectionId: s, cutLengthMm: FT12, qtyBasis: "pcs" as const, pcs: 10 };
  const o = await p.owner.orders.create({ customerId: p.customerId, poNumber: "N-1", lines: [line] });
  await expect(p.owner.orders.confirm({ id: o.id })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await setup(p, true);
  expect((await p.owner.orders.get({ id: o.id })).confirmBlockers).toEqual([]);
  await p.owner.orders.confirm({ id: o.id });
  // The rest of the checks stay.
  const noPo = await p.owner.orders.create({ customerId: p.customerId, lines: [line] });
  await expect(p.owner.orders.confirm({ id: noPo.id })).rejects.toThrow(/po_number/);
}, SLOW);

describe("a bundle on no order", () => {
  async function loose(settings: Record<string, unknown> = {}) {
    const p = await opPlant({ settings });
    const s = await p.section();
    await p.copy(s, { milli: 12_000 });
    const o = await p.confirmedOrder([{ sectionId: s, pcs: 100 }]);
    const [serial] = await p.pack(s, [{ kg: 120 }]);
    return { p, s, o, serial: serial! };
  }

  test("off: the floor is refused; on: it goes on, stays on no order, and no baki moves", async () => {
    const { p, o, serial } = await loose();
    const { id } = await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId: p.customerId });
    const packer = p.as("packer");
    expect(outcomes(await packer.dispatch.scan({ id, serials: [serial] }))).toEqual(["unassigned"]);
    await setup(p, true);
    const before = await p.lineOf(o.lineIds[0]!);
    const rep = await packer.dispatch.scan({ id, serials: [serial] });
    expect(rep.added).toEqual([serial]);
    expect(rep.results[0]!.note).toBe("unassigned");
    expect((await itemsOf(id))[0]!.lineId).toBeNull();
    const [item] = await env.db.select().from(dispatchItem).where(eq(dispatchItem.dispatchId, id));
    expect(item!.unlinkedBy).toBe(p.users.packer.id);
    await p.owner.dispatch.reserve({ id });
    await p.owner.dispatch.complete({ id });
    expect((await itemsOf(id))[0]!.lineId).toBeNull();
    const after = await p.lineOf(o.lineIds[0]!);
    expect([after.bakiG, after.dispatchedG]).toEqual([before.bakiG, before.dispatchedG]);
  }, SLOW);

  test("on: a customer change leaves it on no order", async () => {
    const { p, s, serial } = await loose();
    await setup(p, true);
    await p.confirmedOrder([{ sectionId: s, pcs: 100 }], { customerId: p.otherCustomer });
    const { id } = await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId: p.customerId });
    await p.owner.dispatch.scan({ id, serials: [serial] });
    await p.owner.dispatch.update({ id, customerId: p.otherCustomer });
    expect((await itemsOf(id))[0]!.lineId).toBeNull();
  }, SLOW);

  test("on: a die that became another customer's is still refused", async () => {
    const { p, s, serial } = await loose();
    await setup(p, true);
    await env.db.update(die).set({ ownerCustomerId: p.otherCustomer }).where(eq(die.id, s));
    const { id } = await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId: p.customerId });
    expect(outcomes(await p.owner.dispatch.scan({ id, serials: [serial], confirmUnknownOwner: true }))).toEqual(["owned_die"]);
  }, SLOW);

  test("on: a plant with one sales order per packing list still refuses it", async () => {
    const { p, o, serial } = await loose({ packingList: { scope: "one_so" } });
    await setup(p, true);
    const { id } = await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", salesOrderId: o.id });
    expect((await p.owner.dispatch.scan({ id, serials: [serial] })).added).toEqual([]);
  }, SLOW);
});

test("a line whose weight is a guess needs no off-band approval while setting up; a measured line still does", async () => {
  const p = await opPlant();
  const s = await p.section(); // no copy: the line takes the start of the weight range, 11.800
  const o = await p.confirmedOrder([{ sectionId: s, pcs: 100 }]);
  const [l] = await env.db.select().from(salesOrderLine).where(eq(salesOrderLine.id, o.lineIds[0]!));
  expect(l!.weightBasis).toBe("band_start");
  const [first, second] = await p.pack(s, [{ kg: 122 }, { kg: 122 }], o.lineIds[0]);
  const { id } = await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId: p.customerId });
  const asks = () => env.db.select().from(approval).where(and(eq(approval.companyId, p.companyId), eq(approval.kind, "dispatch_off_band")));
  await p.as("packer").dispatch.scan({ id, serials: [first!] });
  expect((await asks()).map((a) => a.status)).toEqual(["pending"]);
  await setup(p, true);
  expect((await p.as("packer").dispatch.scan({ id, serials: [second!] })).warnings ?? []).toEqual([]);
  expect(await asks()).toHaveLength(1);
  expect((await p.owner.dispatch.getDispatch({ id })).offBand.blocked).toBe(false);
  await p.owner.dispatch.reserve({ id });
  expect(await p.owner.dispatch.complete({ id })).toMatchObject({ success: true });
  expect((await asks()).map((a) => a.status)).toEqual(["rejected"]);

  const m = await p.section();
  await p.copy(m, { milli: 12_000 });
  const measured = await p.confirmedOrder([{ sectionId: m, pcs: 100 }]);
  const [heavy] = await p.pack(m, [{ kg: 125 }], measured.lineIds[0]);
  const d2 = await p.owner.dispatch.create({ vehicleNo: "GJ05AB1234", customerId: p.customerId });
  expect((await p.as("packer").dispatch.scan({ id: d2.id, serials: [heavy!] })).warnings).toHaveLength(1);
  await p.owner.dispatch.reserve({ id: d2.id });
  await expect(p.owner.dispatch.complete({ id: d2.id })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
}, SLOW);
