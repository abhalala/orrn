/**
 * The one reader of "sold when, to whom, on which invoice", for the bundle page and the scan. Kept apart from
 * `oldSales.ts` (which writes) so the scan rule does not pull the writer's imports in with it.
 */
import { and, eq, inArray } from "drizzle-orm";

import { customer } from "@orrn/db/schema/customers";
import { dispatch } from "@orrn/db/schema/dispatch";
import type { bundle } from "@orrn/db/schema/inventory";
import { legacySale } from "@orrn/db/schema/legacy";
import { company } from "@orrn/db/schema/tenant";

import { mapInChunks, type OrrnDb } from "./atomic";
import { companyTimezone } from "./dayWindow";
import { ymdOfInstant } from "./dispatchFigures";

/** When a bundle left and who took it. Every part may be unknown; unknown is never filled with another date. */
export type BundleSale = {
  /** Sold in the old system, before orrn. False: it left on a dispatch made here. */
  beforeOrrn: boolean;
  /** Plant calendar day, YYYY-MM-DD. */
  soldOn: string | null;
  customerName: string | null;
  customerId: string | null;
  invoice: string | null;
};

type SoldRow = Pick<typeof bundle.$inferSelect, "id" | "status" | "historical" | "currentDispatchId">;

/** The sale of every sold bundle among `rows` (others are left out). */
export async function salesOf(db: OrrnDb, companyId: string, rows: readonly SoldRow[]): Promise<Map<string, BundleSale>> {
  const out = new Map<string, BundleSale>();
  const before = rows.filter((b) => b.historical).map((b) => b.id);
  if (before.length > 0) {
    const facts = await mapInChunks(before, (ids) =>
      db
        .select({
          bundleId: legacySale.bundleId,
          soldOn: legacySale.soldOn,
          customerName: legacySale.customerText,
          customerId: legacySale.customerId,
          invoice: legacySale.invoiceText,
        })
        .from(legacySale)
        .where(and(eq(legacySale.companyId, companyId), inArray(legacySale.bundleId, ids))),
    );
    for (const id of before) out.set(id, { beforeOrrn: true, soldOn: null, customerName: null, customerId: null, invoice: null });
    for (const { bundleId, ...f } of facts) out.set(bundleId, { beforeOrrn: true, ...f });
  }
  const here = rows.filter((b) => !b.historical && b.status === "dispatched" && b.currentDispatchId);
  if (here.length > 0) {
    const [co] = await db.select({ settings: company.settings }).from(company).where(eq(company.id, companyId)).limit(1);
    const loads = await mapInChunks([...new Set(here.map((b) => b.currentDispatchId!))], (ids) =>
      db
        .select({ id: dispatch.id, completedAt: dispatch.completedAt, invoice: dispatch.invoiceNumber, customerId: customer.id, customerName: customer.name })
        .from(dispatch)
        .innerJoin(customer, and(eq(customer.id, dispatch.customerId), eq(customer.companyId, companyId)))
        .where(and(eq(dispatch.companyId, companyId), eq(dispatch.status, "completed"), inArray(dispatch.id, ids))),
    );
    const byId = new Map(loads.map((d) => [d.id, d]));
    for (const b of here) {
      const d = byId.get(b.currentDispatchId!);
      if (!d) continue;
      out.set(b.id, {
        beforeOrrn: false,
        soldOn: d.completedAt ? ymdOfInstant(companyTimezone(co?.settings), d.completedAt) : null,
        customerName: d.customerName,
        customerId: d.customerId,
        invoice: d.invoice,
      });
    }
  }
  return out;
}
