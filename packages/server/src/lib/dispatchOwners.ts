/**
 * The owner of every die on a dispatch, checked again after the scan: when the dispatch's customer changes, and
 * at Complete (the owner's name may have been filled in, or an exception closed, since the bundle was let on).
 * The rule is the scan's own (`ownedDieBlocks`); this reads the load and words the refusal.
 */
import { dispatchItem } from "@orrn/db/schema/dispatch";
import { bundle } from "@orrn/db/schema/inventory";
import { company } from "@orrn/db/schema/tenant";
import { TRPCError } from "@trpc/server";
import { and, eq, sql, type SQL } from "drizzle-orm";

import type { OrrnDb } from "./atomic";
import { checkDieAllowed } from "./dieOwner";
import { ownedDieBlocks } from "./scan";

type Load = { id: string; serial: string; dieId: string; dieInstanceId: string | null }[];

/** The owner facts of some sections as one text: the `server_seq` of them, of their copies and of the exceptions on those. */
function sectionOwnersSql(companyId: string, sections: SQL): SQL {
  return sql`((select coalesce(sum(od.server_seq), 0) from die od where od.company_id = ${companyId} and od.id in ${sections})
    || ':' || (select count(*) || '/' || coalesce(sum(oc.server_seq), 0) from die_instance oc where oc.company_id = ${companyId} and oc.section_id in ${sections})
    || ':' || (select count(*) || '/' || coalesce(sum(og.server_seq), 0) from approval og where og.company_id = ${companyId} and og.kind = 'die_owner_override' and og.subject_id in (select oc.id from die_instance oc where oc.company_id = ${companyId} and oc.section_id in ${sections})))`;
}

/**
 * Everything the owner check reads, as one text: an owner named, a copy changed or an exception closed changes
 * it, so the write that follows the check lands only while it is still the same.
 * - Customer change (no `load`): whatever is on the dispatch, so the bundles on it are part of the text too (a
 *   bundle's die and copy never change).
 * - Complete (`load`): the sections of the bundles that leave. A bundle scanned on meanwhile does not leave (the
 *   completion takes it off again), so it is not part of it.
 */
export function dieOwnersStampSql(companyId: string, dispatchId: string, load?: Load): SQL {
  if (load) return sectionOwnersSql(companyId, sql`(select j.value from json_each(${JSON.stringify([...new Set(load.map((b) => b.dieId))])}) j)`);
  const onIt = sql`(select ob.die_id from dispatch_item oi join bundle ob on ob.id = oi.bundle_id and ob.company_id = ${companyId} where oi.company_id = ${companyId} and oi.dispatch_id = ${dispatchId})`;
  return sql`((select coalesce(group_concat(x.bundle_id), '') from (select oi.bundle_id from dispatch_item oi where oi.company_id = ${companyId} and oi.dispatch_id = ${dispatchId} order by oi.bundle_id) x)
    || ':' || ${sectionOwnersSql(companyId, onIt)})`;
}

/**
 * Refuses a load with another customer's die. Returns the stamp it read first, for the write's own WHERE.
 * `load` = the bundles Complete sends out; without it, whatever is on the dispatch (a customer change).
 */
export async function refuseOtherOwnersDies(
  db: OrrnDb,
  companyId: string,
  d: { dispatchId: string; customerId: string; load?: Load },
): Promise<string> {
  const [read] = await db.select({ stamp: sql<string>`${dieOwnersStampSql(companyId, d.dispatchId, d.load)}` }).from(company).where(eq(company.id, companyId));
  const rows =
    d.load ??
    (await db
      .select({ id: bundle.id, serial: bundle.serial, dieId: bundle.dieId, dieInstanceId: bundle.dieInstanceId })
      .from(dispatchItem)
      .innerJoin(bundle, and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, companyId)))
      .where(and(eq(dispatchItem.companyId, companyId), eq(dispatchItem.dispatchId, d.dispatchId))));
  const blocked = await ownedDieBlocks(db, companyId, d.customerId, rows);
  if (d.load) {
    // A die with no named owner: the gate itself has the last word, as it did when the bundle was let on.
    const verdicts = new Map<string, boolean>();
    for (const r of rows) {
      if (!blocked.has(r.id) || blocked.get(r.id) !== null) continue;
      const key = `${r.dieId}|${r.dieInstanceId ?? ""}`;
      if (!verdicts.has(key)) {
        verdicts.set(key, (await checkDieAllowed(db, companyId, { dieId: r.dieId, dieInstanceId: r.dieInstanceId, customerId: d.customerId, purpose: "dispatch" })).ok);
      }
      if (verdicts.get(key)) blocked.delete(r.id);
    }
  }
  if (blocked.size === 0) return read?.stamp ?? "";
  const serials = rows.filter((r) => blocked.has(r.id)).map((r) => r.serial);
  throw new TRPCError({
    code: "BAD_REQUEST",
    message: `${serials.slice(0, 5).join(", ")}${serials.length > 5 ? ` and ${serials.length - 5} more` : ""}: the die belongs to another customer. Take them off before ${d.load ? "this dispatch can complete" : "changing the customer"}.`,
  });
}
