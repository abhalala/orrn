/**
 * Every section and die that carries exactly this number. A section `90001-1` can stand beside section
 * `90001`, whose first die is also `90001-1`: a scan or a typed number then has two answers, and the
 * person picks. Never reduce this to one.
 */
import { die } from "@orrn/db/schema/catalog";
import { dieInstance } from "@orrn/db/schema/dies";
import { dieLabel, normalizeDieCopySearch } from "@orrn/domain";
import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";

import { mapInChunks, type OrrnDb } from "./atomic";

/**
 * Which of these section numbers are in the plant under a series. A sheet row that gives such a number with
 * no series is refused (`SERIES_NEEDED_MESSAGE`): taken as it stands it would add the section a second time.
 */
export async function codesUnderASeries(db: OrrnDb, companyId: string, codes: readonly string[]): Promise<Set<string>> {
  const rows = await mapInChunks([...new Set(codes)], (part) =>
    db
      .select({ code: die.sectionCode })
      .from(die)
      .where(and(eq(die.companyId, companyId), isNull(die.deletedAt), ne(die.series, ""), inArray(die.sectionCode, part))),
  );
  return new Set(rows.map((r) => r.code));
}

export type DieCodeMatch =
  | { kind: "die"; id: string; code: string; sectionId: string; sectionLabel: string; status: string }
  | { kind: "section"; id: string; code: string; label: string; name: string | null };

const MAX_MATCHES = 20;

export async function findDiesByCode(db: OrrnDb, companyId: string, raw: string): Promise<DieCodeMatch[]> {
  const typed = raw.trim().toUpperCase();
  const code = normalizeDieCopySearch(raw).toUpperCase();
  if (!code) return [];
  const [copies, sections] = await Promise.all([
    db
      .select({ id: dieInstance.id, code: dieInstance.code, status: dieInstance.status, sectionId: die.id, series: die.series, sectionCode: die.sectionCode })
      .from(dieInstance)
      .innerJoin(die, and(eq(die.id, dieInstance.sectionId), eq(die.companyId, dieInstance.companyId)))
      .where(and(eq(dieInstance.companyId, companyId), isNull(die.deletedAt), sql`upper(trim(${dieInstance.code})) = ${code}`))
      .orderBy(asc(die.series), asc(dieInstance.seqNo), asc(dieInstance.id))
      .limit(MAX_MATCHES),
    db
      .select({ id: die.id, series: die.series, sectionCode: die.sectionCode, name: die.name })
      .from(die)
      .where(and(eq(die.companyId, companyId), isNull(die.deletedAt), sql`upper(trim(${die.sectionCode})) in (${code}, ${typed})`))
      .orderBy(asc(die.series), asc(die.id))
      .limit(MAX_MATCHES),
  ]);
  return [
    ...copies.map((c) => ({ kind: "die" as const, id: c.id, code: c.code, sectionId: c.sectionId, sectionLabel: dieLabel(c.series, c.sectionCode), status: c.status })),
    ...sections.map((s) => ({ kind: "section" as const, id: s.id, code: s.sectionCode, label: dieLabel(s.series, s.sectionCode), name: s.name })),
  ];
}
