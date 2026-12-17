/**
 * Sales made in the plant's old system, into orrn. Two jobs, one at a time:
 *
 *   --xlsx FILE    who bought each sold bundle, when and on which invoice, from the sheet "SOLD 2".
 *                  Adds facts to bundles that already are sold history. Moves nothing.
 *   --catch-up     moves the bundles the catch-up had to void ("Sold in FCMS before the switch to orrn")
 *                  from void to sold history.
 *
 * Nothing is written unless the command says --write AND --expect N, where N is the count a dry run
 * printed. A different count now stops the run before the first write. Every step is safe to send again.
 * The reports hold customer names: they go to --report, which must be outside every git repository.
 *
 * Run --catch-up first, then --xlsx, so the moved bundles get their buyer too.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { createTRPCClient, httpBatchLink } from "@trpc/client";
import * as XLSX from "xlsx";
import { z } from "zod";

import type { AppRouter } from "../src/routers/index";
import { createPacer, DEFAULT_MIN_GAP_MS, MAX_MIN_GAP_MS, statusAwareFetch, type PacerDeps } from "./fcms-cutover-pacing";
import { readSoldSheet, type Cell, type SaleRow } from "./old-sales-sheet";

const USAGE =
  "Usage: ORRN_SESSION_COOKIE=... bun old-sales-import.ts --url https://api.orrn.in/trpc --company COMPANY_ID --company-slug SLUG --report DIR " +
  "(--xlsx FILE [--sheet NAME, default SOLD 2] [--names FILE] [--replace] | --catch-up) [--min-gap-ms MS] [--write --expect N]. " +
  "Without --write it only counts. --xlsx FILE --report DIR --read-only checks the sheet without a server";
const VALUE_OPTIONS = new Set(["--url", "--company", "--company-slug", "--report", "--xlsx", "--sheet", "--names", "--min-gap-ms", "--expect"]);
const SWITCHES = new Set(["--catch-up", "--replace", "--write", "--read-only"]);
const SALES_PER_CALL = 200;
const MOVES_PER_CALL = 90;
/** A dry run only reads; it still leaves the database room to breathe. */
const DRY_RUN_GAP_MS = 1_000;
const MOVE_REASON = "Sold in the old system before orrn";

const namesSchema = z.strictObject({ notSales: z.array(z.string()).default([]), same: z.record(z.string(), z.string()).default({}) });

type Client = ReturnType<typeof createTRPCClient<AppRouter>>;
type Legacy = Client["legacy"];
/** The calls the runner makes. Tests answer them from a real router. */
export type OldSalesApi = {
  me: () => Promise<{ company?: { id: string; slug: string } | null }>;
  importSales: (input: Parameters<Legacy["importSales"]["mutate"]>[0]) => ReturnType<Legacy["importSales"]["mutate"]>;
  catchUp: (input: { cursor: string | null }) => ReturnType<Legacy["soldBeforeCatchUp"]["query"]>;
  markSoldBefore: (input: Parameters<Legacy["markSoldBefore"]["mutate"]>[0]) => ReturnType<Legacy["markSoldBefore"]["mutate"]>;
};

function apiOver(url: string, cookie: string, companyId: string): OldSalesApi {
  const client = createTRPCClient<AppRouter>({
    links: [httpBatchLink({ url, headers: { cookie, "x-orrn-company": companyId }, fetch: statusAwareFetch })],
  });
  return {
    me: () => client.auth.me.query(),
    importSales: (input) => client.legacy.importSales.mutate(input),
    catchUp: (input) => client.legacy.soldBeforeCatchUp.query(input),
    markSoldBefore: (input) => client.legacy.markSoldBefore.mutate(input),
  };
}

export type RunnerDeps = PacerDeps & { env: Record<string, string | undefined>; api: typeof apiOver };
const realDeps = (): RunnerDeps => ({
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
  now: () => performance.now(),
  random: Math.random,
  log: (line) => console.log(line),
  env: process.env,
  api: apiOver,
});

