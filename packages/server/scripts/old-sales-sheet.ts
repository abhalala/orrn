/**
 * Reads the plant's old "SOLD 2" sheet: one row per bundle sold before orrn, with the old bundle id,
 * the bundle number, the day, the buyer and the invoice. Pure: cells in, rows and a report out.
 *
 * Columns are found by their heading, so a moved column is still read and a missing one is refused.
 * The buyer's column has no heading in the plant's copy: it is the one between "Sold Date" and "Inv No".
 *
 * What the sheet says is kept as it is written. Two spellings are treated as one buyer only to find the
 * live customer, and only when they differ by case, spaces, punctuation or "&" for "AND"; spellings that
 * merely look alike are listed for a person, who can settle them in the names file.
 */
import { normalizeSerial } from "@orrn/domain";

export type Cell = string | number | boolean | Date | null | undefined;

export type SaleRow = {
  /** Row number in the sheet, as Excel shows it. */
  line: number;
  legacyId: string;
  serial: string;
  soldOn: string | null;
  customer: string | null;
  matchAs: string | null;
  invoice: string | null;
};

/** A person's answers about the names in the sheet. Kept outside the repository. */
export type NamesFile = {
  /** Texts in the buyer column that are not a sale (for example metal sent back to the furnace). */
  notSales: string[];
  /** Spelling in the sheet -> the name it stands for. */
  same: Record<string, string>;
};

export const PROBLEMS = ["no_old_id", "no_number", "not_a_sale", "on_two_rows", "bad_date"] as const;
export type Problem = (typeof PROBLEMS)[number];

export type SheetReport = {
  /** Sheet rows with anything in the id, number, buyer or invoice column. */
  rowsRead: number;
  ready: number;
  /** Rows that say exactly what an earlier row said. */
  repeated: number;
  /** `bad_date` rows are still ready, without a date; the others are left out. */
  problems: { line: number; serial: string | null; problem: Problem; detail: string }[];
  missing: { soldOn: number; customer: number; invoice: number };
  spellings: {
    all: { text: string; rows: number }[];
    /** Treated as one buyer when looking for the live customer. */
    merged: { as: string; texts: { text: string; rows: number }[] }[];
    /** Close, not merged: a person decides. */
    lookAlike: { a: string; b: string; rows: [number, number] }[];
  };
};

const text = (cell: Cell): string | null => {
  if (cell === null || cell === undefined || cell instanceof Date) return null;
  return String(cell).replace(/\s+/g, " ").trim() || null;
};
const heading = (cell: Cell) => (text(cell) ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Same buyer, written another way: case, spaces, punctuation, and "&" for "AND". */
export const spellingKey = (name: string) =>
  name.normalize("NFKC").toLowerCase().replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, "");

const validYmd = (y: number, m: number, d: number) => {
  const at = new Date(Date.UTC(y, m - 1, d));
  return y >= 2000 && y < 2100 && at.getUTCMonth() === m - 1 && at.getUTCDate() === d ? at.toISOString().slice(0, 10) : null;
};

/** An Excel day number, YYYY-MM-DD, or day/month/year as it is written in India. Undefined: not a date. */
export function sheetDay(cell: Cell): string | null | undefined {
  if (typeof cell === "number") {
    if (!Number.isFinite(cell) || cell < 36_526 || cell >= 73_051) return undefined;
    return new Date((Math.floor(cell) - 25_569) * 86_400_000).toISOString().slice(0, 10);
  }
  const s = text(cell);
  if (s === null) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(s);
  if (iso) return validYmd(Number(iso[1]), Number(iso[2]), Number(iso[3])) ?? undefined;
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s);
  if (dmy) return validYmd(Number(dmy[3]), Number(dmy[2]), Number(dmy[1])) ?? undefined;
  return undefined;
}

/** "370.0" is how a number cell was once saved as text. Nothing, zero and a dash are no invoice. */
function invoiceText(cell: Cell): string | null {
  const s = text(cell)?.replace(/^(\d+)\.0+$/, "$1") ?? null;
  return s === null || /^[0-]+$/.test(s) ? null : s;
}

function columnsOf(header: readonly Cell[]) {
  const names = header.map(heading);
  const only = (what: string, ...wanted: string[]) => {
    const at = names.flatMap((n, i) => (wanted.includes(n) ? [i] : []));
    if (at.length !== 1) throw new Error(`The sheet has ${at.length === 0 ? "no" : "more than one"} "${what}" column`);
    return at[0]!;
  };
  const legacyId = only("uid", "uid");
  const serial = only("Bundle No", "bundleno");
  const soldOn = only("Sold Date", "solddate");
  const invoice = only("Inv No", "invno", "invoiceno");
  const named = names.flatMap((n, i) => (["customer", "customername", "partyname"].includes(n) ? [i] : []));
  if (named.length > 1) throw new Error("The sheet has more than one customer column");
  const customer = named[0] ?? (invoice === soldOn + 2 && names[soldOn + 1] === "" ? soldOn + 1 : undefined);
  if (customer === undefined) throw new Error('No customer column: it must be headed "Customer Name", or be the one column without a heading between "Sold Date" and "Inv No"');
  return { legacyId, serial, soldOn, customer, invoice };
}

