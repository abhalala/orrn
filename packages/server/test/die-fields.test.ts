/**
 * Die fields the plant asked for: die size from the plant's own list, die plate,
 * dies with no series, a party's die handed back with its date, and the dies that use a bolster.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";

import { auditLog, die, dieInstance, diePartyReturn, pressLine, pressRun } from "@orrn/db/schema";
import { SERIES_NEEDED_MESSAGE } from "@orrn/domain";
import { and, eq } from "drizzle-orm";

import { createTestEnv, type CompanyRole, type TestEnv } from "./harness";

setDefaultTimeout(60_000);

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
}, 60_000);
afterAll(async () => {
  await env.dispose();
});

const DAY = 86_400_000;
const ROLES: CompanyRole[] = ["owner", "admin", "manager", "office", "accountant", "supervisor", "packer", "foundry", "press", "storekeeper", "die_room", "operator", "viewer"];

let no = 0;
async function plant(opts: { owned?: boolean } = {}) {
  const { companyId } = await env.seedCompany({ settings: { dieRoom: { newCopyOnTrial: false } } });
  const as = (role: CompanyRole) => env.caller({ role, companyId });
  const partyId = await env.seedCustomer(companyId);
  no += 1;
  const sectionId = await env.seedDie(companyId, { series: "ALPHA", sectionCode: `F${no}`, weightMinG: 5_900, weightMaxG: 6_200, ownerCustomerId: opts.owned ? partyId : null });
  return { companyId, as, partyId, sectionId, dieRoom: as("die_room"), manager: as("manager"), viewer: as("viewer") };
}
type Plant = Awaited<ReturnType<typeof plant>>;
const row = async (id: string) => (await env.db.select().from(dieInstance).where(eq(dieInstance.id, id)))[0]!;
const setStatus = (id: string, status: (typeof dieInstance.$inferSelect)["status"]) => env.db.update(dieInstance).set({ status }).where(eq(dieInstance.id, id));
const actions = async (id: string) => (await env.db.select().from(auditLog).where(eq(auditLog.subjectId, id))).map((r) => r.action);

describe("die size, from the plant's own list", () => {
  test("a new plant has no sizes; the three known ones are suggestions it can add; the card keeps the size's name", async () => {
    const p = await plant();
    expect(await p.viewer.masters.lists.list({ kind: "die_size" })).toEqual([]);
    const size = await p.manager.masters.lists.create({ kind: "die_size", name: "190-110" });
    const own = await p.manager.masters.lists.create({ kind: "die_size", name: "300-150" });
    const copy = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId, dieSizeId: size.id });
    expect((await p.viewer.dieInstance.get({ id: copy.id })).dieSizeName).toBe("190-110");
    await p.dieRoom.dieInstance.update({ id: copy.id, dieSizeId: own.id });
    expect((await p.viewer.dieInstance.get({ id: copy.id })).dieSizeName).toBe("300-150");
    // A size taken off the list keeps its name on the dies that have it, and those cards still save.
    await p.manager.masters.lists.update({ id: own.id, active: false });
    await p.dieRoom.dieInstance.update({ id: copy.id, dieSizeId: own.id, rackNo: "R-1" });
    expect((await p.viewer.dieInstance.get({ id: copy.id })).dieSizeName).toBe("300-150");
    await p.dieRoom.dieInstance.update({ id: copy.id, dieSizeId: null });
    expect((await p.viewer.dieInstance.get({ id: copy.id })).dieSizeName).toBeNull();
  });

  test("an unknown size, a retired size, another list's entry and another plant's size are refused", async () => {
    const p = await plant();
    const x = await plant();
    const dept = await p.manager.masters.lists.create({ kind: "department", name: "Press" });
    const foreign = await x.manager.masters.lists.create({ kind: "die_size", name: "190-110" });
    const old = await p.manager.masters.lists.create({ kind: "die_size", name: "100-60" });
    await p.manager.masters.lists.update({ id: old.id, active: false });
    const copy = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    for (const dieSizeId of ["nope", dept.id, foreign.id, old.id]) {
      await expect(p.dieRoom.dieInstance.create({ sectionId: p.sectionId, dieSizeId })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Pick a die size from the list" });
      await expect(p.dieRoom.dieInstance.update({ id: copy.id, dieSizeId })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });
});

describe("die plate", () => {
  test("not recorded until someone says yes or no", async () => {
    const p = await plant();
    const a = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    expect((await row(a.id)).diePlate).toBeNull();
    const b = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId, diePlate: true });
    expect((await p.viewer.dieInstance.get({ id: b.id })).instance.diePlate).toBe(true);
    await p.dieRoom.dieInstance.update({ id: b.id, diePlate: false });
    expect((await row(b.id)).diePlate).toBe(false);
    await p.dieRoom.dieInstance.update({ id: b.id, diePlate: null });
    expect((await row(b.id)).diePlate).toBeNull();
  });
});

describe("a die with no series", () => {
  const base = { weightMinG: 5_900, weightMaxG: 6_200 };
  test("is added, found by its number, sorted, and stays unique by its number", async () => {
    const p = await plant();
    const made = await p.manager.die.create({ sectionCode: "90001", ...base });
    expect((await p.viewer.die.get({ id: made.id })).series).toBe("");
    await expect(p.manager.die.create({ series: "   ", sectionCode: "90001", ...base })).rejects.toMatchObject({ code: "CONFLICT" });
    // The same number in a series is another die, as before.
    await p.manager.die.create({ series: "BETA", sectionCode: "90001", ...base });
    const found = await p.viewer.die.list({ search: "90001", sort: "code" });
    expect(found.items.map((d) => `${d.series}|${d.sectionCode}`)).toEqual(["|90001", "BETA|90001"]);
    expect((await p.viewer.die.list({ search: "BETA 90001" })).items).toHaveLength(1);
    const copy = await p.dieRoom.dieInstance.create({ sectionId: made.id });
    expect(copy.code).toBe("90001-1");
  });

  test("an existing die can lose its series, and an import may leave the column out", async () => {
    const p = await plant();
    const made = await p.manager.die.create({ series: "ALPHA", sectionCode: "90011", ...base });
    await p.manager.die.update({ id: made.id, sectionCode: "90011", ...base });
    expect((await env.db.select().from(die).where(eq(die.id, made.id)))[0]!.series).toBe("");
    const check = await p.manager.die.validateImport([{ sectionCode: "90011", ...base }, { sectionCode: "90012", ...base }]);
    expect(check.duplicates.map((d) => d.sectionCode)).toEqual(["90011"]);
    expect(check.validRows.map((d) => d.sectionCode)).toEqual(["90012"]);
    await p.manager.die.processImport({ newRows: [{ sectionCode: "90012", ...base }], updatedRows: [] });
    expect((await p.viewer.die.list({ search: "90012" })).items[0]).toMatchObject({ series: "", sectionCode: "90012" });
  });
});

describe("an import row with no series whose number is already here under one", () => {
  const base = { weightMinG: 5_900, weightMaxG: 6_200 };
  const count = async (companyId: string) => (await env.db.select({ id: die.id }).from(die).where(eq(die.companyId, companyId))).length;
  const bundleRow = (dieSectionCode: string) => ({ dieSeries: "", dieSectionCode, quantity: 10, weightG: 25_000, lengthMm: 3_658 });

  test("a die sheet says the series is needed, and saves nothing instead of a second die", async () => {
    const p = await plant();
    await p.manager.die.create({ series: "ALPHA", sectionCode: "90021", ...base });
    const before = await count(p.companyId);
    const check = await p.manager.die.validateImport([{ sectionCode: "90021", ...base }, { sectionCode: "90022", ...base }]);
    expect(check.errors.map((e) => [e.sectionCode, e.error])).toEqual([["90021", SERIES_NEEDED_MESSAGE]]);
    expect(check.validRows.map((r) => r.sectionCode)).toEqual(["90022"]);
    await expect(p.manager.die.processImport({ newRows: [{ sectionCode: "90021", ...base }], updatedRows: [] })).rejects.toMatchObject({ code: "BAD_REQUEST", message: SERIES_NEEDED_MESSAGE });
    expect(await count(p.companyId)).toBe(before);
  });

  test("a bundle sheet says the same before and at the save; a number that is new here, or another plant's, is fine", async () => {
    const p = await plant();
    const other = await plant();
    await p.manager.die.create({ series: "ALPHA", sectionCode: "90031", ...base });
    await other.manager.die.create({ series: "ALPHA", sectionCode: "90032", ...base });
    const owner = p.as("owner");
    const check = await owner.bundle.importCheck({ dies: [{ series: "", sectionCode: "90031" }, { series: "ALPHA", sectionCode: "90031" }, { series: "", sectionCode: "90032" }] });
    expect(check).toEqual({ deleted: [], seriesNeeded: [{ series: "", sectionCode: "90031" }] });
    const before = await count(p.companyId);
    await expect(owner.bundle.bulkImport({ rows: [bundleRow("90031")] })).rejects.toMatchObject({ code: "BAD_REQUEST", message: SERIES_NEEDED_MESSAGE });
    expect(await count(p.companyId)).toBe(before);
    expect(await owner.bundle.bulkImport({ rows: [bundleRow("90032")] })).toMatchObject({ bundleCount: 1, newDies: 1 });
  });
});

describe("returned to its party", () => {
  async function queuedRun(p: Plant) {
    const lineId = crypto.randomUUID();
    await env.db.insert(pressLine).values({ id: lineId, companyId: p.companyId, code: "P1", name: "Press 1" });
    const id = crypto.randomUUID();
    await env.db.insert(pressRun).values({ id, companyId: p.companyId, number: `PR-${no}`, period: "2026-27", status: "queued", sectionId: p.sectionId, pressLineId: lineId });
    return { id, lineId };
  }

  test("out with its date, in again, out again: the history keeps every trip", async () => {
    const p = await plant({ owned: true });
    const copy = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    const out = Date.now() - 10 * DAY;
    await p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id, returnedAt: out, note: "Asked for it" });
    expect((await row(copy.id)).status).toBe("returned_to_party");
    let card = await p.viewer.dieInstance.get({ id: copy.id });
    expect(card.partyReturns).toHaveLength(1);
    expect(card.partyReturns[0]).toMatchObject({ customerId: p.partyId, note: "Asked for it", backAt: null });
    expect(card.partyReturns[0]!.returnedAt.getTime()).toBe(out);
    expect(card.partyReturns[0]!.partyName).toBeString();

    await expect(p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(p.dieRoom.dieInstance.party.cameBack({ dieInstanceId: copy.id, backAt: out - DAY })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "It cannot come back before it was returned" });
    await p.dieRoom.dieInstance.party.cameBack({ dieInstanceId: copy.id, backAt: out + 2 * DAY });
    expect((await row(copy.id)).status).toBe("available");
    await expect(p.dieRoom.dieInstance.party.cameBack({ dieInstanceId: copy.id })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id, returnedAt: out + 5 * DAY });
    card = await p.viewer.dieInstance.get({ id: copy.id });
    expect(card.partyReturns.map((r) => r.backAt?.getTime() ?? null)).toEqual([null, out + 2 * DAY]);
    expect((await actions(copy.id)).filter((a) => a.startsWith("die_party."))).toEqual(["die_party.return", "die_party.back", "die_party.return"]);
  });

  test("is never offered for a press run: not issued, not suggested, not in the pickers, not a late entry", async () => {
    const p = await plant({ owned: true });
    const copy = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    await p.dieRoom.dieInstance.addReading({ dieInstanceId: copy.id, kgPer12ftMilli: 6_000 });
    expect((await p.viewer.dieInstance.suggestFirst({ sectionId: p.sectionId }))?.dieInstanceId).toBe(copy.id);
    const run = await queuedRun(p);
    await p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id });
    await expect(p.dieRoom.dieInstance.issues.issue({ dieInstanceId: copy.id, pressLineId: run.lineId, pressRunId: run.id })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: `${copy.code} was returned to its party`,
    });
    expect(await p.viewer.dieInstance.suggestFirst({ sectionId: p.sectionId })).toBeNull();
    expect((await p.viewer.dieInstance.drift({ sectionId: p.sectionId })).items).toEqual([]);
    const { assertLateEntryCopy } = await import("../src/lib/press");
    await expect(assertLateEntryCopy(env.db, p.companyId, { copyId: copy.id, run: null })).rejects.toMatchObject({ message: `${copy.code} was returned to its party` });
    const { sectionCopies, loadSection } = await import("../src/lib/orderLines");
    expect(await sectionCopies(env.db, p.companyId, await loadSection(env.db, p.companyId, p.sectionId))).toEqual([]);
    // Maker, nitriding, work and packing refuse it in plain words too.
    const maker = await p.dieRoom.dieInstance.maker.create({ name: `M${no}` });
    await expect(p.dieRoom.dieInstance.maker.jobs.send({ dieInstanceId: copy.id, dieMakerId: maker.id, purpose: "repair" })).rejects.toMatchObject({ message: `${copy.code} was returned to its party` });
    await expect(p.dieRoom.dieInstance.nitridingOut({ dieInstanceId: copy.id })).rejects.toMatchObject({ message: `${copy.code} was returned to its party; it cannot be sent to nitriding` });
    const kinds = await p.dieRoom.dieInstance.work.kinds();
    await expect(p.dieRoom.dieInstance.work.add({ dieInstanceId: copy.id, reasonCodeId: kinds.find((k) => k.code === "polish")!.id })).rejects.toMatchObject({ message: `${copy.code} was returned to its party; record it in again before logging work` });
    await expect(p.dieRoom.dieInstance.update({ id: copy.id, status: "available" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // The board counts it under its own status and no longer as a copy in the plant.
    const board = await p.viewer.die.boardCounts();
    expect(board.customerOwned).toMatchObject({ sections: 1, sectionsWithoutCopies: 1, live: 0 });
    expect(board.customerOwned.copies.returned_to_party).toBe(1);
    expect(board.copies.returned_to_party).toBe(0);
    expect((await p.viewer.die.list({ copyStatus: "returned_to_party" })).items.map((d) => d.copyCount)).toEqual([0]);
  });

  test("an app made before this status never receives it; a screen that knows it asks", async () => {
    const p = await plant({ owned: true });
    const here = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    const gone = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    await p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: gone.id });
    // What the phones in use send: no status, a search, a section.
    for (const input of [{}, { search: gone.code.slice(0, -2) }, { sectionId: p.sectionId, limit: 50 }]) {
      const old = await p.viewer.dieInstance.list(input);
      expect(old.items.map((c) => c.id)).toEqual([here.id]);
      expect([old.total, old.companyCount, old.customerOwnedCount]).toEqual([1, 0, 1]);
    }
    expect((await p.viewer.die.get({ id: p.sectionId })).copies.map((c) => c.id)).toEqual([here.id]);
    const oldCard = await p.viewer.dieInstance.get({ id: gone.id });
    expect(oldCard.instance.status).toBe("retired");
    expect(JSON.stringify(oldCard)).not.toContain("returned_to_party");

    expect((await p.viewer.dieInstance.list({ includeReturned: true })).items.map((c) => c.status).sort()).toEqual(["available", "returned_to_party"]);
    expect((await p.viewer.dieInstance.list({ status: "returned_to_party" })).items.map((c) => c.id)).toEqual([gone.id]);
    expect((await p.viewer.dieInstance.list({ statuses: ["available", "returned_to_party"] })).total).toBe(2);
    expect((await p.viewer.die.get({ id: p.sectionId, includeReturned: true })).copies.map((c) => c.status)).toEqual(["available", "returned_to_party"]);
    expect((await p.viewer.dieInstance.get({ id: gone.id, includeReturned: true })).instance.status).toBe("returned_to_party");
  });

  test("an imported copy waiting for review and a retired one go back and come in as they went", async () => {
    const p = await plant({ owned: true });
    for (const status of ["pending", "retired", "on_trial"] as const) {
      const copy = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
      await setStatus(copy.id, status);
      await p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id });
      await p.dieRoom.dieInstance.party.cameBack({ dieInstanceId: copy.id });
      expect((await row(copy.id)).status).toBe(status);
    }
  });

  test("refused from a press, nitriding or the maker, for a day ahead, and when the copy moved meanwhile", async () => {
    const p = await plant({ owned: true });
    const copy = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    for (const status of ["in_use", "at_nitriding", "at_maker"] as const) {
      await setStatus(copy.id, status);
      await expect(p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    await setStatus(copy.id, "available");
    await expect(p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id, returnedAt: Date.now() + 3 * DAY })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "The date is in the future" });
    env.beforeNextBatch(() => setStatus(copy.id, "in_use"));
    await expect(p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await env.db.select().from(diePartyReturn).where(eq(diePartyReturn.dieInstanceId, copy.id))).toEqual([]);
    expect((await actions(copy.id)).filter((a) => a.startsWith("die_party."))).toEqual([]);
  });

  test("the plant's own die is never handed over; the party is the owner; with the name still to fill in it is picked", async () => {
    const p = await plant();
    const other = await env.seedCustomer(p.companyId);
    const foreign = await plant();
    const copy = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    await expect(p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id, customerId: other })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: `${copy.code} is the plant's own die; mark it as a customer's die first`,
    });
    await p.manager.dieInstance.update({ id: copy.id, ownerUnknown: true });
    await expect(p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Pick the party the die goes back to" });
    await expect(p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id, customerId: foreign.partyId })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id, customerId: other });
    expect((await p.viewer.dieInstance.get({ id: copy.id })).partyReturns[0]!.customerId).toBe(other);
    // Naming the owner on the card stays a manager's.
    expect(await row(copy.id)).toMatchObject({ ownerCustomerId: null, ownerUnknown: true });

    const q = await plant({ owned: true });
    const stranger = await env.seedCustomer(q.companyId);
    const owned = await q.dieRoom.dieInstance.create({ sectionId: q.sectionId });
    await expect(q.dieRoom.dieInstance.party.giveBack({ dieInstanceId: owned.id, customerId: stranger })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "This die belongs to another party; it goes back to its owner" });
  });

  test("takes no reading, no nitriding and no tier while it is away, also when it leaves in between", async () => {
    const p = await plant({ owned: true });
    const copy = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId, tierRank: 1 });
    const away = { code: "BAD_REQUEST", message: `${copy.code} was returned to its party` };
    const reading = () => p.dieRoom.dieInstance.addReading({ dieInstanceId: copy.id, kgPer12ftMilli: 6_000 });
    const nitriding = () => p.dieRoom.dieInstance.addNitriding({ dieInstanceId: copy.id });
    // It leaves between the read and the write: the write itself refuses.
    for (const write of [reading, nitriding]) {
      env.beforeNextBatch(() => setStatus(copy.id, "returned_to_party"));
      await expect(write()).rejects.toMatchObject(away);
      await setStatus(copy.id, "available");
    }
    await p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id });
    await expect(reading()).rejects.toMatchObject(away);
    await expect(nitriding()).rejects.toMatchObject(away);
    await expect(p.dieRoom.dieInstance.proposeTier({ dieInstanceId: copy.id, rank: 2, reason: "Worn" })).rejects.toMatchObject(away);
    expect((await actions(copy.id)).filter((a) => /reading|nitriding|tier\./.test(a))).toEqual([]);
    await p.dieRoom.dieInstance.party.cameBack({ dieInstanceId: copy.id });
    expect((await reading()).replayed).toBe(false);
  });

  test("packing still asks which die made the pieces; a section that never had a customer's die does not", async () => {
    const p = await plant();
    const packer = p.as("packer");
    const pack = (sectionId: string, dieInstanceId?: string) =>
      packer.bundle.createReceipt({ dieId: sectionId, unit: "mm", rows: [{ lengthMm: 3_658, quantity: 10, weightG: 60_000 }], ...(dieInstanceId ? { dieInstanceId } : {}) });
    const theirs = await p.manager.dieInstance.create({ sectionId: p.sectionId, ownerCustomerId: p.partyId });
    await expect(pack(p.sectionId)).rejects.toMatchObject({ message: "Pick the die copy" });
    await p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: theirs.id });
    await expect(pack(p.sectionId)).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Pick the die copy" });
    // Naming the returned die is allowed (it made the pieces), and then it is its owner's only.
    await expect(pack(p.sectionId, theirs.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    // The other checks do not change: a bundle with no die still passes dispatch and planning as before.
    const { checkDieAllowed } = await import("../src/lib/dieOwner");
    for (const purpose of ["plan", "press", "dispatch"] as const) {
      expect((await checkDieAllowed(env.db, p.companyId, { dieId: p.sectionId, customerId: null, purpose })).ok).toBe(true);
    }
    const own = await plant();
    await own.dieRoom.dieInstance.create({ sectionId: own.sectionId });
    expect((await own.as("packer").bundle.createReceipt({ dieId: own.sectionId, unit: "mm", rows: [{ lengthMm: 3_658, quantity: 10, weightG: 60_000 }] })).bundles).toHaveLength(1);
  });

  test("only the die room and managers; another plant's copy is not found", async () => {
    const p = await plant({ owned: true });
    const x = await plant({ owned: true });
    const copy = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    for (const role of ROLES) {
      const c = p.as(role);
      const call = c.dieInstance.party.giveBack({ dieInstanceId: copy.id });
      if (["owner", "admin", "manager", "die_room"].includes(role)) {
        await call;
        await c.dieInstance.party.cameBack({ dieInstanceId: copy.id });
      } else await expect(call).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(x.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id });
    await expect(x.dieRoom.dieInstance.party.cameBack({ dieInstanceId: copy.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("opening a bolster shows its dies", () => {
  test("every die with that number, however it was typed; none of another bolster, type or plant", async () => {
    const p = await plant();
    const x = await plant();
    const b3 = await p.dieRoom.toolRoom.tooling.create({ type: "bolster", code: "B-3", status: "in_store" });
    const b4 = await p.dieRoom.toolRoom.tooling.create({ type: "bolster", code: "B-4", status: "in_store" });
    const liner = await p.dieRoom.toolRoom.tooling.create({ type: "liner", code: "L-1", status: "in_store" });
    const second = await env.seedDie(p.companyId, { series: "", sectionCode: `G${no}` });
    const one = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId, bolster: "B-3" });
    const two = await p.dieRoom.dieInstance.create({ sectionId: second, bolster: " b-3 " });
    await p.dieRoom.dieInstance.create({ sectionId: second, bolster: "B-4" });
    await p.dieRoom.dieInstance.create({ sectionId: second, bolster: "B-30" });
    await p.dieRoom.dieInstance.create({ sectionId: second, subBolster: "B-3" });
    await x.dieRoom.dieInstance.create({ sectionId: x.sectionId, bolster: "B-3" });

    const open = await p.viewer.toolRoom.tooling.dies({ id: b3.id });
    expect(open.piece).toMatchObject({ code: "B-3", type: "bolster" });
    expect(open.total).toBe(2);
    expect(open.items.map((d) => d.id).sort()).toEqual([one.id, two.id].sort());
    expect(open.items.find((d) => d.id === two.id)).toMatchObject({ code: `G${no}-1`, series: "", status: "available" });
    const list = await p.viewer.toolRoom.tooling.list({ type: "bolster" });
    expect(list.map((t) => [t.code, t.dieCount])).toEqual([["B-3", 2], ["B-4", 1]]);
    // The die shows its bolster, and the card can open it.
    expect((await p.viewer.dieInstance.get({ id: two.id })).bolsterItem).toMatchObject({ id: b3.id, code: "B-3" });
    expect((await p.viewer.dieInstance.get({ id: one.id })).bolsterItem?.id).not.toBe(b4.id);
    await expect(p.viewer.toolRoom.tooling.dies({ id: liner.id })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(x.viewer.toolRoom.tooling.dies({ id: b3.id })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("a number that is not in the bolster list is kept as typed; a replacement bolster keeps the dies", async () => {
    const p = await plant();
    const copy = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId, bolster: "7" });
    expect((await p.viewer.dieInstance.get({ id: copy.id })).bolsterItem).toBeNull();
    const old = await p.dieRoom.toolRoom.tooling.create({ type: "bolster", code: "7", status: "in_store" });
    await p.dieRoom.toolRoom.tooling.update({ id: old.id, status: "retired" });
    const fresh = await p.dieRoom.toolRoom.tooling.create({ type: "bolster", code: "7", status: "in_store" });
    expect((await p.viewer.dieInstance.get({ id: copy.id })).bolsterItem?.id).toBe(fresh.id);
    expect((await p.viewer.toolRoom.tooling.dies({ id: fresh.id })).total).toBe(1);
  });

  test("a bolster with many dies pages", async () => {
    const p = await plant();
    const b = await p.dieRoom.toolRoom.tooling.create({ type: "bolster", code: "3", status: "in_store" });
    for (let i = 0; i < 3; i += 1) await p.dieRoom.dieInstance.create({ sectionId: p.sectionId, bolster: "3" });
    const first = await p.viewer.toolRoom.tooling.dies({ id: b.id, limit: 2 });
    expect([first.items.length, first.total, first.nextOffset]).toEqual([2, 3, 2]);
    const rest = await p.viewer.toolRoom.tooling.dies({ id: b.id, limit: 2, offset: 2 });
    expect([rest.items.length, rest.nextOffset]).toEqual([1, null]);
  });
});

test("the open trip is one per copy, held by the database", async () => {
  const p = await plant({ owned: true });
  const copy = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
  await p.dieRoom.dieInstance.party.giveBack({ dieInstanceId: copy.id });
  const [open] = await env.db.select().from(diePartyReturn).where(and(eq(diePartyReturn.dieInstanceId, copy.id)));
  await expect(env.db.insert(diePartyReturn).values({ ...open!, id: crypto.randomUUID() }).run()).rejects.toThrow();
});
