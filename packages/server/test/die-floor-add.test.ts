/**
 * Adding a die from the press (migration 0077, `settings.dieRoom.floorOnboarding`): a die that is not in
 * orrn gets its record as the run takes it, in one batch. The unchecked imported entry of a section is
 * taken over first while nothing was recorded on it, then the section's next number; nobody else's number or rank moves.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  auditLog,
  bundle,
  company,
  dieBand,
  dieFloorAdd,
  dieInstance,
  dieIssue,
  dieWeightReading,
  location,
  pressLine,
  pressPlan,
  pressPlanDie,
  pressPlanLine,
  pressRun,
  salesOrder,
  salesOrderLine,
} from "@orrn/db/schema";
import { and, asc, eq } from "drizzle-orm";

import { createTestEnv, type CompanyRole, type TestEnv } from "./harness";

let env: TestEnv;

beforeAll(async () => {
  env = await createTestEnv();
}, 60_000);

afterAll(async () => {
  await env.dispose();
});

let no = 0;
const key = () => crypto.randomUUID();

async function plant(dieRoom: Record<string, unknown> = { floorOnboarding: true }, section: Parameters<TestEnv["seedDie"]>[1] = {}) {
  const { companyId, users } = await env.seedCompany({ settings: { dieRoom } });
  no += 1;
  const sectionCode = `70${String(no).padStart(3, "0")}`;
  const sectionId = await env.seedDie(companyId, { series: "Test", sectionCode, weightMinG: 2_200, weightMaxG: 2_500, wallTenthMm: 12, wallHundredthMm: 120, ...section });
  const lineId = key();
  await env.db.insert(pressLine).values({ id: lineId, companyId, code: "P1", name: "Press 1" });
  const as = (role: CompanyRole) => env.caller({ role, companyId });
  return { companyId, users, sectionId, sectionCode, lineId, as, press: as("press"), dieRoom: as("die_room"), owner: as("owner") };
}
type Plant = Awaited<ReturnType<typeof plant>>;

async function queuedRun(p: Plant, over: Partial<typeof pressRun.$inferInsert> = {}) {
  const id = key();
  no += 1;
  await env.db.insert(pressRun).values({ id, companyId: p.companyId, number: `PR-${no}`, period: "2026-27", status: "queued", sectionId: p.sectionId, pressLineId: p.lineId, ...over });
  return id;
}

/** The entry an import leaves on a section: number 1, status `pending`, nobody has looked at it. */
async function placeholder(p: Plant, seqNo = 1) {
  const id = key();
  await env.db.insert(dieInstance).values({ id, companyId: p.companyId, sectionId: p.sectionId, seqNo, code: `${p.sectionCode}-${seqNo}`, status: "pending", notes: "Imported" });
  return id;
}

const dies = (p: Plant) => env.db.select().from(dieInstance).where(eq(dieInstance.companyId, p.companyId)).orderBy(asc(dieInstance.seqNo));
const runRow = async (id: string) => (await env.db.select().from(pressRun).where(eq(pressRun.id, id)))[0]!;
const floorRows = (p: Plant) => env.db.select().from(dieFloorAdd).where(eq(dieFloorAdd.companyId, p.companyId));
const audits = (p: Plant, action: string) => env.db.select().from(auditLog).where(and(eq(auditLog.companyId, p.companyId), eq(auditLog.action, action)));