/** Letters to change, add or remove to get from one to the other; stops counting past `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length]!;
}

const looksAlike = (a: string, b: string) => {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length >= 5 && long.startsWith(short)) return true;
  const max = short.length >= 10 ? 2 : short.length >= 5 ? 1 : 0;
  return max > 0 && editDistance(a, b, max) <= max;
};

export function readSoldSheet(grid: readonly (readonly Cell[])[], names: NamesFile = { notSales: [], same: {} }): { rows: SaleRow[]; report: SheetReport } {
  const headerAt = grid.slice(0, 10).findIndex((r) => r.some((c) => heading(c) === "bundleno"));
  if (headerAt < 0) throw new Error('No heading row: "Bundle No" is not in the first 10 rows');
  const col = columnsOf(grid[headerAt]!);
  const notSales = new Set(names.notSales.map(spellingKey));
  const same = new Map(Object.entries(names.same).map(([from, to]) => [spellingKey(from), to]));

  const problems: SheetReport["problems"] = [];
  const byId = new Map<string, SaleRow[]>();
  const spelt = new Map<string, number>();
  let rowsRead = 0;
  let repeated = 0;
  for (let i = headerAt + 1; i < grid.length; i += 1) {
    const cells = grid[i] ?? [];
    const line = i + 1;
    const legacyId = text(cells[col.legacyId])?.toLowerCase() ?? null;
    const number = text(cells[col.serial]);
    const customer = text(cells[col.customer]);
    const invoice = invoiceText(cells[col.invoice]);
    if (!legacyId && !number && !customer && !invoice) continue;
    rowsRead += 1;
    const serial = number ? normalizeSerial(number) : null;
    const leaveOut = (problem: Problem, detail: string) => problems.push({ line, serial, problem, detail });
    if (customer && notSales.has(spellingKey(customer))) {
      leaveOut("not_a_sale", customer);
      continue;
    }
    if (!legacyId) {
      leaveOut("no_old_id", "");
      continue;
    }
    if (!serial) {
      leaveOut("no_number", legacyId);
      continue;
    }
    const day = sheetDay(cells[col.soldOn]);
    if (day === undefined) problems.push({ line, serial, problem: "bad_date", detail: text(cells[col.soldOn]) ?? "" });
    const row: SaleRow = { line, legacyId, serial, soldOn: day ?? null, customer, matchAs: null, invoice };
    const facts = (r: SaleRow) => JSON.stringify([r.serial, r.soldOn, r.customer, r.invoice]);
    const earlier = byId.get(legacyId);
    if (earlier?.some((r) => facts(r) === facts(row))) {
      repeated += 1;
      continue;
    }
    byId.set(legacyId, [...(earlier ?? []), row]);
  }

  // One old bundle, two different sales: neither is taken, a person decides.
  const rows: SaleRow[] = [];
  for (const group of byId.values()) {
    if (group.length === 1) {
      rows.push(group[0]!);
      continue;
    }
    for (const r of group) problems.push({ line: r.line, serial: r.serial, problem: "on_two_rows", detail: `rows ${group.map((g) => g.line).join(", ")}` });
  }
  rows.sort((a, b) => a.line - b.line);
  problems.sort((a, b) => a.line - b.line);

  for (const r of rows) if (r.customer) spelt.set(r.customer, (spelt.get(r.customer) ?? 0) + 1);
  const all = [...spelt].map(([t, n]) => ({ text: t, rows: n })).sort((a, b) => b.rows - a.rows || a.text.localeCompare(b.text));
  // The name a group goes by: the person's answer, else its commonest spelling.
  const groups = new Map<string, { as: string; texts: typeof all }>();
  for (const s of all) {
    const told = same.get(spellingKey(s.text));
    const key = spellingKey(told ?? s.text);
    const group = groups.get(key) ?? { as: told ?? s.text, texts: [] };
    if (told) group.as = told;
    group.texts.push(s);
    groups.set(key, group);
  }
  for (const r of rows) if (r.customer) r.matchAs = groups.get(spellingKey(same.get(spellingKey(r.customer)) ?? r.customer))!.as;

  const lookAlike: SheetReport["spellings"]["lookAlike"] = [];
  const list = [...groups].filter(([key]) => key);
  const total = (g: { texts: typeof all }) => g.texts.reduce((n, s) => n + s.rows, 0);
  for (const [i, [a, ga]] of list.entries()) {
    for (const [b, gb] of list.slice(i + 1)) if (looksAlike(a, b)) lookAlike.push({ a: ga.as, b: gb.as, rows: [total(ga), total(gb)] });
  }
  return {
    rows,
    report: {
      rowsRead,
      ready: rows.length,
      repeated,
      problems,
      missing: {
        soldOn: rows.filter((r) => !r.soldOn).length,
        customer: rows.filter((r) => !r.customer).length,
        invoice: rows.filter((r) => !r.invoice).length,
      },
      spellings: { all, merged: [...groups.values()].filter((g) => g.texts.length > 1), lookAlike },
    },
  };
}
