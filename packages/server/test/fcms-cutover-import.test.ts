import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runFcmsCutoverImport } from "../scripts/fcms-cutover-import";
import { buildFcmsCutoverPackage } from "../scripts/fcms-cutover-package";

// The runner is a top-level script, so it is driven as a subprocess against a local fake tRPC
// server. The fake records every procedure the runner calls: a refused tenant must stop after
// `auth.me`, before any read of the tenant's data and before any write.

const RUNNER = join(import.meta.dir, "..", "scripts", "fcms-cutover-import.ts");
// Synthetic tenants: tests never carry real prod company IDs or slugs.
const COMPANY_ID = "00000000-0000-4000-8000-00000000a001";
const COMPANY_SLUG = "target-plant-a001";
const OTHER_ID = "00000000-0000-4000-8000-00000000b002";
const OTHER_SLUG = "other-plant-b002";
const EMPTY_RECONCILE = { rows: [], mapCount: 0, legacyDieCopyCount: 0, bundleCount: 0 };

let root = "";
let packageDir = "";
let meCompany: { id: string; slug: string } | null = null;
// Procedures the fake answers besides auth.me; any other procedure fails, so a run stops there.
let responses: Record<string, unknown> = {};
let calls: string[] = [];
// Pacing tests: an error to answer instead, once per queued entry, and a fake clock each call advances.
type Fault = { status: number; code?: string; message: string; plainText?: boolean };
let faults: Record<string, Fault[]> = {};
let costMs: Record<string, number> = {};
let fakeNow = 0;
// The input of every call, per procedure, in call order (a resend must carry the same clientRequestId).
let inputs: Record<string, unknown[]> = {};
let server: ReturnType<typeof Bun.serve>;
let url = "";
let origin = "";

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fcms-import-test-"));
  const input = join(root, "input");
  packageDir = join(root, "package");
  await Bun.write(join(input, "variants.json"), JSON.stringify([{
    s_no: "A", name: "Fourcubes", series: "Series A", print_series: "Section A",
    length: 50, breadth: 25, thickness: 1.2, leg: 0, range: "{\"start\":2.5,\"end\":2.7}",
  }]));
  await Bun.write(join(input, "live.json"), JSON.stringify([{
    sr_no: "26I4086", uid: "c000000000000000000000001", weight: 52.4, quantity: 20, length: 12, cast_id: null,
    created_at: "2026-09-01 04:00:00", modified_at: "2026-09-01 05:00:00", vs_no: "A", po_no: null, loction: 1, status: "STOCK",
  }]));
  await Bun.write(join(input, "sold.json"), "[]");
  await buildFcmsCutoverPackage({ input, output: packageDir, generatedAt: "2026-11-28T00:00:00.000Z" });

  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const procedures = new URL(request.url).pathname.replace(/^\/trpc\//, "").split(",");
      calls.push(...procedures);
      // httpBatchLink posts mutations as {"0": input, "1": input, …}.
      const posted = request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : {};
      procedures.forEach((procedure, index) => {
        inputs[procedure] = [...(inputs[procedure] ?? []), posted[String(index)]];
      });
      for (const procedure of procedures) fakeNow += costMs[procedure] ?? 0;
      const fault = procedures.length === 1 ? faults[procedures[0]!]?.shift() : undefined;
      if (fault?.plainText) return new Response(fault.message, { status: fault.status, headers: { "content-type": "text/html" } });
      if (fault) {
        return Response.json([{ error: { message: fault.message, code: -32603, data: { code: fault.code, httpStatus: fault.status } } }], { status: fault.status });
      }
      const answered = (procedure: string) => procedure === "auth.me" || procedure in responses;
      const body = procedures.map((procedure) =>
        procedure === "auth.me"
          ? { result: { data: { user: { id: "u1" }, company: meCompany } } }
          : answered(procedure)
            ? { result: { data: responses[procedure] } }
            : { error: { message: `fake server stops at ${procedure}`, code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 } } },
      );
      const failed = procedures.some((procedure) => !answered(procedure));
      return Response.json(body, { status: failed ? 500 : 200 });
    },
  });
  url = `http://127.0.0.1:${server.port}/trpc`;
  origin = new URL(url).origin;
});

afterAll(async () => {
  server?.stop(true);
  if (root) await rm(root, { recursive: true, force: true });
});

/**
 * A run with the package and URL filled in. A run that is not --check-only gets --write, as the runbook types it.
 * The subprocess sleeps for real, so a write run gets --min-gap-ms 0 unless the test sets its own: the startup
 * gap would otherwise hold every guard test for 10 s. The in-process pacing tests check the waits.
 */
async function runImport(args: string[], dir = packageDir) {
  const mode = args.includes("--check-only") ? [] : args.includes("--min-gap-ms") ? ["--write"] : ["--min-gap-ms", "0", "--write"];
  return runRaw(["--package", dir, "--url", url, "--allow-exceptions", ...args, ...mode]);
}

