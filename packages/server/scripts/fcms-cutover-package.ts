import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";

import { normalizeSerial } from "@orrn/domain";

type FcmsVariant = {
  s_no: string;
  name: string | null;
  series: string | null;
  print_series: string | null;
  length: number;
  breadth: number;
  thickness: number | null;
  leg: number | null;
  range: string;
};

type CatalogueEntry = {
  page: number;
  sectionCode: string;
  thicknessMm: number | null;
  weightMinKg12ft: number;
  weightMaxKg12ft: number;
  profileName: string;
  series: string;
  weightUnit?: "kg/10ft" | "kg/12ft";
  exclude?: boolean;
  uncertain?: string;
};

type FcmsBundle = {
  sr_no: string;
  uid: string;
  weight: number;
  quantity: number;
  length: number;
  cast_id: string | null;
  created_at: string;
  modified_at: string;
  vs_no: string;
  po_no: string | null;
  loction: number;
  status: string;
  reference?: string | null;
};

type Exception = {
  kind: "variant" | "live" | "history";
  sourceUid: string;
  serial: string | null;
  reason: string;
  raw: unknown;
};

type ReconcileRow = {
  historical: boolean;
  locationCode: string | null;
  count: number;
  weightG: number;
};

type Step = {
  kind: "dies" | "copies" | "live" | "history";
  file: string;
  clientRequestId: string;
  count: number;
};

/**
 * Rows per live/history request.
 * - MAX_CHUNK_SIZE (2,000) is the server cap. It is used only to check a size.
 * - LEGACY_CHUNK_SIZE (2,000) is the size every package had before --chunk-size existed. A package at this size
 *   keeps request IDs with no size token, the same IDs and import files those packages have. It is fixed: it
 *   does not follow MAX_CHUNK_SIZE if the server cap changes.
 * - DEFAULT_CHUNK_SIZE (500) is what a new build gets when no size is given. On 2026-12-12 a 2,000-row history
 *   chunk held prod D1 for 4 to 8 s and tripped its limiter for every tenant (cutover doc 13). 500 rows measure
 *   about 3.2x shorter locally. The default changes only new builds: a manifest names its own size, and the
 *   runner reads that, so packages and receipts already written are unaffected.
 */
export const MAX_CHUNK_SIZE = 2000;
export const LEGACY_CHUNK_SIZE = 2000;
export const DEFAULT_CHUNK_SIZE = 500;
export const MIN_CHUNK_SIZE = 100;
const CONVERTER_VERSION = 3;

/** The size part of every request ID: empty at LEGACY_CHUNK_SIZE, so those packages keep their original IDs. */
export function requestSizeToken(chunkSize: number): string {
  return chunkSize === LEGACY_CHUNK_SIZE ? "" : `c${chunkSize}-`;
}
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const json = (value: unknown) => JSON.stringify(value);

function timestampMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const iso = value.includes("T") ? value : value.replace(" ", "T");
  const withZone = /(?:Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : `${iso}Z`;
  const ms = Date.parse(withZone);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function sourceRange(raw: string): { min: number; max: number } | null {
  try {
    const value = JSON.parse(raw) as { start?: unknown; end?: unknown };
    if (typeof value.start !== "number" || typeof value.end !== "number") return null;
    if (!(value.start > 0) || !(value.end >= value.start) || !Number.isFinite(value.start) || !Number.isFinite(value.end)) return null;
    return { min: Math.round(value.start * 1000), max: Math.round(value.end * 1000) };
  } catch {
    return null;
  }
}

function dimension(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value * 10) / 10 : null;
}

