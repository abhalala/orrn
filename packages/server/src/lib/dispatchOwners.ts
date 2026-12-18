/**
 * The owner of every die on a dispatch, checked again after the scan: when the dispatch's customer changes, and
 * at Complete (the owner's name may have been filled in, or an exception closed, since the bundle was let on).
 * The rule is the scan's own (`ownedDieBlocks`); this reads the load and words the refusal.
 */
import { auditLog } from "@orrn/db/schema/audit";
import { dispatchItem } from "@orrn/db/schema/dispatch";
import { bundle } from "@orrn/db/schema/inventory";
import { company } from "@orrn/db/schema/tenant";
import type { DieOwnerSetupNote } from "@orrn/domain";
import { TRPCError } from "@trpc/server";
import { and, eq, sql, type SQL } from "drizzle-orm";

import type { OrrnDb } from "./atomic";
import { ownerNameOf } from "./copyOwners";
import { TRPCMetaError } from "./errorMeta";
import { ownedDieBlocks } from "./scan";

/** The audit action that says who sent a bundle whose die's owner has no name yet. */
export const OWNER_UNKNOWN_ACTION = "dispatch.add_owner_unknown";

/** The refusal when an AI client sends the answer to the owner question for the person. */
export const OWNER_ANSWER_ON_SCREEN =
  "Whether to send a die whose owner has no name is answered by a person on the dispatch in orrn, not from a chat or an AI client.";

/**
 * "Send it anyway?" is answered by a person on an orrn screen (`confirmUnknownOwner`). A call from an AI client may
 * not send it: the owner MCP and the WhatsApp bot (`via: "mcp"`), a buddy draft (`buddyDraftId`) and the buddy's MCP
 * context (`via: "buddy"`). One YES to a chat summary would otherwise answer it, and the summary does not say which
 * bundles it is about. Without the flag the question is still asked, so the bot cannot skip it either.
 */
export function assertOwnerAnswerByPerson(ctx: object, confirmUnknownOwner: boolean | undefined): void {
  if (confirmUnknownOwner !== true) return;
  const c = ctx as { via?: unknown; buddyDraftId?: unknown };
  const ai = c.via === "mcp" || c.via === "buddy" || (typeof c.buddyDraftId === "string" && c.buddyDraftId !== "");
  if (ai) throw new TRPCError({ code: "PRECONDITION_FAILED", message: OWNER_ANSWER_ON_SCREEN });
}

type Load = { id: string; serial: string; dieId: string; dieInstanceId: string | null }[];

/** The owner facts of some sections as one text: the `server_seq` of them, of their copies and of the exceptions on those, and "Setting up". */
function sectionOwnersSql(companyId: string, sections: SQL): SQL {
  return sql`((select coalesce(sum(od.server_seq), 0) from die od where od.company_id = ${companyId} and od.id in ${sections})
    || ':' || (select count(*) || '/' || coalesce(sum(oc.server_seq), 0) from die_instance oc where oc.company_id = ${companyId} and oc.section_id in ${sections})
    || ':' || (select count(*) || '/' || coalesce(sum(og.server_seq), 0) from approval og where og.company_id = ${companyId} and og.kind = 'die_owner_override' and og.subject_id in (select oc.id from die_instance oc where oc.company_id = ${companyId} and oc.section_id in ${sections}))
    || ':' || (select coalesce(json_extract(sc.settings, '$.settingUp'), 0) from company sc where sc.id = ${companyId}))`;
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

/** A bundle a person said yes to although its die's owner has no name yet, and what was missing. */
export type OwnerUnknownSend = { bundleId: string; serial: string; setupSkipped: DieOwnerSetupNote[] };

const serialList = (rows: Load) => `${rows.slice(0, 5).map((r) => r.serial).join(", ")}${rows.length > 5 ? ` and ${rows.length - 5} more` : ""}`;

/** The bundles somebody already said yes to for this dispatch and this customer: never asked twice. */
async function alreadyAsked(db: OrrnDb, companyId: string, dispatchId: string, customerId: string): Promise<Set<string>> {
  const rows = await db
    .select({ bundleId: sql<string | null>`json_extract(${auditLog.meta}, '$.bundleId')` })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.companyId, companyId),
        eq(auditLog.subjectType, "dispatch"),
        eq(auditLog.subjectId, dispatchId),
        eq(auditLog.action, OWNER_UNKNOWN_ACTION),
        sql`json_extract(${auditLog.meta}, '$.customerId') = ${customerId}`,
      ),
    );
  return new Set(rows.flatMap((r) => (r.bundleId ? [r.bundleId] : [])));
}

/**
 * Refuses a load with another customer's die. Returns the stamp it read first, for the write's own WHERE.
 * `load` = the bundles Complete sends out; without it, whatever is on the dispatch (a customer change).
 * "Setting up", and the die's owner has no name yet: the person is asked (`meta.confirmFor`, the customer it
 * would go to) and the caller writes down who said yes, `confirmed`, with the write itself.
 */
export async function refuseOtherOwnersDies(
  db: OrrnDb,
  companyId: string,
  d: { dispatchId: string; customerId: string; load?: Load; confirmUnknownOwner?: boolean },
): Promise<{ stamp: string; confirmed: OwnerUnknownSend[] }> {
  const [read] = await db.select({ stamp: sql<string>`${dieOwnersStampSql(companyId, d.dispatchId, d.load)}` }).from(company).where(eq(company.id, companyId));
  const stamp = read?.stamp ?? "";
  const rows =
    d.load ??
    (await db
      .select({ id: bundle.id, serial: bundle.serial, dieId: bundle.dieId, dieInstanceId: bundle.dieInstanceId })
      .from(dispatchItem)
      .innerJoin(bundle, and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, companyId)))
      .where(and(eq(dispatchItem.companyId, companyId), eq(dispatchItem.dispatchId, d.dispatchId))));
  const confirmable = new Map<string, DieOwnerSetupNote[]>();
  const blocked = await ownedDieBlocks(db, companyId, d.customerId, rows, null, confirmable);
  const refused = rows.filter((r) => blocked.has(r.id) && !confirmable.has(r.id));
  if (refused.length > 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `${serialList(refused)}: the die belongs to another customer. Take them off before ${d.load ? "this dispatch can complete" : "changing the customer"}.`,
    });
  }
  if (confirmable.size === 0) return { stamp, confirmed: [] };
  const asked = await alreadyAsked(db, companyId, d.dispatchId, d.customerId);
  const open = rows.filter((r) => confirmable.has(r.id) && !asked.has(r.id));
  if (open.length > 0 && !d.confirmUnknownOwner) {
    const confirmFor = (await ownerNameOf(db, companyId, d.customerId)) ?? "";
    throw new TRPCMetaError({
      code: "BAD_REQUEST",
      message: `${serialList(open)}: the die belongs to a customer whose name is not filled in. Confirm to send them to ${confirmFor}.`,
      meta: { confirmFor, serials: open.map((r) => r.serial) },
    });
  }
  return { stamp, confirmed: open.map((r) => ({ bundleId: r.id, serial: r.serial, setupSkipped: confirmable.get(r.id)! })) };
}
