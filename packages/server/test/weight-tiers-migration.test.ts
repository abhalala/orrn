/**
 * The weight tiers migration on a plant that was there before it: the ranges orrn itself made up (a die
 * a bundle import created, and the 1 to 500000 stand-in) become "not stated", so they never read as
 * tier 1. A range a person wrote or edited stays stated. All figures are made up.
 */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "../../db/src/migrations");
const files = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
// Found by name: the number may change before it merges.
const mine = files.findIndex((f) => f.endsWith("_weight_classes.sql"));
const run = (db: Database, file: string) => {
  for (const s of readFileSync(join(DIR, file), "utf8").split("--> statement-breakpoint")) if (s.trim()) db.run(s);
};

const NOTE = "Auto-created from a bulk bundle import. Review the weight range and add dimensions before producing new receipts against this die.";

test("only the ranges orrn made up are marked as not stated", () => {
  expect(mine).toBeGreaterThan(0);
  const db = new Database(":memory:");
  for (const f of files.slice(0, mine)) run(db, f);
  for (const co of ["one", "two"]) db.run("insert into company (id, name, slug) values (?, ?, ?)", [co, co, co]);
  const add = (id: string, over: { co?: string; series?: string; name?: string; notes?: string | null; min?: number; max?: number; createdAt?: number; updatedAt?: number } = {}) =>
    db.run(
      "insert into die (id, company_id, series, section_code, name, notes, weight_min_g, weight_max_g, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, over.co ?? "one", over.series ?? "DEMO", id, over.name ?? `LEGACY · DEMO / ${id}`, over.notes === undefined ? NOTE : over.notes, over.min ?? 5_000, over.max ?? 9_000, over.createdAt ?? 1_000, over.updatedAt ?? 1_000],
    );
  add("made");
  add("made-elsewhere", { co: "two" });
  add("made-no-series", { series: "", name: "LEGACY · made-no-series" });
  add("stand-in", { name: "Corner", notes: null, min: 1, max: 500_000, updatedAt: 9_000 });

  add("edited", { updatedAt: 2_000 });
  add("renamed", { name: "Corner" });
  add("other-die-name", { name: "LEGACY · DEMO / another" });
  add("note-rewritten", { notes: "Checked against the drawing" });
  add("no-note", { notes: null });
  add("by-hand", { name: "Corner", notes: null });
  add("wide-by-hand", { name: "Corner", notes: null, min: 1, max: 400_000 });
  add("heavy-by-hand", { name: "Corner", notes: null, min: 2, max: 500_000 });

  run(db, files[mine]!);
  const rows = db.query("select id, range_declared as d, weight_min_g as min, updated_at as at from die order by rowid").all() as { id: string; d: number; min: number; at: number }[];
  expect(rows.filter((r) => r.d === 0).map((r) => r.id)).toEqual(["made", "made-elsewhere", "made-no-series", "stand-in"]);
  // The figures themselves stay (an undo or a person can still read them), and no die looks edited.
  expect(rows.find((r) => r.id === "made")).toMatchObject({ min: 5_000, at: 1_000 });
  db.close();
});
