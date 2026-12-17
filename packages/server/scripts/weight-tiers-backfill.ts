/**
 * Load the weight ranges printed in a brochure as the tiers of a plant's sections (`die_band`), and mark
 * the section ranges an earlier import guessed as guesses (`die.range_declared = 0`), so a guess is never
 * shown as tier 1. DRY RUN unless --apply is given. Run it right after the deploy of the weight tiers migration
 * (`*_weight_classes`).
 *
 *   bun weight-tiers-backfill.ts --tenant COMPANY_ID (--d1 DATABASE_ID | --sqlite FILE)
 *     --catalogue brochure.json --imported dies.json --reasons copies.json --decisions decisions.csv
 *     --out DIR [--apply] [--batch 10] [--pause 3]
 *   bun weight-tiers-backfill.ts --tenant COMPANY_ID (--d1 ... | --sqlite ...) --undo FILE [--apply]
 *
 * Plant data never enters this repo: every list is a file the operator names, and --out must be outside it.
 *
 * What it does, from the live rows at run time, matching on section number and id, never on a name:
 *  - A section range is a guess when it is the open placeholder (1 to 500,000 g), or when it still holds
 *    exactly what the import wrote and the import itself says it was guessed, or merged from the brochure.
 *  - It is kept when the import says the plant declared it, or the decisions file says `stated`.
 *  - Anything else is UNCLASSIFIED: reported, and --apply refuses until the decisions file settles it.
 *  - Brochure ranges become tiers only where the section's own range is a guess or unset. A number printed
 *    under two series, two walls that round alike, or ranges a person already entered are held and listed.
 *  - Nothing is ever derived from packed bundles. Bundle counts only order the list for a person.
 *
 * Decisions file: CSV with the header `section,brochure,own_range,why`. `brochure`: load (settled by a
 * person although it is printed twice) | hold (load nothing, ask) | skip (load nothing, don't ask) | empty.
 * `own_range`: stated | guess | empty.
 *
 * Safe to run twice: a range gets the same id each time and is left out when it is there. Writes go in
 * small batches with a pause, are guarded by the values that were read, and are never retried.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { z } from "zod";

import { usableRange, WALL_HUNDREDTH_MAX, wallHundredthsOf, wallMmText, wallTenthsOf } from "@orrn/domain";

/** The open range an import or a person in a hurry types when nobody knows the weight: 0.001 to 500 kg/12ft. */
const PLACEHOLDER = { min: 1, max: 500_000 };

const catalogueSchema = z.array(
  z.object({
    page: z.number().int(),
    sectionCode: z.string().min(1),
    thicknessMm: z.number().nullable(),
    weightMinKg12ft: z.number(),
    weightMaxKg12ft: z.number(),
    weightUnit: z.enum(["kg/12ft", "kg/10ft"]),
    profileName: z.string(),
    series: z.string(),
    exclude: z.boolean(),
    uncertain: z.string().nullable(),
  }),
);
const importedSchema = z.object({
  newRows: z.array(z.object({ sectionCode: z.string().min(1), weightMinG: z.number().int(), weightMaxG: z.number().int() })),
});
const reasonsSchema = z.object({
  rows: z.array(z.object({ dieSectionCode: z.string().min(1), reviewReason: z.enum(["brochure", "declared", "inferred", "provisional"]) })),
});

export type CatalogueRow = z.infer<typeof catalogueSchema>[number];
type Reason = z.infer<typeof reasonsSchema>["rows"][number]["reviewReason"];
export type Imported = Map<string, { min: number; max: number; reason: Reason | null }>;
export type Decision = { brochure: "load" | "hold" | "skip" | ""; ownRange: "stated" | "guess" | ""; why: string };
export type LiveSection = { id: string; code: string; name: string | null; series: string; min: number; max: number; declared: boolean; bundles: number };
export type LiveBand = { id: string; sectionId: string; wallTenthMm: number; wallHundredthMm: number | null; min: number; max: number; active: boolean };
type Range = { wall: number; min: number; max: number; pages: number[] };
export type OwnRange = "stated" | "guess" | "already-guess" | "unset" | "unclassified";
export type SectionPlan = {
  section: LiveSection;
  ownRange: OwnRange;
  ownWhy: string;
  undeclare: boolean;
  add: (Range & { id: string })[];
  present: Range[];
  held: string | null;
  /** Never asked about: the section is about to be merged into another one. */
  skipped: boolean;
  printed: CatalogueRow[];
  hasTier: boolean;
};

export class Stop extends Error {}

