import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { buildFcmsCutoverPackage, LEGACY_CHUNK_SIZE, requestSizeToken } from "../scripts/fcms-cutover-package";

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

// A fixed synthetic snapshot: 2 sections, 2,001 live rows (two chunks at the default size) and 2 sold rows.
async function goldenInput() {
  const root = await mkdtemp(join(tmpdir(), "fcms-golden-test-"));
  roots.push(root);
  const input = join(root, "input");
  const goldenBundle = (i: number, status: string, loction: number) => ({
    sr_no: `26K${1000 + i}`, uid: `c${String(i).padStart(24, "0")}`, weight: 50 + (i % 7), quantity: 20, length: 12, cast_id: null,
    created_at: "2026-09-01 04:00:00", modified_at: "2026-09-01 05:00:00", vs_no: i % 2 ? "A" : "B", po_no: null, loction, status,
  });
  await Bun.write(join(input, "variants.json"), JSON.stringify([variant("A", "{\"start\":2.5,\"end\":2.7}"), variant("B", "{\"start\":2.5,\"end\":2.7}")]));
  await Bun.write(join(input, "live.json"), JSON.stringify(Array.from({ length: 2001 }, (_, i) => goldenBundle(i + 1, "STOCK", (i % 6) + 1))));
  await Bun.write(join(input, "sold.json"), JSON.stringify(Array.from({ length: 2 }, (_, i) => goldenBundle(i + 5000, "SOLD", 404))));
  return { root, input };
}

async function importHashes(output: string) {
  const files = (await readdir(join(output, "imports"))).sort();
  return Object.fromEntries(await Promise.all(files.map(async (file) => [file, createHash("sha256").update(await readFile(join(output, "imports", file))).digest("hex")] as const)));
}

const GOLDEN_ID = "fab06f03f4bcb9e2";

