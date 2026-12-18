/**
 * What a packing list prints: the choice saved for one dispatch, the client's default behind it, and several
 * POs on one truck. The list keeps what applied when it was made; the snapshot is never touched.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import { auditLog, bundle, customer, dispatch, packingList } from "@orrn/db/schema";
import { PL_PARTS, type PlPart } from "@orrn/domain";
import { and, eq } from "drizzle-orm";

import { setClockForTests } from "../src/lib/clock";
import { type CompanyRole, createTestEnv, type TestEnv } from "./harness";
import { NOON, ROLES, salesHelpers, SLOW } from "./sales-fixture";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
}, SLOW);
afterAll(async () => env?.dispose());
afterEach(() => setClockForTests(null));

const { plant, plRow, dispatchRow } = salesHelpers(() => env);
type Plant = Awaited<ReturnType<typeof plant>>;

/** A dispatch with bundles of two orders, so two POs on one truck; completed unless `open`. */
async function twoPos(p: Plant, open = false, pos = ["PO-778", "PO-91"]) {
  const a = await p.order([{ dieId: p.dieA, kg: 1000 }], { poNumber: pos[0] });
  const b = await p.order([{ dieId: p.dieB, kg: 1000 }], { poNumber: pos[1] });
  const first = await p.pack(p.dieA, [{ kg: 10 }, { kg: 11 }], a.lineIds[0]);
  const second = await p.pack(p.dieB, [{ kg: 7 }], b.lineIds[0]);
  const id = await p.held([...first, ...second]);
  if (!open) await p.owner.dispatch.complete({ id });
  return { id, first, second };
}
const audits = (companyId: string, action: string) =>
  env.db.select().from(auditLog).where(and(eq(auditLog.companyId, companyId), eq(auditLog.action, action)));

describe("several POs on one dispatch", () => {
  test("the dispatch names each PO with its bundles and kg in the printed order, and the packing list keeps which bundle is whose", async () => {
    setClockForTests(NOON);
    const p = await plant();
    const { id, first, second } = await twoPos(p);
    const got = await p.owner.dispatch.getDispatch({ id });
    expect(got.pos).toEqual([
      { po: "PO-91", bundles: 1, weightG: 7_000 },
      { po: "PO-778", bundles: 2, weightG: 21_000 },
    ]);
    expect(Object.fromEntries(got.items.map((i) => [i.serial, i.poNumber]))).toEqual({
      [first[0]!]: "PO-778",
      [first[1]!]: "PO-778",
      [second[0]!]: "PO-91",
    });
    const snap = (await plRow(id))!.snapshot as { header: { poNumbers: string[] }; groups: { poNumber: string; rows: { bundleNo: string; po: string }[] }[] };
    expect(snap.header.poNumbers).toEqual(["PO-91", "PO-778"]);
    expect(snap.groups.flatMap((g) => g.rows.map((r) => [r.bundleNo, r.po])).sort()).toEqual(
      [[first[0]!, "PO-778"], [first[1]!, "PO-778"], [second[0]!, "PO-91"]].sort(),
    );
  }, SLOW);

  test("bundles with no PO are counted too, last, so the kg add up", async () => {
    setClockForTests(NOON);
    const p = await plant();
    const id = await p.held(await p.pack(p.dieA, [{ kg: 5, po: "PO-5" }, { kg: 6 }]));
    expect((await p.owner.dispatch.getDispatch({ id })).pos).toEqual([
      { po: "PO-5", bundles: 1, weightG: 5_000 },
      { po: null, bundles: 1, weightG: 6_000 },
    ]);
  }, SLOW);
});

