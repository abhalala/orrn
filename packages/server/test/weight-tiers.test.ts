/**
 * Tiers (owner, 2026-12-17): a tier is a weight range of a section (wall + kg per 12 ft), lightest
 * first. Walls finer than 0.1 mm, a guessed range that is never shown as a tier, which tier a packed
 * bundle or a weighed copy falls in, and nothing that ever blocks packing. All figures are made up.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { auditLog, die, dieBand, dieInstance, dieWeightReading, pressLine, salesOrderLine } from "@orrn/db/schema";
import { and, desc, eq, sql } from "drizzle-orm";

import { createTestEnv, type TestEnv } from "./harness";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(async () => {
  await env.dispose();
});

/** A section whose own range is only a guess (5.000 to 9.000), as an import leaves it. */
async function plant(over: Parameters<TestEnv["seedDie"]>[1] = {}) {
  const { companyId } = await env.seedCompany({ settings: { dieRoom: { newCopyOnTrial: false } } });
  const sectionId = await env.seedDie(companyId, { series: "Demo", sectionCode: "90001", weightMinG: 5_000, weightMaxG: 9_000, rangeDeclared: false, ...over });
  const owner = env.caller({ role: "owner", companyId });
  const range = (wallHundredthMm: number, weightMinG: number, weightMaxG: number) => owner.die.bands.create({ sectionId, wallHundredthMm, weightMinG, weightMaxG });
  const pack = async (kgPer12: number) => {
    const res = await owner.bundle.createReceipt({ dieId: sectionId, unit: "pcs", rows: [{ quantity: 10, weightG: kgPer12 * 10, lengthMm: 3_658 }] });
    return owner.bundle.getBySerial({ serial: res.bundles[0]!.serial });
  };
  const weigh = async (kgPer12ftMilli: number, n: number, values: Partial<typeof dieInstance.$inferInsert> = {}) => {
    const id = crypto.randomUUID();
    await env.db.insert(dieInstance).values({ id, companyId, sectionId, seqNo: n, code: `90001-${n}`, ...values });
    await env.db.insert(dieWeightReading).values({ id: crypto.randomUUID(), companyId, dieInstanceId: id, kgPer12ftMilli, readAt: new Date() });
    return id;
  };
  return { companyId, sectionId, owner, range, pack, weigh };
}