describe("the setting", () => {
  test("is off by default: nothing can be added or taken from the press, and the sheet says so", async () => {
    const p = await plant({});
    const runId = await queuedRun(p);
    expect((await p.owner.company.getSettings()).dieRoom.floorOnboarding).toBe(false);
    expect((await p.press.dieInstance.floor.sheet({ pressRunId: runId })).enabled).toBe(false);
    for (const who of [p.press, p.dieRoom, p.owner]) {
      await expect(who.dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Adding dies from the press is switched off for this plant" });
    }
    const c = await p.owner.dieInstance.create({ sectionId: p.sectionId, status: "available" });
    await expect(p.press.dieInstance.floor.use({ pressRunId: runId, dieInstanceId: c.id })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await dies(p)).toHaveLength(1);
    expect(await runRow(runId)).toMatchObject({ status: "queued", dieInstanceId: null });
  });

  test("an owner or admin switches it on; the trial setting beside it stays as it was", async () => {
    const p = await plant({ newCopyOnTrial: false });
    await p.as("admin").company.updateSettings({ dieRoom: { floorOnboarding: true } });
    expect((await p.owner.company.getSettings()).dieRoom).toMatchObject({ newCopyOnTrial: false, floorOnboarding: true });
    await p.as("admin").company.updateSettings({ dieRoom: { newCopyOnTrial: true } });
    expect((await p.owner.company.getSettings()).dieRoom).toMatchObject({ newCopyOnTrial: true, floorOnboarding: true });
    await expect(p.as("supervisor").company.updateSettings({ dieRoom: { floorOnboarding: false } })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("who may add a die", () => {
  test("press, supervisor and the die room (and the owner); nobody else", async () => {
    const p = await plant();
    const runId = await queuedRun(p);
    for (const role of ["packer", "operator", "office", "viewer", "storekeeper", "foundry", "accountant", "manager"] as const) {
      await expect(p.as(role).dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() })).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(await dies(p)).toEqual([]);
    for (const role of ["press", "supervisor", "die_room", "owner"] as const) {
      const line = key();
      await env.db.insert(pressLine).values({ id: line, companyId: p.companyId, code: `L-${role}`, name: role });
      await p.as(role).dieInstance.floor.add({ pressRunId: await queuedRun(p, { pressLineId: line }), clientRequestId: key() });
    }
    expect((await dies(p)).map((d) => d.seqNo)).toEqual([1, 2, 3, 4]);
  });

  test("another plant's run is not found", async () => {
    const p = await plant();
    const other = await plant();
    const runId = await queuedRun(other);
    await expect(p.press.dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(p.press.dieInstance.floor.sheet({ pressRunId: runId })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("one confirm", () => {
  test("a section with no die gets its first one, issued to the run in the same batch", async () => {
    const p = await plant();
    const runId = await queuedRun(p);
    const out = await p.press.dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() });
    expect(out).toMatchObject({ code: `${p.sectionCode}-1`, tookPlaceholder: false, already: false, replayed: false });
    const [d] = await dies(p);
    expect(d).toMatchObject({ id: out.dieInstanceId, seqNo: 1, status: "in_use", tierRank: null, createdBy: p.users.press.id });
    expect(await runRow(runId)).toMatchObject({ status: "die_issued", dieInstanceId: out.dieInstanceId });
    const [issue] = await env.db.select().from(dieIssue).where(eq(dieIssue.dieInstanceId, out.dieInstanceId));
    expect(issue).toMatchObject({ status: "issued", pressRunId: runId, issuedBy: p.users.press.id, trial: 0 });
    expect(await floorRows(p)).toEqual([expect.objectContaining({ dieInstanceId: d!.id, pressRunId: runId, markedNo: null, tookPlaceholder: false, checkedAt: null })]);
    const [a] = await audits(p, "die_floor.add");
    expect(a).toMatchObject({ subjectType: "die_instance", subjectId: d!.id });
    expect(await audits(p, "die_issue.issue")).toHaveLength(1);
  });

  test("the unchecked imported entry is taken over: same number, no second die beside it", async () => {
    const p = await plant();
    const old = await placeholder(p);
    const runId = await queuedRun(p);
    const sheet = await p.press.dieInstance.floor.sheet({ pressRunId: runId });
    expect(sheet.next).toMatchObject({ code: `${p.sectionCode}-1`, takesPlaceholder: true });
    const out = await p.press.dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() });
    expect(out).toMatchObject({ dieInstanceId: old, code: `${p.sectionCode}-1`, tookPlaceholder: true });
    expect(await dies(p)).toEqual([expect.objectContaining({ id: old, status: "in_use", seqNo: 1, notes: "Imported" })]);
    expect((await floorRows(p))[0]).toMatchObject({ dieInstanceId: old, tookPlaceholder: true });
  });

  test("the next die takes the next number; the first keeps its number, rank and rank date", async () => {
    const p = await plant({ floorOnboarding: true, newCopyOnTrial: false });
    const first = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId, tierRank: 2 });
    const before = (await dies(p))[0]!;
    const out = await p.press.dieInstance.floor.add({ pressRunId: await queuedRun(p), clientRequestId: key() });
    expect(out.code).toBe(`${p.sectionCode}-2`);
    const after = await dies(p);
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual(before);
    expect(after[0]!.id).toBe(first.id);
  });

  test("a retired die keeps its number: the next one never reuses it", async () => {
    const p = await plant({ floorOnboarding: true, newCopyOnTrial: false });
    const first = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    await p.dieRoom.dieInstance.update({ id: first.id, status: "retired" });
    const out = await p.press.dieInstance.floor.add({ pressRunId: await queuedRun(p), clientRequestId: key() });
    expect(out.code).toBe(`${p.sectionCode}-2`);
  });

  test("the marked number and a measured weight are kept; the weight is a reading of the run", async () => {
    const p = await plant();
    const runId = await queuedRun(p);
    const out = await p.press.dieInstance.floor.add({ pressRunId: runId, markedNo: " a-77 ", kgPer12ftMilli: 2_340, clientRequestId: key() });
    expect((await floorRows(p))[0]!.markedNo).toBe("a-77");
    const readings = await env.db.select().from(dieWeightReading).where(eq(dieWeightReading.dieInstanceId, out.dieInstanceId));
    expect(readings).toEqual([expect.objectContaining({ kgPer12ftMilli: 2_340, lastKgPer12ftMilli: null, pressRunId: runId, createdBy: p.users.press.id })]);
    expect((await p.owner.dieInstance.get({ id: out.dieInstanceId })).fit).toMatchObject({ state: "in", tiers: [1] });
  });
});

describe("a plant that types its die numbers", () => {
  const typed = { floorOnboarding: true, naming: "typed" };

  test("the number on the die is asked for and becomes the die's number; orrn never makes one up", async () => {
    const p = await plant(typed);
    const runId = await queuedRun(p);
    expect((await p.press.dieInstance.floor.sheet({ pressRunId: runId })).next.code).toBeNull();
    await expect(p.press.dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await dies(p)).toEqual([]);
    const out = await p.press.dieInstance.floor.add({ pressRunId: runId, clientRequestId: key(), markedNo: "Q-77" });
    expect(out.code).toBe("Q-77");
    expect(await runRow(runId)).toMatchObject({ status: "die_issued", dieInstanceId: out.dieInstanceId });
  });

  test("a number another die has is refused and nothing is written", async () => {
    const p = await plant(typed);
    await p.owner.dieInstance.create({ sectionId: p.sectionId, status: "available", code: "Q-78" });
    const runId = await queuedRun(p);
    await expect(p.press.dieInstance.floor.add({ pressRunId: runId, clientRequestId: key(), markedNo: "Q-78" })).rejects.toThrow();
    expect(await dies(p)).toHaveLength(1);
    expect(await runRow(runId)).toMatchObject({ status: "queued", dieInstanceId: null });
  });
});

describe("an imported entry something already uses", () => {
  const uses: Record<string, (p: Plant, id: string) => Promise<unknown>> = {
    "a bundle": async (p, id) => {
      const [b] = await env.seedBundles(p.companyId, p.sectionId, 1);
      await env.db.update(bundle).set({ dieInstanceId: id }).where(eq(bundle.id, b!.id));
    },
    "a run": (p, id) => queuedRun(p, { status: "logged", dieInstanceId: id }),
    "a reading": (p, id) => p.dieRoom.dieInstance.addReading({ dieInstanceId: id, kgPer12ftMilli: 2_340 }),
    "a nitriding": (p, id) => p.dieRoom.dieInstance.addNitriding({ dieInstanceId: id }),
  };

  for (const [what, use] of Object.entries(uses)) {
    test(`${what} on it: the entry stays as it is and the new die gets the next number`, async () => {
      const p = await plant();
      const old = await placeholder(p);
      await use(p, old);
      const before = (await dies(p))[0]!;
      const runId = await queuedRun(p);
      expect((await p.press.dieInstance.floor.sheet({ pressRunId: runId })).next).toMatchObject({ code: `${p.sectionCode}-2`, takesPlaceholder: false });
      const out = await p.press.dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() });
      expect(out).toMatchObject({ code: `${p.sectionCode}-2`, tookPlaceholder: false });
      const after = await dies(p);
      expect(after).toHaveLength(2);
      expect(after[0]).toEqual(before);
      expect((await runRow(runId)).dieInstanceId).toBe(after[1]!.id);
    });

    test(`${what} landing on it at the very same moment: the same, and nothing points at the new die`, async () => {
      const p = await plant();
      const old = await placeholder(p);
      const runId = await queuedRun(p);
      env.beforeNextBatch(() => use(p, old));
      const out = await p.press.dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() });
      expect(out).toMatchObject({ code: `${p.sectionCode}-2`, tookPlaceholder: false });
      expect((await dies(p)).map((d) => [d.id, d.status])).toEqual([[old, "pending"], [out.dieInstanceId, "in_use"]]);
      expect(await floorRows(p)).toHaveLength(1);
    });
  }

  test("another imported entry of the section that nothing uses is still taken over", async () => {
    const p = await plant();
    await uses["a bundle"]!(p, await placeholder(p));
    const free = await placeholder(p, 2);
    const out = await p.press.dieInstance.floor.add({ pressRunId: await queuedRun(p), clientRequestId: key() });
    expect(out).toMatchObject({ dieInstanceId: free, code: `${p.sectionCode}-2`, tookPlaceholder: true });
  });

  test("the press takes it over first: a reading or a bundle meant for the old entry does not land on the new die", async () => {
    const p = await plant();
    const old = await placeholder(p);
    const yard = key();
    await env.db.insert(location).values({ id: yard, companyId: p.companyId, code: "Y1", name: "Yard 1", kind: "yard" });
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.sectionId, unit: "pcs", locationId: yard, dieInstanceId: old, rows: [{ quantity: 10, weightG: 23_400, lengthMm: 3_658 }] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("pending catalogue review") });
    const runId = await queuedRun(p);
    env.beforeNextBatch(() => p.press.dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() }));
    await expect(p.dieRoom.dieInstance.addReading({ dieInstanceId: old, kgPer12ftMilli: 2_340 })).rejects.toMatchObject({ message: `${p.sectionCode}-1 changed meanwhile; open the card again` });
    expect((await runRow(runId)).dieInstanceId).toBe(old);
    expect(await env.db.select().from(dieWeightReading).where(eq(dieWeightReading.dieInstanceId, old))).toEqual([]);
    expect(await audits(p, "die_reading.add")).toEqual([]);
  });
});