describe("POs and bundles that came back", () => {
  const bundleId = async (p: Plant, serial: string) =>
    (await env.db.select({ id: bundle.id }).from(bundle).where(and(eq(bundle.companyId, p.companyId), eq(bundle.serial, serial))))[0]!.id;

  test("the dispatch's PO totals leave returned bundles out and add up to its own total; undo brings them back", async () => {
    setClockForTests(NOON);
    const p = await plant();
    const { id, first, second } = await twoPos(p);
    const send = async (serial: string) =>
      p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [await bundleId(p, serial)], returnedOn: "2026-10-03", reason: "Scratched" });
    const before = (await p.owner.dispatch.getDispatch({ id })).pos;
    await send(first[0]!);
    let got = await p.owner.dispatch.getDispatch({ id });
    expect(got.pos).toEqual([
      { po: "PO-91", bundles: 1, weightG: 7_000 },
      { po: "PO-778", bundles: 1, weightG: 11_000 },
    ]);
    expect(got.pos.reduce((n, x) => n + x.weightG, 0)).toBe(got.totals.weightG);
    // Every bundle of a PO came back: that PO is not on the load any more.
    await send(second[0]!);
    got = await p.owner.dispatch.getDispatch({ id });
    expect(got.pos).toEqual([{ po: "PO-778", bundles: 1, weightG: 11_000 }]);
    for (const r of got.returns) await p.owner.dispatch.returns.undo({ returnId: r.id, reason: "Wrong bundle" });
    expect((await p.owner.dispatch.getDispatch({ id })).pos).toEqual(before);
  }, SLOW);

  test("the packing list still says what left: the sent list is not touched, and made again it keeps every bundle, its PO and the parts left off", async () => {
    setClockForTests(NOON);
    const p = await plant();
    await p.owner.customer.setPackingListParts({ id: p.customerId, hide: ["transport"] });
    const { id, first } = await twoPos(p);
    const sent = (await plRow(id))!;
    await p.owner.dispatch.returns.create({ dispatchId: id, bundleIds: [await bundleId(p, first[0]!)], returnedOn: "2026-10-03", reason: "Scratched" });
    expect((await plRow(id))!).toEqual(sent);
    type Snap = { header: { poNumbers: string[] }; groups: { poNumber: string; rows: { bundleNo: string; po: string }[] }[]; summary: { weightG: number } };
    const rev2 = await p.owner.packingList.regenerate({ id: sent.id });
    const [was, now] = [sent.snapshot, rev2.snapshot] as unknown as [Snap, Snap];
    expect(now.groups.map((g) => [g.poNumber, g.rows.map((r) => [r.bundleNo, r.po])])).toEqual(was.groups.map((g) => [g.poNumber, g.rows.map((r) => [r.bundleNo, r.po])]));
    expect(now.summary.weightG).toBe(28_000);
    expect(now.header.poNumbers).toEqual(["PO-91", "PO-778"]);
    expect(rev2.plHide).toEqual(["transport"]);
  }, SLOW);

  test("a combined list made before the return stays as made, and made again it keeps every bundle and its parts left off", async () => {
    setClockForTests(NOON);
    const p = await plant();
    const one = await twoPos(p);
    const two = await twoPos(p, false, ["PO-92", "PO-93"]);
    await p.owner.packingList.setPrintParts({ dispatchId: one.id, hide: ["poNumbers"] });
    const combined = await p.owner.packingList.combine({ ids: [(await plRow(one.id))!.id, (await plRow(two.id))!.id] });
    const made = async (id: string) => (await env.db.select().from(packingList).where(eq(packingList.id, id)))[0]!;
    const before = await made(combined.id);
    await p.owner.dispatch.returns.create({ dispatchId: two.id, bundleIds: [await bundleId(p, two.first[0]!)], returnedOn: "2026-10-03", reason: "Scratched" });
    expect(await made(combined.id)).toEqual(before);
    const again = await made((await p.owner.packingList.regenerate({ id: combined.id })).id);
    const weight = (l: typeof before) => (l.snapshot as { summary: { weightG: number } }).summary.weightG;
    expect([weight(before), weight(again)]).toEqual([56_000, 56_000]);
    expect(again.plHide).toEqual(["poNumbers"]);
  }, SLOW);
});