/** `bunFlags` go before the script path, where Bun keeps them for itself and the script never sees them in argv. */
async function runRaw(args: string[], bunFlags: string[] = []) {
  calls = [];
  const proc = Bun.spawn(["bun", ...bunFlags, RUNNER, ...args], {
    env: { ...process.env, ORRN_SESSION_COOKIE: "fake-session=1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out: `${stdout}\n${stderr}`, calls: [...calls] };
}

async function exists(path: string) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** A copy of the package whose manifest carries a field written by the old package script, checksums rewritten. */
async function packageWithManifest(name: string, patch: Record<string, unknown>, source = packageDir) {
  const dir = join(root, name);
  await cp(source, dir, { recursive: true });
  const manifest = { ...JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")), ...patch };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(join(dir, "manifest.json"), text);
  const digest = createHash("sha256").update(text).digest("hex");
  const checksums = (await readFile(join(dir, "checksums.sha256"), "utf8")).replace(/^[0-9a-f]{64} {2}manifest\.json$/m, `${digest}  manifest.json`);
  await writeFile(join(dir, "checksums.sha256"), checksums);
  return dir;
}

describe("FCMS cutover runner tenant guard", () => {
  beforeEach(() => {
    responses = {};
  });

  test("the package names no tenant", async () => {
    const manifest = JSON.parse(await readFile(join(packageDir, "manifest.json"), "utf8"));
    expect(manifest).not.toHaveProperty("companySlug");
    const readme = await readFile(join(packageDir, "README.md"), "utf8");
    expect(readme).toContain("--company-slug COMPANY_SLUG");
    // The printed command must be one the runner accepts: a write run says --write after the script path.
    expect(readme).toMatch(/fcms-cutover-import\.ts \\\n[^`]*--write\n/);
    expect(readme).toContain("--check-only");
  });

  test("--company-slug is required, also for --check-only", async () => {
    const check = await runImport(["--company", COMPANY_ID, "--check-only"]);
    expect(check.code).not.toBe(0);
    expect(check.out).toContain("--company-slug");
    expect(check.out).not.toContain("verified");

    meCompany = { id: COMPANY_ID, slug: COMPANY_SLUG };
    const live = await runImport(["--company", COMPANY_ID]);
    expect(live.code).not.toBe(0);
    expect(live.out).toContain("--company-slug");
    expect(live.calls).toEqual([]);
  });

  test("a flag is never taken as the value of --company-slug or --company", async () => {
    const slug = await runImport(["--company", COMPANY_ID, "--company-slug", "--check-only"]);
    expect(slug.code).not.toBe(0);
    expect(slug.out).toContain("Usage");
    const id = await runImport(["--company", "--company-slug", COMPANY_SLUG, "--check-only"]);
    expect(id.code).not.toBe(0);
    expect(id.out).toContain("Usage");
  });

  test("--check-only verifies the package with both arguments and calls no server", async () => {
    const result = await runImport(["--company", COMPANY_ID, "--company-slug", COMPANY_SLUG, "--check-only"]);
    expect(result.out).toContain("verified");
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([]);
  });

  for (const [label, company] of [
    ["another tenant's slug", { id: COMPANY_ID, slug: OTHER_SLUG }],
    ["another tenant's id", { id: OTHER_ID, slug: COMPANY_SLUG }],
    ["the other tenant", { id: OTHER_ID, slug: OTHER_SLUG }],
    ["the old hard-coded slug", { id: COMPANY_ID, slug: "fourcubes" }],
    ["no active company", null],
  ] as const) {
    test(`refuses ${label} before any read or write`, async () => {
      meCompany = company;
      const result = await runImport(["--company", COMPANY_ID, "--company-slug", COMPANY_SLUG]);
      expect(result.code).not.toBe(0);
      expect(result.out).toContain("Refusing tenant");
      expect(result.calls).toEqual(["auth.me"]);
      expect(await exists(join(packageDir, "import-receipt.json"))).toBe(false);
    });
  }

  test("passes the guard only when the session's company id and slug both match", async () => {
    meCompany = { id: COMPANY_ID, slug: COMPANY_SLUG };
    const result = await runImport(["--company", COMPANY_ID, "--company-slug", COMPANY_SLUG]);
    // The fake server fails the first call after the guard, so nothing is written.
    expect(result.code).not.toBe(0);
    expect(result.out).not.toContain("Refusing tenant");
    expect(result.calls).toEqual(["auth.me", "legacy.reconcile"]);
  });

  test("an older manifest's companySlug \"fourcubes\" is informational and grants nothing", async () => {
    const legacy = await packageWithManifest("legacy-package", { companySlug: "fourcubes" });
    const check = await runImport(["--company", COMPANY_ID, "--company-slug", COMPANY_SLUG, "--check-only"], legacy);
    expect(check.code).toBe(0);
    expect(check.out).toContain("verified");
    expect(check.out).toContain("ignored");

    meCompany = { id: COMPANY_ID, slug: "fourcubes" };
    const oldSlug = await runImport(["--company", COMPANY_ID, "--company-slug", COMPANY_SLUG], legacy);
    expect(oldSlug.code).not.toBe(0);
    expect(oldSlug.out).toContain("Refusing tenant");
    expect(oldSlug.calls).toEqual(["auth.me"]);

    meCompany = { id: COMPANY_ID, slug: COMPANY_SLUG };
    const matched = await runImport(["--company", COMPANY_ID, "--company-slug", COMPANY_SLUG], legacy);
    expect(matched.calls).toEqual(["auth.me", "legacy.reconcile"]);
  });

  test("a manifest naming any other tenant slug is refused before any server call", async () => {
    const other = await packageWithManifest("other-slug-package", { companySlug: COMPANY_SLUG });
    meCompany = { id: COMPANY_ID, slug: COMPANY_SLUG };
    const result = await runImport(["--company", COMPANY_ID, "--company-slug", COMPANY_SLUG], other);
    expect(result.code).not.toBe(0);
    expect(result.calls).toEqual([]);
  });
});

/** A private copy of the package, so a receipt written by one test never leaks into another. */
async function packageCopy(name: string, source = packageDir) {
  const dir = join(root, name);
  await cp(source, dir, { recursive: true });
  return dir;
}

async function manifestOf(dir: string) {
  return JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as { packageId: string };
}

describe("FCMS cutover runner arguments", () => {
  beforeEach(() => {
    meCompany = { id: COMPANY_ID, slug: COMPANY_SLUG };
    responses = { "legacy.reconcile": EMPTY_RECONCILE };
  });

  const target = ["--company", COMPANY_ID, "--company-slug", COMPANY_SLUG];
  for (const [label, extra] of [
    ["a misspelled --check-only", ["--checkonly"]],
    ["--dry-run", ["--dry-run"]],
    ["a single-dash flag", ["-check-only"]],
    ["--check-only=true", ["--check-only=true"]],
    ["a stray positional", ["check-only"]],
    ["a repeated --company", ["--company", OTHER_ID]],
    ["a repeated --check-only", ["--check-only", "--check-only"]],
  ] as const) {
    test(`${label} is a usage error that calls no server and writes nothing`, async () => {
      const dir = await packageCopy(`args-${label.replace(/[^a-z]+/gi, "-")}`);
      const result = await runImport([...target, ...extra], dir);
      expect(result.code).not.toBe(0);
      expect(result.out).toContain("Usage");
      expect(result.out).not.toContain("verified");
      expect(result.calls).toEqual([]);
      expect(await exists(join(dir, "import-receipt.json"))).toBe(false);
    });
  }

  test("an option with no value at the end is a usage error", async () => {
    const result = await runRaw(["--url", url, "--allow-exceptions", ...target, "--package"]);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("Usage");
    expect(result.calls).toEqual([]);
  });

  test("a write run needs --write: with neither --write nor --check-only nothing is read or sent", async () => {
    const dir = await packageCopy("args-no-mode");
    const result = await runRaw(["--package", dir, "--url", url, "--allow-exceptions", ...target]);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("Usage");
    expect(result.out).toContain("--write");
    expect(result.calls).toEqual([]);
    expect(await exists(join(dir, "import-receipt.json"))).toBe(false);
  });

  test("--write and --check-only together are a usage error", async () => {
    const dir = await packageCopy("args-both-modes");
    const result = await runRaw(["--package", dir, "--url", url, "--allow-exceptions", ...target, "--write", "--check-only"]);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("Usage");
    expect(result.out).not.toContain("verified");
    expect(result.calls).toEqual([]);
    expect(await exists(join(dir, "import-receipt.json"))).toBe(false);
  });

  // 06 re-review D1: `bun --check-only fcms-cutover-import.ts …` keeps --check-only in process.execArgv, so the
  // script never saw it and imported. Any Bun option before the script path is now refused.
  for (const [label, bunFlags, extra] of [
    ["--check-only before the script path (the old command shape)", ["--check-only"], []],
    ["--check-only before the script path with --write after it", ["--check-only"], ["--write"]],
    ["--write before the script path", ["--write"], ["--check-only"]],
    ["a real Bun option before the script path", ["--smol"], ["--write"]],
  ] as const) {
    test(`${label} is refused before anything is read or sent`, async () => {
      const dir = await packageCopy(`args-bun-${label.replace(/[^a-z]+/gi, "-")}`);
      const result = await runRaw(["--package", dir, "--url", url, "--allow-exceptions", ...target, ...extra], [...bunFlags]);
      expect(result.code).not.toBe(0);
      expect(result.out).toContain("before the script path");
      expect(result.out).not.toContain("verified");
      expect(result.calls).toEqual([]);
      expect(await exists(join(dir, "import-receipt.json"))).toBe(false);
    });
  }

  test("an invalid --url is a usage error before anything is read", async () => {
    const result = await runRaw(["--package", packageDir, "--url", "api.orrn.in/trpc", "--allow-exceptions", ...target, "--check-only"]);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("--url");
    expect(result.out).not.toContain("verified");
  });

  test("arguments may come in any order", async () => {
    const result = await runRaw(["--check-only", "--company-slug", COMPANY_SLUG, "--allow-exceptions", "--package", packageDir, "--company", COMPANY_ID, "--url", url]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("verified");
    expect(result.calls).toEqual([]);
  });
});

describe("FCMS cutover runner empty-target guard", () => {
  const target = ["--company", COMPANY_ID, "--company-slug", COMPANY_SLUG];
  beforeEach(() => {
    meCompany = { id: COMPANY_ID, slug: COMPANY_SLUG };
  });

  for (const [label, reconcile, named] of [
    ["live bundles", { rows: [{ historical: false, locationId: "loc-1", count: 3, weightG: 9000 }], mapCount: 3, legacyDieCopyCount: 0, bundleCount: 3 }, "3 live"],
    ["history bundles", { rows: [{ historical: true, locationId: null, count: 5, weightG: 1000 }], mapCount: 5, legacyDieCopyCount: 0, bundleCount: 5 }, "5 history"],
    ["legacy CUID maps", { rows: [], mapCount: 7, legacyDieCopyCount: 0, bundleCount: 0 }, "7 old QR"],
    ["pending die copies", { rows: [], mapCount: 0, legacyDieCopyCount: 2, bundleCount: 0 }, "2 pending"],
    // 06 re-review D2: a tenant that packs in ORRN has bundles and no old QR links.
    ["bundles with no old QR link", { rows: [], mapCount: 0, legacyDieCopyCount: 0, bundleCount: 9 }, "9 bundles"],
  ] as const) {
    test(`with no receipt, refuses a target that already has ${label} before any write`, async () => {
      const dir = await packageCopy(`nonempty-${label.replace(/ /g, "-")}`);
      responses = { "legacy.reconcile": reconcile, "stock.locations.list": { items: [] } };
      const result = await runImport(target, dir);
      expect(result.code).not.toBe(0);
      expect(result.out).toContain("not empty");
      expect(result.out).toContain(named);
      expect(result.calls).toEqual(["auth.me", "legacy.reconcile"]);
      expect(await exists(join(dir, "import-receipt.json"))).toBe(false);
    });
  }

  test("with no receipt, refuses a server whose reconcile has no bundle count, before any write", async () => {
    const dir = await packageCopy("no-bundle-count");
    responses = { "legacy.reconcile": { rows: [], mapCount: 0, legacyDieCopyCount: 0 }, "stock.locations.list": { items: [] } };
    const result = await runImport(target, dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("bundleCount");
    expect(result.calls).toEqual(["auth.me", "legacy.reconcile"]);
    expect(await exists(join(dir, "import-receipt.json"))).toBe(false);
  });

  test("an empty target passes and the new receipt records the chunk size", async () => {
    const dir = await packageCopy("empty-target");
    responses = { "legacy.reconcile": EMPTY_RECONCILE };
    const result = await runImport(target, dir);
    // The fake stops at the locations list, after the receipt is written.
    expect(result.out).not.toContain("not empty");
    expect(result.calls).toEqual(["auth.me", "legacy.reconcile", "stock.locations.list"]);
    const receipt = JSON.parse(await readFile(join(dir, "import-receipt.json"), "utf8"));
    // New builds default to 500 rows per request (doc 13); the receipt records the package's own size.
    expect(receipt).toMatchObject({ packageId: (await manifestOf(dir)).packageId, companyId: COMPANY_ID, origin, chunkSize: 500, baseline: EMPTY_RECONCILE });
  });

  test("a resume with this package's receipt continues on a target that is no longer empty", async () => {
    const dir = await packageCopy("resume");
    const { packageId } = await manifestOf(dir);
    await writeFile(join(dir, "import-receipt.json"), JSON.stringify({ packageId, companyId: COMPANY_ID, origin, chunkSize: 500, baseline: EMPTY_RECONCILE, completed: {} }));
    responses = { "legacy.reconcile": { rows: [{ historical: false, locationId: "loc-1", count: 1, weightG: 52_400 }], mapCount: 1, legacyDieCopyCount: 1, bundleCount: 1 } };
    const result = await runImport(target, dir);
    expect(result.out).not.toContain("not empty");
    expect(result.calls).toEqual(["auth.me", "stock.locations.list"]);
  });

  test("a receipt from before the chunk-size field counts as 2,000 rows and still resumes", async () => {
    // Every package built before the option was a 2,000-row package; a rebuild at 2,000 has the same ID, request IDs and import files.
    const dir = join(root, "resume-old-receipt");
    await buildFcmsCutoverPackage({ input: join(root, "input"), output: dir, generatedAt: "2026-11-28T00:00:00.000Z", chunkSize: 2000 });
    const { packageId } = await manifestOf(dir);
    await writeFile(join(dir, "import-receipt.json"), JSON.stringify({ packageId, companyId: COMPANY_ID, origin, baseline: EMPTY_RECONCILE, completed: {} }));
    const result = await runImport(target, dir);
    expect(result.calls).toEqual(["auth.me", "stock.locations.list"]);
  });

  test("deleting the receipt after chunks landed is refused, never a silent pass", async () => {
    const dir = await packageCopy("deleted-receipt");
    responses = { "legacy.reconcile": { rows: [{ historical: true, locationId: null, count: 2000, weightG: 1 }], mapCount: 2000, legacyDieCopyCount: 1, bundleCount: 2000 } };
    const result = await runImport(target, dir);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("not empty");
    expect(result.calls).toEqual(["auth.me", "legacy.reconcile"]);
    expect(await exists(join(dir, "import-receipt.json"))).toBe(false);
  });
});

describe("FCMS cutover runner receipt identity", () => {
  const target = ["--company", COMPANY_ID, "--company-slug", COMPANY_SLUG];
  beforeEach(() => {
    meCompany = { id: COMPANY_ID, slug: COMPANY_SLUG };
    responses = { "legacy.reconcile": EMPTY_RECONCILE, "stock.locations.list": { items: [] } };
  });

  const receiptCases: Array<[string, (packageId: string) => Record<string, unknown>, string]> = [
    ["another package", () => ({ packageId: "0123456789abcdef", companyId: COMPANY_ID, origin, chunkSize: 2000 }), "another package or company"],
    ["another company", (packageId) => ({ packageId, companyId: OTHER_ID, origin, chunkSize: 2000 }), "another package or company"],
    // 06 re-review D5: a local rehearsal run inside the real package must not pass as a prod resume.
    ["another server", (packageId) => ({ packageId, companyId: COMPANY_ID, origin: "http://localhost:3000", chunkSize: 2000 }), "another server"],
    ["no server at all (written before 2026-12-11)", (packageId) => ({ packageId, companyId: COMPANY_ID, chunkSize: 2000 }), "another server"],
  ];
  for (const [label, receiptFor, message] of receiptCases) {
    test(`refuses a receipt from ${label} before any read of tenant data or write`, async () => {
      const dir = await packageCopy(`receipt-${label.replace(/[^a-z0-9]+/gi, "-")}`);
      const { packageId } = await manifestOf(dir);
      const written = JSON.stringify({ ...receiptFor(packageId), baseline: EMPTY_RECONCILE, completed: {} });
      await writeFile(join(dir, "import-receipt.json"), written);
      const result = await runImport(target, dir);
      expect(result.code).not.toBe(0);
      expect(result.out).toContain(message);
      expect(result.calls).toEqual(["auth.me"]);
      expect(await readFile(join(dir, "import-receipt.json"), "utf8")).toBe(written);
    });
  }
});

describe("FCMS cutover runner chunk size", () => {
  const target = ["--company", COMPANY_ID, "--company-slug", COMPANY_SLUG];
  beforeEach(() => {
    meCompany = { id: COMPANY_ID, slug: COMPANY_SLUG };
    responses = { "legacy.reconcile": EMPTY_RECONCILE };
  });

  test("refuses a re-chunked package whose receipt was written at another chunk size", async () => {
    const dir = join(root, "rechunked");
    await buildFcmsCutoverPackage({ input: join(root, "input"), output: dir, generatedAt: "2026-11-28T00:00:00.000Z", chunkSize: 1000 });
    const { packageId } = await manifestOf(dir);
    expect(packageId).toBe((await manifestOf(packageDir)).packageId);
    const check = await runImport([...target, "--check-only"], dir);
    expect(check.code).toBe(0);
    for (const receipt of [
      { packageId, companyId: COMPANY_ID, origin, chunkSize: 2000, baseline: EMPTY_RECONCILE, completed: {} },
      { packageId, companyId: COMPANY_ID, origin, baseline: EMPTY_RECONCILE, completed: {} },
    ]) {
      await writeFile(join(dir, "import-receipt.json"), JSON.stringify(receipt));
      const result = await runImport(target, dir);
      expect(result.code).not.toBe(0);
      expect(result.out).toContain("chunk size");
      expect(result.calls).toEqual(["auth.me"]);
    }
  });

  test("refuses a bundle chunk that holds more rows than the manifest's chunk size", async () => {
    const input = join(root, "input-101");
    await cp(join(root, "input"), input, { recursive: true });
    await Bun.write(join(input, "live.json"), JSON.stringify(Array.from({ length: 101 }, (_, index) => ({
      sr_no: `26I${5000 + index}`, uid: `c${String(index + 1).padStart(24, "0")}`, weight: 52.4, quantity: 20, length: 12, cast_id: null,
      created_at: "2026-09-01 04:00:00", modified_at: "2026-09-01 05:00:00", vs_no: "A", po_no: null, loction: 1, status: "STOCK",
    }))));
    const built = join(root, "package-101");
    await buildFcmsCutoverPackage({ input, output: built, generatedAt: "2026-11-28T00:00:00.000Z" });
    expect((await runImport([...target, "--check-only"], built)).code).toBe(0);
    const shrunk = await packageWithManifest("package-101-c100", { chunkSize: 100 }, built);
    const result = await runImport([...target, "--check-only"], shrunk);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("Invalid bundle chunk");
    expect(result.out).not.toContain("verified");
  });
});

// Doc 13 (2026-12-12): chunks sent back to back overloaded prod D1. The runner is driven in-process here so a
// fake clock and sleep stand in for real waits; the fake server advances the clock by each procedure's cost.
describe("FCMS cutover runner pacing and retry", () => {
  const target = ["--company", COMPANY_ID, "--company-slug", COMPANY_SLUG];
  const yards = Array.from({ length: 6 }, (_, index) => ({ id: `yard-Y${index + 1}`, code: `Y${index + 1}`, kind: "yard", active: true }));
  const FINAL_RECONCILE = { rows: [{ historical: false, locationId: "yard-Y1", count: 1, weightG: 52_400 }], mapCount: 1, legacyDieCopyCount: 1, bundleCount: 1 };
  const overload: Fault = { status: 500, code: "INTERNAL_SERVER_ERROR", message: "Failed query: select * from session where token = ? params: raw-session-token-xyz" };
  const d1: Fault = { status: 500, code: "INTERNAL_SERVER_ERROR", message: "D1_ERROR: D1 DB is overloaded. Too many requests queued. [7429]" };
  const badGateway: Fault = { status: 502, plainText: true, message: "<html>502 Bad Gateway</html>" };

  beforeEach(() => {
    meCompany = { id: COMPANY_ID, slug: COMPANY_SLUG };
    faults = {};
    costMs = {};
    fakeNow = 0;
    inputs = {};
    responses = {
      "legacy.reconcile": FINAL_RECONCILE,
      "stock.locations.list": { items: yards },
      "die.validateImport": { errors: [], validRows: [{ series: "Series A", sectionCode: "A" }], duplicates: [] },
      "die.processImport": { success: true, count: 1 },
      "legacy.importDieCopies": { replayed: false, copyCount: 1 },
      "legacy.importLive": { replayed: false, bundleCount: 1 },
    };
  });

  /** A package copy with a fresh receipt (baseline: empty), so the only reconcile call is the final one. */
  async function resumable(name: string) {
    const dir = await packageCopy(name);
    const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as { packageId: string; chunkSize: number; steps: { clientRequestId: string; kind: string }[] };
    await writeFile(join(dir, "import-receipt.json"), JSON.stringify({ packageId: manifest.packageId, companyId: COMPANY_ID, origin, chunkSize: manifest.chunkSize, baseline: EMPTY_RECONCILE, completed: {} }));
    return { dir, manifest };
  }

  async function runInProcess(dir: string, extra: string[] = []) {
    calls = [];
    const waits: number[] = [];
    const callsAtWait: number[] = [];
    const lines: string[] = [];
    const run = runFcmsCutoverImport(["--package", dir, "--url", url, "--allow-exceptions", ...target, ...extra, "--write"], {
      sleep: async (ms) => {
        waits.push(ms);
        callsAtWait.push(calls.length);
        fakeNow += ms;
      },
      now: () => fakeNow,
      random: () => 0,
      log: (line) => {
        lines.push(line);
      },
      env: { ORRN_SESSION_COOKIE: "fake-session=1" },
    });
    const error = await run.then(() => null, (caught: unknown) => caught as Error);
    return { error, waits, callsAtWait, lines, calls: [...calls], out: `${lines.join("\n")}\n${error?.message ?? ""}` };
  }

  const receiptOf = async (dir: string) => JSON.parse(await readFile(join(dir, "import-receipt.json"), "utf8")) as { completed: Record<string, unknown>; reconciledAt?: string };

  test("a write run waits the minimum gap before its first request, so a rerun after a stop misses D1's refusal window", async () => {
    const { dir } = await resumable("pace-startup");
    const result = await runInProcess(dir);
    expect(result.error).toBeNull();
    expect(result.waits[0]).toBe(10_000);
    // The first wait comes before auth.me, while nothing has been sent.
    expect(result.callsAtWait[0]).toBe(0);
    expect(result.lines.find((line) => line.startsWith("waiting"))).toContain("before the first request");
    const slow = await runInProcess((await resumable("pace-startup-floor")).dir, ["--min-gap-ms", "45000"]);
    expect(slow.waits[0]).toBe(45_000);
    expect(slow.callsAtWait[0]).toBe(0);
  });

  test("waits max(10 s, 3 x the last step) before every step and before the final reconcile", async () => {
    const { dir, manifest } = await resumable("pace-gap");
    costMs = { "die.validateImport": 500, "die.processImport": 1_500, "legacy.importDieCopies": 4_000, "legacy.importLive": 7_000 };
    const result = await runInProcess(dir);
    expect(result.error).toBeNull();
    // startup: 10 s before auth.me; dies: 10 s; copies after a 2 s dies step: 10 s; live after a 4 s copies step: 12 s;
    // reconcile after a 7 s live step: 21 s.
    expect(result.waits).toEqual([10_000, 10_000, 10_000, 12_000, 21_000]);
    expect(result.lines.filter((line) => line.startsWith("waiting"))).toHaveLength(5);
    const receipt = await receiptOf(dir);
    expect(Object.keys(receipt.completed).sort()).toEqual(["locations", ...manifest.steps.map((step) => step.clientRequestId)].sort());
    expect(receipt.reconciledAt).toBeString();
  });

  test("--min-gap-ms sets the floor; 3 x a slow step still applies", async () => {
    const { dir } = await resumable("pace-min-gap");
    costMs = { "legacy.importLive": 5_000 };
    const result = await runInProcess(dir, ["--min-gap-ms", "30000"]);
    expect(result.error).toBeNull();
    expect(result.waits).toEqual([30_000, 30_000, 30_000, 30_000, 30_000]);
    const fast = await runInProcess((await resumable("pace-zero-gap")).dir, ["--min-gap-ms", "0"]);
    expect(fast.error).toBeNull();
    expect(fast.waits).toEqual([15_000]);
    expect(fast.out).toContain("--min-gap-ms 0 is below 10000");
  });

  test("a transient failure resends the same step and the receipt gets one entry for it", async () => {
    const { dir, manifest } = await resumable("pace-transient");
    faults = { "legacy.importLive": [overload, d1, badGateway] };
    const result = await runInProcess(dir);
    expect(result.error).toBeNull();
    expect(result.calls).toEqual([
      "auth.me",
      "stock.locations.list",
      "stock.locations.list",
      "die.validateImport",
      "die.processImport",
      "legacy.importDieCopies",
      "legacy.importLive",
      "legacy.importLive",
      "legacy.importLive",
      "legacy.importLive",
      "legacy.reconcile",
    ]);
    // Startup gap; gaps before dies, copies and live; then 15, 30 and 60 s before attempts 2 to 4; then the gap before reconcile.
    expect(result.waits).toEqual([10_000, 10_000, 10_000, 10_000, 15_000, 30_000, 60_000, 10_000]);
    expect(result.lines.filter((line) => line.includes("Resending the same request"))).toHaveLength(3);
    expect(result.out).toContain("HTTP 502");
    // The 500 text carried a bound parameter (on prod, the session token). It is never logged.
    expect(result.out).not.toContain("raw-session-token-xyz");
    const receipt = await receiptOf(dir);
    const live = manifest.steps.find((step) => step.kind === "live")!.clientRequestId;
    // Every attempt resent the same request: same clientRequestId, same rows.
    const sent = inputs["legacy.importLive"] as { clientRequestId: string; rows: unknown[] }[];
    expect(sent).toHaveLength(4);
    expect(sent.map((input) => input.clientRequestId)).toEqual([live, live, live, live]);
    expect(new Set(sent.map((input) => JSON.stringify(input))).size).toBe(1);
    expect(receipt.completed[live]).toMatchObject({ kind: "live", count: 1, result: { replayed: false } });
    expect(Object.keys(receipt.completed).sort()).toEqual(["locations", ...manifest.steps.map((step) => step.clientRequestId)].sort());
    expect(receipt.reconciledAt).toBeString();
  });

  test("a sections step whose write landed before its answer was lost is resent and confirmed as replayed", async () => {
    const { dir, manifest } = await resumable("pace-dies-replayed");
    faults = { "die.processImport": [{ status: 500, code: "INTERNAL_SERVER_ERROR", message: "network lost the answer" }] };
    let validations = 0;
    // The first validation finds the section new; after the lost write, the resend finds it already there.
    const dies = manifest.steps.find((step) => step.kind === "dies")!.clientRequestId;
    responses = {
      ...responses,
      get "die.validateImport"() {
        validations += 1;
        return validations === 1
          ? { errors: [], validRows: [{ series: "Series A", sectionCode: "A" }], duplicates: [] }
          : { errors: [], validRows: [], duplicates: [{ series: "Series A", sectionCode: "A" }] };
      },
    };
    const result = await runInProcess(dir);
    expect(result.error).toBeNull();
    expect(result.calls.slice(3, 7)).toEqual(["die.validateImport", "die.processImport", "die.validateImport", "legacy.importDieCopies"]);
    const receipt = await receiptOf(dir);
    expect(receipt.completed[dies]).toMatchObject({ kind: "dies", result: { replayed: true, existing: 1 } });
    expect(Object.keys(receipt.completed)).toHaveLength(manifest.steps.length + 1);
  });

  for (const [reason, rangeStated] of [["brochure", true], ["declared", true], ["inferred", false], ["provisional", false]] as const) {
    test(`a section whose range is ${reason} is imported as ${rangeStated ? "stated" : "not known"}`, async () => {
      const { dir, manifest } = await resumable(`range-${reason}`);
      // The package says why in its copies file; the sections file never did, so older packages work too.
      const file = (manifest.steps as { kind: string; file?: string }[]).find((step) => step.kind === "copies")!.file!;
      const copies = JSON.parse(await readFile(join(dir, file), "utf8")) as { rows: { reviewReason: string }[] };
      copies.rows[0]!.reviewReason = reason;
      const text = JSON.stringify(copies);
      await writeFile(join(dir, file), text);
      const digest = createHash("sha256").update(text).digest("hex");
      const checksums = await readFile(join(dir, "checksums.sha256"), "utf8");
      await writeFile(join(dir, "checksums.sha256"), checksums.split("\n").map((line) => (line.endsWith(`  ${file}`) ? `${digest}  ${file}` : line)).join("\n"));
      const result = await runInProcess(dir);
      expect(result.error).toBeNull();
      expect(inputs["die.processImport"]).toMatchObject([{ newRows: [{ sectionCode: "A", rangeStated }] }]);
    });
  }

  test("a 4xx refusal is never resent and the receipt keeps the steps before it", async () => {
    const { dir, manifest } = await resumable("pace-refused");
    faults = { "legacy.importLive": [{ status: 409, code: "CONFLICT", message: "Serial 26I4086 already exists" }] };
    const result = await runInProcess(dir);
    expect(result.error?.message).toContain("not retried");
    expect(result.error?.message).toContain("HTTP 409 CONFLICT");
    expect(result.error?.message).toContain("2 of 3 steps confirmed");
    expect(result.calls.filter((call) => call === "legacy.importLive")).toHaveLength(1);
    expect(result.calls).not.toContain("legacy.reconcile");
    expect(result.waits).toEqual([10_000, 10_000, 10_000, 10_000]);
    const receipt = await receiptOf(dir);
    expect(Object.keys(receipt.completed).sort()).toEqual(["locations", ...manifest.steps.filter((step) => step.kind !== "live").map((step) => step.clientRequestId)].sort());
    expect(receipt.reconciledAt).toBeUndefined();
  });

  test("a section refusal from validateImport is not resent", async () => {
    const { dir } = await resumable("pace-section-refused");
    responses["die.validateImport"] = { errors: [{ error: "band is inverted" }], validRows: [], duplicates: [] };
    const result = await runInProcess(dir);
    expect(result.error?.message).toContain("Section import refused: band is inverted");
    expect(result.calls.filter((call) => call === "die.validateImport")).toHaveLength(1);
    expect(result.calls).not.toContain("die.processImport");
  });

  test("after 5 transient failures it stops with the receipt intact, and a rerun resumes that step once", async () => {
    const { dir, manifest } = await resumable("pace-exhausted");
    faults = { "legacy.importLive": [d1, d1, d1, d1, d1] };
    const stopped = await runInProcess(dir);
    expect(stopped.error?.message).toContain("failed 5 times");
    expect(stopped.error?.message).toContain("The receipt is intact");
    expect(stopped.error?.message).toContain("Rerun the identical command");
    expect(stopped.calls.filter((call) => call === "legacy.importLive")).toHaveLength(5);
    expect(stopped.waits).toEqual([10_000, 10_000, 10_000, 10_000, 15_000, 30_000, 60_000, 120_000]);
    const before = await receiptOf(dir);
    const live = manifest.steps.find((step) => step.kind === "live")!.clientRequestId;
    expect(before.completed[live]).toBeUndefined();
    expect(Object.keys(before.completed)).toHaveLength(manifest.steps.length);

    responses["legacy.importLive"] = { replayed: true, bundleCount: 1 };
    const resumed = await runInProcess(dir);
    expect(resumed.error).toBeNull();
    expect(resumed.calls).toEqual(["auth.me", "stock.locations.list", "stock.locations.list", "legacy.importLive", "legacy.reconcile"]);
    const after = await receiptOf(dir);
    expect(after.completed[live]).toMatchObject({ kind: "live", result: { replayed: true } });
    expect(Object.keys(after.completed)).toHaveLength(manifest.steps.length + 1);
  });

  test("a transient failure of the final reconcile is resent; it writes nothing", async () => {
    const { dir } = await resumable("pace-final");
    faults = { "legacy.reconcile": [d1] };
    const result = await runInProcess(dir);
    expect(result.error).toBeNull();
    expect(result.calls.filter((call) => call === "legacy.reconcile")).toHaveLength(2);
    expect((await receiptOf(dir)).reconciledAt).toBeString();
  });

  for (const value of ["-1", "1.5", "10s", "600001"]) {
    test(`--min-gap-ms ${value} is a usage error before anything is sent`, async () => {
      const dir = await packageCopy(`pace-bad-gap-${value.replace(/[^a-z0-9]/gi, "_")}`);
      const result = await runRaw(["--package", dir, "--url", url, "--allow-exceptions", ...target, "--min-gap-ms", value, "--write"]);
      expect(result.code).not.toBe(0);
      expect(result.out).toMatch(/Usage|min-gap-ms/);
      expect(result.calls).toEqual([]);
      expect(await exists(join(dir, "import-receipt.json"))).toBe(false);
    });
  }

  test("the command never prints a raw server error, also before the first step", async () => {
    const dir = await packageCopy("pace-redacted-startup");
    faults = { "legacy.reconcile": [overload] };
    const result = await runImport(target, dir);
    expect(result.code).not.toBe(0);
    expect(result.calls).toEqual(["auth.me", "legacy.reconcile"]);
    expect(result.out).toContain("Failed query: select * from session where token = ?");
    expect(result.out).toContain("[params redacted]");
    expect(result.out).not.toContain("raw-session-token-xyz");
  });

  test("--check-only with --min-gap-ms sends nothing and waits for nothing", async () => {
    calls = [];
    const waits: number[] = [];
    const lines: string[] = [];
    await runFcmsCutoverImport(["--package", packageDir, "--url", url, "--allow-exceptions", ...target, "--min-gap-ms", "0", "--check-only"], {
      sleep: async (ms) => {
        waits.push(ms);
      },
      log: (line) => {
        lines.push(line);
      },
      env: {},
    });
    expect(lines.join("\n")).toContain("verified (chunk size 500)");
    expect(calls).toEqual([]);
    expect(waits).toEqual([]);
  });
});
