/**
 * Infinity Portal merge, lane B (plan C2 row B): each target's adapter writes through the real
 * procedure via `createCaller`, records the live id on the staged row, and every audit row it
 * writes carries `meta.source` (plan A6). Orders are in ingest-merge-orders.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createTestEnv, type TestEnv } from "./harness";
import { apiFor, auditRows, candidateRow, contextFor, mergeAll, seedCandidate, stagedRows } from "./ingest-merge-fixture";

let env: TestEnv;

beforeAll(async () => {
  env = await createTestEnv();
}, 60_000);

afterAll(async () => {
  await env.dispose();
});

async function adminApi(companyId: string) {
  return apiFor(await contextFor(env, companyId, "admin"));
}

function expectSource(meta: unknown, seeded: { candidateId: string; artifactId: string; blockId: string }, runId: string) {
  const source = (meta as { source?: Record<string, unknown> }).source;
  expect(source).toBeDefined();
  expect(source).toMatchObject({ candidateId: seeded.candidateId, artifactId: seeded.artifactId, blockId: seeded.blockId, mergeRunId: runId });
  expect(String(source!.chunkId)).toMatch(/^ing-[0-9a-f]{40}$/);
  expect(typeof source!.rowFrom).toBe("number");
  expect(typeof source!.rowTo).toBe("number");
}

describe("customers", () => {
  test("new customers go through customer.importCsv; the rows record the new ids", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const seeded = await seedCandidate(env, companyId, "customers", [
      { values: { name: "Acme Extrusions", city: "Rajkot", phone: "98250 11234", taxId: "24ABCDE1234F1Z5" } },
      { values: { name: "Bharat Profiles", email: "office@bharat.test" } },
    ]);
    const res = await mergeAll(api);
    expect(res.state).toBe("done");
    expect(res.chunksWritten).toBe(1);

    const rows = await stagedRows(env, seeded.candidateId);
    expect(rows.map((r) => [r.mergeState, r.committedType])).toEqual([
      ["written", "customer"],
      ["written", "customer"],
    ]);
    const live = await api.customer.get({ id: rows[0]!.committedId! });
    expect(live).toMatchObject({ name: "Acme Extrusions", phone: "98250 11234", taxId: "24ABCDE1234F1Z5", billingAddress: { city: "Rajkot" } });
    expect((await api.customer.get({ id: rows[1]!.committedId! })).email).toBe("office@bharat.test");

    const c = await candidateRow(env, seeded.candidateId);
    expect(c.state).toBe("merged");
    expect(c.rowsWritten).toBe(2);
    expect(c.recipeLocked).toBe(true);

    const [audit] = await auditRows(env, companyId, "customer.import");
    expectSource(audit!.meta, seeded, res.runId);
    expect((audit!.meta as { source: { rowFrom: number; rowTo: number } }).source).toMatchObject({ rowFrom: 0, rowTo: 1 });
  });

  test("a name added since the dry run is not added twice (plan D7)", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const made = await api.customer.create({ name: "Classic Alu" });
    const seeded = await seedCandidate(env, companyId, "customers", [{ values: { name: "CLASSIC ALU." } }, { values: { name: "Delta Metals" } }]);
    expect((await mergeAll(api)).state).toBe("done");
    const rows = await stagedRows(env, seeded.candidateId);
    expect(rows[0]!.committedId).toBe(made.id);
    const list = await api.customer.list({ limit: 100 });
    expect(list.items.map((c) => c.name).sort()).toEqual(["Classic Alu", "Delta Metals"]);
  });

  test("a fills-blanks update goes through customer.update and keeps every other field", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const made = await api.customer.create({ name: "Elite Windows", email: "a@elite.test", notes: "keep me" });
    const seeded = await seedCandidate(env, companyId, "customers", [
      { state: "ready_update", matchId: made.id, values: { name: "Elite Windows", phone: "12345" }, diff: { phone: { live: null, file: "12345" } } },
    ]);
    const res = await mergeAll(api);
    expect(res.state).toBe("done");
    const live = await api.customer.get({ id: made.id });
    expect(live).toMatchObject({ name: "Elite Windows", phone: "12345", email: "a@elite.test", notes: "keep me" });
    const rows = await stagedRows(env, seeded.candidateId);
    expect(rows[0]).toMatchObject({ mergeState: "written", committedType: "customer", committedId: made.id });
    const audits = await auditRows(env, companyId, "customer.update");
    expect(audits).toHaveLength(1);
    expectSource(audits[0]!.meta, seeded, res.runId);
  });
});

describe("customer_aliases", () => {
  test("other names go through customer.addAliases", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const made = await api.customer.create({ name: "Fortune Aluminium" });
    const seeded = await seedCandidate(env, companyId, "customer_aliases", [
      { values: { customer: "Fortune Aluminium", alias: "Fortune Alu Pvt Ltd", _ids: { customer: made.id } } },
      { values: { customer: "Fortune Aluminium", alias: "FORTUNE", _ids: { customer: made.id } } },
    ]);
    const res = await mergeAll(api);
    expect(res.state).toBe("done");
    const { customerAlias } = await import("@orrn/db/schema/customers");
    const { eq } = await import("drizzle-orm");
    const aliases = await env.db.select().from(customerAlias).where(eq(customerAlias.customerId, made.id));
    expect(aliases.map((a) => a.aliasKey).sort()).toEqual(["fortune", "fortunealupvtltd"]);
    const rows = await stagedRows(env, seeded.candidateId);
    expect(rows.map((r) => r.committedType)).toEqual(["customer_alias", "customer_alias"]);
    expect(new Set(rows.map((r) => r.committedId))).toEqual(new Set(aliases.map((a) => a.id)));
    const [audit] = await auditRows(env, companyId, "customer.aliases.add");
    expectSource(audit!.meta, seeded, res.runId);
  });
});

describe("vendors and vendor_aliases", () => {
  test("vendors go through vendor.create one per call, with their aliases", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const seeded = await seedCandidate(env, companyId, "vendors", [
      { values: { name: "Shree Scrap Traders", city: "Morbi", aliases: "Shree Scrap; S S Traders" } },
      { values: { name: "Ganesh Metals" } },
    ]);
    const res = await mergeAll(api);
    expect(res.state).toBe("done");
    const rows = await stagedRows(env, seeded.candidateId);
    expect(rows.every((r) => r.mergeState === "written" && r.committedType === "vendor")).toBe(true);
    const got = await api.vendor.get({ id: rows[0]!.committedId! });
    expect(got.vendor).toMatchObject({ name: "Shree Scrap Traders", city: "Morbi", status: "active" });
    expect(got.aliases.map((a) => a.alias).sort()).toEqual(["S S Traders", "Shree Scrap"]);
    const audits = await auditRows(env, companyId, "vendor.create");
    expect(audits).toHaveLength(2);
    for (const a of audits) expectSource(a.meta, seeded, res.runId);
    // One call per row: each audit row names its own row.
    expect(audits.map((a) => (a.meta as { source: { rowFrom: number } }).source.rowFrom).sort()).toEqual([0, 1]);
  });

  test("vendor aliases go through vendor.addAlias", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const v = await api.vendor.create({ name: "Hari Om Scrap" });
    const seeded = await seedCandidate(env, companyId, "vendor_aliases", [
      { values: { vendor: "Hari Om Scrap", alias: "HariOm", _ids: { vendor: v.id } } },
    ]);
    const res = await mergeAll(api);
    expect(res.state).toBe("done");
    const got = await api.vendor.get({ id: v.id });
    expect(got.aliases.map((a) => a.alias)).toEqual(["HariOm"]);
    const [row] = await stagedRows(env, seeded.candidateId);
    expect(row).toMatchObject({ committedType: "vendor_alias", committedId: got.aliases[0]!.id });
    const [audit] = await auditRows(env, companyId, "vendor.alias.add");
    expectSource(audit!.meta, seeded, res.runId);
  });
});

describe("dies", () => {
  test("a section with no known range: a new name lands without weights, and half a range never borrows the guess", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const bare = await env.seedDie(companyId, { series: "R", sectionCode: "2301", weightMinG: 0, weightMaxG: 0, rangeDeclared: false });
    await seedCandidate(env, companyId, "dies", [
      { state: "ready_update", matchId: bare, values: { series: "R", sectionCode: "2301", name: "Angle" }, diff: { name: { live: null, file: "Angle" } } },
    ]);
    expect((await mergeAll(api)).state).toBe("done");
    expect(await api.die.get({ id: bare })).toMatchObject({ name: "Angle", rangeDeclared: false, tiers: [] });

    const guessed = await env.seedDie(companyId, { series: "R", sectionCode: "2302", weightMinG: 1, weightMaxG: 500_000, rangeDeclared: false });
    await seedCandidate(env, companyId, "dies", [
      { state: "ready_update", matchId: guessed, values: { series: "R", sectionCode: "2302", weightMinG: 2_100 }, diff: { weightMinG: { live: null, file: 2_100 } } },
    ]);
    await mergeAll(api);
    expect(await api.die.get({ id: guessed })).toMatchObject({ rangeDeclared: false, tiers: [] });
  });

  test("new and updated sections go through die.processImport in one call", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const existing = await env.seedDie(companyId, { series: "R", sectionCode: "2200", weightMinG: 3000, weightMaxG: 3400 });
    const seeded = await seedCandidate(env, companyId, "dies", [
      { values: { series: "R", sectionCode: "2105", weightMinG: 2000, weightMaxG: 2400, widthMm: 25.4, name: "Angle" } },
      {
        state: "ready_update",
        matchId: existing,
        values: { series: "R", sectionCode: "2200", weightMinG: 9000, weightMaxG: 9900, notes: "from file" },
        diff: { notes: { live: null, file: "from file" } },
      },
    ]);
    const res = await mergeAll(api);
    expect(res.state).toBe("done");
    const rows = await stagedRows(env, seeded.candidateId);
    expect(rows.map((r) => r.committedType)).toEqual(["die", "die"]);
    expect(rows[1]!.committedId).toBe(existing);
    const made = await api.die.get({ id: rows[0]!.committedId! });
    expect(made).toMatchObject({ series: "R", sectionCode: "2105", weightMinG: 2000, weightMaxG: 2400, widthMm: 25.4, name: "Angle" });
    // Fills blanks only: the weights stay as orrn has them.
    const updated = await api.die.get({ id: existing });
    expect(updated).toMatchObject({ notes: "from file", weightMinG: 3000, weightMaxG: 3400 });
    const [audit] = await auditRows(env, companyId, "die.import");
    expectSource(audit!.meta, seeded, res.runId);
  });
});

describe("die_copies", () => {
  test("copies go through dieInstance.create one per call", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const dieId = await env.seedDie(companyId, { series: "R", sectionCode: "3101" });
    const seeded = await seedCandidate(env, companyId, "die_copies", [
      { values: { series: "R", sectionCode: "3101", makerDieNo: "MK-77", supplier: "Precision Dies", lifeKg: 50_000_000, _ids: { sectionCode: dieId } } },
      { values: { series: "R", sectionCode: "3101", makerDieNo: "MK-78", tierRank: 2, _ids: { sectionCode: dieId } } },
    ]);
    const res = await mergeAll(api);
    expect(res.state).toBe("done");
    const rows = await stagedRows(env, seeded.candidateId);
    expect(rows.map((r) => r.committedType)).toEqual(["die_instance", "die_instance"]);
    const { dieInstance } = await import("@orrn/db/schema/dies");
    const { eq } = await import("drizzle-orm");
    const copies = await env.db.select().from(dieInstance).where(eq(dieInstance.sectionId, dieId));
    expect(copies.map((c) => c.makerDieNo).sort()).toEqual(["MK-77", "MK-78"]);
    expect(copies.find((c) => c.makerDieNo === "MK-77")).toMatchObject({ supplier: "Precision Dies", lifeG: 50_000_000, id: rows[0]!.committedId! });
    expect(copies.find((c) => c.makerDieNo === "MK-78")!.tierRank).toBe(2);
    const audits = await auditRows(env, companyId, "die_instance.create");
    expect(audits).toHaveLength(2);
    for (const a of audits) expectSource(a.meta, seeded, res.runId);
  });
});

describe("die_copies numbers", () => {
  test("a plant that types its numbers gets the sheet's; one orrn numbers gets the next free", async () => {
    for (const naming of ["typed", "oblique"] as const) {
      const { companyId } = await env.seedCompany({ settings: { dieRoom: { naming } } });
      const api = await adminApi(companyId);
      const sectionId = await env.seedDie(companyId, { series: "R", sectionCode: "6100" });
      await env.seedDie(companyId, { series: "R", sectionCode: "6100-1" });
      const seeded = await seedCandidate(env, companyId, "die_copies", [
        { values: { series: "R", sectionCode: "6100", ...(naming === "typed" ? { dieNo: "K7/1" } : {}), _ids: { sectionCode: sectionId } } },
      ]);
      expect((await mergeAll(api)).state).toBe("done");
      const [row] = await stagedRows(env, seeded.candidateId);
      const { dieInstance } = await import("@orrn/db/schema/dies");
      const { eq } = await import("drizzle-orm");
      const [made] = await env.db.select().from(dieInstance).where(eq(dieInstance.id, row!.committedId!));
      expect(made!.code).toBe(naming === "typed" ? "K7-1" : "6100-2");
    }
  });
});

describe("die_copies updates", () => {
  test("a fills-blanks update goes through dieInstance.update and never moves the tier", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const dieId = await env.seedDie(companyId, { series: "R", sectionCode: "3300" });
    const copy = await api.dieInstance.create({ sectionId: dieId, makerDieNo: "UP-1", tierRank: 1 });
    const seeded = await seedCandidate(env, companyId, "die_copies", [
      {
        state: "ready_update",
        matchId: copy.id,
        values: { series: "R", sectionCode: "3300", makerDieNo: "UP-1", supplier: "Maker Two", tierRank: 5, _ids: { sectionCode: dieId } },
        diff: { supplier: { live: null, file: "Maker Two" }, tierRank: { live: 1, file: 5 } },
      },
    ]);
    const res = await mergeAll(api);
    expect(res.state).toBe("done");
    const { dieInstance } = await import("@orrn/db/schema/dies");
    const { eq } = await import("drizzle-orm");
    const [after] = await env.db.select().from(dieInstance).where(eq(dieInstance.id, copy.id));
    expect(after).toMatchObject({ supplier: "Maker Two", tierRank: 1 });
    expect((await stagedRows(env, seeded.candidateId))[0]).toMatchObject({ committedType: "die_instance", committedId: copy.id });
    const [audit] = await auditRows(env, companyId, "die_instance.update");
    expectSource(audit!.meta, seeded, res.runId);
  });
});

describe("bundles", () => {
  test("bundles go through bundle.bulkImport; legacy ids land in legacy_bundle_map in the same call", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const dieId = await env.seedDie(companyId, { series: "R", sectionCode: "4100" });
    const seeded = await seedCandidate(env, companyId, "bundles", [
      // The file says "r 4100"; the resolved section's own series and code are sent.
      { values: { legacyId: "ckold000000000000000000001", series: "r", sectionCode: "4100", quantity: 12, weightG: 24_500, lengthMm: 3658, _ids: { sectionCode: dieId } } },
      { values: { legacyId: "ckold000000000000000000002", series: "Z", sectionCode: "OLD9", quantity: 5, weightG: 9_000, lengthMm: 3658, legacyDie: true } },
    ]);
    const res = await mergeAll(api);
    expect(res.state).toBe("done");
    const rows = await stagedRows(env, seeded.candidateId);
    expect(rows.map((r) => r.committedType)).toEqual(["bundle", "bundle"]);
    const { bundle } = await import("@orrn/db/schema/inventory");
    const { legacyBundleMap } = await import("@orrn/db/schema/legacy");
    const { die } = await import("@orrn/db/schema/catalog");
    const { and, eq } = await import("drizzle-orm");
    const [first] = await env.db.select().from(bundle).where(eq(bundle.id, rows[0]!.committedId!));
    expect(first).toMatchObject({ dieId, quantity: 12, weightG: 24_500, lengthMm: 3658, status: "available" });
    const maps = await env.db.select().from(legacyBundleMap).where(eq(legacyBundleMap.companyId, companyId));
    expect(maps.map((m) => [m.legacyId, m.bundleId]).sort()).toEqual(
      [
        ["ckold000000000000000000001", rows[0]!.committedId!],
        ["ckold000000000000000000002", rows[1]!.committedId!],
      ].sort(),
    );
    const [legacy] = await env.db.select().from(die).where(and(eq(die.companyId, companyId), eq(die.sectionCode, "OLD9")));
    expect(legacy!.name).toContain("LEGACY");
    const [audit] = await auditRows(env, companyId, "bundle.import");
    expectSource(audit!.meta, seeded, res.runId);
  });
});

describe("an update row with no record (B6)", () => {
  test("a die copies chunk of updates plus one ready_update row with no match writes nothing and is refused", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const dieId = await env.seedDie(companyId, { series: "R", sectionCode: "3400" });
    const a = await api.dieInstance.create({ sectionId: dieId, makerDieNo: "NM-1" });
    const b = await api.dieInstance.create({ sectionId: dieId, makerDieNo: "NM-2" });
    const upd = (id: string | null, no: string) => ({
      state: "ready_update" as const,
      matchId: id,
      values: { series: "R", sectionCode: "3400", makerDieNo: no, supplier: "Maker Nine", _ids: { sectionCode: dieId } },
      diff: { supplier: { live: null, file: "Maker Nine" } },
    });
    const seeded = await seedCandidate(env, companyId, "die_copies", [upd(a.id, "NM-1"), upd(null, "NM-3"), upd(b.id, "NM-2")]);
    const res = await mergeAll(api);
    expect(res.state).toBe("done_with_holds");
    const c = await candidateRow(env, seeded.candidateId);
    expect(c.state).toBe("held");
    expect(c.reasonDetail).toBe("File row 2 has no record to update. Pick the record to use, or add it as new.");
    const { dieInstance } = await import("@orrn/db/schema/dies");
    const { eq } = await import("drizzle-orm");
    const copies = await env.db.select().from(dieInstance).where(eq(dieInstance.sectionId, dieId));
    expect(copies).toHaveLength(2);
    expect(copies.map((x) => x.supplier)).toEqual([null, null]);
    expect(await auditRows(env, companyId, "die_instance.update")).toHaveLength(0);
  });
});

describe("live data changed after the dry run (B2)", () => {
  test("a customer update is held and the office's value stays", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const made = await api.customer.create({ name: "Shree Metals" });
    const seeded = await seedCandidate(env, companyId, "customers", [
      { state: "ready_update", matchId: made.id, values: { name: "Shree Metals", phone: "98250 11111" }, diff: { phone: { live: null, file: "98250 11111" } } },
    ]);
    // The office types the real phone between the dry run and the merge.
    await api.customer.update({ id: made.id, name: "Shree Metals", phone: "98250 22222" });
    expect((await mergeAll(api)).state).toBe("done_with_holds");
    const c = await candidateRow(env, seeded.candidateId);
    expect(c).toMatchObject({ state: "held", reasonCode: "merge_failed" });
    expect(c.reasonDetail).toBe("File row 1: phone changed in orrn since the dry run. Review it and run the dry run again.");
    expect((await api.customer.get({ id: made.id })).phone).toBe("98250 22222");
  });

  test("a live value that already equals the file value passes", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const made = await api.customer.create({ name: "Same Phone Alu" });
    await seedCandidate(env, companyId, "customers", [
      { state: "ready_update", matchId: made.id, values: { name: "Same Phone Alu", phone: "11111" }, diff: { phone: { live: null, file: "11111" } } },
    ]);
    await api.customer.update({ id: made.id, name: "Same Phone Alu", phone: "11111" });
    expect((await mergeAll(api)).state).toBe("done");
  });

  test("vendor, die copy and die updates are held the same way", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const v = await api.vendor.create({ name: "Stale Scrap" });
    const dieId = await env.seedDie(companyId, { series: "R", sectionCode: "3500" });
    const copy = await api.dieInstance.create({ sectionId: dieId, makerDieNo: "ST-1" });
    const vendors = await seedCandidate(env, companyId, "vendors", [
      { state: "ready_update", matchId: v.id, values: { name: "Stale Scrap", city: "Morbi" }, diff: { city: { live: null, file: "Morbi" } } },
    ]);
    const copies = await seedCandidate(env, companyId, "die_copies", [
      { state: "ready_update", matchId: copy.id, values: { series: "R", sectionCode: "3500", makerDieNo: "ST-1", supplier: "File Maker", _ids: { sectionCode: dieId } }, diff: { supplier: { live: null, file: "File Maker" } } },
    ]);
    const dies = await seedCandidate(env, companyId, "dies", [
      { state: "ready_update", matchId: dieId, values: { series: "R", sectionCode: "3500", notes: "file note" }, diff: { notes: { live: null, file: "file note" } } },
    ]);
    await api.vendor.update({ id: v.id, city: "Rajkot" });
    await api.dieInstance.update({ id: copy.id, supplier: "Office Maker" });
    const { die } = await import("@orrn/db/schema/catalog");
    const { dieInstance } = await import("@orrn/db/schema/dies");
    const { eq } = await import("drizzle-orm");
    await env.db.update(die).set({ notes: "office note" }).where(eq(die.id, dieId));
    expect((await mergeAll(api)).state).toBe("done_with_holds");
    for (const s of [vendors, copies, dies]) expect((await candidateRow(env, s.candidateId)).state).toBe("held");
    expect((await api.vendor.get({ id: v.id })).vendor.city).toBe("Rajkot");
    expect((await env.db.select().from(dieInstance).where(eq(dieInstance.id, copy.id)))[0]!.supplier).toBe("Office Maker");
    expect((await env.db.select().from(die).where(eq(die.id, dieId)))[0]!.notes).toBe("office note");
  });
});

describe("die copies of an old section (B10)", () => {
  test("a copy finds an old section added since the dry run; one with no section is refused in plain words", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const seeded = await seedCandidate(env, companyId, "die_copies", [
      { values: { series: "Z", sectionCode: "OLD7", makerDieNo: "OD-1", legacyDie: true } },
      { values: { series: "Z", sectionCode: "OLD7", makerDieNo: "OD-2", legacyDie: true } },
    ]);
    const missing = await seedCandidate(env, companyId, "die_copies", [{ values: { series: "Z", sectionCode: "OLD8", makerDieNo: "OD-3", legacyDie: true } }]);
    // The section is added by hand between the dry run and the merge.
    const sectionId = await env.seedDie(companyId, { series: "Z", sectionCode: "OLD7" });
    expect((await mergeAll(api)).state).toBe("done_with_holds");
    expect((await candidateRow(env, seeded.candidateId)).state).toBe("merged");
    const { dieInstance } = await import("@orrn/db/schema/dies");
    const { eq } = await import("drizzle-orm");
    const copies = await env.db.select().from(dieInstance).where(eq(dieInstance.sectionId, sectionId));
    expect(copies.map((c) => c.makerDieNo).sort()).toEqual(["OD-1", "OD-2"]);
    expect((await candidateRow(env, missing.candidateId)).reasonDetail).toBe(
      "File row 1: section Z OLD8 is not in orrn. Add it with a die sheet or on the dies screen, then merge again.",
    );
  });
});

describe("die copy statuses an import may not set (B12)", () => {
  test("a copy in use is refused before any copy of the chunk is made", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const dieId = await env.seedDie(companyId, { series: "R", sectionCode: "3600" });
    const seeded = await seedCandidate(env, companyId, "die_copies", [
      { values: { series: "R", sectionCode: "3600", makerDieNo: "US-1", status: "available", _ids: { sectionCode: dieId } } },
      { values: { series: "R", sectionCode: "3600", makerDieNo: "US-2", status: "in_use", _ids: { sectionCode: dieId } } },
    ]);
    expect((await mergeAll(api)).state).toBe("done_with_holds");
    expect((await candidateRow(env, seeded.candidateId)).reasonDetail).toBe(
      "File row 2: status in_use cannot come from a file. Use available, at_nitriding or retired, or skip the row.",
    );
    const { dieInstance } = await import("@orrn/db/schema/dies");
    const { eq } = await import("drizzle-orm");
    expect(await env.db.select().from(dieInstance).where(eq(dieInstance.sectionId, dieId))).toHaveLength(0);
  });

  test("a copy in use in a later chunk holds the candidate before any copy is made", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const dieId = await env.seedDie(companyId, { series: "R", sectionCode: "3700" });
    // 25 copies: chunk 1 takes 20, the copy in use is in chunk 2.
    const rows = Array.from({ length: 25 }, (_, i) => ({
      values: { series: "R", sectionCode: "3700", makerDieNo: `LC-${i}`, status: i === 22 ? "at_maker" : "available", _ids: { sectionCode: dieId } },
    }));
    const seeded = await seedCandidate(env, companyId, "die_copies", rows);
    expect((await mergeAll(api)).state).toBe("done_with_holds");
    expect((await candidateRow(env, seeded.candidateId)).reasonDetail).toBe(
      "File row 23: status at_maker cannot come from a file. Use available, at_nitriding or retired, or skip the row.",
    );
    const { dieInstance } = await import("@orrn/db/schema/dies");
    const { eq } = await import("drizzle-orm");
    expect(await env.db.select().from(dieInstance).where(eq(dieInstance.sectionId, dieId))).toHaveLength(0);
  });

  test("an update that sets a copy in use is held before any copy is changed", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const dieId = await env.seedDie(companyId, { series: "R", sectionCode: "3800" });
    const copy = await api.dieInstance.create({ sectionId: dieId, makerDieNo: "UP-1" });
    const seeded = await seedCandidate(env, companyId, "die_copies", [
      { state: "ready_update", matchId: copy.id, values: { series: "R", sectionCode: "3800", makerDieNo: "UP-1", status: "on_trial", _ids: { sectionCode: dieId } }, diff: { status: { live: "available", file: "on_trial" } } },
    ]);
    expect((await mergeAll(api)).state).toBe("done_with_holds");
    expect((await candidateRow(env, seeded.candidateId)).reasonDetail).toBe(
      "File row 1: status on_trial cannot come from a file. Use available, at_nitriding or retired, or skip the row.",
    );
    expect(await auditRows(env, companyId, "die_instance.update")).toHaveLength(0);
  });
});

describe("an alias that is a name (B13)", () => {
  test("a customer alias equal to another customer's name is refused naming its file row", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const big = await api.customer.create({ name: "Shree Ram Aluminium Pvt Ltd" });
    await api.customer.create({ name: "Shree Ram" });
    const seeded = await seedCandidate(env, companyId, "customer_aliases", [
      { values: { customer: "Shree Ram Aluminium Pvt Ltd", alias: "SRA", _ids: { customer: big.id } } },
      { values: { customer: "Shree Ram Aluminium Pvt Ltd", alias: "Shree Ram", _ids: { customer: big.id } } },
    ]);
    expect((await mergeAll(api)).state).toBe("done_with_holds");
    expect((await candidateRow(env, seeded.candidateId)).reasonDetail).toBe("File row 2: Shree Ram is already the name of Shree Ram. Skip the row.");
  });

  test("a customer deleted since the dry run holds the candidate with its name (design fix M1)", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const made = await api.customer.create({ name: "Fortune Aluminium" });
    const seeded = await seedCandidate(env, companyId, "customer_aliases", [
      { values: { customer: "Fortune Aluminium", alias: "FORTUNE", _ids: { customer: made.id } } },
    ]);
    const { customer } = await import("@orrn/db/schema/customers");
    const { eq } = await import("drizzle-orm");
    await env.db.update(customer).set({ deletedAt: new Date() }).where(eq(customer.id, made.id));
    expect((await mergeAll(api)).state).toBe("done_with_holds");
    expect(await candidateRow(env, seeded.candidateId)).toMatchObject({ state: "held", reasonCode: "customer_missing", reasonDetail: "Fortune Aluminium" });
  });

  test("a customer alias that is another customer's name in a later chunk holds the candidate before any alias is added", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const big = await api.customer.create({ name: "Jay Ambe Extrusion" });
    await api.customer.create({ name: "Jay Ambe" });
    // 501 aliases: chunk 1 takes 500, the clash is row 501.
    const rows = Array.from({ length: 501 }, (_, i) => ({
      values: { customer: "Jay Ambe Extrusion", alias: i === 500 ? "Jay Ambe" : `JAE ${i}`, _ids: { customer: big.id } },
    }));
    const seeded = await seedCandidate(env, companyId, "customer_aliases", rows);
    expect((await mergeAll(api)).state).toBe("done_with_holds");
    expect((await candidateRow(env, seeded.candidateId)).reasonDetail).toBe("File row 501: Jay Ambe is already the name of Jay Ambe. Skip the row.");
    expect((await stagedRows(env, seeded.candidateId)).filter((r) => r.mergeState !== "open")).toHaveLength(0);
    const { customerAlias } = await import("@orrn/db/schema/customers");
    const { eq } = await import("drizzle-orm");
    expect(await env.db.select().from(customerAlias).where(eq(customerAlias.customerId, big.id))).toHaveLength(0);
  });

  test("a vendor alias that is another vendor's name in a later chunk holds the candidate before any alias is added", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const v = await api.vendor.create({ name: "Om Metals" });
    await api.vendor.create({ name: "Om Scrap" });
    const rows = Array.from({ length: 21 }, (_, i) => ({ values: { vendor: "Om Metals", alias: i === 20 ? "om scrap" : `OM ${i}`, _ids: { vendor: v.id } } }));
    const seeded = await seedCandidate(env, companyId, "vendor_aliases", rows);
    expect((await mergeAll(api)).state).toBe("done_with_holds");
    expect((await candidateRow(env, seeded.candidateId)).reasonDetail).toBe("File row 21: om scrap is already the name of Om Scrap. Skip the row.");
    expect((await api.vendor.get({ id: v.id })).aliases).toHaveLength(0);
  });

  test("a vendor alias equal to the vendor's own name adds nothing and is not a failure", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const v = await api.vendor.create({ name: "Mahadev Scrap" });
    const seeded = await seedCandidate(env, companyId, "vendor_aliases", [
      { values: { vendor: "Mahadev Scrap", alias: "MAHADEV SCRAP", _ids: { vendor: v.id } } },
      { values: { vendor: "Mahadev Scrap", alias: "Mahadev", _ids: { vendor: v.id } } },
    ]);
    expect((await mergeAll(api)).state).toBe("done");
    const rows = await stagedRows(env, seeded.candidateId);
    expect(rows.map((r) => [r.committedType, r.mergeState])).toEqual([
      ["vendor", "written"],
      ["vendor_alias", "written"],
    ]);
    expect((await api.vendor.get({ id: v.id })).aliases.map((a) => a.alias)).toEqual(["Mahadev"]);
  });
});

describe("names and sections added since the dry run (Bm2, Bm8)", () => {
  test("a refused customer row is named by its file row even when earlier rows were left out", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    await api.customer.create({ name: "Known Alu" });
    const seeded = await seedCandidate(env, companyId, "customers", [
      { values: { name: "Known Alu" } },
      { values: { name: "Good Alu" } },
      { values: { name: "Bad Mail Alu", email: "nope" } },
    ]);
    expect((await mergeAll(api)).state).toBe("done_with_holds");
    expect((await candidateRow(env, seeded.candidateId)).reasonDetail).toBe("File row 3, email: Invalid email address");
  });

  test("a section added since the dry run is recorded against, not added again", async () => {
    const { companyId } = await env.seedCompany();
    const api = await adminApi(companyId);
    const seeded = await seedCandidate(env, companyId, "dies", [
      { values: { series: "R", sectionCode: "ABC-12", weightMinG: 1000, weightMaxG: 1100 } },
      { values: { series: "R", sectionCode: "ABC-13", weightMinG: 1000, weightMaxG: 1100 } },
    ]);
    const added = await env.seedDie(companyId, { series: "r", sectionCode: "abc-12" });
    expect((await mergeAll(api)).state).toBe("done");
    const rows = await stagedRows(env, seeded.candidateId);
    expect(rows[0]!.committedId).toBe(added);
    const { die } = await import("@orrn/db/schema/catalog");
    const { eq } = await import("drizzle-orm");
    expect(await env.db.select().from(die).where(eq(die.companyId, companyId))).toHaveLength(2);
  });
});
