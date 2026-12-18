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
 * numbers, rates, member lists or audit (a customer's name on a bundle and who packed or pressed it are known on the floor). Any other read, and every read by somebody who can see money, is answered by DM.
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
// Control, zero-width and direction characters. Not U+200C and U+200D: Hindi and Gujarati words need these joiners.
// eslint-disable-next-line no-control-regex
const NOISE = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g;
/** WhatsApp's own marks become look-alikes: the value stays readable and cannot pass for our text. */
const MARKS: Record<string, string> = { "*": "\u2217", _: "\uff3f", "~": "\u223c", "`": "\u02cb" };
const oneLine = (s: string): string => s.replace(NOISE, " ").replace(/[*_~`]/g, (c) => MARKS[c]!).replace(/\s+/g, " ").trim();

type Row = { label: string; value: string };
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** A list of rows, or one object: what `draftCard` shows as JSON. */
const nested = (v: unknown): boolean => isObject(v) || (Array.isArray(v) && v.some((x) => x !== null && typeof x === "object"));

const rupees = (v: number) => `\u20b9${(v / 100).toFixed(2)}`;
/** The unit a key ends in. A longer ending comes first: `wallTenthMm` is tenths, not millimetres. */
const UNITS: [RegExp, (v: number) => string, string][] = [
  [/HundredthMm$/, (v) => `${v / 100} mm`, "Length"],
  [/TenthMm$/, (v) => `${v / 10} mm`, "Length"],
  [/PaisePerKg$/i, (v) => `${rupees(v)} per kg`, "Rate"],
  [/PaisePerHour$/i, (v) => `${rupees(v)} per hour`, "Rate"],
  [/Paise$/i, rupees, "Amount"],
  [/Milli$/, (v) => `${v / 1000}`, "Quantity"],
  [/X10$/, (v) => `${v / 10}`, "Value"],
  [/Bp$/i, (v) => `${v / 100}%`, "Percent"],
  [/Mm$/, (v) => `${v} mm`, "Length"],
  [/G$/, (v) => `${v / 1000} kg`, "Weight"],
];

/** Grams, paise, tenths and the rest as people read them; the exact value, never rounded. */
function inUnits(key: string, v: unknown): Row | null {
  if (typeof v !== "number" || !Number.isInteger(v)) return null;
  const unit = UNITS.find(([end]) => end.test(key));
  if (!unit) return null;
  const stem = key.replace(unit[0], "");
  return { label: stem && stem !== "kg" ? fieldLabel(stem) : unit[2], value: unit[1](v) };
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
  // An id under a name we do not know is still an id: nobody can check it.
  if ((Array.isArray(v) ? v : [v]).some((x) => typeof x === "string" && BARE_ID.test(x))) return null;
  if (typeof v === "number" && v >= 1e11 && v < 1e13 && !UNITS.some(([end]) => end.test(key))) return { label: fieldLabel(key), value: INDIA.format(new Date(v)) };
  return inUnits(key, v) ?? { label: fieldLabel(key), value: valueText(v) };
}
/** The ids orrn makes (26 letters and digits), better-auth's (32) and UUIDs. */
const BARE_ID = /^(?=.*\d)(?:[0-9a-z]{24,36}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;
const INDIA = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });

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

export const NEEDS_SCREEN = "This change cannot be made from WhatsApp. It is made on its own screen in orrn.";

/**
 * Changes whose list or group of fields only adds. Elsewhere a list can replace the saved one (`orders.update` deletes
 * the lines left out), and a summary of what was sent would not show what goes away.
 */
const LISTS_IN_CHAT: ReadonlySet<string> = new Set(["orders.create", "plans.create", "die.create", "customer.addAliases", "bundle.createReceipt"]);

/**
 * Edits read line by line (2026-12-17): a field that is not sent keeps its value. Every other edit may clear it
 * (`customer.update` empties the email, `die.update` the geometry), so over WhatsApp it must send every field, and the
 * summary then shows them all. Add a path only after reading its `.set()`.
 */
const KEEPS_WHAT_IS_NOT_SENT: ReadonlySet<string> = new Set([
  "die.bands.update",
  "dieInstance.update",
  "dispatch.update",
  "foundry.alloys.update",
  "foundry.furnaces.update",
  "foundry.returnStreams.update",
  "orders.update",
  // Names a dispatch OR a packing list, never both, and writes only `hide`, which it must send.
  "packingList.setPrintParts",
  "press.lines.update",
  "purchase.lots.update",
  "purchase.scrapGrades.update",
  "purchase.scrapItems.update",
  "reasonCodes.rename",
  "stock.locations.update",
  "store.items.update",
  "transporter.update",
  "vendor.update",
]);
type Proc = { path: string; wrapped: boolean; inputSchema: Record<string, unknown> };
const isRequestKey = (key: string) => (REQUEST_KEYS as readonly string[]).includes(key);
const propsOf = (p: Proc) => (p.wrapped ? {} : ((p.inputSchema.properties ?? {}) as Record<string, { default?: unknown }>));
const mustSendAll = (path: string) => /^(update|save|set|rename)/.test(path.split(".").at(-1)!) && !KEEPS_WHAT_IS_NOT_SENT.has(path);

/** The fields an edit left out that it could clear. */
export function notSent(p: Proc, input: unknown): string[] {
  if (!mustSendAll(p.path)) return [];
  const sent = isObject(input) ? input : {};
  // A `save` that takes an id and got none makes a new row: there is nothing to clear.
  if (propsOf(p).id && sent.id === undefined) return [];
  return Object.keys(propsOf(p)).filter((k) => !isRequestKey(k) && sent[k] === undefined);
}

/** What orrn fills in by itself, so the person sees that too. */
export function defaultRows(p: Proc, input: unknown): Row[] {
  const sent = isObject(input) ? input : {};
  return Object.entries(propsOf(p)).flatMap(([k, s]) =>
    sent[k] === undefined && (typeof s.default === "string" || typeof s.default === "number" || s.default === true) ? [inUnits(k, s.default) ?? { label: fieldLabel(k), value: valueText(s.default) }] : [],
  );
}

/** False when the change always needs something a chat cannot show: a row with no name here, or a list that replaces. */
export function canConfirmInChat(p: Proc): boolean {
  const props = (p.inputSchema.properties ?? {}) as Record<string, unknown>;
  const needed = mustSendAll(p.path) ? Object.keys(props) : ((p.inputSchema.required as string[] | undefined) ?? []);
  return needed.every((key) => {
    if (isIdKey(key) && refEntity(p.path, key) === undefined) return false;
    return LISTS_IN_CHAT.has(p.path) || !JSON.stringify(props[key] ?? {}).includes('"properties"');
  });
}

/**
 * The packing list parts left off. An empty list ("print everything") and null ("nobody chose") would both read as
 * nothing, yet null on a dispatch or a list means the client's default, which may leave parts off.
 */
const PL_PARTS_PATHS: ReadonlySet<string> = new Set(["packingList.setPrintParts", "customer.setPackingListParts"]);
function plPartsWords(path: string, v: unknown): string {
  if (v === null || v === undefined) return path === "customer.setPackingListParts" ? "No default: print every part" : "The client's default";
  if (Array.isArray(v) && v.length === 0) return "Nothing: print every part";
  return Array.isArray(v) ? v.map((x) => fieldLabel(String(x))).join(", ") : valueText(v);
}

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
    if (isRequestKey(key)) continue;
    if (key === "hide" && PL_PARTS_PATHS.has(path)) {
      rows.push({ label: "Leave off", value: plPartsWords(path, v) });
      continue;
    }
    if (!nested(v)) {
      const row = fieldRow(path, key, v, names);
      if (!row) return null;
      rows.push(row);
      continue;
    }
    if (!LISTS_IN_CHAT.has(path)) return null;
    const list = Array.isArray(v) ? v : [v];
    for (const [i, entry] of list.entries()) {
      // Two levels are readable in a chat; anything deeper is made on its screen.
      if (!isObject(entry) || Object.values(entry).some(nested)) return null;
      const parts = Object.entries(entry)
        .filter(([, x]) => x !== undefined)
        .map(([k, x]) => fieldRow(path, k, x, names));
      if (parts.some((p) => !p)) return null;
      rows.push({ label: Array.isArray(v) ? `${fieldLabel(key)} ${i + 1}` : fieldLabel(key), value: parts.map((p) => `${p!.label} ${p!.value}`).join(", ") });
    }
  }
  const clean = rows.map((x) => ({ label: oneLine(x.label), value: oneLine(x.value) }));
  if (clean.length > 30 || clean.some((x) => x.value.length > CHAT_VALUE_CHARS || x.label.length > CHAT_VALUE_CHARS)) return null;
  return clean;
}
