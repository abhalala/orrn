import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { buildFcmsCutoverPackage } from "../scripts/fcms-cutover-package";

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

const variant = (code: string, range = "{\"start\":0,\"end\":0}") => ({
  s_no: code,
  name: "Fourcubes",
  series: `Series ${code}`,
  print_series: `Section ${code}`,
  length: 50,
  breadth: 25,
  thickness: 1.2,
  leg: 0,
  range,
});
const bundle = (uid: string, serial: string, section: string, over: Record<string, unknown> = {}) => ({
  sr_no: serial,
  uid,
  weight: 52.4,
  quantity: 20,
  length: 12,
  cast_id: "K31",
  created_at: "2026-09-01 04:00:00",
  modified_at: "2026-09-01 05:00:00",
  vs_no: section,
  po_no: " po-old ",
  loction: 1,
  status: "STOCK",
  ...over,
});

describe("FCMS cutover package", () => {
  test("converts units and provenance, quarantines collisions, and makes deterministic resumable chunks", async () => {
    const root = await mkdtemp(join(tmpdir(), "fcms-package-test-"));
    roots.push(root);
    const input = join(root, "input");
    const output = join(root, "output");
    await Bun.write(join(input, "variants.json"), JSON.stringify([
      variant("A", "{\"start\":2.5,\"end\":2.7}"),
      variant("B"),
      variant("EMPTY"),
    ]));
    await Bun.write(join(input, "live.json"), JSON.stringify([
      bundle("c000000000000000000000001", "26I4086", "A"),
      bundle("c000000000000000000000002", "RETURNED-1", "B", { vs_no: "B ", status: "RETURNED", loction: 0, weight: 25, quantity: 10, length: 10 }),
    ]));
    await Bun.write(join(input, "sold.json"), JSON.stringify([
      bundle("c000000000000000000000003", "25J540", "A", { status: "SOLD", loction: 404, reference: "old ref" }),
      bundle("c000000000000000000000004", "26I4086", "A", { status: "SOLD", loction: 404 }),
      bundle("c000000000000000000000005", "EMPTY-1", "MISSING", { status: "SOLD", loction: 404 }),
    ]));
    await Bun.write(join(input, "catalogue.json"), JSON.stringify([
      { page: 4, sectionCode: "A", thicknessMm: 1.3, weightMinKg12ft: 2.9, weightMaxKg12ft: 3.2, profileName: "25 - 2 TRACK", series: "25 PLUTO" },
    ]));
    await Bun.write(join(input, "MANIFEST.txt"), "snapshot=test\n");

    const manifest = await buildFcmsCutoverPackage({ input, output, generatedAt: "2026-11-28T00:00:00.000Z" });
    expect(manifest.source).toMatchObject({ variants: 3, liveBundles: 2, soldBundles: 3 });
    // The target tenant is a runner argument (--company, --company-slug), never baked into the package.
    expect(manifest).not.toHaveProperty("companySlug");
    expect(manifest.ready).toEqual({ dies: 3, dieCopies: 3, liveBundles: 2, historyBundles: 1, liveWeightG: 77_400, historyWeightG: 52_400 });
    expect(manifest.review).toMatchObject({ exceptions: 2, brochureDieBands: 1, inferredDieBands: 1, provisionalDieBands: 1, pendingDieCopies: 3, returnedLiveRows: 1, nonPlantSerials: 1 });
    expect(manifest.steps.map((step) => [step.kind, step.count])).toEqual([["dies", 3], ["copies", 3], ["live", 2], ["history", 1]]);

    const dies = JSON.parse(await readFile(join(output, "imports", "dies-0001.json"), "utf8"));
    expect(dies.newRows[0]).toMatchObject({ sectionCode: "A", name: "25 - 2 TRACK", weightMinG: 2900, weightMaxG: 3200, widthMm: 25, thicknessMm: 1.3 });
    expect(dies.newRows[0].notes).toContain("Brochure page 4");
    expect(dies.newRows[1]).toMatchObject({ sectionCode: "B", weightMinG: 3000, weightMaxG: 3000 });
    expect(dies.newRows[2]).toMatchObject({ sectionCode: "EMPTY", weightMinG: 1, weightMaxG: 500_000 });
    const copies = JSON.parse(await readFile(join(output, "imports", "copies-0001.json"), "utf8"));
    expect(copies.rows.map((row: { reviewReason: string }) => row.reviewReason)).toEqual(["brochure", "inferred", "provisional"]);
    const live = JSON.parse(await readFile(join(output, "imports", "live-0001.json"), "utf8"));
    expect(live.rows[0]).toEqual({
      legacyId: "c000000000000000000000001",
      serial: "26I4086",
      dieSeries: "Series A",
      dieSectionCode: "A",
      quantity: 20,
      weightG: 52_400,
      lengthMm: 3_658,
      poNumber: "PO-OLD",
      createdAt: Date.parse("2026-09-01T04:00:00.000Z"),
      updatedAt: Date.parse("2026-09-01T05:00:00.000Z"),
      locationCode: "Y1",
    });
    expect(live.rows[1]).toMatchObject({ serial: "RETURNED-1", locationCode: null, weightG: 25_000, lengthMm: 3_048 });
    const history = JSON.parse(await readFile(join(output, "imports", "history-0001.json"), "utf8"));
    expect(history.rows).toHaveLength(1);
    expect(history.rows[0]).not.toHaveProperty("locationCode");
    const exceptions = JSON.parse(await readFile(join(output, "exceptions.json"), "utf8"));
    expect(exceptions.map((row: { reason: string }) => row.reason).sort()).toEqual([
      "missing_or_unimportable_section",
      "serial_exists_in_live_or_history",
    ]);
    const reconciliation = JSON.parse(await readFile(join(output, "reconciliation.json"), "utf8"));
    expect(reconciliation).toEqual([
      { historical: false, locationCode: null, count: 1, weightG: 25_000 },
      { historical: false, locationCode: "Y1", count: 1, weightG: 52_400 },
      { historical: true, locationCode: null, count: 1, weightG: 52_400 },
    ]);

    const second = await buildFcmsCutoverPackage({ input, output: join(root, "second"), generatedAt: "2026-11-28T00:00:00.000Z" });
    expect(second.packageId).toBe(manifest.packageId);
    expect(second.steps).toEqual(manifest.steps);
    expect(JSON.parse(await readFile(join(root, "second", "imports", "live-0001.json"), "utf8")).clientRequestId).toBe(live.clientRequestId);
  });

  test("spans duplicate catalogue variants and converts KG/10' bands without choosing a thickness", async () => {
    const root = await mkdtemp(join(tmpdir(), "fcms-catalogue-test-"));
    roots.push(root);
    const input = join(root, "input");
    await Bun.write(join(input, "variants.json"), JSON.stringify([variant("3410")]));
    await Bun.write(join(input, "live.json"), "[]");
    await Bun.write(join(input, "sold.json"), "[]");
    await Bun.write(join(input, "catalogue.json"), JSON.stringify([
      { page: 33, sectionCode: "3410", thicknessMm: 1.2, weightMinKg12ft: 2, weightMaxKg12ft: 2.4, profileName: "34 - 2 TRACK", series: "34 VENUS", weightUnit: "kg/10ft" },
      { page: 33, sectionCode: "3410", thicknessMm: 1.4, weightMinKg12ft: 2.2, weightMaxKg12ft: 2.6, profileName: "34 - 2 TRACK", series: "34 VENUS", weightUnit: "kg/10ft" },
    ]));
    const manifest = await buildFcmsCutoverPackage({ input, output: join(root, "output"), generatedAt: "2026-11-28T00:00:00.000Z" });
    expect(manifest.ready).toMatchObject({ dies: 1, dieCopies: 1, liveBundles: 0, historyBundles: 0 });
    expect(manifest.review).toMatchObject({ brochureDieBands: 1, provisionalDieBands: 0 });
    const dies = JSON.parse(await readFile(join(root, "output", "imports", "dies-0001.json"), "utf8"));
    expect(dies.newRows[0]).toMatchObject({ sectionCode: "3410", weightMinG: 2400, weightMaxG: 3120, thicknessMm: null });
    expect(dies.newRows[0].notes).toContain("KG/10' values converted");
    expect(dies.newRows[0].notes).toContain("Thickness options: 1.2, 1.4");
  });

  test("excluded brochure weights keep their name, page, and review warning on a provisional section", async () => {
    const root = await mkdtemp(join(tmpdir(), "fcms-excluded-catalogue-test-"));
    roots.push(root);
    const input = join(root, "input");
    await Bun.write(join(input, "variants.json"), JSON.stringify([variant("854")]));
    await Bun.write(join(input, "live.json"), "[]");
    await Bun.write(join(input, "sold.json"), "[]");
    await Bun.write(join(input, "catalogue.json"), JSON.stringify([
      { page: 75, sectionCode: "854", thicknessMm: null, weightMinKg12ft: 0, weightMaxKg12ft: 0, profileName: "10x40 - FLAT BAR", series: "Industrial", exclude: true, uncertain: "weight glyph unreadable" },
    ]));
    const manifest = await buildFcmsCutoverPackage({ input, output: join(root, "output"), generatedAt: "2026-11-28T00:00:00.000Z" });
    expect(manifest.review).toMatchObject({ provisionalDieBands: 1, brochureDieBands: 0 });
    const dies = JSON.parse(await readFile(join(root, "output", "imports", "dies-0001.json"), "utf8"));
    expect(dies.newRows[0]).toMatchObject({ sectionCode: "854", name: "10x40 - FLAT BAR", weightMinG: 1, weightMaxG: 500_000 });
    expect(dies.newRows[0].notes).toContain("Brochure page 75");
    expect(dies.newRows[0].notes).toContain("weight glyph unreadable");
    const copies = JSON.parse(await readFile(join(root, "output", "imports", "copies-0001.json"), "utf8"));
    expect(copies.rows[0].reviewReason).toBe("provisional");
  });
});