describe("FCMS cutover package chunk size", () => {
  test("chunk size 2,000 keeps packageId, every request ID and every import file byte-identical", async () => {
    const { root, input } = await goldenInput();
    const output = join(root, "output");
    const manifest = await buildFcmsCutoverPackage({ input, output, generatedAt: "2026-11-28T00:00:00.000Z", chunkSize: 2000 });
    // Pinned from the builder before --chunk-size existed (2,000 was then the only size). A change here breaks
    // resume of every package built at 2,000, including every package built before the default became 500.
    expect(manifest.packageId).toBe(GOLDEN_ID);
    expect(manifest.steps).toEqual([
      { kind: "dies", file: "imports/dies-0001.json", clientRequestId: `fcms-${GOLDEN_ID}-dies-0001`, count: 2 },
      { kind: "copies", file: "imports/copies-0001.json", clientRequestId: `fcms-${GOLDEN_ID}-copies-0001`, count: 2 },
      { kind: "live", file: "imports/live-0001.json", clientRequestId: `fcms-${GOLDEN_ID}-live-0001`, count: 2000 },
      { kind: "live", file: "imports/live-0002.json", clientRequestId: `fcms-${GOLDEN_ID}-live-0002`, count: 1 },
      { kind: "history", file: "imports/history-0001.json", clientRequestId: `fcms-${GOLDEN_ID}-history-0001`, count: 2 },
    ]);
    expect(await importHashes(output)).toEqual({
      "copies-0001.json": "bf95d6c7848dfb1f9f75bf192ab19ad172c0e15ef263a25c85c4084d4cf110af",
      "dies-0001.json": "7026ebf30790aea9acc4c9964b2b4775171038aeabe31a50fa1345e7e7b0baba",
      "history-0001.json": "2f73b627142ce59f9b8aa8ea810e7023fcce6d5b00b42869bd22b7c773a9a7ea",
      "live-0001.json": "6b8177720299e2b535031e2a0503e3319a208df81cdff0284b24b32eb4e1b16f",
      "live-0002.json": "623519dc200b553f68671c1a2b9c7743cefbce00449cf0c8c8def176ed0e6428",
    });
    expect(manifest.chunkSize).toBe(2000);
  });

  test("a new build with no chunk size gets 500 rows per request, with the size in every request ID", async () => {
    const { root, input } = await goldenInput();
    const manifest = await buildFcmsCutoverPackage({ input, output: join(root, "default"), generatedAt: "2026-11-28T00:00:00.000Z" });
    expect(manifest.packageId).toBe(GOLDEN_ID);
    expect(manifest.chunkSize).toBe(500);
    expect(manifest.steps.map((step) => [step.clientRequestId, step.count])).toEqual([
      [`fcms-${GOLDEN_ID}-c500-dies-0001`, 2],
      [`fcms-${GOLDEN_ID}-c500-copies-0001`, 2],
      [`fcms-${GOLDEN_ID}-c500-live-0001`, 500],
      [`fcms-${GOLDEN_ID}-c500-live-0002`, 500],
      [`fcms-${GOLDEN_ID}-c500-live-0003`, 500],
      [`fcms-${GOLDEN_ID}-c500-live-0004`, 500],
      [`fcms-${GOLDEN_ID}-c500-live-0005`, 1],
      [`fcms-${GOLDEN_ID}-c500-history-0001`, 2],
    ]);
    const explicit = await buildFcmsCutoverPackage({ input, output: join(root, "explicit"), generatedAt: "2026-11-28T00:00:00.000Z", chunkSize: 500 });
    expect(explicit.steps).toEqual(manifest.steps);
    expect(await importHashes(join(root, "explicit"))).toEqual(await importHashes(join(root, "default")));
  });

  test("a smaller chunk size keeps the packageId but puts the size into every request ID", async () => {
    const { root, input } = await goldenInput();
    const manifest = await buildFcmsCutoverPackage({ input, output: join(root, "c1000"), generatedAt: "2026-11-28T00:00:00.000Z", chunkSize: 1000 });
    expect(manifest.packageId).toBe(GOLDEN_ID);
    expect(manifest.chunkSize).toBe(1000);
    expect(manifest.steps.map((step) => [step.clientRequestId, step.count])).toEqual([
      [`fcms-${GOLDEN_ID}-c1000-dies-0001`, 2],
      [`fcms-${GOLDEN_ID}-c1000-copies-0001`, 2],
      [`fcms-${GOLDEN_ID}-c1000-live-0001`, 1000],
      [`fcms-${GOLDEN_ID}-c1000-live-0002`, 1000],
      [`fcms-${GOLDEN_ID}-c1000-live-0003`, 1],
      [`fcms-${GOLDEN_ID}-c1000-history-0001`, 2],
    ]);
    const live = JSON.parse(await readFile(join(root, "c1000", "imports", "live-0001.json"), "utf8"));
    expect(live.clientRequestId).toBe(`fcms-${GOLDEN_ID}-c1000-live-0001`);
    expect(live.rows).toHaveLength(1000);
    for (const step of manifest.steps) {
      expect(step.clientRequestId.length).toBeLessThanOrEqual(64);
      expect(step.clientRequestId).toMatch(/^[A-Za-z0-9_-]+$/);
    }
    const other = await buildFcmsCutoverPackage({ input, output: join(root, "c500"), generatedAt: "2026-11-28T00:00:00.000Z", chunkSize: 500 });
    const ids = new Set(manifest.steps.map((step) => step.clientRequestId));
    expect(other.steps.some((step) => ids.has(step.clientRequestId))).toBe(false);
  });

  for (const chunkSize of [99, 2001, 150.5, Number.NaN]) {
    test(`refuses chunk size ${chunkSize} before writing anything`, async () => {
      const { root, input } = await goldenInput();
      await expect(buildFcmsCutoverPackage({ input, output: join(root, "bad"), chunkSize })).rejects.toThrow("chunk size");
      expect(await stat(join(root, "bad")).then(() => true, () => false)).toBe(false);
    });
  }

  test("the builder command takes --chunk-size and refuses unknown or bad arguments", async () => {
    const { root, input } = await goldenInput();
    const builder = join(import.meta.dir, "..", "scripts", "fcms-cutover-package.ts");
    const run = async (args: string[]) => {
      const proc = Bun.spawn(["bun", builder, ...args], { stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { code, out: `${out}\n${err}` };
    };
    for (const [name, args] of [
      ["misspelled", ["--chunksize", "1000"]],
      ["too small", ["--chunk-size", "50"]],
      ["not a number", ["--chunk-size", "1k"]],
      ["missing value", ["--chunk-size"]],
      ["stray positional", ["extra"]],
    ] as const) {
      const output = join(root, `cli-${name.replace(/ /g, "-")}`);
      const result = await run(["--input", input, "--output", output, ...args]);
      expect(result.code).not.toBe(0);
      expect(result.out).toContain("Usage");
      expect(await stat(output).then(() => true, () => false)).toBe(false);
    }
    const ok = await run(["--input", input, "--output", join(root, "cli-ok"), "--chunk-size", "1000"]);
    expect(ok.code).toBe(0);
    const manifest = JSON.parse(await readFile(join(root, "cli-ok", "manifest.json"), "utf8"));
    expect(manifest.packageId).toBe(GOLDEN_ID);
    expect(manifest.chunkSize).toBe(1000);
    const plain = await run(["--input", input, "--output", join(root, "cli-default")]);
    expect(plain.code).toBe(0);
    expect(JSON.parse(await readFile(join(root, "cli-default", "manifest.json"), "utf8")).chunkSize).toBe(500);
    const legacy = await run(["--input", input, "--output", join(root, "cli-2000"), "--chunk-size", "2000"]);
    expect(legacy.code).toBe(0);
    expect(JSON.parse(await readFile(join(root, "cli-2000", "manifest.json"), "utf8")).steps[0].clientRequestId).toBe(`fcms-${GOLDEN_ID}-dies-0001`);
  });
});

// CodeRabbit PR #35: the request IDs with no size token belong to the size every package had before
// --chunk-size existed. That is a fixed 2,000, not whatever the server cap is later raised or lowered to.
test("only the legacy chunk size 2,000 leaves the size out of request IDs", () => {
  expect(LEGACY_CHUNK_SIZE).toBe(2000);
  expect(requestSizeToken(2000)).toBe("");
  expect(requestSizeToken(500)).toBe("c500-");
  expect(requestSizeToken(250)).toBe("c250-");
  expect(requestSizeToken(1999)).toBe("c1999-");
});