const gramsPer12ft = (kg: number, unit: CatalogueRow["weightUnit"]) => Math.round(kg * (unit === "kg/10ft" ? 1200 : 1000));
const keyOf = (r: { wall: number; min: number; max: number }) => `${wallTenthsOf(r.wall)}|${r.min}|${r.max}`;

/** The same range of the same section always gets the same id, so a second run finds the first one's rows. */
export function bandId(tenant: string, sectionId: string, r: { wall: number; min: number; max: number }): string {
  const h = createHash("sha256").update(["weight-tiers-backfill", tenant, sectionId, r.wall, r.min, r.max].join("|")).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The ranges a section number has in the brochure, or why they can't be loaded. */
export function brochureRanges(printed: readonly CatalogueRow[], settled: boolean): { ranges: Range[]; held: string | null } {
  const series = [...new Set(printed.filter((r) => !r.exclude).map((r) => r.series))];
  const readable = printed.filter((r) => !r.exclude && usableRange(gramsPer12ft(r.weightMinKg12ft, r.weightUnit), gramsPer12ft(r.weightMaxKg12ft, r.weightUnit)));
  if (readable.length === 0) return { ranges: [], held: printed.length ? "the weight could not be read in the brochure" : null };
  if (series.length > 1 && !settled) return { ranges: [], held: `printed under ${series.length} brochure series: ${series.join(" | ")}` };
  const byRange = new Map<string, Range>();
  for (const r of readable) {
    const wall = r.thicknessMm == null ? 0 : Math.round(r.thicknessMm * 100);
    if (wall < 0 || wall > WALL_HUNDREDTH_MAX) return { ranges: [], held: `wall ${r.thicknessMm} mm can't be stored` };
    const range = { wall, min: gramsPer12ft(r.weightMinKg12ft, r.weightUnit), max: gramsPer12ft(r.weightMaxKg12ft, r.weightUnit) };
    const key = `${wall}|${range.min}|${range.max}`;
    const seen = byRange.get(key);
    if (seen) seen.pages.push(r.page);
    else byRange.set(key, { ...range, pages: [r.page] });
  }
  // The same weights printed once with a wall and once with a dash are one range, with that wall.
  const all = [...byRange.values()];
  const ranges = all.filter((r) => r.wall > 0 || !all.some((o) => o.wall > 0 && o.min === r.min && o.max === r.max));
  if (new Set(ranges.map(keyOf)).size !== ranges.length) return { ranges: [], held: "two walls that differ by less than 0.1 mm have the same weights" };
  return { ranges: ranges.sort((a, b) => a.min - b.min || a.max - b.max || a.wall - b.wall), held: null };
}

function classify(s: LiveSection, imported: Imported, decision: Decision | undefined): { ownRange: OwnRange; why: string } {
  if (!s.declared) return { ownRange: "already-guess", why: "marked as a guess already" };
  if (!usableRange(s.min, s.max)) return { ownRange: "unset", why: "no range" };
  if (s.min === PLACEHOLDER.min && s.max === PLACEHOLDER.max) return { ownRange: "guess", why: "the open placeholder range" };
  if (decision?.ownRange) return { ownRange: decision.ownRange, why: `decisions file: ${decision.why}` };
  const was = imported.get(s.code);
  if (!was) return { ownRange: "unclassified", why: "not in the import; nobody has said where its range came from" };
  if (was.min !== s.min || was.max !== s.max) return { ownRange: "unclassified", why: "changed since the import" };
  if (was.reason === "declared") return { ownRange: "stated", why: "declared by the plant before the import" };
  if (was.reason === null) return { ownRange: "unclassified", why: "the import does not say where its range came from" };
  const words = { brochure: "brochure ranges merged into one", inferred: "guessed from packed bundles", provisional: "a placeholder" };
  return { ownRange: "guess", why: `import: ${words[was.reason]}` };
}

export type PlanInput = {
  tenant: string;
  sections: readonly LiveSection[];
  bands: readonly LiveBand[];
  catalogue: readonly CatalogueRow[];
  imported: Imported;
  decisions: ReadonlyMap<string, Decision>;
};

export function planBackfill(input: PlanInput): SectionPlan[] {
  const group = <T>(rows: readonly T[], key: (row: T) => string) => {
    const out = new Map<string, T[]>();
    for (const row of rows) out.set(key(row), [...(out.get(key(row)) ?? []), row]);
    return out;
  };
  const printedBy = group(input.catalogue, (r) => r.sectionCode);
  const bandsBy = group(input.bands, (b) => b.sectionId);
  const codes = group(input.sections, (s) => s.code);
  return input.sections.map((section) => {
    const decision = input.decisions.get(section.code);
    const own = classify(section, input.imported, decision);
    const printed = printedBy.get(section.code) ?? [];
    const rows = bandsBy.get(section.id) ?? [];
    const active = rows.filter((b) => b.active).map((b) => ({ wall: wallHundredthsOf(b), min: b.min, max: b.max, pages: [] }));
    const found = brochureRanges(printed, decision?.brochure === "load");
    const skipped = decision?.brochure === "skip";
    const ownHolds = own.ownRange === "stated" || own.ownRange === "unclassified";
    const known = new Set(found.ranges.map(keyOf));

    let held = found.held;
    if (printed.length > 0) {
      if (decision?.brochure === "hold" || skipped) held = decision!.why;
      else if ((codes.get(section.code)?.length ?? 0) > 1) held = "two sections have this number";
      else if (!held && ownHolds && found.ranges.some((r) => r.min !== section.min || r.max !== section.max || found.ranges.length > 1))
        held = own.ownRange === "stated" ? "the section has a stated range that is not the brochure's" : "its own range is not classified yet";
      else if (!held && active.some((b) => !known.has(keyOf(b)))) held = "somebody already entered other ranges for it";
    }
    const mine = new Map(rows.map((b) => [b.id, b]));
    const wanted = held || ownHolds ? [] : found.ranges.map((r) => ({ ...r, id: bandId(input.tenant, section.id, r) }));
    const have = new Set(active.map(keyOf));
    // A range this script loaded and a person retired since stays retired.
    const add = wanted.filter((r) => !have.has(keyOf(r)) && !mine.has(r.id));
    return {
      section,
      ownRange: own.ownRange,
      ownWhy: own.why,
      undeclare: own.ownRange === "guess",
      add,
      present: active,
      held,
      skipped,
      printed,
      hasTier: add.length + active.length > 0 || ownHolds,
    };
  });
}

/* ------------------------------------------------------------------------------------------ files */

/** Small CSV: quoted cells with doubled quotes; enough for a list a person edits in a spreadsheet. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [[""]];
  let quoted = false;
  const body = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    const row = rows[rows.length - 1]!;
    const add = (text: string) => void row.push(`${row.pop() ?? ""}${text}`);
    if (quoted) {
      if (ch !== '"') add(ch);
      else if (body[i + 1] === '"') {
        add('"');
        i++;
      } else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") row.push("");
    else if (ch === "\n") rows.push([""]);
    else add(ch);
  }
  if (quoted) throw new Stop("the CSV ends inside a quoted cell");
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

export function parseDecisions(text: string): Map<string, Decision> {
  const [head, ...rows] = parseCsv(text);
  if (head?.map((c) => c.trim()).join(",") !== "section,brochure,own_range,why") throw new Stop("decisions file: the header must be section,brochure,own_range,why");
  const out = new Map<string, Decision>();
  for (const cells of rows) {
    const [section = "", brochure = "", ownRange = "", why = ""] = cells.map((c) => c.trim());
    if (cells.length !== 4 || !section || !why) throw new Stop(`decisions file: "${cells.join(",")}" needs a section, four cells and a reason`);
    if (out.has(section)) throw new Stop(`decisions file: ${section} is listed twice`);
    if (!["", "load", "hold", "skip"].includes(brochure) || !["", "stated", "guess"].includes(ownRange)) throw new Stop(`decisions file: ${section} has a word that is not allowed`);
    out.set(section, { brochure, ownRange, why } as Decision);
  }
  return out;
}

const csvCell = (v: string | number) => {
  const s = /^[=+\-@]/.test(String(v)) ? `'${v}` : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csvText = (rows: (string | number)[][]) => `\uFEFF${rows.map((r) => r.map(csvCell).join(",")).join("\r\n")}\r\n`;
const kg = (g: number) => (g / 1000).toFixed(3);
const rangeText = (r: { wall: number; min: number; max: number }) => `${kg(r.min)} to ${kg(r.max)}${r.wall ? ` (${wallMmText(r.wall)} mm)` : ""}`;
const printedText = (rows: readonly CatalogueRow[]) =>
  rows.map((r) => `page ${r.page} ${r.profileName || "no name"}, ${r.series}: ${r.exclude ? "weight not readable" : rangeText({ wall: Math.round((r.thicknessMm ?? 0) * 100), min: gramsPer12ft(r.weightMinKg12ft, r.weightUnit), max: gramsPer12ft(r.weightMaxKg12ft, r.weightUnit) })}`).join("; ");

export function reportText(plans: readonly SectionPlan[], input: PlanInput, headline: string): string {
  const adds = plans.filter((p) => p.add.length > 0);
  const held = plans.filter((p) => p.held);
  const unclassified = plans.filter((p) => p.ownRange === "unclassified");
  const byOwn = (k: OwnRange) => plans.filter((p) => p.ownRange === k);
  const live = new Set(input.sections.map((s) => s.code));
  const unmatched = [...new Set(input.catalogue.map((r) => r.sectionCode))].filter((c) => !live.has(c));
  const noTier = plans.filter((p) => !p.hasTier && !p.skipped);
  const why = new Map<string, number>();
  for (const p of byOwn("guess")) why.set(p.ownWhy, (why.get(p.ownWhy) ?? 0) + 1);
  const list = (title: string, rows: string[]) => (rows.length ? [``, `${title} (${rows.length})`, ...rows.map((r) => `  ${r}`)] : []);
  return [
    headline,
    `sections read: ${plans.length}`,
    `ADD ranges: ${adds.reduce((n, p) => n + p.add.length, 0)} on ${adds.length} sections (${adds.filter((p) => p.add.length + p.present.length > 1).length} with two tiers or more)`,
    `SKIP ranges already there: ${plans.reduce((n, p) => n + p.present.length, 0)}`,
    `HELD for a person, no range loaded: ${held.length}`,
    `OWN RANGE marked as a guess: ${byOwn("guess").length}${[...why].map(([w, n]) => `\n    ${n} ${w}`).join("")}`,
    `OWN RANGE kept as stated: ${byOwn("stated").length}; already marked: ${byOwn("already-guess").length}; no range: ${byOwn("unset").length}`,
    `UNCLASSIFIED (--apply refuses until the decisions file settles them): ${unclassified.length}`,
    `sections with no known weight range after this: ${noTier.length}`,
    `brochure numbers that are not a section here: ${unmatched.length}`,
    ...list("UNCLASSIFIED", unclassified.map((p) => `${p.section.code}: ${kg(p.section.min)} to ${kg(p.section.max)}; ${p.ownWhy}`)),
    ...list("KEPT AS STATED", byOwn("stated").map((p) => `${p.section.code}: ${kg(p.section.min)} to ${kg(p.section.max)}; ${p.ownWhy}`)),
    ...list("HELD", held.map((p) => `${p.section.code}: ${p.held}. Brochure: ${printedText(p.printed)}`)),
    ...list("DECISIONS FOR A NUMBER THAT IS NOT A SECTION HERE", [...input.decisions.keys()].filter((c) => !live.has(c))),
    ...list("ADD", adds.map((p) => `${p.section.code}: ${p.add.map((r) => `${rangeText(r)} p${r.pages.join("+")}`).join("; ")}`)),
    ...list("IN THE BROCHURE, NOT A SECTION HERE", unmatched),
    ``,
  ].join("\n");
}

/** The sections with no known range, most-packed first, with empty cells for a person to fill in. */
export function noRangeCsv(plans: readonly SectionPlan[]): string {
  const rows = plans.filter((p) => !p.hasTier && !p.skipped).sort((a, b) => b.section.bundles - a.section.bundles || a.section.code.localeCompare(b.section.code));
  return csvText([
    ["section number", "name", "series", "bundles packed", "wall mm", "min kg per 12 ft", "max kg per 12 ft", "what the brochure prints"],
    ...rows.map((p) => [p.section.code, p.section.name ?? "", p.section.series, p.section.bundles, "", "", "", p.printed.length ? `${p.held}. ${printedText(p.printed)}` : ""]),
  ]);
}

/* --------------------------------------------------------------------------------------- database */

export type Target = { name: string; query: (sql: string) => Promise<Record<string, unknown>[]>; batch: (statements: string[]) => Promise<void> };

export function sqliteTarget(db: Database, name = "sqlite"): Target {
  return {
    name,
    query: async (sql) => db.query(sql).all() as Record<string, unknown>[],
    batch: async (statements) => db.transaction(() => { for (const s of statements) db.query(s).all(); })(),
  };
}

function d1Target(id: string): Target {
  const run = (sql: string): Record<string, unknown>[] => {
    const r = Bun.spawnSync(["cf", "d1", "query", id, "--sql", sql], { timeout: 150_000 });
    const out = z.array(z.object({ success: z.boolean(), results: z.array(z.record(z.string(), z.unknown())) })).safeParse(JSON.parse(r.stdout.toString() || "null"));
    if (r.exitCode !== 0 || !out.success || !out.data.every((x) => x.success)) throw new Error((r.stderr.toString() + r.stdout.toString()).slice(0, 400));
    return out.data[0]?.results ?? [];
  };
  return {
    name: `d1:${id}`,
    query: async (sql) => {
      for (let i = 0; ; i++) {
        try {
          return run(sql); // reads may be retried; writes never are
        } catch (e) {
          if (i === 3) throw e;
          await Bun.sleep(3000 * 2 ** i);
        }
      }
    },
    batch: async (statements) => void run(statements.join(";\n")),
  };
}

const lit = (v: string | number | null) => (v === null ? "null" : typeof v === "number" ? String(v) : `'${v.replace(/'/g, "''")}'`);
const chunks = <T>(xs: readonly T[], n: number): T[][] => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const num = (v: unknown) => Number(v);

/** Whether the weight tiers migration is on this database. A dry run works without it; a write does not. */
async function migrated(t: Target): Promise<boolean> {
  return (await t.query("select name from pragma_table_info('die') where name = 'range_declared'")).length > 0;
}

export async function readLive(t: Target, tenant: string): Promise<{ sections: LiveSection[]; bands: LiveBand[]; migrated: boolean }> {
  const co = lit(tenant);
  if ((await t.query(`select id from company where id = ${co}`)).length !== 1) throw new Stop("no such tenant in this database");
  const hasTiers = await migrated(t);
  const dies = await t.query(
    `select id, section_code, name, series, weight_min_g, weight_max_g, ${hasTiers ? "range_declared" : "1"} as declared from die where company_id = ${co} and deleted_at is null order by section_code, id`,
  );
  const counts = await t.query(`select die_id, count(*) as n from bundle where company_id = ${co} and status <> 'void' group by die_id`);
  const bands = await t.query(
    `select id, section_id, wall_tenth_mm, ${hasTiers ? "wall_hundredth_mm" : "null"} as wall_hundredth, weight_min_g, weight_max_g, active from die_band where company_id = ${co}`,
  );
  const packed = new Map(counts.map((r) => [String(r.die_id), num(r.n)]));
  return {
    migrated: hasTiers,
    sections: dies.map((r) => ({
      id: String(r.id),
      code: String(r.section_code),
      name: r.name === null ? null : String(r.name),
      series: String(r.series),
      min: num(r.weight_min_g),
      max: num(r.weight_max_g),
      declared: num(r.declared) === 1,
      bundles: packed.get(String(r.id)) ?? 0,
    })),
    bands: bands.map((r) => ({
      id: String(r.id),
      sectionId: String(r.section_id),
      wallTenthMm: num(r.wall_tenth_mm),
      wallHundredthMm: r.wall_hundredth === null ? null : num(r.wall_hundredth),
      min: num(r.weight_min_g),
      max: num(r.weight_max_g),
      active: num(r.active) === 1,
    })),
  };
}

const undoSchema = z.object({
  version: z.literal(1),
  tenant: z.string(),
  target: z.string(),
  run: z.string(),
  bands: z.array(z.object({ id: z.string(), sectionId: z.string(), code: z.string(), wall: z.number().int(), min: z.number().int(), max: z.number().int() })),
  declared: z.array(z.object({ id: z.string(), code: z.string(), min: z.number().int(), max: z.number().int() })),
});
export type UndoFile = z.infer<typeof undoSchema>;

export type WriteDeps = { batch: number; pauseMs: number; sleep: (ms: number) => Promise<void>; log: (line: string) => void; now: () => number };

/** A whole batch fails when `cond` is false: json() refuses the text. */
const need = (cond: string) => `select case when (${cond}) then 1 else json('a row changed since it was read') end`;
const bumpSeq = (co: string) => `insert into company_sequence (company_id, value) values (${co}, 1) on conflict (company_id) do update set value = value + 1`;
const seqOf = (co: string) => `(select value from company_sequence where company_id = ${co})`;
const auditIf = (co: string, at: number, action: string, type: string, id: string, meta: object, landed: string) =>
  `insert into audit_log (id, company_id, actor_id, impersonator_id, action, subject_type, subject_id, meta, at) select ${lit(randomUUID())}, ${co}, null, null, ${lit(action)}, ${lit(type)}, ${lit(id)}, ${lit(JSON.stringify(meta))}, ${at} where ${landed}`;

async function send(t: Target, label: string, statements: string[], landed: string[], undoPath: string, deps: WriteDeps) {
  try {
    await t.batch(statements);
  } catch (e) {
    throw new Stop(
      `${label}: the batch failed or its answer was lost (${String(e).slice(0, 200)}). It was not sent again. Do a dry run to see what landed; a new --apply carries on from there. Keep ${undoPath}`,
    );
  }
  for (const part of chunks(landed, 10)) {
    const [row] = await t.query(`select ${part.map((c, i) => `(${c}) as c${i}`).join(", ")}`);
    if (!row || !Object.values(row).every((v) => num(v) === 1)) throw new Stop(`${label}: what is in the database is not what was written. Keep ${undoPath}`);
  }
  deps.log(`  ok ${label}`);
  await deps.sleep(deps.pauseMs);
}

export async function applyPlan(t: Target, tenant: string, plans: readonly SectionPlan[], undoPath: string, deps: WriteDeps): Promise<{ sections: number; bands: number; declared: number }> {
  if (!(await migrated(t))) throw new Stop("the weight tiers migration is not on this database yet; deploy first");
  const open = plans.filter((p) => p.ownRange === "unclassified");
  if (open.length) throw new Stop(`${open.length} section(s) are not classified: ${open.map((p) => p.section.code).slice(0, 20).join(", ")}. Settle them in the decisions file`);
  const todo = plans.filter((p) => p.add.length > 0 || p.undeclare);
  const run = randomUUID();
  const undo: UndoFile = {
    version: 1,
    tenant,
    target: t.name,
    run,
    bands: todo.flatMap((p) => p.add.map((r) => ({ id: r.id, sectionId: p.section.id, code: p.section.code, wall: r.wall, min: r.min, max: r.max }))),
    declared: todo.filter((p) => p.undeclare).map((p) => ({ id: p.section.id, code: p.section.code, min: p.section.min, max: p.section.max })),
  };
  if (todo.length === 0) return { sections: 0, bands: 0, declared: 0 };
  writeFileSync(undoPath, JSON.stringify(undo), { mode: 0o600, flag: "wx" });
  deps.log(`undo file written first: ${undoPath}`);

  const co = lit(tenant);
  for (const [n, part] of chunks(todo, deps.batch).entries()) {
    const at = deps.now();
    const before = part.map(
      (p) => `exists (select 1 from die where id = ${lit(p.section.id)} and company_id = ${co} and deleted_at is null and section_code = ${lit(p.section.code)} and weight_min_g = ${p.section.min} and weight_max_g = ${p.section.max} and range_declared = ${p.section.declared ? 1 : 0})`,
    );
    const landed: string[] = [];
    const statements = [...chunks(before, 10).map((c) => need(c.join(" and "))), bumpSeq(co)];
    for (const [i, p] of part.entries()) {
      for (const r of p.add) {
        const there = `exists (select 1 from die_band where id = ${lit(r.id)} and company_id = ${co} and section_id = ${lit(p.section.id)} and wall_hundredth_mm is ${r.wall || "null"} and weight_min_g = ${r.min} and weight_max_g = ${r.max} and active = 1)`;
        statements.push(
          `insert into die_band (id, company_id, server_seq, section_id, wall_tenth_mm, wall_hundredth_mm, weight_min_g, weight_max_g, label, active, created_by, created_at, updated_at) select ${lit(r.id)}, ${co}, ${seqOf(co)}, ${lit(p.section.id)}, ${wallTenthsOf(r.wall)}, ${r.wall || "null"}, ${r.min}, ${r.max}, null, 1, null, ${at}, ${at} where ${before[i]}`,
          auditIf(co, at, "die_band.create", "die_band", r.id, { sectionId: p.section.id, sectionCode: p.section.code, wallHundredthMm: r.wall, weightMinG: r.min, weightMaxG: r.max, source: "brochure", pages: r.pages, via: "weight-tiers-backfill", run }, there),
        );
        landed.push(there);
      }
      if (p.undeclare) {
        const there = `exists (select 1 from die where id = ${lit(p.section.id)} and company_id = ${co} and range_declared = 0 and weight_min_g = ${p.section.min} and weight_max_g = ${p.section.max})`;
        statements.push(
          `update die set range_declared = 0, server_seq = ${seqOf(co)} where id = ${lit(p.section.id)} and company_id = ${co} and range_declared = 1 and weight_min_g = ${p.section.min} and weight_max_g = ${p.section.max}`,
          auditIf(co, at, "die.update", "die", p.section.id, { series: p.section.series, sectionCode: p.section.code, rangeDeclared: false, reason: p.ownWhy, via: "weight-tiers-backfill", run }, there),
        );
        landed.push(there);
      }
    }
    await send(t, `batch ${n + 1}: ${part.map((p) => p.section.code).join(", ")}`, statements, landed, undoPath, deps);
  }
  return { sections: todo.length, bands: undo.bands.length, declared: undo.declared.length };
}

/**
 * Put back one --apply: the section ranges it marked are stated again, and the ranges it added go. Only
 * rows this script made, unchanged, that nothing points at are deleted; anything else stops the undo.
 */
export async function undoPlan(t: Target, tenant: string, undo: UndoFile, undoPath: string, apply: boolean, deps: WriteDeps): Promise<{ bands: number; declared: number; problems: string[] }> {
  if (undo.tenant !== tenant || undo.target !== t.name) throw new Stop(`this undo file is for ${undo.target}, tenant ${undo.tenant}`);
  const co = lit(tenant);
  const inList = (ids: string[]) => `(${ids.map(lit).join(", ")})`;
  const problems: string[] = [];
  // Every column that can name a range, from the schema as it is today: later migrations add more.
  const refs = await t.query(
    `select m.name as tab, p.name as col from sqlite_master m join pragma_table_info(m.name) p where m.type = 'table' and m.name not like 'sqlite%' and m.name not like '!_cf%' escape '!' and (p.name = 'band_id' or p.name like '%!_band!_id' escape '!')`,
  );
  const bands = new Map<string, Record<string, unknown>>();
  const sections = new Map<string, Record<string, unknown>>();
  const used = new Set<string>();
  for (const part of chunks(undo.bands, 80)) {
    const ids = inList(part.map((b) => b.id));
    for (const r of await t.query(`select id, wall_hundredth_mm, weight_min_g, weight_max_g, active from die_band where company_id = ${co} and id in ${ids}`)) bands.set(String(r.id), r);
    for (const { tab, col } of refs) for (const r of await t.query(`select distinct "${String(col)}" as id from "${String(tab)}" where "${String(col)}" in ${ids}`)) used.add(String(r.id));
  }
  for (const part of chunks(undo.declared, 80))
    for (const r of await t.query(`select id, weight_min_g, weight_max_g, range_declared from die where company_id = ${co} and id in ${inList(part.map((d) => d.id))}`)) sections.set(String(r.id), r);

  const drop = undo.bands.filter((b) => {
    const r = bands.get(b.id);
    if (!r) return false;
    const same = num(r.wall_hundredth_mm ?? 0) === b.wall && num(r.weight_min_g) === b.min && num(r.weight_max_g) === b.max && num(r.active) === 1;
    if (!same) problems.push(`${b.code}: a loaded range was changed or retired since`);
    else if (used.has(b.id)) problems.push(`${b.code}: a die has been put on a loaded range`);
    return true;
  });
  const back = undo.declared.filter((d) => {
    const r = sections.get(d.id);
    if (!r || num(r.weight_min_g) !== d.min || num(r.weight_max_g) !== d.max) {
      problems.push(`${d.code}: its own range was changed since`);
      return false;
    }
    return num(r.range_declared) === 0;
  });
  if (!apply || problems.length) return { bands: drop.length, declared: back.length, problems };

  // The declared flags first: until a section's loaded ranges go, its own range is only one tier more.
  for (const [n, part] of chunks(back, deps.batch * 2).entries()) {
    const at = deps.now();
    const on = part.map((d) => `exists (select 1 from die where id = ${lit(d.id)} and company_id = ${co} and range_declared = 1 and weight_min_g = ${d.min} and weight_max_g = ${d.max})`);
    await send(
      t,
      `undo, section ranges ${n + 1}`,
      [
        bumpSeq(co),
        ...part.flatMap((d, i) => [
          `update die set range_declared = 1, server_seq = ${seqOf(co)} where id = ${lit(d.id)} and company_id = ${co} and range_declared = 0 and weight_min_g = ${d.min} and weight_max_g = ${d.max}`,
          auditIf(co, at, "die.update", "die", d.id, { sectionCode: d.code, rangeDeclared: true, via: "weight-tiers-backfill undo", run: undo.run }, on[i]!),
        ]),
      ],
      on,
      undoPath,
      deps,
    );
  }
  for (const [n, part] of chunks(drop, deps.batch * 2).entries()) {
    const at = deps.now();
    const gone = part.map((b) => `not exists (select 1 from die_band where id = ${lit(b.id)})`);
    await send(
      t,
      `undo, loaded ranges ${n + 1}`,
      [
        bumpSeq(co),
        ...part.flatMap((b, i) => [
          `delete from die_band where id = ${lit(b.id)} and company_id = ${co} and weight_min_g = ${b.min} and weight_max_g = ${b.max}`,
          auditIf(co, at, "die_band.retire", "die_band", b.id, { sectionId: b.sectionId, sectionCode: b.code, via: "weight-tiers-backfill undo", run: undo.run }, gone[i]!),
        ]),
      ],
      gone,
      undoPath,
      deps,
    );
  }
  return { bands: drop.length, declared: back.length, problems };
}

/* ------------------------------------------------------------------------------------------- run */

const VALUES = ["--tenant", "--d1", "--sqlite", "--catalogue", "--imported", "--reasons", "--decisions", "--out", "--undo", "--batch", "--pause"];

/** An unknown, repeated or empty option is refused, so a misspelled flag never changes what is run. */
export function parseArgs(argv: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (out.has(a)) throw new Stop(`${a} is given twice`);
    if (a === "--apply") out.set(a, "yes");
    else if (VALUES.includes(a) && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--")) out.set(a, argv[++i]!);
    else throw new Stop(`unknown option, or no value: ${a}`);
  }
  if (!out.get("--tenant")) throw new Stop("--tenant is required");
  if (out.has("--d1") === out.has("--sqlite")) throw new Stop("give one of --d1 and --sqlite");
  const batch = Number(out.get("--batch") ?? 10);
  const pause = Number(out.get("--pause") ?? 3);
  if (!Number.isInteger(batch) || batch < 1 || batch > 25) throw new Stop("--batch must be 1 to 25 sections");
  if (!(pause >= (out.has("--d1") ? 1 : 0))) throw new Stop("--pause must be at least 1 second on a live database");
  if (!out.has("--undo")) for (const f of ["--catalogue", "--imported", "--reasons", "--decisions", "--out"]) if (!out.has(f)) throw new Stop(`${f} is required`);
  return out;
}

export function loadInputs(args: ReadonlyMap<string, string>): Pick<PlanInput, "catalogue" | "imported" | "decisions"> {
  const json = (flag: string): unknown => JSON.parse(readFileSync(args.get(flag)!, "utf8"));
  const reasons = new Map(reasonsSchema.parse(json("--reasons")).rows.map((r) => [r.dieSectionCode, r.reviewReason]));
  return {
    catalogue: catalogueSchema.parse(json("--catalogue")),
    imported: new Map(importedSchema.parse(json("--imported")).newRows.map((r) => [r.sectionCode, { min: r.weightMinG, max: r.weightMaxG, reason: reasons.get(r.sectionCode) ?? null }])),
    decisions: parseDecisions(readFileSync(args.get("--decisions")!, "utf8")),
  };
}

export async function main(argv: readonly string[]): Promise<void> {
  const args = parseArgs(argv);
  const tenant = args.get("--tenant")!;
  const apply = args.has("--apply");
  const target = args.has("--d1")
    ? d1Target(args.get("--d1")!)
    : sqliteTarget(new Database(args.get("--sqlite")!, apply ? { readwrite: true, create: false } : { readonly: true }), `sqlite:${resolve(args.get("--sqlite")!)}`);
  const deps: WriteDeps = { batch: Number(args.get("--batch") ?? 10), pauseMs: Number(args.get("--pause") ?? 3) * 1000, sleep: (ms) => Bun.sleep(ms), log: console.log, now: Date.now };
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const headline = `${apply ? "APPLY" : "DRY RUN, nothing is written"}: weight tiers, ${target.name}, tenant ${tenant}, ${stamp}`;

  if (args.has("--undo")) {
    const path = args.get("--undo")!;
    const r = await undoPlan(target, tenant, undoSchema.parse(JSON.parse(readFileSync(path, "utf8"))), path, apply, deps);
    console.log(`${headline}\nUNDO: ranges to take out ${r.bands}, section ranges to state again ${r.declared}, problems ${r.problems.length}`);
    for (const p of r.problems) console.log(`  PROBLEM ${p}`);
    if (r.problems.length) throw new Stop("problems above; nothing was written");
    return;
  }

  const out = resolve(args.get("--out")!);
  if (!relative(resolve(import.meta.dir, "../../.."), out).startsWith("..")) throw new Stop("--out is inside the repo, and the repo is public; name a folder outside it");
  mkdirSync(out, { recursive: true });
  const live = await readLive(target, tenant);
  const input: PlanInput = { tenant, ...loadInputs(args), sections: live.sections, bands: live.bands };
  const plans = planBackfill(input);
  const text = reportText(plans, input, headline + (live.migrated ? "" : "\nthe weight tiers migration is not on this database yet: every range counts as stated until it is"));
  writeFileSync(join(out, `${apply ? "apply" : "dry-run"}-report.txt`), text, { mode: 0o600 });
  writeFileSync(join(out, "dies-with-no-range.csv"), noRangeCsv(plans), { mode: 0o600 });
  console.log(text.split("\n\n")[0]);
  console.log(`files in ${out}`);
  if (!apply) return;
  const done = await applyPlan(target, tenant, plans, join(out, `undo-${stamp}.json`), deps);
  console.log(`DONE: ${done.bands} ranges added, ${done.declared} section ranges marked as guesses, ${done.sections} sections`);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    console.error("STOPPED:", e instanceof Stop ? e.message : e);
    process.exit(2);
  }
}
