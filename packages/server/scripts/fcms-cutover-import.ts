import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createTRPCClient, httpBatchLink } from "@trpc/client";
import { z } from "zod";
import type { AppRouter } from "../src/routers/index";
import {
  createPacer,
  DEFAULT_MIN_GAP_MS,
  MAX_MIN_GAP_MS,
  redactedErrorText,
  statusAwareFetch,
  StepStoppedError,
  type PacerDeps,
} from "./fcms-cutover-pacing";

const reconcileSchema = z.object({
  rows: z.array(z.object({ historical: z.boolean(), locationId: z.string().nullable(), count: z.number().int().nonnegative(), weightG: z.number().int().nonnegative() })),
  mapCount: z.number().int().nonnegative(),
  legacyDieCopyCount: z.number().int().nonnegative(),
  // Every bundle in the company, mapped or not. Optional in a stored receipt; a first run requires it.
  bundleCount: z.number().int().nonnegative().optional(),
});
const manifestSchema = z.object({
  schemaVersion: z.literal(2),
  packageId: z.string().regex(/^[0-9a-f]{16}$/),
  // Packages no longer name a tenant: the operator names it with --company and --company-slug.
  // Packages built before that carry companySlug "fourcubes", which no tenant has. It is accepted
  // and ignored; any other value is refused, so a manifest can never claim to target a tenant.
  companySlug: z.literal("fourcubes").optional(),
  // Rows per live/history request. Packages built before the option existed have none and used 2,000.
  chunkSize: z.number().int().min(100).max(2000).optional(),
  ready: z.object({
    dies: z.number().int().nonnegative(),
    dieCopies: z.number().int().nonnegative(),
    liveBundles: z.number().int().nonnegative(),
    historyBundles: z.number().int().nonnegative(),
    liveWeightG: z.number().int().nonnegative(),
    historyWeightG: z.number().int().nonnegative(),
  }),
  review: z.object({ exceptions: z.number().int().nonnegative() }).passthrough(),
  steps: z.array(z.object({
    kind: z.enum(["dies", "copies", "live", "history"]),
    file: z.string().regex(/^[A-Za-z0-9._/-]+$/),
    clientRequestId: z.string().min(16).max(64),
    count: z.number().int().positive(),
  })),
});
// The size of a package or receipt that names none: every one built before --chunk-size existed used 2,000.
// Not the builder's default for new packages (500); the runner always reads the size from the manifest.
const UNRECORDED_CHUNK_SIZE = 2000;
const receiptSchema = z.object({
  packageId: z.string(),
  companyId: z.string(),
  // The server the receipt's steps landed on (URL origin). Receipts written before 2026-12-11 have none
  // and are refused: no import ever reached prod before then, so such a receipt is from a rehearsal.
  origin: z.string().optional(),
  // Receipts written before the chunk-size option have none; their packages all used 2,000.
  chunkSize: z.number().int().positive().optional(),
  baseline: reconcileSchema,
  completed: z.record(z.string(), z.unknown()),
  reconciledAt: z.string().optional(),
});
type Receipt = z.infer<typeof receiptSchema>;

