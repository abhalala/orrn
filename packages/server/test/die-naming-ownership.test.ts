/**
 * How a new die gets its number (`settings.dieRoom.naming`), what happens when a die number equals a section
 * number, and customers' dies: one rule for the tag and for every count, the plant's own dies on their own.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";

import { auditLog, company, customer, die, dieInstance, pressRun, toolingItem } from "@orrn/db/schema";
import { DIE_FIRST_NO, dieCopyCode, dieOwnership } from "@orrn/domain";
import { and, eq, sql } from "drizzle-orm";

import { createTestEnv, type CompanyRole, type TestEnv } from "./harness";
import { portalHelpers } from "./portal-w3-fixture";

setDefaultTimeout(60_000);

let env: TestEnv;
const portal = portalHelpers(() => env);
beforeAll(async () => {
  env = await createTestEnv();
}, 60_000);
afterAll(async () => {
  await env.dispose();
});

const base = { weightMinG: 5_900, weightMaxG: 6_200 };

async function plant(settings: Record<string, unknown> = {}) {
  const { companyId } = await env.seedCompany({ settings: { dieRoom: { newCopyOnTrial: false, ...settings } } });
  const as = (role: CompanyRole) => env.caller({ role, companyId });
  const section = (sectionCode: string, over: Record<string, unknown> = {}) => env.seedDie(companyId, { series: "ALPHA", sectionCode, ...base, ...over });
  return { companyId, as, section, owner: as("owner"), dieRoom: as("die_room"), manager: as("manager"), viewer: as("viewer") };
}
const row = async (id: string) => (await env.db.select().from(dieInstance).where(eq(dieInstance.id, id)))[0]!;
/** A die as the FCMS import wrote them: any code, no check. */
async function rawCopy(companyId: string, sectionId: string, code: string, over: Partial<typeof dieInstance.$inferInsert> = {}) {
  const id = crypto.randomUUID();
  await env.db.insert(dieInstance).values({ id, companyId, sectionId, seqNo: 1, code, status: "available", ...over });
  return id;
}