const parts = <T>(rows: readonly T[], size: number) => Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => rows.slice(i * size, (i + 1) * size));
const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  // A text that starts like a formula must not run when the report is opened in Excel.
  const safe = /^[=+\-@\t]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const csv = (head: string[], rows: unknown[][]) => `\uFEFF${[head, ...rows].map((r) => r.map(csvCell).join(",")).join("\n")}\n`;

async function readWorkbook(path: string, wanted: string): Promise<Cell[][]> {
  const bytes = await readFile(path);
  const same = (s: string) => s.trim().toLowerCase() === wanted.trim().toLowerCase();
  const sheets = XLSX.read(bytes, { bookSheets: true }).SheetNames.filter(same);
  if (sheets.length !== 1) throw new Error(`The workbook has ${sheets.length === 0 ? "no" : "more than one"} sheet "${wanted}"`);
  const sheet = XLSX.read(bytes, { sheets: sheets[0]!, dense: true }).Sheets[sheets[0]!]!;
  // Dates stay Excel day numbers, so no time zone can move a day.
  return XLSX.utils.sheet_to_json<Cell[]>(sheet, { header: 1, raw: true, defval: null, blankrows: true });
}

/**
 * The git work tree a folder is in or would be made in, or null. Links are followed, and `.git` may be a
 * folder (a clone) or a file (a linked worktree).
 */
async function gitTreeOf(folder: string): Promise<string | null> {
  let at = resolve(folder);
  while (!existsSync(at)) at = dirname(at);
  for (at = await realpath(at); ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at;
    if (at === dirname(at)) return null;
  }
}

