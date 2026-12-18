import { customer } from "@orrn/db/schema/customers";
import { dispatch } from "@orrn/db/schema/dispatch";
import { packingList } from "@orrn/db/schema/packing";
import { PL_PARTS, plCopyCode, plHidden, plHideFor, readPlHide } from "@orrn/domain";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { OrrnDb } from "./atomic";

/** The parts left out, in the list's order; null takes the saved choice away. */
export const plHideInput = z
  .array(z.enum(PL_PARTS))
  .max(PL_PARTS.length)
  .transform((hide) => readPlHide(hide)!)
  .nullable();

/** One packing list to print: by its dispatch (it may not be issued yet), or by the list; never both (`plPartsTarget`). */
export const plPartsRef = {
  dispatchId: z.string().min(1).max(64).optional(),
  listId: z.string().min(1).max(64).optional(),
};

/** SQL: the outer packing_list row is the current revision of its number (nothing supersedes it). */
export function isCurrentRevision(companyId: string): SQL {
  return sql`not exists (select 1 from ${packingList} pn where pn.company_id = ${companyId} and pn.supersedes_id = ${packingList.id})`;
}

/**
 * The list that stands for a dispatch: the current revision of its own PL number. A combined list also
 * points at its first dispatch, so the dispatch's own number wins.
 */
export function dispatchListOrder(companyId: string): SQL[] {
  return [
    sql`${packingList.code} = (select d.pl_number from ${dispatch} d where d.id = ${packingList.dispatchId} and d.company_id = ${companyId}) desc`,
    desc(packingList.revision),
  ];
}

/**
 * The choice a new list is made with, read as it is written: its dispatch's own choice, else the client's
 * default, else everything. From then on it is the list's, so a later change of the default never reaches it.
 */
export function plHideAtIssue(companyId: string, dispatchId: string): SQL {
  return sql`(select coalesce(d.pl_hide, c.pl_hide, '[]') from ${dispatch} d left join ${customer} c on c.id = d.customer_id and c.company_id = d.company_id where d.id = ${dispatchId} and d.company_id = ${companyId})`;
}

/** The choice of the revision before, for a list that is made again. */
export function plHideOfList(companyId: string, listId: string): SQL {
  return sql`(select p.pl_hide from ${packingList} p where p.id = ${listId} and p.company_id = ${companyId})`;
}

/** What a combined list starts with: every part left off any of its lists. */
export function plHideOfAny(companyId: string, listIds: readonly string[]): SQL {
  return sql`(select json_group_array(distinct j.value) from ${packingList} p, json_each(p.pl_hide) j where p.company_id = ${companyId} and p.id in (${sql.join(listIds.map((id) => sql`${id}`), sql`, `)}))`;
}

/**
 * What a choice for this packing list is saved on: the list once there is one (each revision its own),
 * before that the dispatch. A list with nothing saved prints everything.
 */
export async function plPartsTarget(db: OrrnDb, companyId: string, ref: { dispatchId?: string; listId?: string }) {
  if (!ref.listId && !ref.dispatchId) throw new TRPCError({ code: "BAD_REQUEST", message: "Pick a dispatch or a packing list" });
  // Both would name two things: the summary a person said yes to could show one and change the other.
  if (ref.listId && ref.dispatchId) throw new TRPCError({ code: "BAD_REQUEST", message: "Pick a dispatch or a packing list, not both" });
  const byDispatch = ref.listId ? null : await dispatchOf(db, companyId, ref.dispatchId!);
  const [list] = await db
    .select({ id: packingList.id, dispatchId: packingList.dispatchId, plHide: packingList.plHide })
    .from(packingList)
    .where(
      and(
        eq(packingList.companyId, companyId),
        ref.listId ? eq(packingList.id, ref.listId) : and(eq(packingList.dispatchId, ref.dispatchId!), isCurrentRevision(companyId)),
      ),
    )
    .orderBy(...dispatchListOrder(companyId))
    .limit(1);
  if (list) {
    const row = byDispatch ?? (await dispatchOf(db, companyId, list.dispatchId));
    return { kind: "packing_list" as const, id: list.id, dispatch: row, own: readPlHide(list.plHide) ?? [] };
  }
  if (!byDispatch) throw new TRPCError({ code: "NOT_FOUND", message: "Packing list not found" });
  return { kind: "dispatch" as const, id: byDispatch.id, dispatch: byDispatch, own: readPlHide(byDispatch.plHide) };
}

async function dispatchOf(db: OrrnDb, companyId: string, id: string) {
  const [row] = await db
    .select({ id: dispatch.id, status: dispatch.status, customerId: dispatch.customerId, plHide: dispatch.plHide })
    .from(dispatch)
    .where(and(eq(dispatch.id, id), eq(dispatch.companyId, companyId), isNull(dispatch.deletedAt)))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Dispatch not found" });
  return row;
}

/** What prints on this packing list and where that comes from, with the client's default beside it. */
export async function plPartsOf(db: OrrnDb, companyId: string, ref: { dispatchId?: string; listId?: string }) {
  const target = await plPartsTarget(db, companyId, ref);
  const [party] = await db
    .select({ name: customer.name, plHide: customer.plHide })
    .from(customer)
    .where(and(eq(customer.id, target.dispatch.customerId), eq(customer.companyId, companyId)))
    .limit(1);
  const customerDefault = readPlHide(party?.plHide);
  const applies =
    target.kind === "packing_list"
      ? { hide: target.own ?? [], source: target.own?.length ? ("own" as const) : ("full" as const) }
      : plHideFor({ own: target.own, customer: customerDefault });
  return { ...applies, own: target.own, customerDefault, customerName: party?.name ?? null };
}

/**
 * A dispatch as its party reads it: what the plant leaves off the packing list is not shown beside it
 * either (null, so it never leaves the server). `plHide` is the choice its list keeps (`plHideSent`).
 */
export function partyDispatchFigures(
  d: { code: string; plNumber: string | null; invoiceNumber: string | null; invoiceDate: string | null; vehicleNo: string | null },
  plHide: unknown,
) {
  const hide = readPlHide(plHide) ?? [];
  const off = plHidden(hide);
  return {
    code: off.has("dispatchNumber") ? null : d.code,
    plNumber: d.plNumber === null ? null : plCopyCode(d.plNumber, hide),
    invoiceNumber: off.has("orderNumbers") ? null : d.invoiceNumber,
    invoiceDate: off.has("orderNumbers") ? null : d.invoiceDate,
    vehicleNo: off.has("transport") ? null : d.vehicleNo,
  };
}

/** SQL: the choice kept on the list that stands for the outer dispatch row; null when it has no list. */
export function plHideSent(companyId: string) {
  return sql`(select p.pl_hide from packing_list p where p.company_id = ${companyId} and p.dispatch_id = "dispatch"."id" and not exists (select 1 from packing_list pn where pn.company_id = p.company_id and pn.supersedes_id = p.id) order by p.code = (select d.pl_number from dispatch d where d.id = p.dispatch_id and d.company_id = p.company_id) desc, p.revision desc limit 1)`.mapWith(packingList.plHide);
}