const requestIdSchema = z.string().min(16).max(64).regex(/^[A-Za-z0-9_-]+$/);
const dieInputSchema = z.object({
  clientRequestId: requestIdSchema,
  newRows: z.array(z.object({
    series: z.string().min(1).max(500),
    sectionCode: z.string().min(1).max(500),
    weightMinG: z.number().int().positive(),
    weightMaxG: z.number().int().positive(),
  }).passthrough()).max(2000),
  updatedRows: z.array(z.unknown()).max(2000),
});
const copyInputSchema = z.object({
  clientRequestId: requestIdSchema,
  rows: z.array(z.object({
    dieSeries: z.string().min(1).max(500),
    dieSectionCode: z.string().min(1).max(500),
    reviewReason: z.enum(["brochure", "declared", "inferred", "provisional"]),
  })).min(1).max(2000),
});
const bundleInputSchema = z.object({
  clientRequestId: requestIdSchema,
  rows: z.array(z.object({
    legacyId: z.string().min(1).max(100),
    serial: z.string().min(1).max(100),
    dieSeries: z.string().min(1).max(500),
    dieSectionCode: z.string().min(1).max(500),
    quantity: z.number().int().positive(),
    weightG: z.number().int().positive(),
    lengthMm: z.number().int().positive(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    locationCode: z.string().min(1).max(100).nullable().optional(),
    poNumber: z.string().max(500).nullable().optional(),
  })).min(1).max(2000),
});
type DieInput = z.infer<typeof dieInputSchema>;
type CopyInput = z.infer<typeof copyInputSchema>;
type BundleInput = z.infer<typeof bundleInputSchema>;
type PreparedStep = { kind: "dies"; input: DieInput } | { kind: "copies"; input: CopyInput } | { kind: "live" | "history"; input: BundleInput };

const expectedSchema = z.array(z.object({
  historical: z.boolean(),
  locationCode: z.string().nullable(),
  count: z.number().int().nonnegative(),
  weightG: z.number().int().nonnegative(),
}));
async function readValidated<S extends z.ZodType>(path: string, schema: S): Promise<z.output<S>> {
  return schema.parse(JSON.parse(await readFile(path, "utf8")));
}

// Strict parsing: an unknown flag, a stray word, `--flag=value`, a repeated flag or a missing value is a
// usage error before anything is read or sent. A misspelled --check-only must never run an import.
// Exactly one mode is required: --check-only (reads only the package) or --write (imports). Neither or
// both is a usage error, so no command shape imports unless it says --write after the script path.
const USAGE =
  "Usage: bun fcms-cutover-import.ts --package DIR --url https://api.orrn.in/trpc --company COMPANY_ID --company-slug COMPANY_SLUG [--allow-exceptions] [--min-gap-ms MS, default 10000] (--check-only | --write)";
const VALUE_OPTIONS = new Set(["--package", "--url", "--company", "--company-slug", "--min-gap-ms"]);
const SWITCHES = new Set(["--allow-exceptions", "--check-only", "--write"]);

/** Clock, sleep and output of one run. Tests pass fakes; the command uses the real ones. */
export type RunnerDeps = PacerDeps & { env: Record<string, string | undefined> };
const realDeps = (): RunnerDeps => ({
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => performance.now(),
  random: Math.random,
  log: (line) => console.log(line),
  env: process.env,
});

/** One run of the runner with `argv` (the arguments after the script path). Throws on any refusal or failure. */
export async function runFcmsCutoverImport(argv: readonly string[], overrides: Partial<RunnerDeps> = {}): Promise<void> {
  const deps: RunnerDeps = { ...realDeps(), ...overrides };
  const { log } = deps;
  const parsed = new Map<string, string | true>();
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index]!;
    if (!VALUE_OPTIONS.has(name) && !SWITCHES.has(name)) throw new Error(`Unknown argument ${JSON.stringify(name)}. ${USAGE}`);
    if (parsed.has(name)) throw new Error(`${name} is given twice. ${USAGE}`);
    if (SWITCHES.has(name)) {
      parsed.set(name, true);
      continue;
    }
    const value = argv[index + 1];
    // A missing value must not swallow the next flag (`--company-slug --check-only`).
    if (value === undefined || value === "" || value.startsWith("-")) throw new Error(`${name} needs a value. ${USAGE}`);
    parsed.set(name, value);
    index += 1;
  }
  const option = (name: string) => {
    const value = parsed.get(name);
    return typeof value === "string" ? value : undefined;
  };
  const packageDir = option("--package");
  const url = option("--url")?.replace(/\/$/, "");
  const companyId = option("--company");
  const companySlug = option("--company-slug");
  const allowExceptions = parsed.has("--allow-exceptions");
  const checkOnly = parsed.has("--check-only");
  const write = parsed.has("--write");
  if (!packageDir || !url || !companyId || !companySlug) {
    throw new Error(USAGE);
  }
  if (checkOnly === write) {
    throw new Error(`Give exactly one of --check-only (verify the package, no server) or --write (import). ${USAGE}`);
  }
  const minGapText = option("--min-gap-ms") ?? String(DEFAULT_MIN_GAP_MS);
  const minGapMs = /^\d+$/.test(minGapText) ? Number(minGapText) : Number.NaN;
  if (!Number.isSafeInteger(minGapMs) || minGapMs > MAX_MIN_GAP_MS) {
    throw new Error(`Invalid --min-gap-ms ${JSON.stringify(minGapText)}: use a whole number of milliseconds from 0 to ${MAX_MIN_GAP_MS}. ${USAGE}`);
  }
  let origin: string;
  try {
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") throw new Error(parsedUrl.protocol);
    origin = parsedUrl.origin;
  } catch {
    throw new Error(`--url ${JSON.stringify(url)} is not an http(s) URL. ${USAGE}`);
  }
  const cookie = checkOnly ? "check-only" : deps.env.ORRN_SESSION_COOKIE;
  if (!cookie) throw new Error("Set ORRN_SESSION_COOKIE to the owner session cookie; it is never written to the package");

  const manifest = await readValidated(join(packageDir, "manifest.json"), manifestSchema);
  const chunkSize = manifest.chunkSize ?? UNRECORDED_CHUNK_SIZE;
  if (manifest.companySlug !== undefined) {
    log(`manifest.json companySlug "${manifest.companySlug}" is from an older package and is ignored; the target is --company ${companyId} --company-slug ${companySlug}`);
  }
  const exceptions = await readValidated(join(packageDir, "exceptions.json"), z.array(z.unknown()));
  if (exceptions.length !== manifest.review.exceptions) throw new Error("Exception count does not match manifest");
  if (exceptions.length > 0 && !allowExceptions) {
    throw new Error(`${exceptions.length} rows need review in exceptions.json; rerun with --allow-exceptions only after accepting their exclusion`);
  }

  // Verify every packaged byte before authentication or the first mutation.
  const checksumText = await readFile(join(packageDir, "checksums.sha256"), "utf8");
  for (const line of checksumText.trim().split("\n")) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!match) throw new Error("Malformed checksums.sha256");
    const bytes = await readFile(join(packageDir, match[2]!));
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== match[1]) throw new Error(`Checksum failed: ${match[2]}`);
  }

  const expected = await readValidated(join(packageDir, "reconciliation.json"), expectedSchema);
  const prepared = new Map<string, PreparedStep>();
  const legacyIds = new Set<string>();
  const serials = new Set<string>();
  const actualReconciliation = new Map<string, { count: number; weightG: number }>();
  const stepTotals = { dies: 0, copies: 0, live: 0, history: 0, liveWeightG: 0, historyWeightG: 0 };
  for (const step of manifest.steps) {
    const path = join(packageDir, step.file);
    if (step.kind === "dies") {
      const input = await readValidated(path, dieInputSchema);
      if (input.clientRequestId !== step.clientRequestId || input.newRows.length !== step.count || input.updatedRows.length !== 0) {
        throw new Error(`Invalid section chunk ${step.file}`);
      }
      stepTotals.dies += input.newRows.length;
      prepared.set(step.file, { kind: step.kind, input });
      continue;
    }
    if (step.kind === "copies") {
      const input = await readValidated(path, copyInputSchema);
      if (input.clientRequestId !== step.clientRequestId || input.rows.length !== step.count) throw new Error(`Invalid die-copy chunk ${step.file}`);
      const sections = new Set<string>();
      for (const row of input.rows) {
        const key = `${row.dieSeries}\u0000${row.dieSectionCode}`;
        if (sections.has(key)) throw new Error(`Duplicate die-copy section across package: ${key}`);
        sections.add(key);
      }
      stepTotals.copies += input.rows.length;
      prepared.set(step.file, { kind: step.kind, input });
      continue;
    }
    const input = await readValidated(path, bundleInputSchema);
    if (input.clientRequestId !== step.clientRequestId || input.rows.length !== step.count || step.count > chunkSize) {
      throw new Error(`Invalid bundle chunk ${step.file}`);
    }
    for (const row of input.rows) {
      if (legacyIds.has(row.legacyId)) throw new Error(`Duplicate legacy id across package: ${row.legacyId}`);
      if (serials.has(row.serial)) throw new Error(`Duplicate serial across package: ${row.serial}`);
      legacyIds.add(row.legacyId);
      serials.add(row.serial);
      const historical = step.kind === "history";
      if (historical && row.locationCode != null) throw new Error(`History row has a stock location: ${row.legacyId}`);
      const locationCode = historical ? null : row.locationCode ?? null;
      const reconciliationKey = `${historical}:${locationCode ?? ""}`;
      const total = actualReconciliation.get(reconciliationKey) ?? { count: 0, weightG: 0 };
      total.count += 1;
      total.weightG += row.weightG;
      actualReconciliation.set(reconciliationKey, total);
      if (historical) {
        stepTotals.history += 1;
        stepTotals.historyWeightG += row.weightG;
      } else {
        stepTotals.live += 1;
        stepTotals.liveWeightG += row.weightG;
      }
    }
    prepared.set(step.file, { kind: step.kind, input });
  }
  if (
    stepTotals.dies !== manifest.ready.dies ||
    stepTotals.copies !== manifest.ready.dieCopies ||
    stepTotals.live !== manifest.ready.liveBundles ||
    stepTotals.history !== manifest.ready.historyBundles ||
    stepTotals.liveWeightG !== manifest.ready.liveWeightG ||
    stepTotals.historyWeightG !== manifest.ready.historyWeightG
  ) {
    throw new Error("Import chunk totals do not match manifest");
  }
  const expectedReconciliation = new Map(expected.map((row) => [`${row.historical}:${row.locationCode ?? ""}`, row]));
  for (const reconciliationKey of new Set([...actualReconciliation.keys(), ...expectedReconciliation.keys()])) {
    const actual = actualReconciliation.get(reconciliationKey);
    const wanted = expectedReconciliation.get(reconciliationKey);
    if (actual?.count !== wanted?.count || actual?.weightG !== wanted?.weightG) {
      throw new Error(`Package reconciliation mismatch at ${reconciliationKey}`);
    }
  }

  if (checkOnly) {
    log(`Package ${manifest.packageId} verified (chunk size ${chunkSize}): ${stepTotals.dies} sections, ${stepTotals.copies} pending copies, ${stepTotals.live} live, ${stepTotals.history} history, ${exceptions.length} reviewed exceptions`);
    return;
  }

  const client = createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url,
        headers: { cookie, "x-orrn-company": companyId },
        fetch: statusAwareFetch,
      }),
    ],
  });
  // Pacing (doc 13, 2026-12-12): a wait before the first request and before every write step, and a transient
  // failure of a step resends the same step. Every step is keyed by its clientRequestId, so a resend of a step
  // that landed answers `replayed`. The first wait matters for a rerun right after a stop: its first request
  // would otherwise land inside D1's refusal window. Startup reads are not resent; nothing is written yet.
  const pacer = createPacer({ minGapMs, sleep: deps.sleep, now: deps.now, random: deps.random, log });
  await pacer.gap("the first request");
  const me = await client.auth.me.query();
  // Both must match before the first read of tenant data or any write.
  if (me.company?.id !== companyId || me.company.slug !== companySlug) {
    throw new Error(
      `Refusing tenant ${me.company?.id ?? "unknown"} (${me.company?.slug ?? "unknown"}); this run requires --company ${companyId} --company-slug ${companySlug}`,
    );
  }

  const receiptPath = join(packageDir, "import-receipt.json");
  const saveReceipt = async (receipt: Receipt) => {
    const temporary = `${receiptPath}.tmp`;
    await writeFile(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, receiptPath);
  };
  let receipt: Receipt;
  try {
    receipt = await readValidated(receiptPath, receiptSchema);
    if (receipt.packageId !== manifest.packageId || receipt.companyId !== companyId) {
      throw new Error("import-receipt.json belongs to another package or company");
    }
    // A rehearsal against a local server, run inside this folder, must never pass as a resume on prod.
    if (receipt.origin !== origin) {
      throw new Error(
        `import-receipt.json belongs to another server (${receipt.origin ?? "not recorded"}), not ${origin}. ` +
          "Resume only against the server that wrote it; a receipt from a rehearsal must not be in the package you import",
      );
    }
    // A package rebuilt at another chunk size has the same packageId but other request IDs. Its chunks
    // would cover rows that already landed under the receipt's IDs, so it can never resume this import.
    if ((receipt.chunkSize ?? UNRECORDED_CHUNK_SIZE) !== chunkSize) {
      throw new Error(
        `import-receipt.json was written at chunk size ${receipt.chunkSize ?? UNRECORDED_CHUNK_SIZE}, but this package uses chunk size ${chunkSize}. ` +
          `Resume with the package that wrote the receipt (or one rebuilt from the same source/ with --chunk-size ${receipt.chunkSize ?? UNRECORDED_CHUNK_SIZE}); ` +
          "a package at another chunk size cannot resume a started import",
      );
    }
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    const response = await client.legacy.reconcile.query();
    // No receipt means a first run, so the target must hold nothing this import writes. This also stops a
    // rerun after the receipt was lost or deleted: its baseline would include the landed rows and the final
    // gate could not see them. `rows` and `mapCount` see only bundles with an old QR link; `bundleCount` sees
    // every bundle, also ones packed in ORRN. A server without `bundleCount` cannot prove the target is empty.
    const checked = reconcileSchema.required({ bundleCount: true }).safeParse(response);
    if (!checked.success) {
      throw new Error("Refusing: legacy.reconcile on this server returns no bundleCount, so an empty target cannot be proven. Promote the server first");
    }
    const baseline = checked.data;
    const live = baseline.rows.filter((row) => !row.historical).reduce((sum, row) => sum + row.count, 0);
    const history = baseline.rows.filter((row) => row.historical).reduce((sum, row) => sum + row.count, 0);
    if (baseline.bundleCount > 0 || live > 0 || history > 0 || baseline.mapCount > 0 || baseline.legacyDieCopyCount > 0) {
      throw new Error(
        `Refusing: target ${companySlug} (${companyId}) is not empty and this package has no import-receipt.json. ` +
          `It already has ${baseline.bundleCount} bundles in all, ${live} live imported bundles, ${history} history imported bundles, ` +
          `${baseline.mapCount} old QR links and ${baseline.legacyDieCopyCount} pending FCMS die copies. ` +
          "Resume with the receipt that wrote them, or import into an empty tenant",
      );
    }
    receipt = { packageId: manifest.packageId, companyId, origin, chunkSize, baseline, completed: {} };
    await saveReceipt(receipt);
  }

  const locations = (await client.stock.locations.list.query()).items;
  const yards = new Map(locations.filter((row) => row.kind === "yard" && row.active).map((row) => [row.code, row.id]));
  if (!receipt.completed.locations) {
    const missing = Array.from({ length: 6 }, (_, index) => `Y${index + 1}`).filter((code) => !yards.has(code));
    if (missing.length > 0) await client.stock.locations.seedDefaults.mutate();
    receipt.completed.locations = { ready: true };
    await saveReceipt(receipt);
  }
  const readyLocations = (await client.stock.locations.list.query()).items;
  const yardId = new Map(readyLocations.filter((row) => row.kind === "yard" && row.active).map((row) => [row.code, row.id]));
  for (let index = 1; index <= 6; index += 1) {
    if (!yardId.has(`Y${index}`)) throw new Error(`Required active yard Y${index} is unavailable`);
  }

  const pending = manifest.steps.filter((step) => !receipt.completed[step.clientRequestId]);
  log(
    `${manifest.steps.length - pending.length} of ${manifest.steps.length} steps already confirmed; ${pending.length} to send. ` +
      `Pacing: wait max(${minGapMs} ms, 3 x last step) before each step; a transient failure is resent after 15, 30, 60 and 120 s, or 3 x the failed attempt when that is longer, 5 attempts in all`,
  );
  if (minGapMs < DEFAULT_MIN_GAP_MS) {
    log(`--min-gap-ms ${minGapMs} is below ${DEFAULT_MIN_GAP_MS}. On 2026-12-12 chunks sent back to back overloaded prod D1 for every tenant`);
  }
  // Why each section's range is what it is, from the package's copies files (every package has them, the
  // sections files never say it). A range guessed from bundles, or the stand-in, must not land as a stated one.
  const sectionKey = (series: string, code: string) => `${series}\u0000${code}`;
  const rangeStated = new Map<string, boolean>();
  for (const step of prepared.values()) {
    if (step.kind !== "copies") continue;
    for (const row of step.input.rows) {
      rangeStated.set(sectionKey(row.dieSeries, row.dieSectionCode), row.reviewReason === "brochure" || row.reviewReason === "declared");
    }
  }
  const confirmed = () => manifest.steps.filter((step) => receipt.completed[step.clientRequestId]).length;
  // A stopped step leaves the receipt as it was after the last confirmed step.
  const sendOrStop = async <T>(label: string, send: () => Promise<T>): Promise<T> => {
    try {
      return await pacer.send(label, send);
    } catch (error) {
      if (!(error instanceof StepStoppedError)) throw error;
      const next =
        error.kind === "refused"
          ? "Find the cause before you rerun; rerunning sends the same request again."
          : "Rerun the identical command once prod answers again; landed steps come back as replayed.";
      throw new Error(`${error.message}\nStopped with ${confirmed()} of ${manifest.steps.length} steps confirmed. The receipt is intact: ${receiptPath}. ${next}`);
    }
  };
  for (const step of pending) {
    const current = prepared.get(step.file);
    if (!current || current.kind !== step.kind || current.input.clientRequestId !== step.clientRequestId) {
      throw new Error(`Prepared request mismatch in ${step.file}`);
    }
    const label = `${step.kind} ${step.file}`;
    await pacer.gap(label);
    const started = deps.now();
    const result: unknown = await sendOrStop(label, async () => {
      if (current.kind === "dies") {
        const reviewed = await client.die.validateImport.mutate(current.input.newRows);
        if (reviewed.errors.length > 0) throw new Error(`Section import refused: ${reviewed.errors[0]!.error}`);
        if (reviewed.validRows.length === 0) {
          return { success: true, count: 0, existing: reviewed.duplicates.length, replayed: true };
        }
        return client.die.processImport.mutate({
          clientRequestId: step.clientRequestId,
          newRows: reviewed.validRows.map((row) => {
            const stated = rangeStated.get(sectionKey(row.series, row.sectionCode));
            return stated === undefined ? row : { ...row, rangeStated: stated };
          }),
          updatedRows: [],
        });
      }
      if (current.kind === "copies") return client.legacy.importDieCopies.mutate(current.input);
      if (current.kind === "live") return client.legacy.importLive.mutate(current.input);
      return client.legacy.importHistory.mutate(current.input);
    });
    receipt.completed[step.clientRequestId] = { kind: step.kind, count: step.count, result };
    await saveReceipt(receipt);
    log(`${label}: ${step.count} rows confirmed in ${((deps.now() - started) / 1000).toFixed(1)} s`);
  }

  // The final read is heavy (every bundle of the company), so it too waits out the last batch, and it is
  // resent on a transient failure. It writes nothing.
  await pacer.gap("the final reconcile");
  const final = await sendOrStop("the final reconcile", () => client.legacy.reconcile.query());
  const key = (historical: boolean, locationId: string | null) => `${historical}:${locationId ?? ""}`;
  const baselineRows = new Map(receipt.baseline.rows.map((row) => [key(row.historical, row.locationId), row]));
  const finalRows = new Map(final.rows.map((row) => [key(row.historical, row.locationId), row]));
  const expectedRows = new Map(
    expected.map((row) => [key(row.historical, row.historical ? null : row.locationCode === null ? null : yardId.get(row.locationCode)!), row]),
  );
  const keys = new Set([...baselineRows.keys(), ...finalRows.keys(), ...expectedRows.keys()]);
  for (const rowKey of keys) {
    const baseline = baselineRows.get(rowKey);
    const after = finalRows.get(rowKey);
    const wanted = expectedRows.get(rowKey);
    const actualCount = (after?.count ?? 0) - (baseline?.count ?? 0);
    const actualWeight = (after?.weightG ?? 0) - (baseline?.weightG ?? 0);
    if (actualCount !== (wanted?.count ?? 0) || actualWeight !== (wanted?.weightG ?? 0)) {
      throw new Error(`Reconciliation failed at ${rowKey}: expected +${wanted?.count ?? 0}/${wanted?.weightG ?? 0} g, got +${actualCount}/${actualWeight} g`);
    }
  }
  const expectedMaps = manifest.ready.liveBundles + manifest.ready.historyBundles;
  if (final.mapCount - receipt.baseline.mapCount !== expectedMaps) {
    throw new Error(`Legacy QR map reconciliation failed: expected +${expectedMaps}, got +${final.mapCount - receipt.baseline.mapCount}`);
  }
  if (final.legacyDieCopyCount - receipt.baseline.legacyDieCopyCount !== manifest.ready.dieCopies) {
    throw new Error(`Pending die-copy reconciliation failed: expected +${manifest.ready.dieCopies}, got +${final.legacyDieCopyCount - receipt.baseline.legacyDieCopyCount}`);
  }
  receipt.reconciledAt = new Date().toISOString();
  await saveReceipt(receipt);
  log(`Reconciled ${expectedMaps} bundles and old QR links plus ${manifest.ready.dieCopies} pending die copies for ${companySlug} (${companyId}); receipt: ${receiptPath}`);
}

if (import.meta.main) {
  // Bun keeps every option typed before the script path for itself (process.execArgv) and ignores the ones
  // it does not know, so `bun --check-only fcms-cutover-import.ts …` would hide --check-only from this script.
  if (process.execArgv.length > 0) {
    throw new Error(
      `Refusing: ${process.execArgv.map((flag) => JSON.stringify(flag)).join(" ")} came before the script path, so Bun took it and this script never saw it. ` +
        `Type every option after the script path. ${USAGE}`,
    );
  }
  try {
    await runFcmsCutoverImport(process.argv.slice(2));
  } catch (error) {
    // Never print a raw server error: a failed query's 500 message carries its bound parameters (on
    // 2026-12-12, the owner's session token from the session lookup). Print the redacted text only.
    console.error(`error: ${redactedErrorText(error, Number.POSITIVE_INFINITY)}`);
    process.exit(1);
  }
}
