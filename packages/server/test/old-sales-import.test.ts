/** The old sales sheet and its runner. Every name, number and id here is made up. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bundle, customer, legacySale } from "@orrn/db/schema";
import { and, eq } from "drizzle-orm";
import * as XLSX from "xlsx";

import { runOldSalesImport, type OldSalesApi } from "../scripts/old-sales-import";
import { readSoldSheet, sheetDay, spellingKey, type Cell } from "../scripts/old-sales-sheet";
import { createTestEnv, type TestEnv } from "./harness";

const HEAD = ["Sr#", "Bundle No", "Cat No.", "Packing Date", "Location", "uid", "Sold Date", null, "Inv No", "Moved to Sold"];
const id = (n: number) => `c${String(n).padStart(24, "0")}`;
/** 10 November 2026 as Excel stores it. */
const DAY = 46_336;
const line = (n: number, buyer: Cell, invoice: Cell, over: { uid?: Cell; no?: Cell; sold?: Cell } = {}): Cell[] => [
  n, over.no === undefined ? `19C${700 + n}` : over.no, "D1", DAY - 60, 2, over.uid === undefined ? id(n) : over.uid, over.sold === undefined ? DAY + 0.4 : over.sold, buyer, invoice, null,
];

describe("reading the sheet", () => {
  test("a row: the day from Excel's day number, the buyer from the column without a heading", () => {
    const { rows, report } = readSoldSheet([HEAD, line(1, "  Example   Windows ", 370), line(2, "Example Windows", "371.0"), line(3, null, 0)]);
    expect(rows).toEqual([
      { line: 2, legacyId: id(1), serial: "19C701", soldOn: "2026-11-10", customer: "Example Windows", matchAs: "Example Windows", invoice: "370" },
      { line: 3, legacyId: id(2), serial: "19C702", soldOn: "2026-11-10", customer: "Example Windows", matchAs: "Example Windows", invoice: "371" },
      { line: 4, legacyId: id(3), serial: "19C703", soldOn: "2026-11-10", customer: null, matchAs: null, invoice: null },
    ]);
    expect(report.missing).toEqual({ soldOn: 0, customer: 1, invoice: 1 });
  });

  test("days: numbers, ISO and day/month/year; anything else is not guessed", () => {
    expect([DAY, "2026-11-10", "10/11/2026", "5-3-2026", null, " "].map(sheetDay)).toEqual(["2026-11-10", "2026-11-10", "2026-11-10", "2026-03-05", null, null]);
    expect(["31/02/2026", "11/23/2026", "Nov", 12, 1e9].map(sheetDay)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  test("the customer column may be headed or moved, but never guessed", () => {
    const named = HEAD.map((h) => h ?? "Customer Name");
    expect(readSoldSheet([["Sold book"], named, line(1, "Example Windows", 1)]).rows[0]).toMatchObject({ line: 3, customer: "Example Windows" });
    expect(() => readSoldSheet([HEAD.map((h) => h ?? "Remarks"), line(1, "x", 1)])).toThrow("No customer column");
    expect(() => readSoldSheet([HEAD.filter((h) => h !== "uid")])).toThrow('no "uid" column');
    expect(() => readSoldSheet([["a", "b"]])).toThrow("No heading row");
  });

  test("rows that cannot be taken are listed, not dropped in silence", () => {
    const { rows, report } = readSoldSheet(
      [
        HEAD,
        line(1, "Example Windows", 1),
        line(1, "example windows ", 1, { no: "19c701" }), // another spelling: not the same facts
        line(2, "Example Windows", 2),
        line(2, "Example Windows", 2), // the same row twice
        line(3, "Back to furnace", 0),
        line(4, "Example Windows", 4, { uid: null }),
        line(5, "Example Windows", 5, { no: null }),
        line(6, "Example Windows", 6, { sold: "soon" }),
        Array<Cell>(10).fill(null),
      ],
      { notSales: ["BACK TO FURNACE"], same: {} },
    );
    expect(rows.map((r) => [r.serial, r.soldOn])).toEqual([["19C702", "2026-11-10"], ["19C706", null]]);
    expect(report).toMatchObject({ rowsRead: 8, ready: 2, repeated: 1 });
    expect(report.problems.map((p) => [p.line, p.problem])).toEqual([
      [2, "on_two_rows"],
      [3, "on_two_rows"],
      [6, "not_a_sale"],
      [7, "no_old_id"],
      [8, "no_number"],
      [9, "bad_date"],
    ]);
  });

  test("spellings: only case, spaces, punctuation and & are merged; look-alikes wait for a person", () => {
    const names = ["Alpha & Sons", "ALPHA AND SONS", "Alpha and  Sons.", "Beta Metals", "Beta Metal", "Gamma", "Delta Trading", "Delta Trading Co"];
    const grid = [HEAD, ...names.map((n, i) => line(i + 1, n, i + 1)), line(20, "Alpha & Sons", 20)];
    const first = readSoldSheet(grid);
    expect(first.report.spellings.merged).toEqual([
      { as: "Alpha & Sons", texts: [{ text: "Alpha & Sons", rows: 2 }, { text: "ALPHA AND SONS", rows: 1 }, { text: "Alpha and Sons.", rows: 1 }].sort((a, b) => b.rows - a.rows || a.text.localeCompare(b.text)) },
    ]);
    expect(first.report.spellings.lookAlike.map((p) => [p.a, p.b])).toEqual([["Beta Metal", "Beta Metals"], ["Delta Trading", "Delta Trading Co"]]);
    // What the sheet says is kept; only the name used for matching is shared.
    expect(first.rows[1]).toMatchObject({ customer: "ALPHA AND SONS", matchAs: "Alpha & Sons" });
    expect(first.rows[4]).toMatchObject({ customer: "Beta Metal", matchAs: "Beta Metal" });

    const told = readSoldSheet(grid, { notSales: [], same: { "beta metal": "Beta Metals" } });
    expect(told.rows[4]).toMatchObject({ customer: "Beta Metal", matchAs: "Beta Metals" });
    expect(told.report.spellings.lookAlike.map((p) => p.a)).toEqual(["Delta Trading"]);
    expect(spellingKey("A & B")).toBe(spellingKey("a AND b"));
  });
});

describe("the runner", () => {
  let env: TestEnv;
  let setClock: (at: Date | null) => void;
  let dir: string;
  beforeAll(async () => {
    env = await createTestEnv();
    setClock = (await import("../src/lib/clock")).setClockForTests;
  }, 30_000);
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "old-sales-"));
    setClock(new Date("2026-12-16T06:00:00.000Z"));
  });
  afterEach(async () => {
    setClock(null);
    await rm(dir, { recursive: true, force: true });
  });
  afterAll(() => env.dispose());

  const SLUG = "made-up-plant";
  async function plant() {
    const { companyId } = await env.seedCompany({});
    const owner = env.caller({ role: "owner", companyId });
    await owner.stock.locations.seedDefaults();
    await env.seedDie(companyId, { series: "R", sectionCode: "D1" });
    const row = (n: number, locationCode: string | null) => ({
      legacyId: id(n), serial: `19C${700 + n}`, dieSeries: "R", dieSectionCode: "D1", quantity: 20, weightG: 50_000, lengthMm: 3_658,
      poNumber: null, createdAt: Date.parse("2026-09-01T04:00:00.000Z"), updatedAt: Date.parse("2026-12-01T05:00:00.000Z"), locationCode,
    });
    await owner.legacy.importHistory({ clientRequestId: "runner-sold-000001", rows: [row(1, null), row(2, null)] });
    const { ids } = await owner.legacy.importLive({ clientRequestId: "runner-live-000001", rows: [row(3, "Y2"), row(4, "Y2"), row(5, "Y2")] });
    await owner.bundle.transitionStatus({ id: ids[1]!, toStatus: "void", reason: "Sold in FCMS before the switch to orrn" });
    await owner.bundle.transitionStatus({ id: ids[2]!, toStatus: "void", reason: "Sold in FCMS before the switch to orrn" });
    const writes: string[] = [];
    const api: OldSalesApi = {
      me: async () => ({ company: { id: companyId, slug: SLUG } }),
      importSales: (input) => {
        if (!input.dryRun) writes.push("importSales");
        return owner.legacy.importSales(input) as never;
      },
      catchUp: (input) => owner.legacy.soldBeforeCatchUp(input) as never,
      markSoldBefore: (input) => {
        writes.push("markSoldBefore");
        return owner.legacy.markSoldBefore(input) as never;
      },
    };
    const lines: string[] = [];
    let clock = 0;
    const run = (...argv: string[]) =>
      runOldSalesImport(["--url", "https://api.example.test/trpc", "--company", companyId, "--company-slug", SLUG, "--report", join(dir, "report"), ...argv], {
        env: { ORRN_SESSION_COOKIE: "made-up" },
        api: () => api,
        log: (l) => lines.push(l),
        sleep: async (ms) => void (clock += ms),
        now: () => clock,
        random: () => 0,
      });
    const sales = () => env.db.select().from(legacySale).where(eq(legacySale.companyId, companyId));
    return { companyId, run, writes, lines, sales };
  }
  function workbook(rows: Cell[][]) {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["other sheet"]]), "Master");
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([HEAD, ...rows]), "SOLD 2 ");
    const path = join(dir, "book.xlsx");
    XLSX.writeFile(book, path);
    return path;
  }

  test("the sheet: a dry run counts and writes nothing; --write needs that count; a second run finds it all there", async () => {
    const p = await plant();
    await env.db.insert(customer).values({ id: crypto.randomUUID(), companyId: p.companyId, serverSeq: 1, name: "Example Windows" });
    const xlsx = workbook([line(1, "EXAMPLE WINDOWS", 370), line(2, "Someone Else", 371), line(3, "Example Windows", 372), line(4, "Example Windows", 373), line(9, "Example Windows", 374)]);

    await p.run("--xlsx", xlsx);
    expect(p.writes).toEqual([]);
    expect(await p.sales()).toEqual([]);
    const said = p.lines.join("\n");
    expect(said).toContain("2 to add");
    expect(said).toContain("1 old ids not in orrn");
    expect(said).toContain("1 still in stock, 1 voided by the catch-up");
    expect(said).toContain("--write --expect 2");
    // Names are in the report files only, never on the screen.
    expect(said).not.toContain("Example Windows");
    expect(await readFile(join(dir, "report", "rows.csv"), "utf8")).toContain("Someone Else");

    await expect(p.run("--xlsx", xlsx, "--write")).rejects.toThrow("--write and --expect go together");
    await expect(p.run("--xlsx", xlsx, "--write", "--expect", "3")).rejects.toThrow("2 rows to write now, not the 3");
    expect(p.writes).toEqual([]);

    await p.run("--xlsx", xlsx, "--write", "--expect", "2");
    const rows = await p.sales();
    expect(rows.map((r) => [r.customerText, r.invoiceText, r.soldOn, r.customerId !== null]).sort()).toEqual([
      ["EXAMPLE WINDOWS", "370", "2026-11-10", true],
      ["Someone Else", "371", "2026-11-10", false],
    ]);
    p.lines.length = 0;
    await p.run("--xlsx", xlsx);
    expect(p.lines.join("\n")).toContain("0 to add");
    expect(p.lines.join("\n")).toContain("2 already there");
  }, 30_000);

  test("the catch-up: counts first, then moves exactly that many, and a rerun finds nothing left", async () => {
    const p = await plant();
    await p.run("--catch-up");
    expect(p.lines.join("\n")).toContain("Voided by the catch-up: 2 bundles, 100.000 kg. Ready to move: 2");
    expect(p.writes).toEqual([]);
    await expect(p.run("--catch-up", "--write", "--expect", "1")).rejects.toThrow("2 bundles are ready now, not the 1");
    await p.run("--catch-up", "--write", "--expect", "2");
    expect(p.writes).toEqual(["markSoldBefore"]);
    const sold = await env.db.select().from(bundle).where(and(eq(bundle.companyId, p.companyId), eq(bundle.historical, true)));
    expect(sold.map((b) => b.serial).sort()).toEqual(["19C701", "19C702", "19C704", "19C705"]);
    await p.run("--catch-up", "--write", "--expect", "0");
    expect(p.writes).toHaveLength(1);
  }, 30_000);

  test("another plant, a folder inside any git repository and odd words are refused before anything is sent", async () => {
    const p = await plant();
    await expect(p.run("--catch-up", "--wrtie")).rejects.toThrow("Unknown argument");
    await expect(p.run()).rejects.toThrow("Usage");
    const args = ["--url", "https://x.test", "--company", "other", "--company-slug", "other", "--catch-up", "--report"];
    const quiet = { log: () => {}, sleep: async () => {}, env: { ORRN_SESSION_COOKIE: "x" }, api: () => ({ me: async () => ({ company: { id: "a", slug: "b" } }) }) as never };
    await expect(runOldSalesImport([...args, join(import.meta.dir, "report")], quiet)).rejects.toThrow("inside a git repository");
    // Another checkout, a linked worktree (its .git is a file), and a link that leads into one.
    await mkdir(join(dir, "clone", ".git"), { recursive: true });
    await mkdir(join(dir, "worktree"));
    await writeFile(join(dir, "worktree", ".git"), "gitdir: elsewhere");
    await symlink(join(dir, "clone"), join(dir, "link"));
    for (const inside of ["clone", "clone/a/b", "worktree/a", "link/a"]) {
      await expect(runOldSalesImport([...args, join(dir, inside)], quiet)).rejects.toThrow("inside a git repository");
    }
    expect(await readdir(join(dir, "clone"))).toEqual([".git"]);
    await expect(runOldSalesImport([...args, dir], quiet)).rejects.toThrow("not other");
    expect(p.writes).toEqual([]);
  }, 30_000);
});
