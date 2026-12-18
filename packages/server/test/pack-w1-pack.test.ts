/**
 * W1-PK-S: the hand pack path (FP-PK-01/02/03/05/10/14) on `bundle.createReceipt`, `bundle.previewLine`,
 * the stock views (FP-PK-08) and the ledger rows pack writes. The trolley (ageing) draw is a seam:
 * the `ageing_row` table ships with migration 0038 (W3-AG-C); rows are inserted here by hand until the ageing router lands.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import { auditLog, bundle, cast, customer, die, dieBand, dieInstance, melt, packReject, returnStream, salesOrderLine, stockLedger } from "@orrn/db/schema";
import { and, eq, sql } from "drizzle-orm";

import { createTestEnv, type TestEnv } from "./harness";
import { kg, NOON, salesHelpers, SLOW } from "./sales-fixture";

/** The Pack page's own pre-pick. Loaded by path at run time: the web app's source is outside this package's type check. */
const PACK_SOURCE_GATE = "../../../apps/web/src/features/pack/source-gate";
type PackSourceGate = {
  DEFAULT_SOURCE: { showLogo: boolean };
  preselectSource(choice: { showLogo: boolean }, lines: [], copies: readonly { id: string; status: string }[]): { dieInstanceId?: string };
};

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

const { plant, ledgerOf } = salesHelpers(() => env);

/**
 * A released trolley row as migration 0038 (W3-AG-C) ships it: a trolley, a released batch on it, one row.
 * Before 0038 this test created a seam table by hand; the columns pack reads are unchanged.
 */
async function ageingRow(companyId: string, dieId: string, pcs: number, lengthMm = 3_658) {
  const id = crypto.randomUUID();
  const trolleyId = crypto.randomUUID();
  const batchId = crypto.randomUUID();
  await env.db.run(sql`insert into trolley (id, company_id, code, status) values (${trolleyId}, ${companyId}, ${`T-${trolleyId.slice(0, 6)}`}, 'active')`);
  await env.db.run(
    sql`insert into ageing_batch (id, company_id, number, status, trolley_id) values (${batchId}, ${companyId}, ${`AG-${batchId.slice(0, 6)}`}, 'released', ${trolleyId})`,
  );
  await env.db.run(
    sql`insert into ageing_row (id, company_id, batch_id, die_id, length_mm, pcs, status) values (${id}, ${companyId}, ${batchId}, ${dieId}, ${lengthMm}, ${pcs}, 'released')`,
  );
  return id;
}

async function packedPcs(id: string) {
  const [r] = await env.db.all<{ packed_pcs: number }>(sql`select packed_pcs from ageing_row where id = ${id}`);
  return Number(r!.packed_pcs);
}

/** A scale on the plant's edge node (column ships with W1-SPOOL; added here when absent). */
async function configureScale(companyId: string) {
  const cols = await env.db.all<{ name: string }>(sql`pragma table_info(spool_deployment)`);
  if (!cols.some((c) => c.name === "scale_configured")) {
    await env.db.run(sql`alter table spool_deployment add column scale_configured integer not null default 0`);
  }
  const id = crypto.randomUUID();
  await env.db.run(sql`insert into spool_deployment (id, company_id, instance_id, status, subdomain, spool_domain,
      cf_tunnel_token_wrapped, shared_secret_hash, shared_secret_wrapped, capabilities, scale_configured)
    values (${id}, ${companyId}, ${id}, 'active', ${id}, ${`${id}.example`}, 'x', 'x', 'x', '[]', 1)`);
}

const row = (kgs: number, pcs = 10, mm = 3_658) => ({ quantity: pcs, weightG: kg(kgs), lengthMm: mm });

