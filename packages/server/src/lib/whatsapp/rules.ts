/**
 * What the WhatsApp channel adds to the owner MCP's rules (design 2026-12-17; review by Fable, same day).
 * Nothing here gives a right: the person's role decides that, in the procedures themselves.
 */
import type { CompanyRole } from "@orrn/db/schema/tenant";

import { hasBidi, isIdKey, nameKey, refEntity } from "../buddy/draftRefs";
import { fieldLabel, REQUEST_KEYS, valueText, type DraftNames } from "../buddy/draftView";
import { canAny } from "../permissions";

/**
 * Reads whose results a staff group may see: stock, bundles, dies, presses, ageing, foundry stock. No party contacts, GST
 * numbers, rates, people or audit (a customer's name on a bundle is on its label, so it is not private here). Any other read, and every read by somebody who can see money, is answered by DM.
 */
const OPEN_IN_GROUP: ReadonlySet<string> = new Set([
  "bundle.getBundle",
  "bundle.getBySerial",
  "bundle.getGroup",
  "bundle.listBundles",
  "bundle.listGroups",
  "bundle.stockSummary",
  "stock.balance",
  "stock.byDieLength",
  "stock.byLocation",
  "stock.byYard",
  "stock.locations.list",
  "stock.rejections",
  "count.get",
  "count.list",
  "die.boardCounts",
  "die.get",
  "die.list",
  "dieInstance.get",
  "dieInstance.list",
  "dieInstance.runs",
  "dieInstance.issues.list",
  "press.lines.list",
  "press.queue.list",
  "press.runs.get",
  "press.runs.list",
  "press.downtime.list",
  "ageing.batches.get",
  "ageing.batches.list",
  "foundry.casts.get",
  "foundry.casts.list",
  "foundry.billets.stock",
  "foundry.stock.billets",
]);

const MONEY = ["order.price", "price.view", "cost.view", "invoice.read", "store.value", "po.view"] as const;

export function openInGroup(path: string, role: CompanyRole): boolean {
  return OPEN_IN_GROUP.has(path) && !canAny({ company: { role }, isPlatformAdmin: false, platformRole: null }, MONEY);
}

export const CHAT_VALUE_CHARS = 300;
// Control, zero-width and direction characters.
// eslint-disable-next-line no-control-regex
const NOISE = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g;
/** WhatsApp's own marks become look-alikes: the value stays readable and cannot pass for our text. */
const MARKS: Record<string, string> = { "*": "\u2217", _: "\uff3f", "~": "\u223c", "`": "\u02cb" };
const oneLine = (s: string): string => s.replace(NOISE, " ").replace(/[*_~`]/g, (c) => MARKS[c]!).replace(/\s+/g, " ").trim();

type Row = { label: string; value: string };
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** A list of rows, or one object: what `draftCard` shows as JSON. */
const nested = (v: unknown): boolean => isObject(v) || (Array.isArray(v) && v.some((x) => x !== null && typeof x === "object"));

/** Grams, paise and millimetres as people read them; the exact value, never rounded. */
function inUnits(key: string, v: unknown): Row | null {
  if (typeof v !== "number" || !Number.isInteger(v)) return null;
  const m = /^(.*?)(G|Paise|Mm)$/.exec(key);
  if (!m) return null;
  const label = m[1] && m[1] !== "kg" ? fieldLabel(m[1]) : m[2] === "Paise" ? "Amount" : m[2] === "G" ? "Weight" : "Length";
  return { label, value: m[2] === "G" ? `${v / 1000} kg` : m[2] === "Paise" ? `\u20b9${(v / 100).toFixed(2)}` : `${v} mm` };
}

/** One field as label and text; null when it names a row that cannot be named here. */
function fieldRow(path: string, key: string, v: unknown, names: DraftNames): Row | null {
  if (v === null || v === undefined) return { label: fieldLabel(key), value: "(empty)" };
  const entity = refEntity(path, key);
  if (isIdKey(key) && entity === undefined) return null;
  if (entity) {
    const ids = Array.isArray(v) ? v : [v];
    const shown = ids.map((id) => (typeof id === "string" ? names.get(nameKey(entity, id)) : undefined));
    if (shown.some((n) => !n)) return null;
    return { label: fieldLabel(key.replace(/Ids?$/, "") || key), value: shown.map((n, i) => `${n} (id ${String(ids[i]).slice(-6)})`).join(", ") };
  }
  return inUnits(key, v) ?? { label: fieldLabel(key), value: valueText(v) };
}

/** Every object inside the input, so ids in order lines are looked up like the ones on top. */
function objectsIn(v: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(v)) for (const x of v) objectsIn(x, out);
  else if (isObject(v)) {
    out.push(v);
    for (const x of Object.values(v)) objectsIn(x, out);
  }
  return out;
}
export const draftsForNames = (path: string, input: unknown) => objectsIn(input).map((inputJson) => ({ path, inputJson }));

/**
 * The summary a person answers YES to in WhatsApp. Null (so no confirm id) when it could mislead: an id with no name in
 * this plant at any depth, direction marks, or a value too long to read in a chat. A list shows one row per entry.
 */
export function summaryForChat(path: string, input: unknown, names: DraftNames): Row[] | null {
  if (hasBidi(JSON.stringify(input) ?? "")) return null;
  if (input === undefined || input === null) return [];
  if (!isObject(input)) return nested(input) ? null : [{ label: "Input", value: oneLine(valueText(input)) }];
  const rows: Row[] = [];
  for (const [key, v] of Object.entries(input)) {
    if ((REQUEST_KEYS as readonly string[]).includes(key)) continue;
    if (!nested(v)) {
      const row = fieldRow(path, key, v, names);
      if (!row) return null;
      rows.push(row);
      continue;
    }
    const list = Array.isArray(v) ? v : [v];
    for (const [i, entry] of list.entries()) {
      // Two levels are readable in a chat; anything deeper is made on its screen.
      if (!isObject(entry) || Object.values(entry).some(nested)) return null;
      const parts = Object.entries(entry)
        .filter(([, x]) => x !== null && x !== undefined)
        .map(([k, x]) => fieldRow(path, k, x, names));
      if (parts.some((p) => !p)) return null;
      rows.push({ label: Array.isArray(v) ? `${fieldLabel(key)} ${i + 1}` : fieldLabel(key), value: parts.map((p) => `${p!.label} ${p!.value}`).join(", ") });
    }
  }
  const clean = rows.map((x) => ({ label: oneLine(x.label), value: oneLine(x.value) }));
  if (clean.length > 30 || clean.some((x) => x.value.length > CHAT_VALUE_CHARS || x.label.length > CHAT_VALUE_CHARS)) return null;
  return clean;
}
