/** The brochure backfill on a real schema (every migration), with made-up sections, weights and names. */
import { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  applyPlan,
  bandId,
  brochureRanges,
  main,
  noRangeCsv,
  parseArgs,
  parseDecisions,
  planBackfill,
  readLive,
  reportText,
  sqliteTarget,
  undoPlan,
  type CatalogueRow,
  type Imported,
  type PlanInput,
  type UndoFile,
} from "./weight-tiers-backfill";

const work = mkdtempSync(join(tmpdir(), "orrn-weight-tiers-test-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));
const migrations = resolve(import.meta.dir, "../../db/src/migrations");
const CO = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

function freshDb(path = ":memory:", upTo = "9999"): Database {
  const db = new Database(path, { create: true, readwrite: true });
  for (const file of readdirSync(migrations).filter((f) => f.endsWith(".sql") && f.slice(0, 4) <= upTo).sort())
    for (const s of readFileSync(join(migrations, file), "utf8").split("--> statement-breakpoint")) if (s.trim()) db.run(s);
  db.run("pragma foreign_keys = on");
  for (const [id, slug] of [[CO, "one"], [OTHER, "two"]] as const) db.run("insert into company (id, name, slug) values (?, ?, ?)", [id, slug, slug]);
  return db;
}
const section = (db: Database, code: string, min: number, max: number, co = CO) =>
  db.run("insert into die (id, company_id, series, section_code, name, weight_min_g, weight_max_g) values (?, ?, 'MADE UP', ?, ?, ?, ?)", [`${co === CO ? "s" : "o"}-${code}`, co, code, `Name ${code}`, min, max]);

const row = (sectionCode: string, thicknessMm: number | null, weightMinKg12ft: number, weightMaxKg12ft: number, over: Partial<CatalogueRow> = {}): CatalogueRow => ({
  page: 1, sectionCode, thicknessMm, weightMinKg12ft, weightMaxKg12ft, weightUnit: "kg/12ft", profileName: "P", series: "S", exclude: false, uncertain: null, ...over,
});

const catalogue: CatalogueRow[] = [
  row("A1", 1.2, 2.5, 2.8),
  row("A1", 0.65, 2.0, 2.2),
  row("B1", null, 1.0, 1.1, { weightUnit: "kg/10ft" }),
  row("TWICE", 1, 3, 3.2, { series: "S" }),
  row("TWICE", 2, 5, 5.5, { series: "T", page: 9 }),
  row("SETTLED", 1, 4, 4.4, { series: "S" }),
  row("SETTLED", null, 4, 4.4, { series: "T", page: 9 }),
  row("UNREAD", null, 0, 0, { exclude: true }),
  row("WALLS", 1.17, 3, 3.3),
  row("WALLS", 1.2, 3, 3.3),
  row("A1-2", 1, 9, 9.5),
  row("STATED", 1, 6, 6.6),
  row("NOTHERE", 1, 1, 2),
];
const imported: Imported = new Map([
  ["A1", { min: 2000, max: 2800, reason: "brochure" }],
  ["B1", { min: 1200, max: 1320, reason: "brochure" }],
  ["TWICE", { min: 3000, max: 5500, reason: "brochure" }],
  ["SETTLED", { min: 4000, max: 4400, reason: "brochure" }],
  ["GUESS", { min: 1501, max: 1507, reason: "inferred" }],
  ["EDITED", { min: 300, max: 900, reason: "inferred" }],
  ["DECLARED", { min: 2600, max: 2800, reason: "declared" }],
  ["WALLS", { min: 3000, max: 3300, reason: "brochure" }],
]);
const decisions = parseDecisions(
  ['section,brochure,own_range,why', 'SETTLED,load,,"same drawing, pages 1 and 9"', "A1-2,skip,guess,second die of A1", "EDITED,,stated,told by the plant", "BYHAND,,stated,told by the plant", "STATED,,stated,told by the plant"].join("\r\n"),
);

function seed(db: Database) {
  section(db, "A1", 2000, 2800);
  section(db, "B1", 1200, 1320);
  section(db, "TWICE", 3000, 5500);
  section(db, "SETTLED", 4000, 4400);
  section(db, "GUESS", 1501, 1507);
  section(db, "EDITED", 1100, 1300);
  section(db, "DECLARED", 2600, 2800);
  section(db, "DUMMY", 1, 500_000); // added by hand, no note, not in the import
  section(db, "BYHAND", 2200, 2500);
  section(db, "UNREAD", 1, 500_000);
  section(db, "WALLS", 3000, 3300);
  section(db, "A1-2", 1600, 1700);
  section(db, "STATED", 7000, 7700);
  section(db, "A1", 2000, 2800, OTHER);
}
const inputOf = async (db: Database, over: Partial<PlanInput> = {}): Promise<PlanInput> => {
  const live = await readLive(sqliteTarget(db), over.tenant ?? CO);
  return { tenant: CO, catalogue, imported, decisions, sections: live.sections, bands: live.bands, ...over };
};
const lines: string[] = [];
const deps = { batch: 3, pauseMs: 7, sleep: async () => {}, log: (l: string) => void lines.push(l), now: () => 1_800_000_000_000 };
const dump = (db: Database) => ({
  dies: db.query("select id, weight_min_g, weight_max_g, range_declared from die order by id").all(),
  bands: db.query("select id, section_id, wall_tenth_mm, wall_hundredth_mm, weight_min_g, weight_max_g, active from die_band order by section_id, weight_min_g").all(),
});

let db: Database;
let files = 0;
const undoPath = () => join(work, `undo-${++files}.json`);
beforeEach(() => {
  db = freshDb();
  seed(db);
  lines.length = 0;
});

describe("the plan", () => {
  test("brochure ranges become tiers; a guessed, merged or placeholder range is marked as a guess; a stated one is kept", async () => {
    const plans = new Map(planBackfill(await inputOf(db)).map((p) => [p.section.code, p]));
    const of = (code: string) => { const p = plans.get(code)!; return { own: p.ownRange, undeclare: p.undeclare, add: p.add.map((r) => [r.wall, r.min, r.max]), held: p.held !== null, hasTier: p.hasTier }; };
    expect(of("A1")).toEqual({ own: "guess", undeclare: true, add: [[65, 2000, 2200], [120, 2500, 2800]], held: false, hasTier: true });
    expect(of("B1")).toEqual({ own: "guess", undeclare: true, add: [[0, 1200, 1320]], held: false, hasTier: true }); // kg/10ft
    expect(of("SETTLED").add).toEqual([[100, 4000, 4400]]); // the dash takes the wall printed beside the same weights
    expect(of("TWICE")).toEqual({ own: "guess", undeclare: true, add: [], held: true, hasTier: false });
    expect(of("WALLS")).toEqual({ own: "guess", undeclare: true, add: [], held: true, hasTier: false });
    expect(of("GUESS")).toEqual({ own: "guess", undeclare: true, add: [], held: false, hasTier: false });
    expect(of("DUMMY")).toEqual({ own: "guess", undeclare: true, add: [], held: false, hasTier: false });
    expect(of("UNREAD")).toEqual({ own: "guess", undeclare: true, add: [], held: true, hasTier: false });
    for (const code of ["EDITED", "DECLARED", "BYHAND"]) expect(of(code)).toEqual({ own: "stated", undeclare: false, add: [], held: false, hasTier: true });
    expect(of("STATED")).toEqual({ own: "stated", undeclare: false, add: [], held: true, hasTier: true });
    expect(of("A1-2")).toEqual({ own: "guess", undeclare: true, add: [], held: true, hasTier: false });
  });

  test("a section nobody can place is reported, never assumed to be stated, and stops the write", async () => {
    const input = await inputOf(db, { decisions: new Map() });
    const plans = planBackfill(input);
    const open = plans.filter((p) => p.ownRange === "unclassified").map((p) => p.section.code).sort();
    expect(open).toEqual(["A1-2", "BYHAND", "EDITED", "STATED"]);
    expect(reportText(plans, input, "x")).toContain("EDITED: 1.100 to 1.300; changed since the import");
    const before = dump(db);
    await expect(applyPlan(sqliteTarget(db), CO, plans, undoPath(), deps)).rejects.toThrow("not classified");
    expect(dump(db)).toEqual(before);
  });

  test("a placeholder is a guess whatever the decisions file says", async () => {
    const said = parseDecisions("section,brochure,own_range,why\nDUMMY,,stated,by mistake");
    const plan = planBackfill(await inputOf(db, { decisions: said })).find((p) => p.section.code === "DUMMY")!;
    expect(plan.undeclare).toBe(true);
  });

  test("ranges a person already entered are never mixed with the brochure's, and one they retired stays retired", async () => {
    db.run("insert into die_band (id, company_id, section_id, wall_tenth_mm, weight_min_g, weight_max_g) values ('mine', ?, 's-A1', 10, 2100, 2300)", [CO]);
    db.run("insert into die_band (id, company_id, section_id, wall_tenth_mm, weight_min_g, weight_max_g, active) values (?, ?, 's-B1', 0, 1200, 1320, 0)", [bandId(CO, "s-B1", { wall: 0, min: 1200, max: 1320 }), CO]);
    const plans = planBackfill(await inputOf(db));
    const a1 = plans.find((p) => p.section.code === "A1")!;
    expect([a1.add.length, a1.held]).toEqual([0, "somebody already entered other ranges for it"]);
    expect(plans.find((p) => p.section.code === "B1")!.add).toEqual([]);
  });

  test("two sections with one number are held", async () => {
    db.run("insert into die (id, company_id, series, section_code, weight_min_g, weight_max_g) values ('again', ?, 'OTHER', 'B1', 1200, 1320)", [CO]);
    const b = planBackfill(await inputOf(db)).filter((p) => p.section.code === "B1");
    expect(b.map((p) => [p.held, p.add.length])).toEqual([["two sections have this number", 0], ["two sections have this number", 0]]);
  });

  test("a number printed in two series is held unless a person settled it", () => {
    const printed = catalogue.filter((r) => r.sectionCode === "TWICE");
    expect(brochureRanges(printed, false)).toEqual({ ranges: [], held: "printed under 2 brochure series: S | T" });
    expect(brochureRanges(printed, true).ranges).toHaveLength(2);
    expect(brochureRanges([], false)).toEqual({ ranges: [], held: null });
  });

  test("the list for a person: most-packed first, empty cells, never the sections about to be merged", async () => {
    const input = await inputOf(db);
    const plans = planBackfill({ ...input, sections: input.sections.map((s) => ({ ...s, bundles: s.code === "GUESS" ? 40 : s.code === "TWICE" ? 7 : 0 })) });
    const rows = noRangeCsv(plans).replace("\uFEFF", "").trim().split("\r\n");
    expect(rows[0]).toBe("section number,name,series,bundles packed,wall mm,min kg per 12 ft,max kg per 12 ft,what the brochure prints");
    expect(rows[1]).toBe("GUESS,Name GUESS,MADE UP,40,,,,");
    expect(rows[2]).toStartWith('TWICE,Name TWICE,MADE UP,7,,,,"printed under 2 brochure series');
    expect(rows.slice(1).map((r) => r.split(",")[0]).sort()).toEqual(["DUMMY", "GUESS", "TWICE", "UNREAD", "WALLS"]);
  });
});

describe("writing and undoing", () => {
  test("one tenant only, undo file first, a pause after every batch; a second run writes nothing; undo puts it all back", async () => {
    const start = dump(db);
    const target = sqliteTarget(db);
    let pauses = 0;
    const path = undoPath();
    const done = await applyPlan(target, CO, planBackfill(await inputOf(db)), path, { ...deps, sleep: async (ms) => { expect(ms).toBe(7); pauses++; } });
    expect(done).toEqual({ sections: 9, bands: 4, declared: 9 });
    expect(pauses).toBe(3);
    expect(lines[0]).toStartWith("undo file written first");
    const after = dump(db);
    expect(db.query("select range_declared from die where id = 'o-A1'").get()).toEqual({ range_declared: 1 });
    expect(db.query("select count(*) n from die_band where company_id <> ?").get(CO)).toEqual({ n: 0 });
    expect(db.query("select wall_tenth_mm t, wall_hundredth_mm h from die_band where section_id = 's-A1' order by weight_min_g").all()).toEqual([{ t: 7, h: 65 }, { t: 12, h: 120 }]);
    expect(db.query("select wall_tenth_mm t, wall_hundredth_mm h from die_band where section_id = 's-B1'").get()).toEqual({ t: 0, h: null });
    expect(db.query("select count(*) n from audit_log where company_id = ?").get(CO)).toEqual({ n: 13 });

    const again = planBackfill(await inputOf(db));
    expect(again.flatMap((p) => p.add)).toEqual([]);
    expect(again.some((p) => p.undeclare)).toBe(false);
    expect(await applyPlan(target, CO, again, undoPath(), deps)).toEqual({ sections: 0, bands: 0, declared: 0 });
    expect(dump(db)).toEqual(after);

    const undo = JSON.parse(readFileSync(path, "utf8")) as UndoFile;
    expect(await undoPlan(target, CO, undo, path, false, deps)).toEqual({ bands: 4, declared: 9, problems: [] });
    expect(dump(db)).toEqual(after);
    await undoPlan(target, CO, undo, path, true, deps);
    expect(dump(db)).toEqual(start);
  });

  test("a row changed after the read fails its whole batch, and a later run carries on", async () => {
    const plans = planBackfill(await inputOf(db));
    db.run("update die set weight_max_g = 2900 where id = 's-A1'");
    await expect(applyPlan(sqliteTarget(db), CO, plans, undoPath(), deps)).rejects.toThrow("It was not sent again");
    expect(db.query("select count(*) n from die_band where section_id = 's-A1'").get()).toEqual({ n: 0 });
    db.run("update die set weight_max_g = 2800 where id = 's-A1'");
    await applyPlan(sqliteTarget(db), CO, planBackfill(await inputOf(db)), undoPath(), deps);
    expect(db.query("select count(*) n from die_band").get()).toEqual({ n: 4 });
  });

  test("undo stops when a die has been put on a loaded range, and touches nothing", async () => {
    const target = sqliteTarget(db);
    const path = undoPath();
    await applyPlan(target, CO, planBackfill(await inputOf(db)), path, deps);
    db.run("insert into die_instance (id, company_id, section_id, seq_no, code, band_id) select 'c', ?, 's-A1', 1, 'A1-1', id from die_band where section_id = 's-A1' limit 1", [CO]);
    const before = dump(db);
    const r = await undoPlan(target, CO, JSON.parse(readFileSync(path, "utf8")) as UndoFile, path, true, deps);
    expect(r.problems).toEqual(["A1: a die has been put on a loaded range"]);
    expect(dump(db)).toEqual(before);
  });
});

describe("the command", () => {
  const put = (name: string, text: string) => { const p = join(work, name); writeFileSync(p, text); return p; };
  const args = (dbPath: string, out: string) => [
    "--tenant", CO, "--sqlite", dbPath, "--out", out, "--pause", "0",
    "--catalogue", put("cat.json", JSON.stringify(catalogue)),
    "--imported", put("dies.json", JSON.stringify({ newRows: [...imported].map(([sectionCode, r]) => ({ sectionCode, weightMinG: r.min, weightMaxG: r.max })) })),
    "--reasons", put("copies.json", JSON.stringify({ rows: [...imported].map(([dieSectionCode, r]) => ({ dieSectionCode, reviewReason: r.reason })) })),
    "--decisions", put("decisions.csv", "section,brochure,own_range,why\nA1-2,skip,guess,x\nEDITED,,stated,x\nBYHAND,,stated,x\nSTATED,,stated,x\n"),
  ];

  test("a dry run before the migration reads, reports and changes nothing; a write refuses", async () => {
    const path = join(work, "old.sqlite");
    const old = freshDb(path, "0064");
    seed(old);
    const rows = old.query("select * from die").all();
    const out = join(work, "out-old");
    await main(args(path, out));
    expect(readFileSync(join(out, "dry-run-report.txt"), "utf8")).toContain("the weight tiers migration is not on this database yet");
    await expect(main([...args(path, out), "--apply"])).rejects.toThrow("deploy first");
    expect(old.query("select * from die").all()).toEqual(rows);
    old.close();
  });

  test("plant data is never written inside the repo", async () => {
    const path = join(work, "in-repo.sqlite");
    freshDb(path).close();
    await expect(main(args(path, join(import.meta.dir, "out")))).rejects.toThrow("the repo is public");
  });

  test("a misspelled, repeated or missing option is refused", () => {
    const ok = ["--tenant", CO, "--d1", "x", "--undo", "f"];
    expect(() => parseArgs(ok)).not.toThrow();
    expect(() => parseArgs([...ok, "--aply"])).toThrow("unknown option");
    expect(() => parseArgs([...ok, "--tenant", CO])).toThrow("twice");
    expect(() => parseArgs([...ok, "--pause", "0"])).toThrow("1 second");
    expect(() => parseArgs([...ok, "--sqlite", "y"])).toThrow("one of");
    expect(() => parseArgs(["--tenant", CO, "--d1", "x"])).toThrow("--catalogue is required");
  });

  test("a decisions file with a wrong word, a repeat or no reason is refused", () => {
    const head = "section,brochure,own_range,why\n";
    expect(() => parseDecisions("section,why\nA,b")).toThrow("header");
    expect(() => parseDecisions(`${head}A,maybe,,x`)).toThrow("not allowed");
    expect(() => parseDecisions(`${head}A,hold,,x\nA,load,,x`)).toThrow("twice");
    expect(() => parseDecisions(`${head}A,hold,,`)).toThrow("a reason");
  });
});