describe("createReceipt: hand path batch", () => {
  test("server kg/12ft, party numbers and the packed-for line are written per bundle", async () => {
    setClock(NOON);
    const p = await plant();
    const o = await p.order([{ dieId: p.dieA, kg: 500 }]);
    const res = await p.owner.bundle.createReceipt({
      dieId: p.dieA,
      unit: "pcs",
      locationId: p.yard,
      salesOrderLineId: o.lineIds[0],
      rows: [row(30), row(31.5, 12), row(29)],
    });
    expect(res.bundleCount).toBe(3);
    expect(res.bundles).toHaveLength(3);
    const rows = await env.db.select().from(bundle).where(eq(bundle.groupId, res.groupId));
    for (const b of rows) {
      const got = res.bundles.find((x) => x.id === b.id)!;
      expect(b.kgPer12ftMilli).toBe(got.kgPer12ftMilli);
      // 12 ft = 3657.6 mm; kg per piece scaled to 12 ft.
      const expected = Math.round(((b.weightG / b.quantity) * 3657.6) / b.lengthMm);
      expect(Math.abs((b.kgPer12ftMilli ?? 0) - expected)).toBeLessThanOrEqual(1);
      expect(b.packedSalesOrderLineId).toBe(o.lineIds[0]!);
      // No party policy: the party number is the serial.
      expect(b.partyNo).toBe(b.serial);
      expect(b.weightSource).toBe("manual");
      expect(b.showLogo).toBe(true);
    }
  }, SLOW);

  test("a section whose only copy waits for review packs: the Pack page names no copy by itself", async () => {
    setClock(NOON);
    const p = await plant();
    const copyId = crypto.randomUUID();
    await env.db.insert(dieInstance).values({ id: copyId, companyId: p.companyId, sectionId: p.dieA, code: "9001-1", seqNo: 1, status: "pending" });
    const input = { dieId: p.dieA, unit: "pcs" as const, locationId: p.yard, source: "plant_stock" as const, purchaseOrderRef: "16", rows: [row(30.75, 3), row(31.2, 3)] };
    // What the page used to send: refused, and nothing is written.
    await expect(p.owner.bundle.createReceipt({ ...input, dieInstanceId: copyId })).rejects.toThrow(/^Die copy 9001-1 is pending catalogue review/);
    expect(await env.db.select().from(bundle).where(eq(bundle.companyId, p.companyId))).toHaveLength(0);
    // What it sends now, from the same list the page reads.
    const copies = await p.owner.dieInstance.list({ sectionId: p.dieA, includeReturned: true, limit: 50, offset: 0 });
    expect(copies.items.map((c) => c.status)).toEqual(["pending"]);
    const { preselectSource, DEFAULT_SOURCE } = (await import(PACK_SOURCE_GATE)) as PackSourceGate;
    const { dieInstanceId } = preselectSource(DEFAULT_SOURCE, [], copies.items);
    expect(dieInstanceId).toBeUndefined();
    const res = await p.owner.bundle.createReceipt({ ...input, dieInstanceId });
    expect(res.bundleCount).toBe(2);
  }, SLOW);

  test("Setting up: a copy waiting for review packs, named or pinned by the order, and the audit says so; off again refuses", async () => {
    setClock(NOON);
    const p = await plant();
    const copyId = crypto.randomUUID();
    await env.db.insert(dieInstance).values({ id: copyId, companyId: p.companyId, sectionId: p.dieA, code: "9001-1", seqNo: 1, status: "pending" });
    const o = await p.order([{ dieId: p.dieA, kg: 500 }]);
    const pack = { dieId: p.dieA, unit: "pcs" as const, locationId: p.yard, rows: [row(30)] };
    await p.owner.company.updateSettings({ settingUp: true });
    const named = await p.owner.bundle.createReceipt({ ...pack, source: "plant_stock", dieInstanceId: copyId });
    const [b] = await env.db.select().from(bundle).where(eq(bundle.groupId, named.groupId));
    expect(b!.dieInstanceId).toBe(copyId);
    const [log] = await env.db.select({ meta: auditLog.meta }).from(auditLog).where(and(eq(auditLog.subjectId, named.groupId), eq(auditLog.action, "bundle.receipt.create")));
    expect(log!.meta).toMatchObject({ setupSkipped: ["copy_pending"] });
    await env.db.update(salesOrderLine).set({ dieInstanceId: copyId }).where(eq(salesOrderLine.id, o.lineIds[0]!));
    const pinned = await p.owner.bundle.createReceipt({ ...pack, salesOrderLineId: o.lineIds[0] });
    expect(pinned.bundleCount).toBe(1);
    // The other status checks stay.
    await env.db.update(dieInstance).set({ status: "retired" }).where(eq(dieInstance.id, copyId));
    await expect(p.owner.bundle.createReceipt({ ...pack, dieInstanceId: copyId })).rejects.toThrow(/is retired/);
    await env.db.update(dieInstance).set({ status: "pending" }).where(eq(dieInstance.id, copyId));
    await p.owner.company.updateSettings({ settingUp: false });
    await expect(p.owner.bundle.createReceipt({ ...pack, dieInstanceId: copyId })).rejects.toThrow(/pending catalogue review/);
  }, SLOW);

  test("more than 200 rows is refused before any write", async () => {
    setClock(NOON);
    const p = await plant();
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, rows: Array.from({ length: 201 }, () => row(5)) }),
    ).rejects.toThrow(/Max 200 rows/);
    expect(await env.db.select().from(bundle).where(eq(bundle.companyId, p.companyId))).toHaveLength(0);
  }, SLOW);

  test("200 rows land in one receipt within the bound-parameter limit", async () => {
    setClock(NOON);
    const p = await plant();
    const before = env.peakParams();
    const res = await p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, rows: Array.from({ length: 200 }, () => row(5)) });
    expect(res.bundleCount).toBe(200);
    expect(env.peakParams()).toBeLessThanOrEqual(Math.max(before, 100));
  }, SLOW);

  test("cast is required while requireCastOnBundle is on", async () => {
    setClock(NOON);
    const p = await plant({ settings: { requireCastOnBundle: true } });
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, rows: [row(10)] }),
    ).rejects.toThrow("Pick the cast these bundles came from");
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, castId: "nope", rows: [row(10)] }),
    ).rejects.toThrow("Cast not found");
  }, SLOW);

  test("branding off is snapshotted on the bundles (label hides the logo)", async () => {
    setClock(NOON);
    const p = await plant();
    const res = await p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, showLogo: false, rows: [row(10)] });
    const [b] = await env.db.select().from(bundle).where(eq(bundle.groupId, res.groupId));
    expect(b!.showLogo).toBe(false);
    const { loadPackLabelVariables } = await import("../src/lib/pack");
    const vars = await loadPackLabelVariables(env.db as never, p.companyId, b!);
    expect(vars.showLogo).toBe("0");
    expect(vars.partyNo).toBe(b!.serial);
    expect(vars.qr).toContain(encodeURIComponent(b!.serial).replace(/%2F/g, "/").split("/").pop()!);
  }, SLOW);

  test("label variables carry the packed-for order line code", async () => {
    setClock(NOON);
    const p = await plant();
    const o = await p.order([{ dieId: p.dieA, kg: 100 }]);
    const res = await p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, salesOrderLineId: o.lineIds[0], rows: [row(10)] });
    const [b] = await env.db.select().from(bundle).where(eq(bundle.groupId, res.groupId));
    const { loadPackLabelVariables } = await import("../src/lib/pack");
    const vars = await loadPackLabelVariables(env.db as never, p.companyId, b!);
    expect(vars.salesOrder).toBe(`${o.number}/1`);
    expect(vars.showLogo).toBe("1");
    expect(vars.cast).toBe("");
  }, SLOW);
});