/** One run with `argv` (the words after the script path). Throws on any refusal or failure. */
export async function runOldSalesImport(argv: readonly string[], overrides: Partial<RunnerDeps> = {}): Promise<void> {
  const deps: RunnerDeps = { ...realDeps(), ...overrides };
  const { log } = deps;
  const given = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i]!;
    if (!VALUE_OPTIONS.has(name) && !SWITCHES.has(name)) throw new Error(`Unknown argument ${JSON.stringify(name)}. ${USAGE}`);
    if (given.has(name)) throw new Error(`${name} is given twice. ${USAGE}`);
    if (SWITCHES.has(name)) {
      given.set(name, "");
      continue;
    }
    const value = argv[i + 1];
    if (!value || value.startsWith("-")) throw new Error(`${name} needs a value. ${USAGE}`);
    given.set(name, value);
    i += 1;
  }
  const whole = (name: string, fallback: number, max: number) => {
    const s = given.get(name);
    if (s === undefined) return fallback;
    if (!/^\d+$/.test(s) || Number(s) > max) throw new Error(`${name} must be a whole number from 0 to ${max}. ${USAGE}`);
    return Number(s);
  };
  const [xlsx, report, url, companyId, slug] = ["--xlsx", "--report", "--url", "--company", "--company-slug"].map((n) => given.get(n));
  const catchUp = given.has("--catch-up");
  const write = given.has("--write");
  const readOnly = given.has("--read-only");
  if (!report || Boolean(xlsx) === catchUp) throw new Error(USAGE);
  if (readOnly ? catchUp || write : !url || !companyId || !slug) throw new Error(USAGE);
  if (!xlsx && ["--sheet", "--names", "--replace"].some((n) => given.has(n))) throw new Error(USAGE);
  if (write !== given.has("--expect")) throw new Error(`--write and --expect go together: run without them first and use the count it prints. ${USAGE}`);
  const expect = whole("--expect", 0, 1_000_000);
  const minGapMs = whole("--min-gap-ms", write ? DEFAULT_MIN_GAP_MS : DRY_RUN_GAP_MS, MAX_MIN_GAP_MS);
  const repo = await gitTreeOf(report);
  if (repo) throw new Error(`--report is inside a git repository (${repo}). The reports hold customer names; give a folder outside it`);
  await mkdir(report, { recursive: true });
  const save = async (name: string, body: string) => {
    await writeFile(join(report, name), body, { mode: 0o600 });
    log(`wrote ${join(report, name)}`);
  };

  let rows: SaleRow[] = [];
  if (xlsx) {
    const names = given.has("--names") ? namesSchema.parse(JSON.parse(await readFile(given.get("--names")!, "utf8"))) : undefined;
    const sheet = readSoldSheet(await readWorkbook(xlsx, given.get("--sheet") ?? "SOLD 2"), names);
    rows = sheet.rows;
    const r = sheet.report;
    const left = (p: string) => r.problems.filter((x) => x.problem === p).length;
    log(`Sheet: ${r.rowsRead} rows, ${r.ready} ready, ${r.repeated} repeated`);
    log(`Left out: ${left("not_a_sale")} not a sale, ${left("no_old_id")} without an old id, ${left("no_number")} without a number, ${left("on_two_rows")} whose old id is on rows that disagree`);
    log(`Ready rows without a date: ${r.missing.soldOn} (${left("bad_date")} had a date that cannot be read), without a customer: ${r.missing.customer}, without an invoice: ${r.missing.invoice}`);
    log(`Customers: ${r.spellings.all.length} spellings, ${r.spellings.merged.length} groups treated as one, ${r.spellings.lookAlike.length} pairs that look alike and need a person`);
    await save("sheet-problems.csv", csv(["row", "bundle", "problem", "detail"], r.problems.map((p) => [p.line, p.serial, p.problem, p.detail])));
    await save("spellings.csv", csv(["what", "name", "spelling", "rows"], [
      ...r.spellings.merged.flatMap((g) => g.texts.map((t) => ["treated as one", g.as, t.text, t.rows])),
      ...r.spellings.lookAlike.map((p) => ["looks alike, not merged", p.a, p.b, p.rows.join(" and ")]),
      ...r.spellings.all.map((t) => ["all", "", t.text, t.rows]),
    ]));
  }
  if (readOnly) return;

  const cookie = deps.env.ORRN_SESSION_COOKIE;
  if (!cookie) throw new Error("Set ORRN_SESSION_COOKIE to the owner's session cookie; it is never written to a file");
  const api = deps.api(url!.replace(/\/$/, ""), cookie, companyId!);
  const reading = createPacer({ minGapMs: Math.min(minGapMs, DRY_RUN_GAP_MS), ...deps, log: (line) => (line.startsWith("waiting") ? undefined : log(line)) });
  const writing = createPacer({ minGapMs, ...deps });
  const me = await api.me();
  if (me.company?.id !== companyId || me.company?.slug !== slug) {
    throw new Error(`Refusing: signed in to ${me.company?.slug ?? "no plant"}, not ${slug}`);
  }
  const agree = (count: number, what: string) => {
    if (!write) {
      log(`Dry run: nothing was written. To write: the same command with --write --expect ${count}`);
      return false;
    }
    if (count !== expect) throw new Error(`Refusing: ${count} ${what} now, not the ${expect} in --expect. Nothing was written; run again without --write and look at the report`);
    return count > 0;
  };

  if (catchUp) {
    type Page = Awaited<ReturnType<OldSalesApi["catchUp"]>>;
    const found: Page["rows"] = [];
    let total: Page["total"] | null = null;
    for (let cursor: string | null = null; ; ) {
      await reading.gap("the next page");
      const page: Page = await reading.send("catch-up list", () => api.catchUp({ cursor }));
      total ??= page.total;
      found.push(...page.rows);
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    const ready = found.filter((r) => !r.blocked);
    const kg = (g: number) => `${(g / 1000).toFixed(3)} kg`;
    log(`Voided by the catch-up: ${total!.count} bundles, ${kg(total!.weightG)}. Ready to move: ${ready.length}, ${kg(ready.reduce((s, r) => s + r.weightG, 0))}. Blocked: ${found.length - ready.length}`);
    if (found.length !== total!.count) throw new Error("The list changed while it was read; run again");
    await save("catch-up.csv", csv(["bundle", "old id", "kg", "blocked"], found.map((r) => [r.serial, r.legacyId, r.weightG / 1000, r.blocked])));
    if (!agree(ready.length, "bundles are ready")) return;
    let moved = 0;
    for (const part of parts(ready, MOVES_PER_CALL)) {
      const input = {
        // The same bundles always make the same key, so a run that stopped can be started again.
        clientRequestId: `old-sales-${createHash("sha256").update(part.map((r) => r.bundleId).sort().join("\n")).digest("hex").slice(0, 40)}`,
        reason: MOVE_REASON,
        rows: part.map((r) => ({ bundleId: r.bundleId })),
        expect: { count: part.length, weightG: part.reduce((s, r) => s + r.weightG, 0), fromStock: 0, fromVoid: part.length },
      };
      await writing.gap("the next move");
      const done = await writing.send("move to sold", () => api.markSoldBefore(input));
      moved += done.count;
      log(`${moved} of ${ready.length} moved to sold${done.replayed ? " (already done)" : ""}`);
    }
    return;
  }

  const replaceExisting = given.has("--replace");
  type Answer = Awaited<ReturnType<OldSalesApi["importSales"]>>;
  const toApi = (r: SaleRow) => ({ legacyId: r.legacyId, serial: r.serial, soldOn: r.soldOn, customer: r.customer, matchAs: r.matchAs, invoice: r.invoice });
  const results: (Answer["results"][number] & { row: SaleRow })[] = [];
  for (const part of parts(rows, SALES_PER_CALL)) {
    await reading.gap("the next check");
    const answer = await reading.send("check", () => api.importSales({ dryRun: true, replaceExisting, rows: part.map(toApi) }));
    results.push(...answer.results.map((r, i) => ({ ...r, row: part[i]! })));
  }
  const count = (o: string) => results.filter((r) => r.outcome === o).length;
  const todo = results.filter((r) => r.outcome === "add" || (replaceExisting && r.outcome === "change"));
  const ids = new Map<string, boolean>();
  for (const r of results) if (r.row.matchAs) ids.set(r.row.matchAs, Boolean(r.customerId));
  log(`Against orrn: ${count("add")} to add, ${count("change")} read differently now${replaceExisting ? " (will be replaced)" : " (left as they are; --replace takes the sheet's)"}, ${count("same")} already there, ${count("kept_manual")} typed by a person and kept`);
  log(`Not matched: ${count("unknown_id")} old ids not in orrn, ${count("number_differs")} whose number differs`);
  log(`Sold in the sheet but not sold history in orrn: ${count("in_stock")} still in stock, ${count("catch_up_void")} voided by the catch-up, ${count("void")} voided by a person, ${count("dispatched_here")} dispatched from orrn`);
  log(`Dates left out because they are before packing or after today: ${results.filter((r) => r.dateDropped).length}`);
  log(`Customers linked to a live customer: ${[...ids.values()].filter(Boolean).length} of ${ids.size} names; the rest stay as plain text`);
  await save("rows.csv", csv(["row", "bundle", "number in orrn", "outcome", "sold on", "date left out", "customer", "invoice"], results.map((r) => [r.row.line, r.serial, r.orrnSerial, r.outcome, r.row.soldOn, r.dateDropped ? "yes" : "", r.row.customer, r.row.invoice])));
  await save("customers.csv", csv(["name", "linked"], [...ids].map(([name, linked]) => [name, linked ? "yes" : "no"])));
  if (!agree(todo.length, "rows to write")) return;
  let written = 0;
  for (const part of parts(todo, SALES_PER_CALL)) {
    await writing.gap("the next rows");
    const answer = await writing.send("write", () => api.importSales({ dryRun: false, replaceExisting, rows: part.map((r) => toApi(r.row)) }));
    // "same" is a row of ours whose first answer was lost on the way.
    written += answer.counts.written + answer.counts.same;
    log(`${written} of ${todo.length} written`);
  }
  if (written !== todo.length) throw new Error(`${todo.length - written} rows changed in orrn during the run and were not written; run again without --write to see them`);
  log(`Done. Run again without --write: every row should read "already there"`);
}

if (import.meta.main) {
  runOldSalesImport(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
