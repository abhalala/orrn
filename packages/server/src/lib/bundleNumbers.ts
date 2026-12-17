import { bundle, legacyBundleMap } from "@orrn/db/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";

import { mapInChunks, type OrrnDb, type SqliteBatchItem } from "./atomic";
import { allocateDocNumbers } from "./docNumber";
import { batchAbortUnlessOn, isBatchAbortOn } from "./orders";

/**
 * Numbers for new bundles. The unique index covers live bundles only, because an imported FCMS bundle
 * keeps the number on its label even when sold history has it too. A bundle made in orrn has no such
 * label yet, so its number must be new to the whole plant, sold history included.
 */

const MAX_TRIES = 5;

/** `count` plant numbers (26J541) no bundle of the company has; numbers passed over leave a gap. */
export async function newPlantBundleNumbers(db: OrrnDb, companyId: string, at: Date, count: number, userId: string): Promise<string[]> {
  for (let i = 0; i < MAX_TRIES; i += 1) {
    const { numbers } = await allocateDocNumbers(db, companyId, "bundle", at, count, userId);
    const taken = await mapInChunks(numbers, (part) =>
      db.select({ serial: bundle.serial }).from(bundle).where(and(eq(bundle.companyId, companyId), inArray(bundle.serial, part))),
    );
    if (taken.length === 0) return numbers;
  }
  throw numberTaken();
}

/** Write-time half: put after the bundle inserts; the batch fails if a new number is on any other bundle. */
export function newNumbersGuard(db: OrrnDb, companyId: string, seq: number): SqliteBatchItem {
  return batchAbortUnlessOn(
    db,
    legacyBundleMap,
    sql`not exists (select 1 from bundle b join bundle o on o.company_id = b.company_id and o.serial = b.serial and o.id <> b.id where b.company_id = ${companyId} and b.server_seq = ${seq})`,
  );
}

export const isNumberTaken = (e: unknown) => isBatchAbortOn(e, "legacy_bundle_map");

export const numberTaken = () => new TRPCError({ code: "CONFLICT", message: "A new bundle number is already on an old bundle. Save again to take the next number." });