describe("createReceipt: trolley seam (ageing row)", () => {
  test("refused while ageing tables do not exist", async () => {
    setClock(NOON);
    const p = await plant();
    const tables = await env.db.all<{ name: string }>(sql`select name from sqlite_master where type = 'table' and name = 'ageing_row'`);
    if (tables.length === 0) {
      await expect(
        p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, ageingRowId: "x", rows: [row(10)] }),
      ).rejects.toThrow("Packing from a trolley is not on yet; pack by hand");
    }
  }, SLOW);

  test("over-draw is refused with the server remaining; a fitting draw counts good and rejected pieces", async () => {
    setClock(NOON);
    const p = await plant();
    const rowId = await ageingRow(p.companyId, p.dieA, 25);
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, ageingRowId: rowId, rows: [row(10, 20), row(5, 6)] }),
    ).rejects.toThrow("Only 25 pieces are left on this trolley line to pack");
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieB, unit: "pcs", locationId: p.yard, ageingRowId: rowId, rows: [row(10)] }),
    ).rejects.toThrow("That trolley row is of another section");
    await p.owner.bundle.createReceipt({
      dieId: p.dieA,
      unit: "pcs",
      locationId: p.yard,
      ageingRowId: rowId,
      rows: [row(20, 20)],
      rejects: [{ pcs: 2, reasonCode: "bend" }],
    });
    expect(await packedPcs(rowId)).toBe(22);
  }, SLOW);

  test("a concurrent draw that empties the row fails the whole batch (no bundles, no ledger)", async () => {
    setClock(NOON);
    const p = await plant();
    const rowId = await ageingRow(p.companyId, p.dieA, 20);
    env.beforeNextBatch(() => env.db.run(sql`update ageing_row set packed_pcs = 15 where id = ${rowId}`));
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, ageingRowId: rowId, rows: [row(10, 10)] }),
    ).rejects.toThrow("Only 5 pieces are left on this trolley line to pack");
    expect(await packedPcs(rowId)).toBe(15);
    expect(await env.db.select().from(bundle).where(eq(bundle.companyId, p.companyId))).toHaveLength(0);
    expect(await env.db.select().from(stockLedger).where(eq(stockLedger.companyId, p.companyId))).toHaveLength(0);
  }, SLOW);

  test("void gives the pieces back to the row; restore takes them again", async () => {
    setClock(NOON);
    const p = await plant();
    const rowId = await ageingRow(p.companyId, p.dieA, 30);
    const res = await p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, ageingRowId: rowId, rows: [row(10, 12)] });
    expect(await packedPcs(rowId)).toBe(12);
    const id = res.bundles[0]!.id;
    await p.owner.bundle.transitionStatus({ id, toStatus: "void", reason: "wrong cut" });
    expect(await packedPcs(rowId)).toBe(0);
    await p.owner.bundle.transitionStatus({ id, toStatus: "available" });
    expect(await packedPcs(rowId)).toBe(12);
  }, SLOW);
});