describe("walls finer than 0.1 mm", () => {
  test("0.65 and 0.75 mm are stored exactly; the rounded tenths stay for older apps", async () => {
    const p = await plant();
    await p.range(75, 2_200, 2_500);
    const { id } = await p.range(65, 2_000, 2_200);
    const [row] = await env.db.select().from(dieBand).where(eq(dieBand.id, id));
    expect(row).toMatchObject({ wallTenthMm: 7, wallHundredthMm: 65 });
    const list = await p.owner.die.bands.list({ sectionId: p.sectionId });
    expect(list.bands.map((b) => [b.wallHundredthMm, b.weightMinG])).toEqual([[65, 2_000], [75, 2_200]]);
  });

  test("a range from before the change, and a wall sent in tenths, read as before", async () => {
    const p = await plant();
    await env.db.insert(dieBand).values({ id: crypto.randomUUID(), companyId: p.companyId, sectionId: p.sectionId, wallTenthMm: 12, weightMinG: 3_000, weightMaxG: 3_300 });
    await p.owner.die.bands.create({ sectionId: p.sectionId, wallTenthMm: 15, weightMinG: 4_000, weightMaxG: 4_300 });
    const list = await p.owner.die.bands.list({ sectionId: p.sectionId });
    expect(list.bands.map((b) => [b.wallTenthMm, b.wallHundredthMm])).toEqual([[12, 120], [15, 150]]);
    await expect(p.owner.die.bands.create({ sectionId: p.sectionId, weightMinG: 1, weightMaxG: 2 } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("an older app that sends the rounded tenths back does not lose the exact wall", async () => {
    const p = await plant();
    const { id } = await p.range(65, 2_000, 2_200);
    await p.owner.die.bands.update({ id, wallTenthMm: 7, weightMinG: 2_000, weightMaxG: 2_300 });
    expect((await env.db.select().from(dieBand).where(eq(dieBand.id, id)))[0]).toMatchObject({ wallHundredthMm: 65, weightMaxG: 2_300 });
    await p.owner.die.bands.update({ id, wallTenthMm: 9, weightMinG: 2_000, weightMaxG: 2_300 });
    expect((await env.db.select().from(dieBand).where(eq(dieBand.id, id)))[0]).toMatchObject({ wallTenthMm: 9, wallHundredthMm: 90 });
  });

  test("the duplicate message names the exact wall", async () => {
    const p = await plant();
    await p.range(65, 2_000, 2_200);
    await expect(p.range(65, 2_000, 2_200)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("at 0.65 mm") });
  });

  test("a section's own wall takes hundredths too", async () => {
    const p = await plant();
    const { id } = await p.owner.die.create({ series: "Demo", sectionCode: "90002", dimensions: {}, weightMinG: 1_000, weightMaxG: 1_200, wallHundredthMm: 65 });
    expect((await p.owner.die.get({ id })).wallHundredthMmEffective).toBe(65);
    await p.owner.die.update({ id, series: "Demo", sectionCode: "90002", dimensions: {}, weightMinG: 1_000, weightMaxG: 1_200, name: "Renamed", wallTenthMm: 7 });
    expect(await p.owner.die.get({ id })).toMatchObject({ name: "Renamed", wallHundredthMm: 65 });
  });
});

describe("a guessed range is never shown", () => {
  test("with no stated range the section, its bundles, its copies and the stock page show none", async () => {
    const p = await plant();
    const copyId = await p.weigh(6_000, 1);
    const list = (await p.owner.die.list({})).items[0]!;
    expect(list).toMatchObject({ weightMinG: 0, weightMaxG: 0, tiers: [], rangeDeclared: false, worstTone: "none" });
    expect(await p.owner.die.get({ id: p.sectionId })).toMatchObject({ weightMinG: 0, weightMaxG: 0, tiers: [] });
    expect((await p.owner.dieInstance.get({ id: copyId }))).toMatchObject({ tone: "none", position: null, pctTenth: null, band: { text: "" }, fit: { state: "unknown", count: 0 } });
    expect((await p.owner.dieInstance.list({})).items[0]).toMatchObject({ bandText: "", bandMinG: 0, position: null, fit: { count: 0 } });
    // Packing goes through, with no verdict.
    const packed = await p.pack(6_000);
    expect(packed.band).toMatchObject({ source: null, minG: null, position: null, tone: "none", fit: { state: "unknown", count: 0 } });
    expect(packed.die).toMatchObject({ weightMinG: 0, weightMaxG: 0 });
    expect((await p.owner.bundle.stockSummary({})).items[0]).toMatchObject({ dieWeightMinG: 0, dieWeightMaxG: 0 });
    // No surface carries the guess itself.
    for (const shown of [list, packed, await p.owner.bundle.stockSummary({}), await p.owner.dieInstance.get({ id: copyId })]) {
      expect(JSON.stringify(shown)).not.toMatch(/"(?:weight|band|dieWeight)?(?:Min|Max|min|max)G":(?:5000|9000)\b/);
    }
  });

  test("a guess never blocks a real range with the same figures, and never becomes tier 1", async () => {
    const p = await plant();
    await p.range(100, 5_000, 9_000);
    await p.range(120, 9_500, 9_900);
    const got = await p.owner.die.get({ id: p.sectionId });
    expect(got.tiers.map((t) => [t.tier, t.weightMinG])).toEqual([[1, 5_000], [2, 9_500]]);
  });

  test("a person who types a range makes it a tier; an unrelated edit does not", async () => {
    const p = await plant();
    const edit = { id: p.sectionId, series: "Demo", sectionCode: "90001", dimensions: {} };
    await p.owner.die.update({ ...edit, name: "Renamed" }); // no range sent
    await p.owner.die.update({ ...edit, name: "Again", weightMinG: 5_000, weightMaxG: 9_000 }); // an older app echoes it
    expect(await p.owner.die.get({ id: p.sectionId })).toMatchObject({ name: "Again", rangeDeclared: false, tiers: [] });
    expect((await env.db.select().from(die).where(eq(die.id, p.sectionId)))[0]).toMatchObject({ weightMinG: 5_000, weightMaxG: 9_000 });
    await p.owner.die.update({ ...edit, weightMinG: 6_100, weightMaxG: 6_300 });
    expect(await p.owner.die.get({ id: p.sectionId })).toMatchObject({ rangeDeclared: true, weightMinG: 6_100, tiers: [{ tier: 1, id: null }] });
    await expect(p.owner.die.update({ ...edit, weightMinG: 6_100 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  test("a range typed into the form that equals the hidden guess is stated", async () => {
    const p = await plant();
    await p.owner.die.update({ id: p.sectionId, series: "Demo", sectionCode: "90001", dimensions: {}, weightMinG: 5_000, weightMaxG: 9_000, rangeStated: true });
    expect(await p.owner.die.get({ id: p.sectionId })).toMatchObject({ rangeDeclared: true, tiers: [{ tier: 1, weightMinG: 5_000, weightMaxG: 9_000 }] });
  });

  test("an import may update a die without its weights; one weight alone is refused", async () => {
    const p = await plant({ weightMinG: 0, weightMaxG: 0 });
    const row = { existingId: p.sectionId, series: "Demo", sectionCode: "90001" };
    await p.owner.die.processImport({ newRows: [], updatedRows: [{ ...row, name: "Only a name" }] });
    expect(await p.owner.die.get({ id: p.sectionId })).toMatchObject({ name: "Only a name", rangeDeclared: false, tiers: [] });
    await expect(p.owner.die.processImport({ newRows: [], updatedRows: [{ ...row, weightMinG: 2_000 }] })).rejects.toThrow("Enter both the min and the max weight");
  });

  test("a range a person imports is stated, even when it equals the guess", async () => {
    const p = await plant();
    const row = { existingId: p.sectionId, series: "Demo", sectionCode: "90001", weightMinG: 5_000, weightMaxG: 9_000 };
    await p.owner.die.processImport({ newRows: [], updatedRows: [{ ...row, rangeStated: false, name: "Only a name" }] });
    expect(await p.owner.die.get({ id: p.sectionId })).toMatchObject({ name: "Only a name", tiers: [] });
    await p.owner.die.processImport({ newRows: [], updatedRows: [row] });
    expect((await p.owner.die.get({ id: p.sectionId })).tiers).toMatchObject([{ tier: 1, weightMinG: 5_000, weightMaxG: 9_000 }]);
  });

  test("an import row with the 1 to 500000 stand-in, or marked as not stated, is saved as not known", async () => {
    const p = await plant();
    const row = (sectionCode: string, weightMinG: number, weightMaxG: number, rangeStated?: boolean) => ({
      series: "Demo", sectionCode, dimensions: {}, weightMinG, weightMaxG, ...(rangeStated === undefined ? {} : { rangeStated }),
    });
    const newRows = [row("90011", 1, 500_000), row("90012", 1, 500_000, true), row("90013", 3_000, 3_300, false), row("90014", 3_000, 3_300), row("90015", 3_000, 3_300, true)];
    // The check hands the rows back for the import: the mark has to survive it.
    const { validRows } = await p.owner.die.validateImport(newRows);
    const { ids } = await p.owner.die.processImport({ newRows: validRows, updatedRows: [] });
    const declared = async (id: string) => (await env.db.select({ d: die.rangeDeclared }).from(die).where(eq(die.id, id)))[0]!.d;
    expect(await Promise.all(ids.map(declared))).toEqual([false, false, false, true, true]);
    expect((await p.owner.die.get({ id: ids[0]! })).tiers).toEqual([]);

    // The same stand-in brought in by an update takes the mark off a range that was stated.
    const update = (over: object) => p.owner.die.processImport({ newRows: [], updatedRows: [{ existingId: ids[3]!, series: "Demo", sectionCode: "90014", weightMinG: 1, weightMaxG: 500_000, ...over }] });
    await update({});
    expect(await declared(ids[3]!)).toBe(false);
    await update({ weightMinG: 3_000, weightMaxG: 3_300 });
    expect(await declared(ids[3]!)).toBe(true);
    await update({ rangeStated: false });
    expect(await declared(ids[3]!)).toBe(false);
  });

  test("the stand-in typed on the die form is not a range either", async () => {
    const p = await plant();
    const base = { series: "Demo", sectionCode: "90021", dimensions: {}, weightMinG: 1, weightMaxG: 500_000 };
    const { id } = await p.owner.die.create(base);
    expect(await p.owner.die.get({ id })).toMatchObject({ rangeDeclared: false, tiers: [] });
    await p.owner.die.update({ ...base, id, rangeStated: true });
    expect(await p.owner.die.get({ id })).toMatchObject({ rangeDeclared: false, tiers: [] });
  });

  test("a range stated by mistake can be set back to not known; leaving the weights out alone changes nothing", async () => {
    const p = await plant({ rangeDeclared: true });
    const base = { id: p.sectionId, series: "Demo", sectionCode: "90001", dimensions: {} };
    await p.owner.die.update(base);
    expect(await p.owner.die.get({ id: p.sectionId })).toMatchObject({ rangeDeclared: true, weightMinG: 5_000 });
    await p.owner.die.update({ ...base, rangeStated: false });
    expect(await p.owner.die.get({ id: p.sectionId })).toMatchObject({ rangeDeclared: false, weightMinG: 0, weightMaxG: 0, tiers: [] });
    const [last] = await env.db.select().from(auditLog).where(and(eq(auditLog.companyId, p.companyId), eq(auditLog.action, "die.update"))).orderBy(desc(auditLog.at), desc(sql`rowid`)).limit(1);
    expect(last!.meta).toMatchObject({ rangeDeclared: false });
  });

  test("the drift answer never carries the guess", async () => {
    const p = await plant();
    await p.weigh(6_000, 1);
    expect((await p.owner.dieInstance.drift({ sectionId: p.sectionId })).section).toMatchObject({ weightMinG: 0, weightMaxG: 0 });
  });

  test("a die made by a bundle import has a guessed range", async () => {
    const p = await plant();
    await p.owner.bundle.bulkImport({ rows: [{ dieSeries: "Demo", dieSectionCode: "90009", quantity: 10, weightG: 20_000, lengthMm: 3_658 }] });
    const [made] = await env.db.select().from(die).where(and(eq(die.companyId, p.companyId), eq(die.sectionCode, "90009")));
    expect(made).toMatchObject({ rangeDeclared: false });
  });

  test("an order by pieces asks for the kg until a range is known, then starts from tier 1", async () => {
    const p = await plant();
    const ask = { sectionId: p.sectionId, cutLengthMm: 3_658, qtyBasis: "pcs" as const, pcs: 10 };
    await expect(p.owner.orders.quote(ask)).rejects.toThrow("No known weight for 90001; enter the kg");
    await p.range(75, 2_200, 2_500);
    await p.range(65, 2_000, 2_200);
    expect(await p.owner.orders.quote(ask)).toMatchObject({ rangeKnown: true, basisMilli: 2_000 }); // tier 1's start
  });
});

describe("an order for a die with no known weight range", () => {
  const FT12 = 3_658;
  for (const [name, over] of [
    ["nothing known (0/0)", { weightMinG: 0, weightMaxG: 0 }],
    ["an import's stand-in (1 to 500000)", { weightMinG: 1, weightMaxG: 500_000 }],
    ["a guess off packed bundles", { weightMinG: 5_000, weightMaxG: 9_000 }],
    ["a stated 0/0", { weightMinG: 0, weightMaxG: 0, rangeDeclared: true }],
  ] as const) {
    test(`${name}: pieces ask for the kg; kg is saved with no pieces and no weight basis`, async () => {
      const p = await plant(over);
      const customerId = await env.seedCustomer(p.companyId);
      const order = (line: Record<string, unknown>) =>
        p.owner.orders.create({ customerId, poNumber: "P-9", orderDate: "2026-04-05", lines: [{ sectionId: p.sectionId, cutLengthMm: FT12, tierRank: 1, ...line }] } as never);
      await expect(order({ qtyBasis: "pcs", pcs: 1_000 })).rejects.toThrow("No known weight for 90001; enter the kg");
      expect(await p.owner.orders.quote({ sectionId: p.sectionId, cutLengthMm: FT12, qtyBasis: "kg", kgG: 500_000 })).toMatchObject({ kgG: 500_000, pcs: null, impliedG: null, basisMilli: null, weightBasis: null, rangeKnown: false });
      const { id } = await order({ qtyBasis: "kg", kgG: 500_000 });
      const [line] = await env.db.select().from(salesOrderLine).where(eq(salesOrderLine.salesOrderId, id));
      expect(line).toMatchObject({ qtyBasis: "kg", kgG: 500_000, pcs: null, impliedG: null, kgPer12ftMilli: null, bandStartMilli: null, weightBasis: null });
      // Nothing waits for the die to be weighed: the order is confirmed and edited by kg.
      await p.owner.orders.confirm({ id });
      const { order: o } = await p.owner.orders.get({ id });
      expect(o.status).toBe("confirmed");
      await p.owner.orders.update({ id, serverSeq: o.serverSeq, lines: [{ id: line!.id, sectionId: p.sectionId, cutLengthMm: FT12, qtyBasis: "kg", kgG: 600_000 }] } as never);
      expect((await env.db.select().from(salesOrderLine).where(eq(salesOrderLine.salesOrderId, id)))[0]).toMatchObject({ kgG: 600_000, pcs: null, kgPer12ftMilli: null });
    });
  }

  test("once the die is weighed or its range is known, the line reads its basis again", async () => {
    const p = await plant({ weightMinG: 0, weightMaxG: 0 });
    const customerId = await env.seedCustomer(p.companyId);
    const { id } = await p.owner.orders.create({ customerId, poNumber: "P-1", orderDate: "2026-04-05", lines: [{ sectionId: p.sectionId, cutLengthMm: FT12, tierRank: 1, qtyBasis: "kg", kgG: 20_000 }] });
    await p.owner.orders.confirm({ id }); // a line with no pieces and no weight basis is complete
    const lineOf = async () => (await env.db.select().from(salesOrderLine).where(eq(salesOrderLine.salesOrderId, id)))[0]!;
    const line = await lineOf();
    const ask = { lineId: line.id, sectionId: p.sectionId, cutLengthMm: FT12, qtyBasis: "kg" as const, kgG: 20_000 };
    await p.weigh(2_000, 1);
    expect(await p.owner.orders.quote(ask)).toMatchObject({ locked: false, basisMilli: 2_000, weightBasis: "copy_current", pcs: 10 });
    // A plan made meanwhile counts pieces from the weight known now.
    const start = Date.now();
    const plan = await p.owner.plans.create({ windowStart: start, windowEnd: start + 3_600_000, dies: [{ sectionId: p.sectionId, lines: [{ salesOrderLineId: line.id, kgG: 10_000 }] }] });
    expect((await p.owner.plans.get({ id: plan.id })).lines[0]).toMatchObject({ pcs: 5 });
    await p.owner.orders.repriceWeight({ lineId: line.id });
    expect(await lineOf()).toMatchObject({ kgPer12ftMilli: 2_000, weightBasis: "copy_current", pcs: 10, kgG: 20_000 });
  });

  test("a basis of 0 saved before this is read again too, and an edit fills it in", async () => {
    const p = await plant({ weightMinG: 0, weightMaxG: 0 });
    const customerId = await env.seedCustomer(p.companyId);
    const { id } = await p.owner.orders.create({ customerId, orderDate: "2026-04-05", lines: [{ sectionId: p.sectionId, cutLengthMm: FT12, qtyBasis: "kg", kgG: 20_000 }] });
    await env.db.update(salesOrderLine).set({ kgPer12ftMilli: 0, bandStartMilli: 0, pcs: 0, impliedG: 0, weightBasis: "band_start" }).where(eq(salesOrderLine.salesOrderId, id));
    await p.weigh(2_000, 1);
    const order = await p.owner.orders.get({ id });
    const line = order.lines[0]!;
    await p.owner.orders.update({ id, serverSeq: order.order.serverSeq, lines: [{ id: line.lineId, sectionId: p.sectionId, cutLengthMm: FT12, qtyBasis: "kg", kgG: 30_000 }] } as never);
    expect((await env.db.select().from(salesOrderLine).where(eq(salesOrderLine.salesOrderId, id)))[0]).toMatchObject({ kgPer12ftMilli: 2_000, pcs: 15, kgG: 30_000, weightBasis: "copy_current" });
  });
});

describe("an order line saved on a stand-in range (a basis of 1) before this rule", () => {
  const FT12 = 3_658;
  async function oldLine(line: Partial<typeof salesOrderLine.$inferInsert>) {
    const p = await plant({ weightMinG: 1, weightMaxG: 500_000 });
    const customerId = await env.seedCustomer(p.companyId);
    const { id } = await p.owner.orders.create({ customerId, poNumber: "P-1", orderDate: "2026-04-05", lines: [{ sectionId: p.sectionId, cutLengthMm: FT12, tierRank: 1, qtyBasis: "kg", kgG: 20_000 }] });
    await p.owner.orders.confirm({ id });
    await env.db.update(salesOrderLine).set({ kgPer12ftMilli: 1, bandStartMilli: 1, pcs: 20_000, impliedG: 20_000, weightBasis: "band_start", ...line }).where(eq(salesOrderLine.salesOrderId, id));
    const lineOf = async () => (await env.db.select().from(salesOrderLine).where(eq(salesOrderLine.salesOrderId, id)))[0]!;
    const save = async (fields: Record<string, unknown>) =>
      p.owner.orders.update({ id, serverSeq: (await p.owner.orders.get({ id })).order.serverSeq, note: "Call first", lines: [{ id: (await lineOf()).id, sectionId: p.sectionId, cutLengthMm: FT12, ...fields }] } as never);
    return { p, id, lineOf, save };
  }
  const start = Date.now();
  const released = async (o: Awaited<ReturnType<typeof oldLine>>) => {
    await env.db.insert(pressLine).values({ id: crypto.randomUUID(), companyId: o.p.companyId, code: "P1", name: "Press 1" });
    const plan = await o.p.owner.plans.create({ windowStart: start, windowEnd: start + 3_600_000, dies: [{ sectionId: o.p.sectionId, lines: [{ salesOrderLineId: (await o.lineOf()).id, kgG: 10_000 }] }] });
    await o.p.owner.plans.release({ id: plan.id });
  };

  test("a kg line on a released plan: another edit of its order is saved, and the made-up pieces go", async () => {
    const o = await oldLine({});
    await released(o);
    await o.save({ qtyBasis: "kg", kgG: 20_000 });
    expect(await o.lineOf()).toMatchObject({ kgG: 20_000, pcs: null, kgPer12ftMilli: null });
    await expect(o.save({ qtyBasis: "kg", kgG: 25_000 })).rejects.toThrow("is on a released press plan");
  });

  test("a pieces line nobody touched stays as it was; a changed one asks for the kg", async () => {
    const o = await oldLine({ qtyBasis: "pcs", pcs: 500, kgG: 500, impliedG: 500 });
    await o.save({ qtyBasis: "pcs", pcs: 500, weightBasis: "copy_current" });
    expect(await o.lineOf()).toMatchObject({ qtyBasis: "pcs", pcs: 500, kgG: 500, kgPer12ftMilli: 1 });
    await expect(o.save({ qtyBasis: "pcs", pcs: 600 })).rejects.toThrow("No known weight for 90001; enter the kg");
    await o.p.weigh(2_000, 1);
    await o.save({ qtyBasis: "pcs", pcs: 500 });
    expect(await o.lineOf()).toMatchObject({ pcs: 500, kgG: 1_000_109, kgPer12ftMilli: 2_000 });
  });

  test("the lines offered for a plan never count pieces from it", async () => {
    const o = await oldLine({});
    const offered = async () => (await o.p.owner.plans.openLinesForDies({ dieIds: [o.p.sectionId] })).lines[0];
    expect(await offered()).toMatchObject({ planableG: 20_000, planablePcs: null });
    await o.p.weigh(2_000, 1);
    expect(await offered()).toMatchObject({ planablePcs: 10 });
  });

  test("a plan of a line whose section was deleted since is still read", async () => {
    const o = await oldLine({});
    const plan = await o.p.owner.plans.create({ windowStart: start, windowEnd: start + 3_600_000, dies: [{ sectionId: o.p.sectionId, lines: [{ salesOrderLineId: (await o.lineOf()).id, kgG: 10_000 }] }] });
    await env.db.insert(pressLine).values({ id: crypto.randomUUID(), companyId: o.p.companyId, code: "P1", name: "Press 1" });
    await env.db.update(die).set({ deletedAt: new Date() }).where(eq(die.id, o.p.sectionId));
    const failed = await o.p.owner.plans.release({ id: plan.id }).then(() => "", (e: Error) => e.message);
    expect(failed).not.toBe("Section not found");
  });
});

describe("which tier a weight falls in", () => {
  async function withTiers() {
    const p = await plant();
    await p.range(120, 3_000, 3_300);
    await p.range(65, 2_000, 2_200);
    await p.range(75, 2_200, 2_500);
    return p;
  }

  test("a packed bundle: in a tier, lighter, heavier, or in the gap between two", async () => {
    const p = await withTiers();
    const at = async (kg: number) => (await p.pack(kg)).band;
    expect(await at(2_100)).toMatchObject({ source: "tier", minG: 2_000, maxG: 2_200, position: "in", tone: "none", fit: { state: "in", tiers: [1], count: 3 } });
    expect(await at(2_400)).toMatchObject({ fit: { state: "in", tiers: [2], ranges: [{ wallHundredthMm: 75, weightMinG: 2_200 }] } });
    expect(await at(1_800)).toMatchObject({ source: null, position: "below", fit: { state: "below", tiers: [1] } });
    expect(await at(3_600)).toMatchObject({ source: null, position: "above", fit: { state: "above", tiers: [3] } });
    expect(await at(2_700)).toMatchObject({ source: null, position: null, fit: { state: "between", tiers: [2, 3] } });
    expect((await p.owner.bundle.previewLine({ dieId: p.sectionId, pcs: 10, weightG: 24_000, lengthMm: 3_658 })).fit).toMatchObject({ state: "in", tiers: [2] });
    // Nothing above changed what is billed: the Range /12' text is worked out as before.
    expect((await p.pack(2_100)).range12ft).toBe(2.1);
  });

  test("ranges that overlap, or share their kg at two walls, are all named, always in the same order", async () => {
    const p = await plant();
    await p.range(110, 2_500, 2_700);
    await p.range(100, 2_500, 2_700);
    await p.range(130, 2_600, 2_900);
    expect((await p.pack(2_650)).band.fit).toMatchObject({ state: "in", tiers: [1, 2, 3], ranges: [{ wallHundredthMm: 100 }, { wallHundredthMm: 110 }, { wallHundredthMm: 130 }] });
  });

  test("a worn copy moves to a heavier tier by its reading; adding a copy changes no other copy", async () => {
    const p = await withTiers();
    const first = await p.weigh(2_100, 1, { tierRank: 1 });
    const before = await env.db.select().from(dieInstance).where(eq(dieInstance.id, first));
    expect((await p.owner.dieInstance.get({ id: first })).fit).toMatchObject({ state: "in", tiers: [1] });

    const made = await p.owner.dieInstance.create({ sectionId: p.sectionId, tierRank: 1 });
    expect(await env.db.select().from(dieInstance).where(eq(dieInstance.id, first))).toEqual(before);
    expect((await p.owner.dieInstance.get({ id: made.id })).fit).toMatchObject({ state: "unknown", count: 3 }); // not weighed yet

    await env.db.insert(dieWeightReading).values({ id: crypto.randomUUID(), companyId: p.companyId, dieInstanceId: first, kgPer12ftMilli: 2_300, readAt: new Date(Date.now() + 1_000) });
    expect((await p.owner.dieInstance.get({ id: first })).fit).toMatchObject({ state: "in", tiers: [2] });
    expect((await p.owner.dieInstance.list({})).items.map((i) => i.fit.tiers)).toEqual([[2], []]);
  });

  test("a section with one stated range and no other keeps the verdict it had", async () => {
    const p = await plant({ rangeDeclared: true, weightMinG: 2_000, weightMaxG: 2_200 });
    expect((await p.pack(2_100)).band).toMatchObject({ source: "section", bandStartMilli: 2_000, tone: "green", percentTenths: 50, fit: { state: "in", tiers: [1], count: 1 } });
  });

  test("a stated section range with heavier tiers: a good heavy bundle or die is its tier, never a drift warning", async () => {
    const p = await plant({ rangeDeclared: true, weightMinG: 2_000, weightMaxG: 2_200 });
    await p.range(75, 2_300, 2_500);
    const heavy = await p.range(120, 3_000, 3_300);

    // Nobody picked a range: the weight names the tier.
    expect((await p.pack(3_100)).band).toMatchObject({ source: "tier", bandId: heavy.id, position: "in", tone: "none", percentTenths: null, fit: { tiers: [3] } });
    // Past the section's own range but short of the next tier: between the two, and the drift still shows.
    expect((await p.pack(2_250)).band).toMatchObject({ source: "section", position: "above", tone: "red", percentTenths: 125, fit: { state: "between", tiers: [1, 2] } });
    expect((await p.pack(3_600)).band).toMatchObject({ source: null, position: "above", tone: "none", fit: { state: "above", tiers: [3] } });
    const loose = await p.weigh(3_100, 1);
    expect(await p.owner.dieInstance.get({ id: loose })).toMatchObject({ position: "in", tone: "none", pctTenth: null, fit: { tiers: [3] } });
    const heaviest = await p.weigh(3_600, 2);
    const { items } = await p.owner.dieInstance.drift({ sectionId: p.sectionId });
    expect(items.find((i) => i.dieInstanceId === heaviest)).toMatchObject({ band: "above", offBandMilli: 300, tone: "none" });

    // Inside the section's own range nothing changes: drift from its start, as before.
    expect((await p.pack(2_190)).band).toMatchObject({ source: "section", tone: "amber", percentTenths: 95, fit: { tiers: [1] } });

    // A die whose range somebody picked is judged against that range, so a worn one still warns.
    const picked = await p.weigh(3_400, 3, { bandId: heavy.id });
    expect(await p.owner.dieInstance.get({ id: picked })).toMatchObject({ position: "above", tone: "red", pctTenth: 133, fit: { state: "above", tiers: [3] } });
    expect((await p.owner.die.list({})).items[0]).toMatchObject({ worstTone: "red" });
  });

  test("on an edge two ranges share, the heavier tier has it and no drift shows against the lighter one", async () => {
    const p = await plant({ rangeDeclared: true, weightMinG: 2_000, weightMaxG: 2_200 });
    const next = await p.range(75, 2_200, 2_500);
    expect((await p.pack(2_200)).band).toMatchObject({ source: "tier", bandId: next.id, tone: "none", percentTenths: null, fit: { tiers: [2] }, wasTier: { tier: 1, seen: "range" } });
    const id = await p.weigh(2_200, 1);
    expect(await p.owner.dieInstance.get({ id })).toMatchObject({ tone: "none", pctTenth: null, position: "in", fit: { tiers: [2] } });
  });

  test("a die lighter than every known range says so, as its bundles do", async () => {
    const p = await withTiers();
    const id = await p.weigh(1_900, 1);
    expect(await p.owner.dieInstance.get({ id })).toMatchObject({ position: "below", tone: "none", fit: { state: "below" } });
    expect((await p.owner.dieInstance.drift({ sectionId: p.sectionId })).items[0]).toMatchObject({ band: "below", offBandMilli: -100 });
    expect((await p.pack(1_900)).band).toMatchObject({ position: "below" });
  });

  test("a section with one known range that nobody picked for the die: shown, with no drift", async () => {
    const p = await plant();
    await p.range(75, 2_200, 2_500);
    const id = await p.weigh(2_480, 1);
    expect(await p.owner.dieInstance.get({ id })).toMatchObject({ position: "in", tone: "none", pctTenth: null, band: { weightMinG: 2_200 }, fit: { tiers: [1] } });
    expect((await p.pack(2_480)).band).toMatchObject({ source: "tier", position: "in", tone: "none", fit: { tiers: [1] } });
  });

  test("a die added with no weight range is saved as not known, never with a stand-in range", async () => {
    const p = await plant();
    const { id } = await p.owner.die.create({ series: "Demo", sectionCode: "90077", dimensions: {} });
    expect(await p.owner.die.get({ id })).toMatchObject({ weightMinG: 0, weightMaxG: 0, rangeDeclared: false, tiers: [] });
    expect((await p.owner.bundle.previewLine({ dieId: id, pcs: 10, weightG: 21_000, lengthMm: 3_658 })).fit).toMatchObject({ state: "unknown", count: 0 });
    await expect(p.owner.die.create({ series: "Demo", sectionCode: "90078", dimensions: {}, weightMinG: 1_000 })).rejects.toThrow("Enter both the min and the max weight");
    await p.owner.die.update({ id, series: "Demo", sectionCode: "90077", dimensions: {}, weightMinG: 1_000, weightMaxG: 1_200 });
    expect(await p.owner.die.get({ id })).toMatchObject({ rangeDeclared: true, tiers: [{ tier: 1, weightMinG: 1_000, weightMaxG: 1_200 }] });
  });

  test("a die that has worn from a lighter tier into a heavier one says so, with no warning colour", async () => {
    const p = await plant({ rangeDeclared: true, weightMinG: 2_000, weightMaxG: 2_200 });
    const heavy = await p.range(75, 2_300, 2_500);
    const reading = (id: string, milli: number, at: number) =>
      env.db.insert(dieWeightReading).values({ id: crypto.randomUUID(), companyId: p.companyId, dieInstanceId: id, kgPer12ftMilli: milli, readAt: new Date(at) });
    const card = (id: string) => p.owner.dieInstance.get({ id });

    // An earlier reading shows it.
    const worn = await p.weigh(2_100, 1);
    expect((await card(worn)).wasTier).toBeNull();
    await reading(worn, 2_400, Date.now() + 5_000);
    expect(await card(worn)).toMatchObject({ tone: "none", pctTenth: null, fit: { tiers: [2] }, wasTier: { tier: 1, seen: "reading" } });
    expect((await p.owner.dieInstance.list({})).items.find((i) => i.id === worn)).toMatchObject({ tone: "none", wasTier: { tier: 1, seen: "reading" } });
    expect((await p.owner.die.get({ id: p.sectionId })).copies.find((c) => c.id === worn)).toMatchObject({ wasTier: { tier: 1, seen: "reading" } });
    const line = { dieId: p.sectionId, dieInstanceId: worn, pcs: 10, weightG: 24_000, lengthMm: 3_658 };
    expect(await p.owner.bundle.previewLine(line)).toMatchObject({ driftTone: "none", fit: { tiers: [2] }, wasTier: { tier: 1 } });

    // With no earlier reading, only the section's own range can be named: it is not said the die was there.
    const fresh = await p.weigh(2_400, 2);
    expect(await card(fresh)).toMatchObject({ wasTier: { tier: 1, seen: "range" }, tone: "none" });
    expect((await p.pack(2_400)).band).toMatchObject({ tone: "none", wasTier: { tier: 1, seen: "range" } });

    // Lighter than before, the same tier, or a range somebody picked (its drift shows instead): nothing to say.
    const lighter = await p.weigh(2_400, 3);
    await reading(lighter, 2_100, Date.now() + 5_000);
    expect((await card(lighter)).wasTier).toBeNull();
    const picked = await p.weigh(2_100, 4, { bandId: heavy.id });
    await reading(picked, 2_700, Date.now() + 5_000);
    expect(await card(picked)).toMatchObject({ tone: "red", wasTier: null });
  });

  test("where the section's own range is a guess, an earlier reading still shows the move; the guess is never named", async () => {
    const p = await withTiers();
    const id = await p.weigh(2_100, 1);
    await env.db.insert(dieWeightReading).values({ id: crypto.randomUUID(), companyId: p.companyId, dieInstanceId: id, kgPer12ftMilli: 3_600, readAt: new Date(Date.now() + 5_000) });
    expect(await p.owner.dieInstance.get({ id })).toMatchObject({ fit: { state: "above", tiers: [3] }, wasTier: { tier: 1, seen: "reading" } });
    expect((await p.owner.dieInstance.get({ id: await p.weigh(2_400, 2) })).wasTier).toBeNull();
    expect((await p.pack(2_400)).band.wasTier).toBeNull();
  });

  test("another plant's ranges never count", async () => {
    const p = await plant();
    const other = await plant();
    await env.db.insert(dieBand).values({ id: crypto.randomUUID(), companyId: other.companyId, sectionId: p.sectionId, wallTenthMm: 10, weightMinG: 2_000, weightMaxG: 2_200 });
    expect((await p.owner.die.get({ id: p.sectionId })).tiers).toEqual([]);
    expect((await p.owner.bundle.previewLine({ dieId: p.sectionId, pcs: 10, weightG: 21_000, lengthMm: 3_658 })).fit.count).toBe(0);
  });
});