describe("never two dies for one", () => {
  test("the same tap sent again answers the first die", async () => {
    const p = await plant();
    const runId = await queuedRun(p);
    const clientRequestId = key();
    const first = await p.press.dieInstance.floor.add({ pressRunId: runId, markedNo: "7", clientRequestId });
    const again = await p.press.dieInstance.floor.add({ pressRunId: runId, markedNo: "7", clientRequestId });
    expect(again).toMatchObject({ dieInstanceId: first.dieInstanceId, code: first.code, replayed: true });
    await expect(p.press.dieInstance.floor.add({ pressRunId: runId, markedNo: "8", clientRequestId })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await dies(p)).toHaveLength(1);
    expect(await audits(p, "die_floor.add")).toHaveLength(1);
  });

  test("two phones on one run: the second is told which die it already has", async () => {
    const p = await plant();
    const runId = await queuedRun(p);
    const first = await p.press.dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() });
    const second = await p.as("supervisor").dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() });
    expect(second).toMatchObject({ dieInstanceId: first.dieInstanceId, already: true });
    expect(await dies(p)).toHaveLength(1);
  });

  test("two phones at the very same moment: one batch lands, the other answers it", async () => {
    for (const withPlaceholder of [false, true]) {
      const p = await plant();
      if (withPlaceholder) await placeholder(p);
      const runId = await queuedRun(p);
      let first: { dieInstanceId: string } | null = null;
      env.beforeNextBatch(async () => {
        first = await p.as("supervisor").dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() });
      });
      const second = await p.press.dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() });
      expect(second).toMatchObject({ dieInstanceId: first!.dieInstanceId, already: true });
      expect(await dies(p)).toHaveLength(1);
      expect(await floorRows(p)).toHaveLength(1);
    }
  });

  test("two runs reaching for one imported entry: the second gets the next number", async () => {
    const p = await plant();
    const old = await placeholder(p);
    const a = await queuedRun(p);
    const b = await queuedRun(p);
    env.beforeNextBatch(() => p.dieRoom.dieInstance.floor.add({ pressRunId: a, clientRequestId: key() }));
    const second = await p.press.dieInstance.floor.add({ pressRunId: b, clientRequestId: key() });
    expect(second).toMatchObject({ code: `${p.sectionCode}-2`, tookPlaceholder: false });
    expect((await runRow(a)).dieInstanceId).toBe(old);
    expect(await dies(p)).toHaveLength(2);
  });

  test("a number already marked on a die of the section is that die: refused by name, also when it lands meanwhile", async () => {
    const p = await plant();
    const first = await p.press.dieInstance.floor.add({ pressRunId: await queuedRun(p), markedNo: "A-77", clientRequestId: key() });
    const runId = await queuedRun(p);
    await expect(p.press.dieInstance.floor.add({ pressRunId: runId, markedNo: "a-77 ", clientRequestId: key() })).rejects.toMatchObject({
      code: "CONFLICT",
      message: `${first.code} already has the number a-77; use that die`,
    });
    const line = key();
    await env.db.insert(pressLine).values({ id: line, companyId: p.companyId, code: "P2", name: "Press 2" });
    const c = await queuedRun(p, { pressLineId: line });
    env.beforeNextBatch(() => p.dieRoom.dieInstance.floor.add({ pressRunId: c, markedNo: "B-1", clientRequestId: key() }));
    await expect(p.press.dieInstance.floor.add({ pressRunId: runId, markedNo: "B-1", clientRequestId: key() })).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("already has the number B-1") });
    expect(await dies(p)).toHaveLength(2);
    expect(await runRow(runId)).toMatchObject({ status: "queued", dieInstanceId: null });
  });

  test("a run that has a die another way is refused, not joined", async () => {
    const p = await plant({ floorOnboarding: true, newCopyOnTrial: false });
    const c = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    const runId = await queuedRun(p);
    await p.dieRoom.dieInstance.issues.issue({ dieInstanceId: c.id, pressLineId: p.lineId, pressRunId: runId });
    await expect(p.press.dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() })).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining(`already has the die ${c.code}`) });
    expect(await dies(p)).toHaveLength(1);
  });
});