describe("createReceipt: weight source (FP-PK-02)", () => {
  test("typed weight needs a reason only when the plant has a scale", async () => {
    setClock(NOON);
    const p = await plant();
    // No scale: typed is fine without a reason.
    await p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, rows: [{ ...row(10), weightSource: "manual" }] });
    await configureScale(p.companyId);
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, rows: [row(10), { ...row(11), weightSource: "manual" }] }),
    ).rejects.toThrow("Row 1: say why the weight was typed instead of weighed");
    const ok = await p.owner.bundle.createReceipt({
      dieId: p.dieA,
      unit: "pcs",
      locationId: p.yard,
      rows: [
        { ...row(11), weightSource: "manual", scaleReadingG: kg(10.4), weightOverrideReason: "Scale drifting" },
        { ...row(12), weightSource: "scale", scaleReadingG: kg(12) },
      ],
    });
    const rows = await env.db.select().from(bundle).where(eq(bundle.groupId, ok.groupId));
    const typed = rows.find((b) => b.weightG === kg(11))!;
    expect(typed).toMatchObject({ weightSource: "manual", weightOverrideReason: "Scale drifting", scaleReadingG: kg(10.4) });
    expect(rows.find((b) => b.weightG === kg(12))).toMatchObject({ weightSource: "scale", scaleReadingG: kg(12) });
  }, SLOW);

  test("a scale weight must equal the reading", async () => {
    setClock(NOON);
    const p = await plant();
    await configureScale(p.companyId);
    await expect(
      p.owner.bundle.createReceipt({
        dieId: p.dieA,
        unit: "pcs",
        locationId: p.yard,
        rows: [{ ...row(12), weightSource: "scale", scaleReadingG: kg(11.9) }],
      }),
    ).rejects.toThrow("Row 1: a scale weight must be the reading");
  }, SLOW);
});

describe("createReceipt: owned die (FP-PK-10)", () => {
  test("refused naming the owner, for another customer's line and for plant stock; the owner's line packs", async () => {
    setClock(NOON);
    const p = await plant();
    const [owner] = await env.db.select({ name: customer.name }).from(customer).where(eq(customer.id, p.otherCustomer));
    await env.db.update(die).set({ ownerCustomerId: p.otherCustomer }).where(eq(die.id, p.dieA));
    const copyId = crypto.randomUUID();
    await env.db.insert(dieInstance).values({ id: copyId, companyId: p.companyId, sectionId: p.dieA, seqNo: 1, code: "D-1" });
    const mine = await p.order([{ dieId: p.dieA, kg: 100 }]);
    const theirs = await p.order([{ dieId: p.dieA, kg: 100 }], { customerId: p.otherCustomer });

    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, dieInstanceId: copyId, salesOrderLineId: mine.lineIds[0], rows: [row(10)] }),
    ).rejects.toThrow(`This die belongs to ${owner!.name}`);
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, dieInstanceId: copyId, rows: [row(10)] }),
    ).rejects.toThrow(`This die belongs to ${owner!.name}`);
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, salesOrderLineId: theirs.lineIds[0], rows: [row(10)] }),
    ).rejects.toThrow("Pick the die copy");
    const ok = await p.owner.bundle.createReceipt({
      dieId: p.dieA,
      unit: "pcs",
      locationId: p.yard,
      dieInstanceId: copyId,
      salesOrderLineId: theirs.lineIds[0],
      rows: [row(10)],
    });
    const [b] = await env.db.select().from(bundle).where(eq(bundle.groupId, ok.groupId));
    expect(b!.dieInstanceId).toBe(copyId);
  }, SLOW);
});