describe("which parts print", () => {
  test("before the list is made: the dispatch's own choice, then the client's default, then everything", async () => {
    setClockForTests(NOON);
    const p = await plant();
    const { id } = await twoPos(p, true);
    const parts = () => p.owner.packingList.printParts({ dispatchId: id });
    expect(await parts()).toMatchObject({ hide: [], source: "full", own: null, customerDefault: null });
    await p.owner.customer.setPackingListParts({ id: p.customerId, hide: ["poNumbers", "dispatchNumber"] });
    expect(await parts()).toMatchObject({ hide: ["poNumbers", "dispatchNumber"], source: "customer", own: null });
    await p.owner.packingList.setPrintParts({ dispatchId: id, hide: ["notes"] });
    expect(await parts()).toMatchObject({ hide: ["notes"], source: "own", own: ["notes"], customerDefault: ["poNumbers", "dispatchNumber"] });
    await p.owner.packingList.setPrintParts({ dispatchId: id, hide: [] });
    expect(await parts()).toMatchObject({ hide: [], source: "own", own: [] });
    await p.owner.packingList.setPrintParts({ dispatchId: id, hide: null });
    expect(await parts()).toMatchObject({ hide: ["poNumbers", "dispatchNumber"], source: "customer", own: null });
  }, SLOW);

  test("a list keeps what applied when it was made: a later change of the client's default does not touch it", async () => {
    setClockForTests(NOON);
    const p = await plant();
    const plain = await twoPos(p);
    await p.owner.customer.setPackingListParts({ id: p.customerId, hide: ["poNumbers"] });
    const byDefault = await twoPos(p, false, ["PO-92", "PO-93"]);
    const chosen = await twoPos(p, true, ["PO-94", "PO-95"]);
    await p.owner.packingList.setPrintParts({ dispatchId: chosen.id, hide: ["notes"] });
    await p.owner.dispatch.complete({ id: chosen.id });
    const printAll = await twoPos(p, true, ["PO-96", "PO-97"]);
    await p.owner.packingList.setPrintParts({ dispatchId: printAll.id, hide: [] });
    await p.owner.dispatch.complete({ id: printAll.id });

    for (const next of [["transport"], null] as (PlPart[] | null)[]) {
      await p.owner.customer.setPackingListParts({ id: p.customerId, hide: next });
      for (const [d, hide] of [[plain, []], [byDefault, ["poNumbers"]], [chosen, ["notes"]], [printAll, []]] as const) {
        const list = (await plRow(d.id))!;
        expect(list.plHide).toEqual([...hide]);
        const got = await p.owner.packingList.printParts({ dispatchId: d.id });
        expect(got).toMatchObject({ hide, source: hide.length > 0 ? "own" : "full", customerDefault: next });
        // The packing list page asks by the list and gets the same answer.
        expect(await p.owner.packingList.printParts({ listId: list.id })).toEqual(got);
      }
    }
    // Made again, it is still the same list: the default of today does not come in.
    await p.owner.customer.setPackingListParts({ id: p.customerId, hide: ["transport"] });
    const rev2 = await p.owner.packingList.regenerate({ id: (await plRow(byDefault.id))!.id });
    expect(rev2.plHide).toEqual(["poNumbers"]);
  }, SLOW);

  test("a list made before choices were saved prints everything, whatever the client's default says", async () => {
    setClockForTests(NOON);
    const p = await plant();
    const { id } = await twoPos(p);
    const list = (await plRow(id))!;
    await env.db.update(packingList).set({ plHide: null }).where(eq(packingList.id, list.id));
    await p.owner.customer.setPackingListParts({ id: p.customerId, hide: ["poNumbers"] });
    expect(await p.owner.packingList.printParts({ listId: list.id })).toMatchObject({ hide: [], source: "full" });
    expect(await p.owner.packingList.printParts({ dispatchId: id })).toMatchObject({ hide: [], source: "full" });
    const rev2 = await p.owner.packingList.regenerate({ id: list.id });
    expect(await p.owner.packingList.printParts({ listId: rev2.id })).toMatchObject({ hide: [], source: "full" });
  }, SLOW);

  test("a finished list can still be changed, by its dispatch or by itself; null copies the client's default of that moment", async () => {
    setClockForTests(NOON);
    const p = await plant();
    const { id } = await twoPos(p);
    const list = (await plRow(id))!;
    const parts = () => p.owner.packingList.printParts({ listId: list.id });
    await p.owner.packingList.setPrintParts({ dispatchId: id, hide: ["notes"] });
    expect(await parts()).toMatchObject({ hide: ["notes"], source: "own" });
    await p.owner.packingList.setPrintParts({ listId: list.id, hide: [] });
    expect(await parts()).toMatchObject({ hide: [], source: "full" });
    await p.owner.customer.setPackingListParts({ id: p.customerId, hide: ["poNumbers"] });
    await p.owner.packingList.setPrintParts({ listId: list.id, hide: null });
    expect(await parts()).toMatchObject({ hide: ["poNumbers"], source: "own" });
    await p.owner.customer.setPackingListParts({ id: p.customerId, hide: null });
    expect(await parts()).toMatchObject({ hide: ["poNumbers"], source: "own" });
    // Only the choice moved: the stored list is as it was sent.
    expect((await plRow(id))!.snapshot).toEqual(list.snapshot);
    const log = await audits(p.companyId, "packingList.printParts");
    expect(log.map((a) => [a.subjectType, a.subjectId, a.meta])).toEqual([
      ["packing_list", list.id, { from: [], to: ["notes"] }],
      ["packing_list", list.id, { from: ["notes"], to: [] }],
      ["packing_list", list.id, { from: [], to: ["poNumbers"] }],
    ]);
  }, SLOW);

  test("a choice made on one dispatch is for that one only, and stays when its list is regenerated", async () => {
    setClockForTests(NOON);
    const p = await plant();
    const one = await twoPos(p, true);
    const two = await twoPos(p, true, ["PO-92", "PO-93"]);
    // Chosen while the load is still being built, before there is a list.
    await p.owner.packingList.setPrintParts({ dispatchId: one.id, hide: ["companyDetails"] });
    await p.owner.dispatch.complete({ id: one.id });
    const rev2 = await p.owner.packingList.regenerate({ id: (await plRow(one.id))!.id });
    expect(await p.owner.packingList.printParts({ listId: rev2.id })).toMatchObject({ hide: ["companyDetails"], source: "own" });
    expect(await p.owner.packingList.printParts({ dispatchId: two.id })).toMatchObject({ hide: [], source: "full" });
  }, SLOW);

  test("a combined list starts with everything hidden on any of its lists, then has its own choice; the lists keep theirs", async () => {
    setClockForTests(NOON);
    const p = await plant();
    const one = await twoPos(p);
    const two = await twoPos(p, false, ["PO-92", "PO-93"]);
    const three = await twoPos(p, false, ["PO-94", "PO-95"]);
    await p.owner.packingList.setPrintParts({ dispatchId: one.id, hide: ["companyDetails", "transport"] });
    await p.owner.packingList.setPrintParts({ dispatchId: two.id, hide: ["transport", "poNumbers"] });
    await env.db.update(packingList).set({ plHide: null }).where(eq(packingList.dispatchId, three.id));
    // Today's default is not one of the lists' choices.
    await p.owner.customer.setPackingListParts({ id: p.customerId, hide: ["notes"] });
    const ids = await Promise.all([one, two, three].map(async (d) => (await plRow(d.id))!.id));
    const combined = await p.owner.packingList.combine({ ids });
    expect(await p.owner.packingList.printParts({ listId: combined.id })).toMatchObject({ hide: ["companyDetails", "transport", "poNumbers"], source: "own" });
    await p.owner.packingList.setPrintParts({ listId: combined.id, hide: ["poNumbers"] });
    const again = await p.owner.packingList.regenerate({ id: combined.id });
    expect(await p.owner.packingList.printParts({ listId: again.id })).toMatchObject({ hide: ["poNumbers"], source: "own" });
    const kept = await Promise.all(ids.map(async (listId) => (await p.owner.packingList.printParts({ listId })).hide));
    expect(kept).toEqual([["companyDetails", "transport"], ["transport", "poNumbers"], []]);
  }, SLOW);

  test("lists that print everything combine into one that prints everything", async () => {
    setClockForTests(NOON);
    const p = await plant();
    const ids = [(await plRow((await twoPos(p)).id))!.id, (await plRow((await twoPos(p, false, ["PO-92", "PO-93"])).id))!.id];
    const combined = await p.owner.packingList.combine({ ids });
    expect(await p.owner.packingList.printParts({ listId: combined.id })).toMatchObject({ hide: [], source: "full" });
  }, SLOW);

  test("a dispatch moved to another client forgets a choice made for the first", async () => {
    const p = await plant();
    await p.owner.customer.setPackingListParts({ id: p.otherCustomer, hide: ["notes"] });
    const { id } = await p.owner.dispatch.create({ customerId: p.customerId });
    await p.owner.packingList.setPrintParts({ dispatchId: id, hide: ["poNumbers"] });
    await p.owner.dispatch.update({ id, notes: "Gate 2" });
    expect(await p.owner.packingList.printParts({ dispatchId: id })).toMatchObject({ source: "own" });
    await p.owner.dispatch.update({ id, customerId: p.otherCustomer });
    expect(await p.owner.packingList.printParts({ dispatchId: id })).toMatchObject({ hide: ["notes"], source: "customer", own: null });
  }, SLOW);

  test("each change is in the audit log with what it was and what it became; saving the same again is not a change", async () => {
    const p = await plant();
    const { id } = await p.owner.dispatch.create({ customerId: p.customerId });
    for (let i = 0; i < 2; i += 1) {
      await p.owner.packingList.setPrintParts({ dispatchId: id, hide: ["notes"] });
      await p.owner.customer.setPackingListParts({ id: p.customerId, hide: ["poNumbers"] });
    }
    const own = await audits(p.companyId, "packingList.printParts");
    expect(own.map((a) => [a.subjectType, a.subjectId, a.meta])).toEqual([["dispatch", id, { from: null, to: ["notes"] }]]);
    const defaults = await audits(p.companyId, "customer.packingListParts");
    expect(defaults.map((a) => [a.subjectType, a.subjectId, a.meta])).toEqual([["customer", p.customerId, { from: null, to: ["poNumbers"] }]]);
  }, SLOW);

  test("an unknown part is refused; one this version no longer knows is read past", async () => {
    const p = await plant();
    const { id } = await p.owner.dispatch.create({ customerId: p.customerId });
    await expect(p.owner.packingList.setPrintParts({ dispatchId: id, hide: ["weights" as PlPart] })).rejects.toThrow();
    await env.db.update(customer).set({ plHide: ["oldPart", "notes"] as never }).where(eq(customer.id, p.customerId));
    expect(await p.owner.packingList.printParts({ dispatchId: id })).toMatchObject({ hide: ["notes"], source: "customer" });
  }, SLOW);
});