describe("the ideal on the sheet", () => {
  test("tier 1 of the section with its wall and range; it is not a die", async () => {
    const p = await plant();
    await env.db.insert(dieBand).values({ id: key(), companyId: p.companyId, sectionId: p.sectionId, wallTenthMm: 15, wallHundredthMm: 150, weightMinG: 2_800, weightMaxG: 3_000 });
    const s = await p.press.dieInstance.floor.sheet({ pressRunId: await queuedRun(p) });
    expect(s).toMatchObject({ enabled: true, section: { id: p.sectionId, code: p.sectionCode, series: "Test", hasDrawing: false }, ideal: { tier: 1, wallHundredthMm: 120, weightMinG: 2_200, weightMaxG: 2_500 }, tierCount: 2, dies: [] });
    expect(await dies(p)).toEqual([]);
  });

  test("no known range: a guessed one is never shown, and the die can still be added", async () => {
    const p = await plant({ floorOnboarding: true }, { rangeDeclared: false, weightMinG: 1, weightMaxG: 500_000 });
    const runId = await queuedRun(p);
    const s = await p.press.dieInstance.floor.sheet({ pressRunId: runId });
    expect(s.ideal).toBeNull();
    expect(s.tierCount).toBe(0);
    expect(JSON.stringify(s)).not.toContain("500000");
    expect((await p.press.dieInstance.floor.add({ pressRunId: runId, kgPer12ftMilli: 2_340, clientRequestId: key() })).code).toBe(`${p.sectionCode}-1`);
  });

  test("the dies of the section that are here come with it; unchecked imports, retired dies and a party's returned die do not", async () => {
    const p = await plant({ floorOnboarding: true, newCopyOnTrial: false });
    const rack = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    const gone = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    await p.dieRoom.dieInstance.update({ id: gone.id, status: "retired" });
    const back = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    await env.db.update(dieInstance).set({ status: "returned_to_party" }).where(eq(dieInstance.id, back.id));
    await placeholder(p, 4);
    const s = await p.press.dieInstance.floor.sheet({ pressRunId: await queuedRun(p) });
    expect(s.dies.map((d) => [d.code, d.status, d.usable])).toEqual([[rack.code, "available", true]]);
    expect(s.next).toMatchObject({ code: `${p.sectionCode}-4`, takesPlaceholder: true });
  });
});

