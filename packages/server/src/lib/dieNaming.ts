/**
 * How a new die (a physical copy) gets its number. One place for the rule, so it can change in one place.
 *
 * - `oblique` (default): the section's next free number, `{section}-{n}`. The first die is
 *   `DIE_FIRST_NO` (`@orrn/domain`), and a number is never used twice. A number that a section or another
 *   die already has is passed over, so this plant is never asked for one. The other dies of the section
 *   keep their number, tier and tier date.
 * - `typed`: the plant types the number (`settings.dieRoom.naming`).
 *
 * A number is permanent in both: nothing renames a die. A new number may not equal a live section number
 * or the number of another die (any case, retired ones too), because a person who scans or types it could
 * not tell which is meant. Older rows may clash already (the FCMS import wrote its numbers without this
 * check); `lib/dieLookup.ts` then shows every match.
 */
import { die } from "@orrn/db/schema/catalog";
import { dieInstance } from "@orrn/db/schema/dies";
import { DIE_FIRST_NO } from "@orrn/domain";
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";

import { mapInChunks, type OrrnDb } from "./atomic";

/**
 * The next free oblique number of a section, in SQL: one past its highest, then up past every number that a
 * section or another die has. The arguments are the outer row's company, section id and section number.
 */
export function nextDieNoSql(companyId: SQL, sectionId: SQL, sectionCode: SQL): SQL<number> {
  return sql<number>`(with recursive next(n) as (
    select coalesce((select max(i.seq_no) from die_instance i where i.company_id = ${companyId} and i.section_id = ${sectionId}), ${sql.raw(String(DIE_FIRST_NO - 1))}) + 1
    union all
    select next.n + 1 from next where not ${dieCodeFreeSql(companyId, sql`${sectionCode} || '-' || next.n`)}
  ) select max(n) from next)`;
}

/** One past the highest number a section has (the FCMS import counts per section first, then passes over taken ones). */
export function nextDieNo(maxSeqNo: number | null | undefined): number {
  return (maxSeqNo ?? DIE_FIRST_NO - 1) + 1;
}

const norm = (code: string) => code.trim().toUpperCase();

/** True in SQL while no live section and no die of the plant has this number. For the write's own WHERE. */
export function dieCodeFreeSql(companyId: string | SQL, code: SQL): SQL {
  return sql`(not exists (select 1 from die cs where cs.company_id = ${companyId} and cs.deleted_at is null and upper(trim(cs.section_code)) = upper(trim(${code})))
    and not exists (select 1 from die_instance cc where cc.company_id = ${companyId} and upper(trim(cc.code)) = upper(trim(${code}))))`;
}

export type DieCodeClash = "section" | "die";

/** Which of these numbers are taken, and by what (a section first). Keys are upper case. */
export async function dieCodeClashes(db: OrrnDb, companyId: string, codes: readonly string[]): Promise<Map<string, DieCodeClash>> {
  const keys = [...new Set(codes.map(norm).filter(Boolean))];
  const out = new Map<string, DieCodeClash>();
  const dies = await mapInChunks(keys, (part) =>
    db.select({ code: dieInstance.code }).from(dieInstance).where(and(eq(dieInstance.companyId, companyId), inArray(sql`upper(trim(${dieInstance.code}))`, part))),
  );
  for (const d of dies) out.set(norm(d.code), "die");
  const sections = await mapInChunks(keys, (part) =>
    db.select({ code: die.sectionCode }).from(die).where(and(eq(die.companyId, companyId), isNull(die.deletedAt), inArray(sql`upper(trim(${die.sectionCode}))`, part))),
  );
  for (const s of sections) out.set(norm(s.code), "section");
  return out;
}

export async function dieCodeClash(db: OrrnDb, companyId: string, code: string): Promise<DieCodeClash | null> {
  return (await dieCodeClashes(db, companyId, [code])).get(norm(code)) ?? null;
}

/** The refusal in plain words: what already has the number, and what to do. */
export function dieCodeClashMessage(code: string, clash: DieCodeClash): string {
  return clash === "section"
    ? `${code} is already a section number; type another number for this die`
    : `${code} is already the number of another die; type another number for this die`;
}