describe("who may change it, and whose it is", () => {
  const DEFAULTS: CompanyRole[] = ["owner", "admin", "manager"];
  const ONE_LIST: CompanyRole[] = ["owner", "admin", "manager", "office", "supervisor", "packer"];

  test("only masters editors change a client's default; dispatch people change one dispatch; everyone reads", async () => {
    const p = await plant();
    const { id } = await p.owner.dispatch.create({ customerId: p.customerId });
    const may = async (call: Promise<unknown>) => call.then(() => true, (e: { code?: string }) => (e.code === "FORBIDDEN" ? false : Promise.reject(e)));
    for (const role of ROLES) {
      const hide = [PL_PARTS[ROLES.indexOf(role) % PL_PARTS.length]!];
      expect([role, await may(p.as(role).customer.setPackingListParts({ id: p.customerId, hide }))]).toEqual([role, DEFAULTS.includes(role)]);
      expect([role, await may(p.as(role).packingList.setPrintParts({ dispatchId: id, hide }))]).toEqual([role, ONE_LIST.includes(role)]);
      expect((await p.as(role).packingList.printParts({ dispatchId: id })).own).not.toBeNull();
    }
  }, SLOW);

  test("another plant's client, dispatch and list are not found, and nothing of theirs changes", async () => {
    setClockForTests(NOON);
    const mine = await plant();
    const theirs = await plant();
    const { id } = await twoPos(theirs);
    const list = (await plRow(id))!;
    const before = await dispatchRow(id);
    const notFound = { code: "NOT_FOUND" };
    await expect(mine.owner.customer.setPackingListParts({ id: theirs.customerId, hide: ["notes"] })).rejects.toMatchObject(notFound);
    for (const ref of [{ dispatchId: id }, { listId: list.id }]) {
      await expect(mine.owner.packingList.printParts(ref)).rejects.toMatchObject(notFound);
      await expect(mine.owner.packingList.setPrintParts({ ...ref, hide: ["notes"] })).rejects.toMatchObject(notFound);
    }
    expect(await dispatchRow(id)).toEqual(before);
    expect((await env.db.select().from(customer).where(eq(customer.id, theirs.customerId)))[0]!.plHide).toBeNull();
    expect((await env.db.select().from(packingList).where(eq(packingList.id, list.id)))[0]).toEqual(list);
    expect(await audits(mine.companyId, "packingList.printParts")).toEqual([]);

    // A row that points at another plant's client reads none of that client's settings.
    await theirs.owner.customer.setPackingListParts({ id: theirs.customerId, hide: ["notes"] });
    const own = await mine.owner.dispatch.create({ customerId: mine.customerId });
    await env.db.update(dispatch).set({ customerId: theirs.customerId }).where(eq(dispatch.id, own.id));
    expect(await mine.owner.packingList.printParts({ dispatchId: own.id })).toMatchObject({ hide: [], source: "full", customerDefault: null, customerName: null });
  }, SLOW);

  test("a deleted client takes no default, a cancelled dispatch no choice, and one of the two ids is needed", async () => {
    const p = await plant();
    const { id } = await p.owner.dispatch.create({ customerId: p.customerId });
    await p.owner.dispatch.cancel({ id });
    await expect(p.owner.packingList.setPrintParts({ dispatchId: id, hide: ["notes"] })).rejects.toThrow("A cancelled dispatch can't be changed");
    await expect(p.owner.packingList.printParts({})).rejects.toMatchObject({ code: "BAD_REQUEST" });
  }, SLOW);

  test("a dispatch and a list sent together are refused, and nothing changes on either", async () => {
    setClockForTests(NOON);
    const p = await plant();
    const { id } = await twoPos(p);
    const list = (await plRow(id))!;
    const { id: other } = await p.owner.dispatch.create({ customerId: p.customerId });
    const both = { dispatchId: other, listId: list.id };
    await expect(p.owner.packingList.setPrintParts({ ...both, hide: ["notes"] })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Pick a dispatch or a packing list, not both" });
    await expect(p.owner.packingList.printParts(both)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect((await p.owner.packingList.printParts({ listId: list.id })).own).toEqual([]);
    expect((await p.owner.packingList.printParts({ dispatchId: other })).own).toBeNull();
    expect(await audits(p.companyId, "packingList.printParts")).toEqual([]);
    await env.db.update(customer).set({ deletedAt: new Date() }).where(eq(customer.id, p.otherCustomer));
    await expect(p.owner.customer.setPackingListParts({ id: p.otherCustomer, hide: [] })).rejects.toMatchObject({ code: "NOT_FOUND" });
  }, SLOW);
});
