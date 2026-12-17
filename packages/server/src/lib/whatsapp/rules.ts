/**
 * What the WhatsApp channel adds to the owner MCP's rules (design 2026-12-17; review by Fable, same day).
 * Nothing here gives a right: the person's role decides that, in the procedures themselves.
 */
import type { CompanyRole } from "@orrn/db/schema/tenant";

import type { DraftCard } from "../buddy/draftView";
import { canAny } from "../permissions";

/**
 * Reads whose results a staff group may see: stock, bundles, dies, presses, ageing, foundry stock. No party contacts, GST
 * numbers, rates, people or audit. Any other read, and every read by somebody who can see money, is answered by DM.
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
// Control, zero-width and direction characters, and WhatsApp's own marks (* _ ~ `): a value must not look like our text.
// eslint-disable-next-line no-control-regex
const NOISE = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff*_~`]+/g;
const oneLine = (s: string): string => s.replace(NOISE, " ").replace(/\s+/g, " ").trim();

/**
 * The summary a person answers YES to in WhatsApp. Null (so no confirm id) when it could mislead: an id with no name in
 * this plant, direction marks, or a value too long to read in a chat. An id shows its name and the id's last 6.
 */
export function summaryForChat(card: DraftCard): { label: string; value: string }[] | null {
  if (card.unnamed.length > 0 || card.marked.length > 0) return null;
  const rows = [
    ...card.fields.map((f) => ({ label: oneLine(f.label), value: f.ref ? `${oneLine(f.value)} (id ${f.ref.id.slice(-6)})` : oneLine(f.value) })),
    ...(card.items ?? []).map((i) => ({ label: oneLine(i.label), value: oneLine(i.value) })),
  ];
  if (rows.length > 20 || rows.some((r) => r.value.length > CHAT_VALUE_CHARS || r.label.length > CHAT_VALUE_CHARS)) return null;
  return rows;
}
