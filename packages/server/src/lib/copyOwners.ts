/** Whose copies does a section have? For material whose die copy nobody named (`checkDieAllowed`, `ownedDieBlocks`). */
import { customer } from "@orrn/db/schema/customers";
import { dieInstance } from "@orrn/db/schema/dies";
import { and, eq, inArray, isNotNull, isNull, ne, notInArray, or, sql } from "drizzle-orm";

import { mapInChunks, type OrrnDb } from "./atomic";

/**
 * Sections with a copy that belongs to a customer other than `customerId` (null = plant stock, so any customer):
 * section id → that owner, null while the name is still to fill in. For material with no copy named, which may have
 * come from any copy of its section: one waiting for review (`pending`) counts too. A retired copy, one that went
 * back to its party (packing asks about that one), and one under a live `die_owner_override` for `customerId` do not.
 */
export async function otherCopyOwners(
  db: OrrnDb,
  companyId: string,
  sectionIds: readonly string[],
  customerId: string | null,
): Promise<Map<string, string | null>> {
  const granted = sql`exists (select 1 from approval g where g.company_id = ${companyId} and g.kind = 'die_owner_override' and g.status = 'approved' and g.subject_id = ${dieInstance.id} and json_extract(g.meta, '$.attemptedCustomerId') = ${customerId} and json_extract(g.meta, '$.closedAt') is null)`;
  const rows = await mapInChunks([...new Set(sectionIds)], (ids) =>
    db
      .select({ sectionId: dieInstance.sectionId, owner: dieInstance.ownerCustomerId })
      .from(dieInstance)
      .where(
        and(
          eq(dieInstance.companyId, companyId),
          inArray(dieInstance.sectionId, ids),
          notInArray(dieInstance.status, ["retired", "returned_to_party"]),
          or(
            and(isNull(dieInstance.ownerCustomerId), eq(dieInstance.ownerUnknown, true)),
            customerId === null ? isNotNull(dieInstance.ownerCustomerId) : ne(dieInstance.ownerCustomerId, customerId),
          ),
          customerId === null ? undefined : sql`not ${granted}`,
        ),
      ),
  );
  const out = new Map<string, string | null>();
  // A named owner says more than "name not filled in".
  for (const r of rows) if (!out.get(r.sectionId)) out.set(r.sectionId, r.owner);
  return out;
}

export async function ownerNameOf(db: OrrnDb, companyId: string, ownerId: string | null): Promise<string | null> {
  if (!ownerId) return null;
  const [c] = await db.select({ name: customer.name }).from(customer).where(and(eq(customer.id, ownerId), eq(customer.companyId, companyId))).limit(1);
  return c?.name ?? null;
}