function addObservation(observations: Map<string, { min: number; max: number }>, bundle: FcmsBundle) {
  if (!(bundle.weight > 0) || !Number.isFinite(bundle.weight) || !(bundle.length > 0) || !Number.isFinite(bundle.length)) return;
  if (!Number.isInteger(bundle.quantity) || bundle.quantity <= 0) return;
  const grams12ft = Math.round((bundle.weight * 1000 * 12) / (bundle.quantity * bundle.length));
  if (grams12ft <= 0) return;
  const sectionCode = String(bundle.vs_no ?? "").trim();
  if (!sectionCode) return;
  const old = observations.get(sectionCode);
  observations.set(sectionCode, {
    min: Math.min(old?.min ?? grams12ft, grams12ft),
    max: Math.max(old?.max ?? grams12ft, grams12ft),
  });
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function writeJson(path: string, value: unknown, pretty = false) {
  await writeFile(path, pretty ? `${JSON.stringify(value, null, 2)}\n` : `${json(value)}\n`, { mode: 0o600 });
}

export async function buildFcmsCutoverPackage(options: { input: string; output: string; generatedAt?: string; chunkSize?: number }) {
  const { input, output } = options;
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  if (!Number.isInteger(chunkSize) || chunkSize < MIN_CHUNK_SIZE || chunkSize > MAX_CHUNK_SIZE) {
    throw new Error(`Invalid chunk size ${chunkSize}: use a whole number from ${MIN_CHUNK_SIZE} to ${MAX_CHUNK_SIZE}`);
  }
  if (input === output) throw new Error("Input and output directories must differ");
  const [variants, live, sold] = await Promise.all([
    readJson<FcmsVariant[]>(join(input, "variants.json")),
    readJson<FcmsBundle[]>(join(input, "live.json")),
    readJson<FcmsBundle[]>(join(input, "sold.json")),
  ]);
  if (!Array.isArray(variants) || !Array.isArray(live) || !Array.isArray(sold)) {
    throw new Error("variants.json, live.json and sold.json must contain arrays");
  }
  let catalogue: CatalogueEntry[] = [];
  try {
    catalogue = await readJson<CatalogueEntry[]>(join(input, "catalogue.json"));
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
  }
  const catalogueByCode = new Map<string, CatalogueEntry[]>();
  for (const row of catalogue) {
    const code = String(row.sectionCode ?? "").trim();
    if (!code) continue;
    const rows = catalogueByCode.get(code) ?? [];
    rows.push(row);
    catalogueByCode.set(code, rows);
  }

  const sourceHash = createHash("sha256");
  sourceHash.update(`fcms-cutover-v${CONVERTER_VERSION}\0`);
  for (const name of ["variants.json", "live.json", "sold.json"]) sourceHash.update(await readFile(join(input, name)));
  if (catalogue.length > 0) sourceHash.update(await readFile(join(input, "catalogue.json")));
  const packageId = sourceHash.digest("hex").slice(0, 16);
  // The chunk size does not change packageId: it is a property of how rows are sent, not of the snapshot.
  // Any size but 2,000 is part of every request ID, so a re-chunked package can never replay against
  // (or collide with) request IDs of a package built at another size. 2,000 keeps the original IDs.
  const sizeToken = requestSizeToken(chunkSize);
  const requestId = (kind: string, index: number) => `fcms-${packageId}-${sizeToken}${kind}-${String(index).padStart(4, "0")}`;
  const exceptions: Exception[] = [];
  const observations = new Map<string, { min: number; max: number }>();
  for (const row of [...live, ...sold]) addObservation(observations, row);

  const variantByCode = new Map<string, FcmsVariant>();
  const dies: Record<string, unknown>[] = [];
  const copyRows: { dieSeries: string; dieSectionCode: string; reviewReason: "brochure" | "declared" | "inferred" | "provisional" }[] = [];
  let brochureBands = 0;
  let inferredBands = 0;
  let provisionalBands = 0;
  for (const variant of variants) {
    const sectionCode = String(variant.s_no ?? "").trim();
    const series = String(variant.series ?? "").trim();
    const sourceUid = sectionCode || String(variant.s_no ?? "");
    if (!sectionCode || !series || sectionCode.length > 500 || series.length > 500 || variantByCode.has(sectionCode)) {
      exceptions.push({ kind: "variant", sourceUid, serial: null, reason: "invalid_or_duplicate_section_key", raw: variant });
      continue;
    }
    variantByCode.set(sectionCode, variant);
    const catalogueRows = catalogueByCode.get(sectionCode) ?? [];
    const bandRows = catalogueRows.filter((row) => !row.exclude);
    const brochure = bandRows.length > 0
      ? {
          min: Math.round(Math.min(...bandRows.map((row) => row.weightMinKg12ft * (row.weightUnit === "kg/10ft" ? 1.2 : 1))) * 1000),
          max: Math.round(Math.max(...bandRows.map((row) => row.weightMaxKg12ft * (row.weightUnit === "kg/10ft" ? 1.2 : 1))) * 1000),
        }
      : null;
    const declared = sourceRange(variant.range);
    const observed = observations.get(sectionCode) ?? null;
    const reviewReason = brochure ? "brochure" as const : declared ? "declared" as const : observed ? "inferred" as const : "provisional" as const;
    const band = brochure ?? declared ?? observed ?? { min: 1, max: 500_000 };
    if (reviewReason === "brochure") brochureBands += 1;
    else if (reviewReason === "inferred") inferredBands += 1;
    else if (reviewReason === "provisional") provisionalBands += 1;
    const catalogueName = catalogueRows.map((row) => row.profileName.trim()).find((name) => name.length > 0);
    const name = (catalogueName ?? String(variant.print_series ?? variant.name ?? "").trim()) || null;
    const lengthNote = dimension(variant.length) === null ? "" : ` FCMS length dimension: ${dimension(variant.length)} mm.`;
    const pages = [...new Set(catalogueRows.map((row) => row.page))].sort((a, b) => a - b);
    const catalogueThickness = [...new Set(catalogueRows.map((row) => row.thicknessMm).filter((value): value is number => typeof value === "number"))];
    const notes = brochure
      ? `Brochure page${pages.length === 1 ? "" : "s"} ${pages.join(", ")}: kg/12ft and catalogue name used.${catalogueRows.some((row) => row.weightUnit === "kg/10ft") ? " KG/10' values converted to kg/12ft." : ""}${catalogueRows.length > 1 ? " Multiple printed variants; band spans all of them." : ""}${catalogueThickness.length > 1 ? ` Thickness options: ${catalogueThickness.join(", ")} mm; choose before activation.` : ""}${catalogueRows.some((row) => row.uncertain) ? ` Review: ${[...new Set(catalogueRows.map((row) => row.uncertain).filter(Boolean))].join("; ")}.` : ""}`
      : declared
        ? "FCMS Variant weight band preserved. Review section details before new production."
        : observed
          ? "FCMS had no declared band; min/max inferred from its bundle history. Review before new production."
          : "PROVISIONAL 0.001–500 kg/12ft: no brochure, FCMS, or bundle band. Replace before production.";
    const excludedRows = catalogueRows.filter((row) => row.exclude);
    const excludedNote = excludedRows.length === 0 ? "" : ` Brochure page${pages.length === 1 ? "" : "s"} ${pages.join(", ")} contains excluded values; review: ${[...new Set(excludedRows.map((row) => row.uncertain).filter(Boolean))].join("; ")}.`;
    dies.push({
      series,
      sectionCode,
      name: name?.slice(0, 500),
      legMm: dimension(variant.leg),
      widthMm: dimension(variant.breadth),
      thicknessMm: catalogueRows.length > 0 ? (catalogueThickness.length === 1 ? catalogueThickness[0] : null) : dimension(variant.thickness),
      dimensions: {},
      weightMinG: band.min,
      weightMaxG: band.max,
      status: "active",
      notes: (notes + excludedNote + lengthNote).slice(0, 500),
    });
    copyRows.push({ dieSeries: series, dieSectionCode: sectionCode, reviewReason });
  }
  const importableSections = new Set(dies.map((row) => String(row.sectionCode)));

  const liveRows: Record<string, unknown>[] = [];
  const historyRows: Record<string, unknown>[] = [];
  const seenUids = new Set<string>();
  const liveSerials = new Set<string>();
  const historySerials = new Set<string>();
  let returnedLiveRows = 0;
  let nonPlantSerials = 0;

  const convert = (raw: FcmsBundle, mode: "live" | "history") => {
    const legacyId = String(raw.uid ?? "").trim().toLowerCase();
    const serial = normalizeSerial(String(raw.sr_no ?? ""));
    const fail = (reason: string) => exceptions.push({ kind: mode, sourceUid: legacyId, serial: serial || null, reason, raw });
    if (!legacyId || seenUids.has(legacyId)) return fail("invalid_or_duplicate_legacy_id");
    seenUids.add(legacyId);
    if (!serial || serial.length > 100) return fail("invalid_serial");
    if (mode === "live" ? liveSerials.has(serial) : liveSerials.has(serial) || historySerials.has(serial)) {
      return fail(mode === "live" ? "duplicate_live_serial" : "serial_exists_in_live_or_history");
    }
    if (mode === "live" && raw.status !== "STOCK" && raw.status !== "RETURNED") return fail(`unsupported_live_status_${raw.status}`);
    if (mode === "history" && raw.status !== "SOLD") return fail(`unsupported_history_status_${raw.status}`);
    const sectionCode = String(raw.vs_no ?? "").trim();
    const variant = variantByCode.get(sectionCode);
    if (!variant || !importableSections.has(sectionCode)) return fail("missing_or_unimportable_section");
    const weightG = Math.round(raw.weight * 1000);
    const lengthMm = Math.round(raw.length * 304.8);
    const createdAt = timestampMs(raw.created_at);
    const updatedAt = timestampMs(raw.modified_at);
    if (!(weightG > 0) || !Number.isFinite(weightG)) return fail("invalid_weight");
    if (!(lengthMm > 0) || !Number.isFinite(lengthMm)) return fail("invalid_length");
    if (!Number.isInteger(raw.quantity) || raw.quantity <= 0) return fail("invalid_quantity");
    if (createdAt === null || updatedAt === null) return fail("invalid_timestamp");
    let locationCode: string | null = null;
    if (mode === "live") {
      if (raw.loction >= 1 && raw.loction <= 6 && Number.isInteger(raw.loction)) locationCode = `Y${raw.loction}`;
      else if (raw.loction !== 0) return fail(`unsupported_live_location_${raw.loction}`);
      liveSerials.add(serial);
      if (raw.status === "RETURNED") returnedLiveRows += 1;
    } else {
      historySerials.add(serial);
    }
    if (!/^\d{2}[A-L]\d{1,5}$/.test(serial)) nonPlantSerials += 1;
    const row = {
      legacyId,
      serial,
      dieSeries: String(variant.series).trim(),
      dieSectionCode: sectionCode,
      quantity: raw.quantity,
      weightG,
      lengthMm,
      poNumber: raw.po_no == null || String(raw.po_no).trim() === "" ? null : String(raw.po_no).trim().toUpperCase(),
      createdAt,
      updatedAt,
      ...(mode === "live" ? { locationCode } : {}),
    };
    (mode === "live" ? liveRows : historyRows).push(row);
  };
  for (const row of live) convert(row, "live");
  for (const row of sold) convert(row, "history");

  await mkdir(join(output, "imports"), { recursive: true, mode: 0o700 });
  await mkdir(join(output, "source"), { recursive: true, mode: 0o700 });
  for (const file of await readdir(input, { withFileTypes: true })) {
    if (file.isFile()) await copyFile(join(input, file.name), join(output, "source", file.name));
  }

  const steps: Step[] = [];
  await writeJson(join(output, "imports", "dies-0001.json"), {
    clientRequestId: requestId("dies", 1),
    newRows: dies,
    updatedRows: [],
  });
  steps.push({ kind: "dies", file: "imports/dies-0001.json", clientRequestId: requestId("dies", 1), count: dies.length });
  await writeJson(join(output, "imports", "copies-0001.json"), {
    clientRequestId: requestId("copies", 1),
    rows: copyRows,
  });
  steps.push({ kind: "copies", file: "imports/copies-0001.json", clientRequestId: requestId("copies", 1), count: copyRows.length });
  const writeChunks = async (kind: "live" | "history", rows: Record<string, unknown>[]) => {
    for (let offset = 0; offset < rows.length; offset += chunkSize) {
      const index = offset / chunkSize + 1;
      const chunk = rows.slice(offset, offset + chunkSize);
      const file = `imports/${kind}-${String(index).padStart(4, "0")}.json`;
      const clientRequestId = requestId(kind, index);
      await writeJson(join(output, file), { clientRequestId, rows: chunk });
      steps.push({ kind, file, clientRequestId, count: chunk.length });
    }
  };
  await writeChunks("live", liveRows);
  await writeChunks("history", historyRows);

  const reconcileMap = new Map<string, ReconcileRow>();
  for (const [historical, rows] of [[false, liveRows], [true, historyRows]] as const) {
    for (const row of rows) {
      const locationCode = historical ? null : (row.locationCode as string | null);
      const key = `${historical}:${locationCode ?? ""}`;
      const old = reconcileMap.get(key) ?? { historical, locationCode, count: 0, weightG: 0 };
      old.count += 1;
      old.weightG += Number(row.weightG);
      reconcileMap.set(key, old);
    }
  }
  const reconciliation = [...reconcileMap.values()].sort((a, b) => `${a.historical}:${a.locationCode}`.localeCompare(`${b.historical}:${b.locationCode}`));
  const totalWeight = (rows: Record<string, unknown>[]) => rows.reduce((sum, row) => sum + Number(row.weightG), 0);
  const manifest = {
    schemaVersion: 2,
    converterVersion: CONVERTER_VERSION,
    packageId,
    chunkSize,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    source: {
      system: "FCMS PostgreSQL",
      snapshots: ["source/variants.json", "source/live.json", "source/sold.json"],
      variants: variants.length,
      liveBundles: live.length,
      soldBundles: sold.length,
    },
    ready: {
      dies: dies.length,
      dieCopies: copyRows.length,
      liveBundles: liveRows.length,
      historyBundles: historyRows.length,
      liveWeightG: totalWeight(liveRows),
      historyWeightG: totalWeight(historyRows),
    },
    review: {
      exceptions: exceptions.length,
      brochureDieBands: brochureBands,
      inferredDieBands: inferredBands,
      provisionalDieBands: provisionalBands,
      pendingDieCopies: copyRows.length,
      returnedLiveRows,
      nonPlantSerials,
    },
    steps,
  };
  await writeJson(join(output, "manifest.json"), manifest, true);
  await writeJson(join(output, "reconciliation.json"), reconciliation, true);
  await writeJson(join(output, "exceptions.json"), exceptions, true);
  const readme = `# Four Cubes FCMS → ORRN cutover package\n\n` +
    `Package ID: \`${packageId}\`\n\n` +
    `Ready: ${dies.length} sections, ${copyRows.length} pending physical die copies, ${liveRows.length} live bundles (${totalWeight(liveRows)} g), ` +
    `${historyRows.length} sold-history bundles (${totalWeight(historyRows)} g).\n\n` +
    `Exceptions: ${exceptions.length}. These rows remain in \`source/\` and \`exceptions.json\`; they are not silently imported. ` +
    `The runner requires \`--allow-exceptions\` when this count is non-zero.\n\n` +
    `The runner verifies every checksum before any write, prepares the standard locations, imports sections and pending copies, live stock, ` +
    `then sold history. It writes \`import-receipt.json\` after each confirmed step and is safe to resume with the same command.\n\n` +
    `Each live or history request holds ${chunkSize} rows. The runner waits max(10 s, 3 x the last step) before each step, and ` +
    `resends a step after a transient server or network failure, 5 attempts in all. Before each resend it waits 15, 30, 60, then 120 s ` +
    `plus jitter, or 3 x the failed attempt's time when that is longer. A refusal is never resent.\n\n` +
    `Verify the package first with \`--check-only\` in place of \`--write\`; that reads only the package. Type every option after ` +
    `the script path: the runner refuses Bun options before it, and a run needs exactly one of \`--check-only\` or \`--write\`.\n\n` +
    `\`\`\`bash\nORRN_SESSION_COOKIE='__Host-better-auth.session_token=…' \\\n` +
    `bun packages/server/scripts/fcms-cutover-import.ts \\\n` +
    `  --package /path/to/package --url https://api.orrn.in/trpc \\\n` +
    `  --company COMPANY_ID --company-slug COMPANY_SLUG${exceptions.length ? " --allow-exceptions" : ""} \\\n` +
    `  --write\n\`\`\`\n\n` +
    `The package names no tenant. Give the target company's ID and slug; the runner refuses unless the session's active company ` +
    `matches both. Use an owner session in the tenant the owner chose for the Four Cubes plant (see docs/FCMS_IMPORT_CUTOVER.md). ` +
    `With no receipt, the runner refuses a target that already holds any bundle, old QR link or pending die copy. ` +
    `Stop FCMS writes and ORRN packing during the final cutover; dispatch remains available after import.\n`;
  await writeFile(join(output, "README.md"), readme, { mode: 0o600 });

  const files: string[] = [];
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.push(relative(output, path));
    }
  };
  await walk(output);
  const checksums = await Promise.all(
    files.sort().map(async (file) => `${sha256(await readFile(join(output, file)))}  ${file}`),
  );
  await writeFile(join(output, "checksums.sha256"), `${checksums.join("\n")}\n`, { mode: 0o600 });
  return manifest;
}

