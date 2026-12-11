import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildFcmsCutoverPackage } from "../scripts/fcms-cutover-package";

// The runner is a top-level script, so it is driven as a subprocess against a local fake tRPC
// server. The fake records every procedure the runner calls: a refused tenant must stop after
// `auth.me`, before any read of the tenant's data and before any write.

const RUNNER = join(import.meta.dir, "..", "scripts", "fcms-cutover-import.ts");
const COMPANY_ID = "77ce3591-4960-4219-bfac-3749e8c1c25c";
const COMPANY_SLUG = "fourcubesllp-e03135c3";
const OTHER_ID = "f869924a-b5d0-4125-a3b1-9b4c9a8e26c3";
const OTHER_SLUG = "fourcubes-industry-llp-4210094c";

let root = "";
let packageDir = "";
let meCompany: { id: string; slug: string } | null = null;
let calls: string[] = [];
let server: ReturnType<typeof Bun.serve>;
let url = "";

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
    fetch(request) {
      const procedures = new URL(request.url).pathname.replace(/^\/trpc\//, "").split(",");
      calls.push(...procedures);
      const body = procedures.map((procedure) =>
        procedure === "auth.me"
          ? { result: { data: { user: { id: "u1" }, company: meCompany } } }
          : { error: { message: `fake server stops at ${procedure}`, code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 } } },
      );
      const failed = procedures.some((procedure) => procedure !== "auth.me");
      return Response.json(body, { status: failed ? 500 : 200 });
    },
  });
  url = `http://127.0.0.1:${server.port}/trpc`;
});

afterAll(async () => {
  server?.stop(true);
  if (root) await rm(root, { recursive: true, force: true });
});

async function runImport(args: string[], dir = packageDir) {
  calls = [];
  const proc = Bun.spawn(["bun", RUNNER, "--package", dir, "--url", url, "--allow-exceptions", ...args], {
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
async function packageWithManifest(name: string, patch: Record<string, unknown>) {
  const dir = join(root, name);
  await cp(packageDir, dir, { recursive: true });
  const manifest = { ...JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")), ...patch };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(join(dir, "manifest.json"), text);
  const digest = createHash("sha256").update(text).digest("hex");
  const checksums = (await readFile(join(dir, "checksums.sha256"), "utf8")).replace(/^[0-9a-f]{64} {2}manifest\.json$/m, `${digest}  manifest.json`);
  await writeFile(join(dir, "checksums.sha256"), checksums);
  return dir;
}

describe("FCMS cutover runner tenant guard", () => {
  test("the package names no tenant", async () => {
    const manifest = JSON.parse(await readFile(join(packageDir, "manifest.json"), "utf8"));
    expect(manifest).not.toHaveProperty("companySlug");
    expect(await readFile(join(packageDir, "README.md"), "utf8")).toContain("--company-slug COMPANY_SLUG");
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