describe("createReceipt: a customer's die while setting up", () => {
  /** Section A is the other customer's; its two copies came in with an import and wait for review. */
  async function setupPlant(settingUp: boolean) {
    setClock(NOON);
    const p = await plant({ settings: { settingUp } });
    await env.db.update(die).set({ ownerCustomerId: p.otherCustomer }).where(eq(die.id, p.dieA));
    const copies = [1, 2].map((n) => ({ id: crypto.randomUUID(), companyId: p.companyId, sectionId: p.dieA, seqNo: n, code: `I-${n}`, status: "pending" as const }));
    await env.db.insert(dieInstance).values(copies);
    const mine = await p.order([{ dieId: p.dieA, kg: 100 }]);
    const theirs = await p.order([{ dieId: p.dieA, kg: 100 }], { customerId: p.otherCustomer });
    const pack = (over: { dieInstanceId?: string; salesOrderLineId?: string }) =>
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, rows: [row(10)], ...over });
    return { p, copies, mine: mine.lineIds[0]!, theirs: theirs.lineIds[0]!, pack };
  }

  test("off: refused as today", async () => {
    const { pack, theirs, copies, p } = await setupPlant(false);
    await expect(pack({ salesOrderLineId: theirs })).rejects.toThrow("This section has no copies");
    await expect(pack({ salesOrderLineId: theirs, dieInstanceId: copies[0]!.id })).rejects.toThrow(/pending catalogue review/);
    expect(await p.owner.dieInstance.ownerCheck({ dieId: p.dieA, customerId: p.otherCustomer, purpose: "pack" })).toMatchObject({ ok: false, block: "no_copies" });
  }, SLOW);

  test("on: packs without a copy or on a pending one for the owner; another customer's order is still refused, at pack and on a dispatch", async () => {
    const { p, pack, mine, theirs, copies } = await setupPlant(true);
    const none = await pack({ salesOrderLineId: theirs });
    const [log] = await env.db.select({ meta: auditLog.meta }).from(auditLog).where(and(eq(auditLog.subjectId, none.groupId), eq(auditLog.action, "bundle.receipt.create")));
    expect(log!.meta).toMatchObject({ setupSkipped: ["no_copy"] });
    expect(await p.owner.dieInstance.ownerCheck({ dieId: p.dieA, customerId: p.otherCustomer, purpose: "pack" })).toMatchObject({ ok: true, setupNotes: ["no_copy"] });
    expect((await pack({ salesOrderLineId: theirs, dieInstanceId: copies[0]!.id })).bundleCount).toBe(1);
    await expect(pack({ salesOrderLineId: mine })).rejects.toThrow("This section has no copies");
    await expect(pack({ salesOrderLineId: mine, dieInstanceId: copies[0]!.id })).rejects.toThrow(/This die belongs to/);
    // A press still needs the real copy.
    expect(await p.owner.dieInstance.ownerCheck({ dieId: p.dieA, customerId: p.otherCustomer, purpose: "press" })).toMatchObject({ ok: false });

    // No order yet: packed as plant stock without a copy, the section still carries the owner.
    const stock = await p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, source: "plant_stock", rows: [row(10)] });
    const wrong = await p.owner.dispatch.create({ customerId: p.customerId });
    expect((await p.owner.dispatch.scan({ id: wrong.id, serials: [stock.bundles[0]!.serial] })).results.map((r) => r.outcome)).toEqual(["owned_die"]);
    const right = await p.owner.dispatch.create({ customerId: p.otherCustomer });
    expect((await p.owner.dispatch.scan({ id: right.id, serials: [stock.bundles[0]!.serial] })).added).toHaveLength(1);
  }, SLOW);

  test("on: a copy of another known owner has to be named, even while it waits for review", async () => {
    const { p, pack, theirs, copies } = await setupPlant(true);
    await env.db.update(dieInstance).set({ ownerCustomerId: p.customerId }).where(eq(dieInstance.id, copies[1]!.id));
    await expect(pack({ salesOrderLineId: theirs })).rejects.toThrow("Pick the die copy");
    expect((await pack({ salesOrderLineId: theirs, dieInstanceId: copies[0]!.id })).bundleCount).toBe(1);
  }, SLOW);
});