describe("the die room's rules still hold", () => {
  test("a press line still holds two dies at most: the third is refused and no die is made", async () => {
    const p = await plant();
    await p.press.dieInstance.floor.add({ pressRunId: await queuedRun(p), clientRequestId: key() });
    await p.press.dieInstance.floor.add({ pressRunId: await queuedRun(p), clientRequestId: key() });
    await expect(p.press.dieInstance.floor.add({ pressRunId: await queuedRun(p), clientRequestId: key() })).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("Take one back") });
    expect(await dies(p)).toHaveLength(2);
  });

  test("a run with no press line takes the plant's only one, or asks which", async () => {
    const p = await plant();
    const one = await queuedRun(p, { pressLineId: null });
    await p.press.dieInstance.floor.add({ pressRunId: one, clientRequestId: key() });
    expect((await runRow(one)).pressLineId).toBe(p.lineId);
    const second = key();
    await env.db.insert(pressLine).values({ id: second, companyId: p.companyId, code: "P2", name: "Press 2" });
    const runId = await queuedRun(p, { pressLineId: null });
    expect((await p.press.dieInstance.floor.sheet({ pressRunId: runId })).lines.map((l) => l.code)).toEqual(["P1", "P2"]);
    await expect(p.press.dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() })).rejects.toMatchObject({ code: "BAD_REQUEST", message: "Pick the press line this run goes to" });
    await p.press.dieInstance.floor.add({ pressRunId: runId, pressLineId: second, clientRequestId: key() });
    expect((await runRow(runId)).pressLineId).toBe(second);
  });

  test("a die trial run starts the die on trial while the plant has that rule on; a production run does not", async () => {
    const p = await plant({ floorOnboarding: true, newCopyOnTrial: true });
    const planId = key();
    await env.db.insert(pressPlan).values({ id: planId, companyId: p.companyId, number: `PP-${(no += 1)}`, period: "2026-27", purpose: "die_trial", pressLineId: p.lineId, windowStart: new Date(), windowEnd: new Date(Date.now() + 3_600_000) });
    const trial = await p.press.dieInstance.floor.add({ pressRunId: await queuedRun(p, { planId }), clientRequestId: key() });
    const normal = await p.press.dieInstance.floor.add({ pressRunId: await queuedRun(p), clientRequestId: key() });
    const trialOf = async (id: string) => (await env.db.select().from(dieIssue).where(eq(dieIssue.dieInstanceId, id)))[0]!.trial;
    expect(await trialOf(trial.dieInstanceId)).toBe(1);
    expect(await trialOf(normal.dieInstanceId)).toBe(0);
  });

  test("the trial rule is untouched elsewhere: a die made in the die room still starts on trial and the press cannot take it", async () => {
    const p = await plant({ floorOnboarding: true, newCopyOnTrial: true });
    const c = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    expect(c.status).toBe("on_trial");
    const runId = await queuedRun(p);
    expect((await p.press.dieInstance.floor.sheet({ pressRunId: runId })).dies).toEqual([expect.objectContaining({ code: c.code, usable: false })]);
    await expect(p.press.dieInstance.floor.use({ pressRunId: runId, dieInstanceId: c.id })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("is on trial") });
  });

  test("a customer's section never runs for another party: refused by name and no die is made", async () => {
    const p = await plant();
    const ownerId = await env.seedCustomer(p.companyId);
    const otherId = await env.seedCustomer(p.companyId);
    await p.owner.die.update({ id: p.sectionId, series: "Test", sectionCode: p.sectionCode, weightMinG: 2_200, weightMaxG: 2_500, dimensions: {}, ownerCustomerId: ownerId });
    const runFor = async (customerId: string) => {
      const [planId, planDieId, soId, lineId] = [key(), key(), key(), key()];
      no += 1;
      await env.db.insert(pressPlan).values({ id: planId, companyId: p.companyId, number: `PP-${no}`, period: "2026-27", status: "released", windowStart: new Date(), windowEnd: new Date(Date.now() + 3_600_000) });
      await env.db.insert(pressPlanDie).values({ id: planDieId, companyId: p.companyId, pressPlanId: planId, sectionId: p.sectionId });
      await env.db.insert(salesOrder).values({ id: soId, companyId: p.companyId, period: "2026-27", number: `SO-${no}`, customerId, orderDate: "2026-10-24" } as typeof salesOrder.$inferInsert);
      await env.db.insert(salesOrderLine).values({ id: lineId, companyId: p.companyId, salesOrderId: soId, lineNo: 1, dieId: p.sectionId, cutLengthMm: 3_658, kgG: 100_000 } as typeof salesOrderLine.$inferInsert);
      await env.db.insert(pressPlanLine).values({ id: key(), companyId: p.companyId, pressPlanId: planId, pressPlanDieId: planDieId, salesOrderLineId: lineId, cutLengthMm: 3_658, pcs: 10, kgG: 100_000 });
      return queuedRun(p, { planId, pressPlanDieId: planDieId });
    };
    await expect(p.press.dieInstance.floor.add({ pressRunId: await runFor(otherId), clientRequestId: key() })).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringMatching(/^This die belongs to /) });
    expect(await dies(p)).toEqual([]);
    await p.press.dieInstance.floor.add({ pressRunId: await runFor(ownerId), clientRequestId: key() });
    expect(await dies(p)).toHaveLength(1);
  });
});

