/**
 * The owner of every die on a dispatch, checked again after the scan: when the dispatch's customer changes, and
 * at Complete (the owner's name may have been filled in, or an exception closed, since the bundle was let on).
 * The rule is the scan's own (`ownedDieBlocks`); this reads the load and words the refusal.
 */
import { dispatchItem } from "@orrn/db/schema/dispatch";
import { bundle } from "@orrn/db/schema/inventory";
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";

import type { OrrnDb } from "./atomic";
import { checkDieAllowed } from "./dieOwner";
import { ownedDieBlocks } from "./scan";

export async function refuseOtherOwnersDies(
  db: OrrnDb,
  companyId: string,
  d: { dispatchId: string; customerId: string },
  at: "customer" | "complete",
): Promise<void> {
  const rows = await db
    .select({ id: bundle.id, serial: bundle.serial, dieId: bundle.dieId, dieInstanceId: bundle.dieInstanceId })
    .from(dispatchItem)
    .innerJoin(bundle, and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, companyId)))
    .where(and(eq(dispatchItem.companyId, companyId), eq(dispatchItem.dispatchId, d.dispatchId)));
  const blocked = await ownedDieBlocks(db, companyId, d.customerId, rows);
  if (at === "complete") {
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
  if (blocked.size === 0) return;
  const serials = rows.filter((r) => blocked.has(r.id)).map((r) => r.serial);
  throw new TRPCError({
    code: "BAD_REQUEST",
    message: `${serials.slice(0, 5).join(", ")}${serials.length > 5 ? ` and ${serials.length - 5} more` : ""}: the die belongs to another customer. Take them off before ${at === "complete" ? "this dispatch can complete" : "changing the customer"}.`,
  });
}