describe("rejects at pack (FP-PK-14) and the ledger", () => {
  test("pack +kg at the yard, weighed rejects +kg at PLANT-SCRAP, unweighed rejects post nothing", async () => {
    setClock(NOON);
    const p = await plant();
    const res = await p.owner.bundle.createReceipt({
      dieId: p.dieA,
      unit: "pcs",
      locationId: p.yard,
      rows: [row(20), row(30)],
      rejects: [
        { pcs: 3, weightG: kg(4.5), reasonCode: "bend" },
        { pcs: 1, reasonCode: "other", note: "Dent at end" },
      ],
    });
    expect(res.rejectCount).toBe(2);
    const packRows = await ledgerOf(p.companyId, res.groupId);
    expect(packRows.every((r) => r.voucherType === "pack" && r.locationId === p.yard && r.qtyG > 0)).toBe(true);
    expect(packRows.reduce((s, r) => s + r.qtyG, 0)).toBe(kg(50));

    const rejects = await env.db.select().from(packReject).where(eq(packReject.groupId, res.groupId));
    expect(rejects.map((r) => r.reason).sort()).toEqual(["bend", "other: Dent at end"]);
    const scrap = await env.db
      .select()
      .from(stockLedger)
      .where(and(eq(stockLedger.companyId, p.companyId), eq(stockLedger.voucherType, "pack_reject")));
    expect(scrap).toHaveLength(1);
    expect(scrap[0]).toMatchObject({ itemKind: "return_stream", qtyG: kg(4.5) });
    expect(scrap[0]!.locationId).not.toBe(p.yard);
    const bal = await p.owner.stock.balance({ itemKind: "return_stream" });
    expect(bal.items.reduce((s, i) => s + (i.qtyG ?? 0), 0)).toBe(kg(4.5));
  }, SLOW);

  test("a 'Plant scrap' stream under another code takes the reject kg; nothing is silently dropped (m-5)", async () => {
    setClock(NOON);
    const p = await plant();
    const streamId = crypto.randomUUID();
    await env.db
      .insert(returnStream)
      .values({ id: streamId, companyId: p.companyId, code: "PS-OLD", name: "Plant Scrap", nameKey: "plantscrap", kind: "charge" });
    await p.owner.bundle.createReceipt({
      dieId: p.dieA,
      unit: "pcs",
      locationId: p.yard,
      rows: [row(20)],
      rejects: [{ pcs: 2, weightG: kg(3), reasonCode: "bend" }],
    });
    const scrap = await env.db
      .select()
      .from(stockLedger)
      .where(and(eq(stockLedger.companyId, p.companyId), eq(stockLedger.voucherType, "pack_reject")));
    expect(scrap.map((r) => [r.itemRef, r.qtyG])).toEqual([[streamId, kg(3)]]);
    expect(await env.db.select().from(returnStream).where(and(eq(returnStream.companyId, p.companyId), eq(returnStream.code, "PLANT-SCRAP")))).toHaveLength(0);
  }, SLOW);

  test("'other' needs a note; an unknown reason is refused", async () => {
    setClock(NOON);
    const p = await plant();
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, rows: [row(10)], rejects: [{ pcs: 1, reasonCode: "other" }] }),
    ).rejects.toThrow();
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, rows: [row(10)], rejects: [{ pcs: 1, reasonCode: "nope" }] }),
    ).rejects.toThrow();
    expect(await env.db.select().from(packReject).where(eq(packReject.companyId, p.companyId))).toHaveLength(0);
  }, SLOW);

  test("W4-MASTERS I-3: a retired reject code is refused; a code the plant added in Masters is taken", async () => {
    setClock(NOON);
    const p = await plant();
    const bend = (await p.owner.reasonCodes.list({ kind: "qc_reject" })).find((r) => r.code === "bend")!;
    await p.owner.reasonCodes.setActive({ id: bend.id, active: false });
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, rows: [row(10)], rejects: [{ pcs: 1, reasonCode: "bend" }] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const added = await p.owner.reasonCodes.create({ kind: "qc_reject", label: "Die line" });
    await p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, rows: [row(10)], rejects: [{ pcs: 1, reasonCode: added.code }] });
    const saved = await env.db.select().from(packReject).where(eq(packReject.companyId, p.companyId));
    expect(saved.map((r) => r.reason)).toEqual(["die_line"]);
  }, SLOW);

  test("stock.rejections lists them with totals per reason", async () => {
    setClock(NOON);
    const p = await plant();
    await p.owner.bundle.createReceipt({
      dieId: p.dieA,
      unit: "pcs",
      locationId: p.yard,
      rows: [row(10)],
      rejects: [
        { pcs: 2, weightG: kg(1), reasonCode: "bend" },
        { pcs: 1, reasonCode: "surface" },
      ],
    });
    await p.owner.bundle.createReceipt({ dieId: p.dieB, unit: "pcs", locationId: p.yard, rows: [row(10)], rejects: [{ pcs: 4, reasonCode: "bend" }] });
    const all = await p.owner.stock.rejections();
    expect(all.items).toHaveLength(3);
    expect(all.byReason.find((r) => r.reasonCode === "bend")).toMatchObject({ lines: 2, pcs: 6, weightG: kg(1) });
    const onlyA = await p.owner.stock.rejections({ dieId: p.dieA, limit: 50, offset: 0 });
    expect(onlyA.items).toHaveLength(2);
  }, SLOW);
});

describe("stock.byDieLength and previewLine", () => {
  test("in-stock bundles group by section and cut length", async () => {
    setClock(NOON);
    const p = await plant();
    await p.pack(p.dieA, [{ kg: 10, mm: 3_658 }, { kg: 12, mm: 3_658 }, { kg: 8, mm: 4_877 }]);
    await p.pack(p.dieB, [{ kg: 5, mm: 3_658 }]);
    const res = await p.owner.stock.byDieLength();
    const a = res.items.filter((i) => i.dieId === p.dieA);
    expect(a.map((i) => [i.lengthMm, i.bundles, i.weightG])).toEqual([
      [3_658, 2, kg(22)],
      [4_877, 1, kg(8)],
    ]);
    expect(res.totals).toEqual({ bundles: 4, pcs: 40, weightG: kg(35) });
  }, SLOW);

  test("previewLine returns the server kg/12ft and a drift tone", async () => {
    setClock(NOON);
    const p = await plant();
    const prev = await p.owner.bundle.previewLine({ dieId: p.dieA, lengthMm: 3_658, weightG: kg(30), pcs: 10 });
    expect(Math.abs((prev.kgPer12ftMilli ?? 0) - 3_000)).toBeLessThanOrEqual(1);
    expect(prev.range12ft).toBe(3);
    expect(prev).toHaveProperty("driftTone");
  }, SLOW);
});