describe("a die that is already here", () => {
  test("goes to the run in one tap; a second tap says so and writes nothing", async () => {
    const p = await plant({ floorOnboarding: true, newCopyOnTrial: false });
    const c = await p.dieRoom.dieInstance.create({ sectionId: p.sectionId });
    const runId = await queuedRun(p);
    expect(await p.press.dieInstance.floor.use({ pressRunId: runId, dieInstanceId: c.id })).toMatchObject({ code: c.code, already: false });
    expect(await p.press.dieInstance.floor.use({ pressRunId: runId, dieInstanceId: c.id })).toMatchObject({ code: c.code, already: true });
    expect(await runRow(runId)).toMatchObject({ status: "die_issued", dieInstanceId: c.id });
    expect(await audits(p, "die_issue.issue")).toHaveLength(1);
    expect(await floorRows(p)).toEqual([]);
    await expect(p.as("packer").dieInstance.floor.use({ pressRunId: runId, dieInstanceId: c.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  test("an unchecked imported entry cannot be taken as it is: it becomes a die only by adding", async () => {
    const p = await plant();
    const old = await placeholder(p);
    await expect(p.press.dieInstance.floor.use({ pressRunId: await queuedRun(p), dieInstanceId: old })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("the die manager's list", () => {
  test("lists the dies added on the floor until somebody who keeps the die cards has checked them", async () => {
    const p = await plant();
    const runId = await queuedRun(p);
    const out = await p.press.dieInstance.floor.add({ pressRunId: runId, markedNo: "77", kgPer12ftMilli: 2_340, clientRequestId: key() });
    const list = await p.dieRoom.dieInstance.floor.toCheck({});
    expect(list).toMatchObject({ total: 1, items: [{ dieInstanceId: out.dieInstanceId, code: out.code, sectionCode: p.sectionCode, markedNo: "77", latestMilli: 2_340, runNumber: (await runRow(runId)).number }] });
    await expect(p.press.dieInstance.floor.check({ dieInstanceId: out.dieInstanceId })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await p.dieRoom.dieInstance.floor.check({ dieInstanceId: out.dieInstanceId });
    await p.as("manager").dieInstance.floor.check({ dieInstanceId: out.dieInstanceId });
    expect((await p.dieRoom.dieInstance.floor.toCheck({})).total).toBe(0);
    expect((await floorRows(p))[0]).toMatchObject({ checkedBy: p.users.die_room.id });
    expect(await audits(p, "die_floor.check")).toHaveLength(1);
    const other = await plant();
    await expect(other.dieRoom.dieInstance.floor.check({ dieInstanceId: out.dieInstanceId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await other.dieRoom.dieInstance.floor.toCheck({})).total).toBe(0);
  });

  test("the list still empties after the plant switches the setting off", async () => {
    const p = await plant();
    const out = await p.press.dieInstance.floor.add({ pressRunId: await queuedRun(p), clientRequestId: key() });
    await env.db.update(company).set({ settings: { dieRoom: { floorOnboarding: false } } }).where(eq(company.id, p.companyId));
    expect((await p.dieRoom.dieInstance.floor.toCheck({})).total).toBe(1);
    await p.dieRoom.dieInstance.floor.check({ dieInstanceId: out.dieInstanceId });
    expect((await p.dieRoom.dieInstance.floor.toCheck({})).total).toBe(0);
  });
});

describe("the bundles packed from the run", () => {
  test("carry the die one at a time too: the first opens the session, the next ones are added to it", async () => {
    const p = await plant();
    const yard = key();
    await env.db.insert(location).values({ id: yard, companyId: p.companyId, code: "Y1", name: "Yard 1", kind: "yard" });
    const out = await p.press.dieInstance.floor.add({ pressRunId: await queuedRun(p), clientRequestId: key() });
    const one = { dieId: p.sectionId, unit: "pcs" as const, locationId: yard, dieInstanceId: out.dieInstanceId, rows: [{ quantity: 10, weightG: 23_400, lengthMm: 3_658 }] };
    const first = await p.owner.bundle.createReceipt({ ...one, clientRequestId: key() });
    await p.owner.bundle.addToReceipt({ ...one, groupId: first.groupId, clientRequestId: key() });
    const rows = await env.db.select().from(bundle).where(eq(bundle.companyId, p.companyId));
    expect(rows.map((b) => b.dieInstanceId)).toEqual([out.dieInstanceId, out.dieInstanceId]);
  });

  test("carry the die; bundles from before stay without one and still pack", async () => {
    const p = await plant();
    const yard = key();
    await env.db.insert(location).values({ id: yard, companyId: p.companyId, code: "Y1", name: "Yard 1", kind: "yard" });
    const [old] = await env.seedBundles(p.companyId, p.sectionId, 1);
    const runId = await queuedRun(p);
    const out = await p.press.dieInstance.floor.add({ pressRunId: runId, clientRequestId: key() });
    await p.press.press.runs.start({ id: runId });
    expect((await runRow(runId)).dieInstanceId).toBe(out.dieInstanceId);
    const row = { quantity: 10, weightG: 23_400, lengthMm: 3_658 };
    const packed = await p.owner.bundle.createReceipt({ dieId: p.sectionId, unit: "pcs", locationId: yard, dieInstanceId: out.dieInstanceId, rows: [row] });
    const unknown = await p.owner.bundle.createReceipt({ dieId: p.sectionId, unit: "pcs", locationId: yard, rows: [row] });
    const dieOf = async (id: string) => (await env.db.select().from(bundle).where(eq(bundle.id, id)))[0]!.dieInstanceId;
    expect(await dieOf(packed.bundles[0]!.id)).toBe(out.dieInstanceId);
    expect(await dieOf(unknown.bundles[0]!.id)).toBeNull();
    expect(await dieOf(old!.id)).toBeNull();
  });
});