if (import.meta.main) {
  const usage = `Usage: bun fcms-cutover-package.ts --input DIR --output DIR [--chunk-size ${MIN_CHUNK_SIZE}..${MAX_CHUNK_SIZE}, default ${DEFAULT_CHUNK_SIZE}]`;
  const args = process.argv.slice(2);
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index]!;
    const value = args[index + 1];
    if (!["--input", "--output", "--chunk-size"].includes(name)) throw new Error(`Unknown argument ${JSON.stringify(name)}. ${usage}`);
    if (values.has(name)) throw new Error(`${name} is given twice. ${usage}`);
    if (value === undefined || value === "" || value.startsWith("-")) throw new Error(`${name} needs a value. ${usage}`);
    values.set(name, value);
    index += 1;
  }
  const input = values.get("--input");
  const output = values.get("--output");
  const chunkText = values.get("--chunk-size") ?? String(DEFAULT_CHUNK_SIZE);
  const chunkSize = /^\d+$/.test(chunkText) ? Number(chunkText) : Number.NaN;
  if (!input || !output) throw new Error(usage);
  if (!Number.isInteger(chunkSize) || chunkSize < MIN_CHUNK_SIZE || chunkSize > MAX_CHUNK_SIZE) {
    throw new Error(`Invalid --chunk-size ${JSON.stringify(chunkText)}. ${usage}`);
  }
  const manifest = await buildFcmsCutoverPackage({ input, output, chunkSize });
  console.log(`${basename(output)}: ${manifest.ready.dies} sections, ${manifest.ready.dieCopies} pending copies, ${manifest.ready.liveBundles} live, ${manifest.ready.historyBundles} history, ${manifest.review.exceptions} exceptions`);
}