describe("one band rule (D15): copy band when a copy is named, else the section's primary band", () => {
  /** 10 pcs at 3,658 mm weighing 22.802 kg = 2.280 kg per 12 ft. */
  const line228 = { lengthMm: 3_658, weightG: 22_802, pcs: 10 };

  test("worked example: 2.28 kg/12 ft against a 2.00-2.20 section band is above, +14.0 %, red", async () => {
    setClock(NOON);
    const p = await plant();
    await env.db.update(die).set({ weightMinG: 2_000, weightMaxG: 2_200 }).where(eq(die.id, p.dieA));
    const prev = await p.owner.bundle.previewLine({ dieId: p.dieA, ...line228 });
    expect(prev).toMatchObject({
      kgPer12ftMilli: 2_280,
      band: { bandId: null, minG: 2_000, maxG: 2_200, source: "section" },
      position: "above",
      driftTone: "red",
      driftPercentTenths: 140,
    });
    // range12ft is display only (the billed text); the verdict never comes from it.
    expect(prev.range12ft).not.toBeNull();
  }, SLOW);

  test("the same bundle gets the same verdict on the pack line, /b, the pack session and the stock views", async () => {
    setClock(NOON);
    const p = await plant();
    await env.db.update(die).set({ weightMinG: 2_000, weightMaxG: 2_200 }).where(eq(die.id, p.dieA));
    const bandId = crypto.randomUUID();
    await env.db.insert(dieBand).values({ id: bandId, companyId: p.companyId, sectionId: p.dieA, wallTenthMm: 15, weightMinG: 2_250, weightMaxG: 2_400 });
    const copyId = crypto.randomUUID();
    const plainCopy = crypto.randomUUID();
    await env.db.insert(dieInstance).values([
      { id: copyId, companyId: p.companyId, sectionId: p.dieA, seqNo: 1, code: "A-1", bandId },
      { id: plainCopy, companyId: p.companyId, sectionId: p.dieA, seqNo: 2, code: "A-2" },
    ]);

    // Copy named: the copy's band (2.25-2.40) wins over the section's (2.00-2.20).
    const prev = await p.owner.bundle.previewLine({ dieId: p.dieA, dieInstanceId: copyId, ...line228 });
    expect(prev).toMatchObject({ band: { bandId, minG: 2_250, maxG: 2_400, source: "copy" }, position: "in", driftTone: "green", driftPercentTenths: 13 });
    // No copy, or a copy with no range picked: the weight is in the section's other range, so the
    // bundle is named as tier 2 and judged by no range (no drift).
    for (const dieInstanceId of [undefined, plainCopy]) {
      const s = await p.owner.bundle.previewLine({ dieId: p.dieA, ...(dieInstanceId ? { dieInstanceId } : {}), ...line228 });
      expect(s).toMatchObject({
        band: { bandId, minG: 2_250, maxG: 2_400, source: "tier" },
        position: "in",
        driftTone: "none",
        driftPercentTenths: null,
        fit: { state: "in", tiers: [2], count: 2 },
      });
    }

    const res = await p.owner.bundle.createReceipt({
      dieId: p.dieA,
      unit: "pcs",
      locationId: p.yard,
      dieInstanceId: copyId,
      rows: [{ quantity: line228.pcs, weightG: line228.weightG, lengthMm: line228.lengthMm }],
    });
    const serial = res.bundles[0]!.serial;
    const expected = { bandId, source: "copy", minG: 2_250, maxG: 2_400, bandStartMilli: 2_250, position: "in", tone: "green", percentTenths: 13, fit: expect.objectContaining({ state: "in" }) as never, wasTier: null } as const;

    const onB = await p.owner.bundle.getBySerial({ serial });
    expect(onB.band).toEqual(expected);
    const session = await p.owner.bundle.getGroup({ id: res.groupId });
    expect(session.bundles.map((b) => b.band)).toEqual([expected]);
    const list = await p.owner.bundle.listBundles({ groupId: res.groupId });
    expect(list.items.map((b) => b.band)).toEqual([expected]);
    const lengths = await p.owner.stock.byDieLength({ dieId: p.dieA });
    expect(lengths.items.map((i) => [i.avgKgPer12ftMilli, i.band])).toEqual([[2_280, expected]]);
    expect([prev.driftTone, onB.band.tone, session.bundles[0]!.band.tone, list.items[0]!.band.tone, lengths.items[0]!.band.tone]).toEqual(
      Array(5).fill("green"),
    );
  }, SLOW);
});

/** A cast (October 2026), with one live melt when `withMelt`. */
async function seedCast(companyId: string, number: string, seq: number, withMelt: boolean | "draft") {
  const id = crypto.randomUUID();
  await env.db.insert(cast).values({ id, companyId, number, period: "2026-10", year: 2026, month: 10, seq, alloy: "6063", openedAt: NOON });
  if (withMelt) {
    await env.db.insert(melt).values({
      id: crypto.randomUUID(),
      companyId,
      castId: id,
      seq: 1,
      alloy: "6063",
      ...(withMelt === "draft" ? { status: "draft" as const } : {}),
      preheatStartAt: NOON,
      chargingStartAt: NOON,
      chargingEndAt: NOON,
      castingStartAt: NOON,
      castingEndAt: NOON,
      ldoStartTenthIn: 0,
      ldoEndTenthIn: 0,
      inputG: kg(1000),
      logsPcs: 10,
      logsLengthMm: 6_000,
      logsG: kg(950),
      outputG: kg(950),
      lossG: kg(50),
      lossBp: 500,
      allowedBurnG: kg(30),
    });
  }
  return id;
}