describe("naming a new die", () => {
  test("oblique is the default: the next number, and no other die changes its number, tier or tier date", async () => {
    const p = await plant();
    const s = await p.section("80001");
    expect(await p.viewer.dieInstance.nextCode({ sectionId: s })).toEqual({ naming: "oblique", code: dieCopyCode("80001", DIE_FIRST_NO) });
    const first = await p.manager.dieInstance.create({ sectionId: s });
    const since = new Date("2026-01-05T00:00:00Z");
    await env.db.update(dieInstance).set({ tierRank: 1, tierSince: since }).where(eq(dieInstance.id, first.id));
    const before = await row(first.id);
    expect(await p.viewer.dieInstance.nextCode({ sectionId: s })).toMatchObject({ code: "80001-2" });
    const second = await p.manager.dieInstance.create({ sectionId: s });
    expect([first.code, second.code]).toEqual(["80001-1", "80001-2"]);
    expect(await row(first.id)).toEqual(before);
    // A retired die's number is not handed out again.
    await p.dieRoom.dieInstance.update({ id: second.id, status: "retired" });
    expect((await p.manager.dieInstance.create({ sectionId: s })).code).toBe("80001-3");
    // orrn gives the number: a typed one is refused while nothing is wrong with the next one.
    await expect(p.manager.dieInstance.create({ sectionId: s, code: "MINE" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "orrn numbers the dies of this plant; the next one is 80001-4" });
  });

  test("a plant that types its numbers: required, tidied, unique; the dies it had before keep theirs", async () => {
    const p = await plant();
    const s = await p.section("80011");
    const old = await p.manager.dieInstance.create({ sectionId: s });
    const before = await row(old.id);
    await p.owner.company.updateSettings({ dieRoom: { naming: "typed" } });
    const [c] = await env.db.select().from(company).where(eq(company.id, p.companyId));
    // The other die room setting is left as it was.
    expect(c!.settings!.dieRoom).toEqual({ newCopyOnTrial: false, naming: "typed" });
    expect(await row(old.id)).toEqual(before);

    expect(await p.viewer.dieInstance.nextCode({ sectionId: s })).toEqual({ naming: "typed", code: null });
    await expect(p.dieRoom.dieInstance.create({ sectionId: s })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Type a number for this die" });
    await expect(p.dieRoom.dieInstance.create({ sectionId: s, code: "a*b" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "A die number has letters, numbers, dots and hyphens, no spaces, up to 40" });
    const typed = await p.dieRoom.dieInstance.create({ sectionId: s, code: "  K7/2 " });
    expect(typed.code).toBe("K7-2");
    expect((await row(typed.id)).seqNo).toBe(2);
    await expect(p.dieRoom.dieInstance.create({ sectionId: s, code: "k7-2" })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "k7-2 is already the number of another die; type another number for this die",
    });
    // Back to oblique: the next number follows the count, the typed one stays.
    await p.owner.company.updateSettings({ dieRoom: { naming: "oblique" } });
    expect((await p.dieRoom.dieInstance.create({ sectionId: s })).code).toBe("80011-3");
    expect((await row(typed.id)).code).toBe("K7-2");
  });

  test("only the owner and the admin change the setting, and another plant keeps its own", async () => {
    const p = await plant();
    const x = await plant();
    await expect(p.dieRoom.company.updateSettings({ dieRoom: { naming: "typed" } })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await p.owner.company.updateSettings({ dieRoom: { naming: "typed" } });
    expect((await x.manager.dieInstance.create({ sectionId: await x.section("80021") })).code).toBe("80021-1");
  });
});

describe("a die number that equals a section number", () => {
  test("orrn's own numbering passes over a taken number, in the form, the write and the next die", async () => {
    const p = await plant();
    const s = await p.section("81001");
    await p.section("81001-1");
    // Another die has the second one (two series may share a section number), in any case.
    await rawCopy(p.companyId, await p.section("81001", { series: "BETA" }), "81001-2");
    expect(await p.viewer.dieInstance.nextCode({ sectionId: s })).toEqual({ naming: "oblique", code: "81001-3" });
    const made = await p.dieRoom.dieInstance.create({ sectionId: s });
    expect([made.code, (await row(made.id)).seqNo]).toEqual(["81001-3", 3]);
    expect((await p.dieRoom.dieInstance.create({ sectionId: s })).code).toBe("81001-4");
    // A sheet or a form may name the number it expects; any other one is orrn's to give.
    expect((await p.dieRoom.dieInstance.create({ sectionId: s, code: " 81001/5 " })).code).toBe("81001-5");
    await expect(p.dieRoom.dieInstance.create({ sectionId: s, code: "81001-9" })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "orrn numbers the dies of this plant; the next one is 81001-6" });
  });

  test("the number is checked again in the write: a section added meanwhile is passed over, a deleted one does not count", async () => {
    const p = await plant();
    const s = await p.section("81011");
    env.beforeNextBatch(() => p.section("81011-1"));
    expect((await p.dieRoom.dieInstance.create({ sectionId: s })).code).toBe("81011-2");
    const t = await p.section("81012");
    await p.section("81012-1", { deletedAt: new Date() });
    expect((await p.dieRoom.dieInstance.create({ sectionId: t })).code).toBe("81012-1");
    // A typed number that was taken meanwhile is refused, never changed.
    await p.owner.company.updateSettings({ dieRoom: { naming: "typed" } });
    env.beforeNextBatch(() => p.section("K-1"));
    await expect(p.dieRoom.dieInstance.create({ sectionId: s, code: "K-1" })).rejects.toMatchObject({ code: "CONFLICT", message: "K-1 is already a section number; type another number for this die" });
  });

  test("a number a sheet names is never saved as another one when someone takes it in between", async () => {
    const p = await plant();
    const s = await p.section("81021");
    await p.manager.dieInstance.create({ sectionId: s });
    env.beforeNextBatch(() => p.manager.dieInstance.create({ sectionId: s }));
    await expect(p.manager.dieInstance.create({ sectionId: s, code: "81021-2" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "orrn numbers the dies of this plant; the next one is 81021-3",
    });
    const codes = await env.db.select({ code: dieInstance.code }).from(dieInstance).where(eq(dieInstance.sectionId, s));
    expect(codes.map((c) => c.code).sort()).toEqual(["81021-1", "81021-2"]);
    expect((await p.manager.dieInstance.create({ sectionId: s, code: "81021-3" })).code).toBe("81021-3");
  });

  test("a scan, a search and a file name show both; none picks one", async () => {
    const p = await plant();
    const x = await plant();
    const s = await p.section("81021");
    const other = await p.section("81021-1", { series: "" });
    const copy = await rawCopy(p.companyId, s, "81021-1");
    for (const code of ["81021-1", " 81021/1 "]) {
      const found = await p.viewer.resolve.dieCode({ code });
      expect(found).toEqual([
        { kind: "die", id: copy, code: "81021-1", sectionId: s, sectionLabel: "ALPHA 81021", status: "available" },
        { kind: "section", id: other, code: "81021-1", label: "81021-1", name: null },
      ]);
    }
    expect(await p.viewer.resolve.dieCode({ code: "81021" })).toHaveLength(1);
    expect(await p.viewer.resolve.dieCode({ code: "81021-9" })).toEqual([]);
    expect(await x.viewer.resolve.dieCode({ code: "81021-1" })).toEqual([]);
    // The die list: the section of that number, and the section whose die has it.
    expect((await p.viewer.die.list({ search: "81021-1" })).items.map((d) => d.id).sort()).toEqual([s, other].sort());
    // A drawing is never put on one of them by guess.
    const [file] = await p.dieRoom.dieInstance.files.matchNames({ names: ["81021-1.pdf"] });
    expect(file).toMatchObject({ status: "ambiguous", sectionId: null, dieInstanceId: null, pressDrawing: false });
  });

  test("the FCMS die import passes over taken numbers too, inside the sheet as well", async () => {
    const p = await plant();
    await p.section("81031");
    await p.section("81031-1");
    await p.section("81032");
    await p.section("81032", { series: "BETA" });
    const rows = [["ALPHA", "81031"], ["ALPHA", "81032"], ["BETA", "81032"]].map(([dieSeries, dieSectionCode]) => ({ dieSeries: dieSeries!, dieSectionCode: dieSectionCode!, reviewReason: "brochure" as const }));
    const ok = await p.owner.legacy.importDieCopies({ clientRequestId: `skip-import-${p.companyId}`, rows });
    const made = await Promise.all(ok.ids.map(row));
    expect(made.map((r) => [r.code, r.seqNo])).toEqual([["81031-2", 2], ["81032-1", 1], ["81032-2", 2]]);
  });
});

describe("a customer's die", () => {
  /** Every combination of owner and mark on the section and the copy. */
  test("the SQL of the counts and the rule behind the tag agree in every case", async () => {
    const p = await plant();
    const { customerOwnedSql, sectionCustomerOwnedSql } = await import("../src/lib/dieOwner");
    const a = await env.seedCustomer(p.companyId);
    const b = await env.seedCustomer(p.companyId);
    let n = 0;
    for (const sectionOwnerId of [null, a]) {
      for (const sectionOwnerUnknown of [false, true]) {
        const s = await p.section(`82${n}00`, { ownerCustomerId: sectionOwnerId, ownerUnknown: sectionOwnerUnknown });
        for (const copyOwnerId of [null, b]) {
          for (const copyOwnerUnknown of [false, true]) {
            n += 1;
            const id = await rawCopy(p.companyId, s, `82X-${n}`, { seqNo: n, ownerCustomerId: copyOwnerId, ownerUnknown: copyOwnerUnknown });
            const [got] = await env.db
              .select({ copy: sql<number>`${customerOwnedSql("die_instance", "die")}`, section: sql<number>`${sectionCustomerOwnedSql("die")}` })
              .from(dieInstance)
              .innerJoin(die, eq(die.id, dieInstance.sectionId))
              .where(eq(dieInstance.id, id));
            const rule = dieOwnership({ copyOwnerId, copyOwnerUnknown, sectionOwnerId, sectionOwnerUnknown });
            expect([n, got!.copy === 1]).toEqual([n, rule.customerOwned]);
            expect(got!.section === 1).toBe(dieOwnership({ sectionOwnerId, sectionOwnerUnknown }).customerOwned);
            const card = await p.viewer.dieInstance.get({ id });
            expect(card).toMatchObject({ customerOwned: rule.customerOwned, ownerUnknown: rule.ownerUnknown });
            expect(card.ownerName === null).toBe(rule.ownerId === null);
          }
        }
      }
    }
  });

  test("every count of the plant's dies leaves them out and says how many there are", async () => {
    const p = await plant();
    const party = await env.seedCustomer(p.companyId);
    const own = await p.section("83001");
    const theirs = await p.section("83002", { ownerCustomerId: party });
    const unnamed = await p.section("83003");
    const c1 = await p.dieRoom.dieInstance.create({ sectionId: own, bolster: "B-1" });
    const c2 = await p.dieRoom.dieInstance.create({ sectionId: own, bolster: "B-1" });
    // One die of the plant's own section belongs to the party; the whole second section does.
    await p.manager.dieInstance.update({ id: c2.id, ownerCustomerId: party });
    const c3 = await p.dieRoom.dieInstance.create({ sectionId: theirs, bolster: "B-1" });
    const c4 = await p.dieRoom.dieInstance.create({ sectionId: unnamed, bolster: "B-1" });
    await p.manager.dieInstance.update({ id: c4.id, ownerUnknown: true });
    const owned = [c2.id, c3.id, c4.id];

    const board = await p.viewer.die.boardCounts();
    expect(board).toMatchObject({ sections: 2, customerOwned: { sections: 1, live: 3 } });
    expect([board.copies.available, board.customerOwned.copies.available]).toEqual([1, 3]);

    const dies = await p.viewer.die.list({ search: "8300", sort: "code" });
    expect([dies.total, dies.companyCount, dies.customerOwnedCount]).toEqual([3, 2, 1]);
    expect(dies.items.map((d) => [d.sectionCode, d.companyCopyCount, d.customerCopyCount, d.customerOwned])).toEqual([
      ["83001", 1, 1, false],
      ["83002", 0, 1, true],
      ["83003", 0, 1, false],
    ]);

    const copies = await p.viewer.dieInstance.list({});
    expect([copies.total, copies.companyCount, copies.customerOwnedCount]).toEqual([4, 1, 3]);
    expect(copies.items.filter((i) => i.customerOwned).map((i) => i.id).sort()).toEqual([...owned].sort());
    expect((await p.viewer.dieInstance.list({ owner: "plant" })).items.map((i) => i.id)).toEqual([c1.id]);
    expect((await p.viewer.dieInstance.list({ owner: "customer" })).items).toHaveLength(3);
    const tag = Object.fromEntries(copies.items.map((i) => [i.id, [i.ownerUnknown, i.ownerName === null]]));
    expect(tag[c3.id]).toEqual([false, false]);
    expect(tag[c4.id]).toEqual([true, true]);

    const bolster = await p.dieRoom.toolRoom.tooling.create({ type: "bolster", code: "B-1", status: "in_store" });
    expect((await p.viewer.toolRoom.tooling.list({ type: "bolster" }))[0]).toMatchObject({ dieCount: 1, customerDieCount: 3 });
    expect(await p.viewer.toolRoom.tooling.dies({ id: bolster.id })).toMatchObject({ total: 4, companyCount: 1, customerOwnedCount: 3 });
    expect(await env.db.select().from(toolingItem).where(eq(toolingItem.companyId, p.companyId))).toHaveLength(1);

    // Die life: three dies past their life, one of them the plant's.
    await env.db.update(dieInstance).set({ lifeG: 1_000 }).where(eq(dieInstance.companyId, p.companyId));
    for (const [i, id] of [c1.id, c2.id, c3.id].entries()) {
      await env.db.insert(pressRun).values({ id: crypto.randomUUID(), companyId: p.companyId, number: `PR-${i}`, period: "2026-27", status: "logged", sectionId: i === 2 ? theirs : own, dieInstanceId: id, goodG: 2_000, productionDay: "2026-11-02" } as never);
    }
    const life = await p.viewer.analytics.dieLife({});
    expect(life.counts).toMatchObject({ copies: 1, customerOwned: 3, withLife: 1, reached: 1 });
    expect(life.total).toBe(4);
    expect(life.items.filter((r) => r.customerOwned)).toHaveLength(3);
  });

  test("die.owners: the lookup behind the tag on press, plan and order screens names only customers' dies, and only this plant's", async () => {
    const p = await plant();
    const party = await env.seedCustomer(p.companyId);
    await env.db.update(customer).set({ name: "Test Party" }).where(eq(customer.id, party));
    const own = await p.section("84001");
    const theirs = await p.section("84002", { ownerCustomerId: party });
    const c1 = await p.dieRoom.dieInstance.create({ sectionId: own });
    const c2 = await p.dieRoom.dieInstance.create({ sectionId: own });
    await p.manager.dieInstance.update({ id: c2.id, ownerUnknown: true });
    const c3 = await p.dieRoom.dieInstance.create({ sectionId: theirs });
    const ask = { sectionIds: [own, theirs, "nope"], copyIds: [c1.id, c2.id, c3.id] };
    const got = await p.viewer.die.owners(ask);
    expect(got.sections).toEqual([{ id: theirs, customerOwned: true, ownerUnknown: false, ownerName: "Test Party" }]);
    expect([...got.copies].sort((a, b) => Number(a.ownerUnknown) - Number(b.ownerUnknown))).toEqual([
      { id: c3.id, customerOwned: true, ownerUnknown: false, ownerName: "Test Party" },
      { id: c2.id, customerOwned: true, ownerUnknown: true, ownerName: null },
    ]);
    const other = await plant();
    expect(await other.viewer.die.owners(ask)).toEqual({ sections: [], copies: [] });
    expect(await p.viewer.die.owners({})).toEqual({ sections: [], copies: [] });
  });

  test("naming the owner takes the mark off, the mark takes the name off, and both at once are refused; each is in the log", async () => {
    const p = await plant();
    const party = await env.seedCustomer(p.companyId);
    const s = await p.section("84001");
    const made = await p.manager.dieInstance.create({ sectionId: s, ownerUnknown: true });
    expect(await row(made.id)).toMatchObject({ ownerCustomerId: null, ownerUnknown: true });
    await expect(p.manager.dieInstance.update({ id: made.id, ownerCustomerId: party, ownerUnknown: true })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Pick the owner, or mark the name to fill in later, not both" });
    await p.manager.dieInstance.update({ id: made.id, ownerCustomerId: party });
    expect(await row(made.id)).toMatchObject({ ownerCustomerId: party, ownerUnknown: false });
    await p.manager.dieInstance.update({ id: made.id, ownerUnknown: true });
    expect(await row(made.id)).toMatchObject({ ownerCustomerId: null, ownerUnknown: true });
    // An edit of something else leaves the owner alone and logs no owner change.
    await p.dieRoom.dieInstance.update({ id: made.id, rackNo: "R-2" });
    expect(await row(made.id)).toMatchObject({ ownerUnknown: true });
    const log = await env.db.select().from(auditLog).where(and(eq(auditLog.subjectId, made.id), eq(auditLog.action, "die_owner.set")));
    expect(log).toHaveLength(3);
    // Whose die it is stays a manager's call.
    await expect(p.dieRoom.dieInstance.update({ id: made.id, ownerUnknown: false })).rejects.toMatchObject({ code: "FORBIDDEN" });

    await p.manager.die.update({ id: s, series: "ALPHA", sectionCode: "84001", ...base, ownerUnknown: true });
    expect(await p.viewer.die.get({ id: s })).toMatchObject({ customerOwned: true, ownerUnknown: true, ownerName: null });
    await p.manager.die.update({ id: s, series: "ALPHA", sectionCode: "84001", ...base, ownerCustomerId: party });
    expect(await p.viewer.die.get({ id: s })).toMatchObject({ customerOwned: true, ownerUnknown: false });
  });

  test("taking the owner's name off opens the die to nobody: press, pack and dispatch wait for a name or an approval", async () => {
    const p = await plant();
    const a = await env.seedCustomer(p.companyId);
    const b = await env.seedCustomer(p.companyId);
    const s = await p.section("84101");
    const copy = await p.manager.dieInstance.create({ sectionId: s, ownerCustomerId: a });
    const check = (customerId: string | null, purpose: "plan" | "press" | "pack" | "dispatch" = "press") => p.viewer.dieInstance.ownerCheck({ dieInstanceId: copy.id, customerId, purpose });
    expect(await check(b)).toMatchObject({ ok: false, block: "owned" });
    await p.manager.dieInstance.update({ id: copy.id, ownerUnknown: true });
    for (const purpose of ["plan", "press", "pack", "dispatch"] as const) {
      for (const customerId of [a, b, null]) expect(await check(customerId, purpose)).toMatchObject({ ok: false, block: "owned", ownerCustomerId: null, ownerName: null });
    }
    const { assertDieAllowed } = await import("../src/lib/dieOwner");
    const { ownedDieBlocks } = await import("../src/lib/scan");
    const message = "This die belongs to a customer whose name is not filled in";
    await expect(assertDieAllowed(env.db, p.companyId, { dieInstanceId: copy.id, customerId: b, purpose: "pack" })).rejects.toMatchObject({ code: "FORBIDDEN", message });
    const load = [{ id: "bundle", dieId: s, dieInstanceId: copy.id }];
    expect([...(await ownedDieBlocks(env.db, p.companyId, b, load))]).toEqual([["bundle", null]]);

    // An approval opens it for that customer only.
    const asked = await p.manager.dieInstance.requestOwnerOverride({ dieInstanceId: copy.id, customerId: b, purpose: "press", note: "Owner agreed" });
    expect(await check(b)).toMatchObject({ ok: false });
    await p.owner.approval.decide({ id: asked.approvalId, decision: "approved" });
    expect(await check(b)).toMatchObject({ ok: true, viaGrant: true });
    expect((await ownedDieBlocks(env.db, p.companyId, b, load)).size).toBe(0);
    expect(await check(a)).toMatchObject({ ok: false });
    // So does the name.
    await p.manager.dieInstance.update({ id: copy.id, ownerCustomerId: a });
    expect(await check(a)).toMatchObject({ ok: true, viaGrant: false });
  });

  test("a section whose owner is still to name asks for a copy, and blocks all of them", async () => {
    const p = await plant();
    const b = await env.seedCustomer(p.companyId);
    const s = await p.section("84111", { ownerUnknown: true });
    const ask = (over: object) => p.viewer.dieInstance.ownerCheck({ dieId: s, customerId: b, purpose: "pack", ...over });
    expect(await ask({})).toMatchObject({ ok: false, block: "no_copies" });
    const copy = await p.manager.dieInstance.create({ sectionId: s });
    expect(await ask({})).toMatchObject({ ok: false, block: "pick_copy" });
    expect(await ask({ dieInstanceId: copy.id })).toMatchObject({ ok: false, block: "owned" });
    // One copy of the plant's own section is a customer's: the copy has to be named.
    const own = await p.section("84112");
    await p.manager.dieInstance.create({ sectionId: own, ownerUnknown: true });
    expect(await ask({ dieId: own })).toMatchObject({ ok: false, block: "pick_copy" });
  });

  test("a party never sees another party's die, or one whose owner is still to name, and is told no name", async () => {
    const p = await portal.portalPlant();
    const party = await portal.partyLogin(p);
    const office = p.as("office");
    const name = `Other party ${crypto.randomUUID()}`;
    const { customer } = await import("@orrn/db/schema");
    await env.db.update(customer).set({ name }).where(eq(customer.id, p.otherCustomer));
    const plantOwn = await env.seedDie(p.companyId, { series: "ALPHA", sectionCode: "85001" });
    const unnamed = await env.seedDie(p.companyId, { series: "ALPHA", sectionCode: "85002", ownerUnknown: true });
    const mixed = await env.seedDie(p.companyId, { series: "ALPHA", sectionCode: "85003" });
    for (const dieId of [plantOwn, unnamed, mixed]) await office.portal.sections.grant({ customerId: p.customerId, dieId });
    await rawCopy(p.companyId, plantOwn, "85001-1");
    await rawCopy(p.companyId, unnamed, "85002-1");
    const open = await rawCopy(p.companyId, mixed, "85003-1");
    await rawCopy(p.companyId, mixed, "85003-2", { seqNo: 2, ownerUnknown: true });
    await rawCopy(p.companyId, mixed, "85003-3", { seqNo: 3, ownerCustomerId: p.otherCustomer });
    const seen = await party.api.portal.sections.visible();
    expect(seen.map((s) => s.id).sort()).toEqual([plantOwn, mixed].sort());
    expect(seen.find((s) => s.id === mixed)!.copies.map((c) => c.id)).toEqual([open]);
    expect(JSON.stringify([seen, await party.api.portal.me()])).not.toContain(name);
    await expect(party.api.portal.orders.create({ lines: [{ sectionId: unnamed, cutLengthMm: 3658, pcs: 10 }] })).rejects.toMatchObject({ code: "NOT_FOUND", message: "Not found" });
  });
});
