import { customer } from "@orrn/db/schema/customers";
import { dispatch } from "@orrn/db/schema/dispatch";
import { packingList, packingListDispatch } from "@orrn/db/schema/packing";
import { PL_PARTS, plCopyCode, plHidden, plHideFor, readPlHide } from "@orrn/domain";
import { TRPCError } from "@trpc/server";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import type { OrrnDb } from "./atomic";

/** The parts left out, in the list's order; null takes the saved choice away. */
export const plHideInput = z
  .array(z.enum(PL_PARTS))
  .max(PL_PARTS.length)
  .transform((hide) => readPlHide(hide)!)
  .nullable();

/** One packing list to print: by its dispatch (it may not be issued yet), or by the list. */
export const plPartsRef = {
  dispatchId: z.string().min(1).max(64).optional(),
  listId: z.string().min(1).max(64).optional(),
};

/**
 * What a choice for this packing list is saved on. A plain list follows its dispatch, so a choice made
 * while loading still holds for the issued list and every revision of it. A combined list covers
 * several dispatches and keeps its own.
 */
export async function plPartsTarget(db: OrrnDb, companyId: string, ref: { dispatchId?: string; listId?: string }) {
  let dispatchId = ref.dispatchId;
  if (ref.listId) {
    const [list] = await db
      .select({
        id: packingList.id,
        dispatchId: packingList.dispatchId,
        plHide: packingList.plHide,
        covers: sql<number>`(select count(*) from ${packingListDispatch} c where c.company_id = ${companyId} and c.packing_list_id = "packing_list"."id")`,
      })
      .from(packingList)
      .where(and(eq(packingList.id, ref.listId), eq(packingList.companyId, companyId)))
      .limit(1);
    if (!list) throw new TRPCError({ code: "NOT_FOUND", message: "Packing list not found" });
    dispatchId = list.dispatchId;
    if (Number(list.covers) > 1) {
      return { kind: "packing_list" as const, id: list.id, dispatch: await dispatchOf(db, companyId, dispatchId), own: readPlHide(list.plHide) };
    }
  }
  if (!dispatchId) throw new TRPCError({ code: "BAD_REQUEST", message: "Pick a dispatch or a packing list" });
  const row = await dispatchOf(db, companyId, dispatchId);
  return { kind: "dispatch" as const, id: row.id, dispatch: row, own: readPlHide(row.plHide) };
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
  return { ...plHideFor({ own: target.own, customer: customerDefault }), own: target.own, customerDefault, customerName: party?.name ?? null };
}

/**
 * A dispatch as its party reads it: what the plant leaves off the packing list is not shown beside it
 * either (null, so it never leaves the server).
 */
export function partyDispatchFigures(
  d: { code: string; plNumber: string | null; invoiceNumber: string | null; invoiceDate: string | null; vehicleNo: string | null; plHide: unknown },
  customerHide: unknown,
) {
  const { hide } = plHideFor({ own: readPlHide(d.plHide), customer: readPlHide(customerHide) });
  const off = plHidden(hide);
  return {
    code: off.has("dispatchNumber") ? null : d.code,
    plNumber: d.plNumber === null ? null : plCopyCode(d.plNumber, hide),
    invoiceNumber: off.has("orderNumbers") ? null : d.invoiceNumber,
    invoiceDate: off.has("orderNumbers") ? null : d.invoiceDate,
    vehicleNo: off.has("transport") ? null : d.vehicleNo,
  };
}

/** The client's default, as stored. */
export async function customerPlHide(db: OrrnDb, companyId: string, customerId: string): Promise<unknown> {
  const [row] = await db
    .select({ plHide: customer.plHide })
    .from(customer)
    .where(and(eq(customer.id, customerId), eq(customer.companyId, companyId)))
    .limit(1);
  return row?.plHide ?? null;
}