describe("createReceipt: snapshots and cast (I-5)", () => {
  test("BIS / CM-L pair is snapshotted per profile kind; semi falls back to solid; later settings changes do not touch it", async () => {
    setClock(NOON);
    const solid = { standard: "IS 733:2023", cml: "CM/L-1234567" };
    const hollow = { standard: "IS 1285:2023", cml: "CM/L-7654321" };
    const p = await plant({ settings: { standards: { solid, hollow } } });
    const packKind = async (kind: "solid" | "hollow" | "semi" | null) => {
      await env.db.update(die).set({ profileKind: kind }).where(eq(die.id, p.dieA));
      const res = await p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, rows: [row(10)] });
      const [b] = await env.db.select().from(bundle).where(eq(bundle.groupId, res.groupId));
      return { bisStandard: b!.bisStandard, cmlNo: b!.cmlNo, id: b!.id };
    };
    expect(await packKind("semi")).toMatchObject({ bisStandard: solid.standard, cmlNo: solid.cml });
    expect(await packKind("hollow")).toMatchObject({ bisStandard: hollow.standard, cmlNo: hollow.cml });
    const none = await packKind(null);
    expect(none).toMatchObject({ bisStandard: solid.standard, cmlNo: solid.cml });

    const q = await plant({ settings: { standards: { hollow } } });
    await env.db.update(die).set({ profileKind: "semi" }).where(eq(die.id, q.dieA));
    const res = await q.owner.bundle.createReceipt({ dieId: q.dieA, unit: "pcs", locationId: q.yard, rows: [row(10)] });
    const [b] = await env.db.select().from(bundle).where(eq(bundle.groupId, res.groupId));
    expect([b!.bisStandard, b!.cmlNo]).toEqual([null, null]);
  }, SLOW);

  test("a cast with a live melt is stored and printed on the label; a cast with no melt is refused naming it", async () => {
    setClock(NOON);
    const p = await plant({ settings: { requireCastOnBundle: true } });
    const empty = await seedCast(p.companyId, "J7", 7, false);
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, castId: empty, rows: [row(10)] }),
    ).rejects.toThrow("Cast J7 has no melt yet; pick another cast");
    const live = await seedCast(p.companyId, "J8", 8, true);
    const res = await p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, castId: live, rows: [row(10)] });
    const [b] = await env.db.select().from(bundle).where(eq(bundle.groupId, res.groupId));
    expect(b!.castId).toBe(live);
    const { loadPackLabelVariables } = await import("../src/lib/pack");
    const vars = await loadPackLabelVariables(env.db as never, p.companyId, b!);
    expect(vars.cast).toBe("J8");
    // Another plant's cast is not found.
    const q = await plant();
    await expect(
      q.owner.bundle.createReceipt({ dieId: q.dieA, unit: "pcs", locationId: q.yard, castId: live, rows: [row(10)] }),
    ).rejects.toThrow("Cast not found");
  }, SLOW);

  test("only a LOCKED melt counts: a cast with just a draft melt is refused at pack, a locked one is taken", async () => {
    setClock(NOON);
    const p = await plant({ settings: { requireCastOnBundle: true } });
    const draft = await seedCast(p.companyId, "J9", 9, "draft");
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, castId: draft, rows: [row(10)] }),
    ).rejects.toThrow("Cast J9 has no melt yet; pick another cast");
    const locked = await seedCast(p.companyId, "J10", 10, true);
    const res = await p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, castId: locked, rows: [row(10)] });
    expect(res.bundleCount).toBe(1);
  }, SLOW);
});

describe("createReceipt: minors (m-1, m-13)", () => {
  test("a 'scale' weight is refused while the plant has no scale (m-1)", async () => {
    setClock(NOON);
    const p = await plant();
    await expect(
      p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, rows: [{ ...row(10), weightSource: "scale" }] }),
    ).rejects.toThrow("Row 1: no scale is connected; type the weight and say why");
    expect(await env.db.select().from(bundle).where(eq(bundle.companyId, p.companyId))).toHaveLength(0);
  }, SLOW);

  test("a retired or at-maker die copy cannot pack (m-13)", async () => {
    setClock(NOON);
    const p = await plant();
    for (const [i, status] of (["retired", "at_maker"] as const).entries()) {
      const copyId = crypto.randomUUID();
      await env.db.insert(dieInstance).values({ id: copyId, companyId: p.companyId, sectionId: p.dieA, seqNo: i + 1, code: `R-${i}`, status });
      await expect(
        p.owner.bundle.createReceipt({ dieId: p.dieA, unit: "pcs", locationId: p.yard, dieInstanceId: copyId, rows: [row(10)] }),
      ).rejects.toThrow(status === "retired" ? `Die copy R-${i} is retired` : `Die copy R-${i} is at the die maker`);
    }
    expect(await env.db.select().from(bundle).where(eq(bundle.companyId, p.companyId))).toHaveLength(0);
  }, SLOW);
});
