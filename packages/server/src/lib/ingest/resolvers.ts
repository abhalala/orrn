/**
 * Server resolvers of the dry run (plan B4): turn a name or code from a file into a live record of
 * this plant. Matching rules are `matchName` in `@orrn/ingest` (lane C); `nameKey` there equals
 * `nameKey` in lib/purchase.ts (pinned by a parity test). A near match is never taken on its own: it
 * makes the row ambiguous with options for a person to pick.
 */
import { matchName, nameKey as engineNameKey, type NameEntry } from "@orrn/ingest";
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { dieLabel } from "@orrn/domain";

import { die, dieInstance, legacyBundleMap } from "@orrn/db/schema";

import { mapInChunks, type OrrnDb } from "../atomic";
import { nameKey } from "../purchase";

type Db = { db: OrrnDb; companyId: string };

export type Resolution =
  | { kind: "match"; id: string; label: string }
  | { kind: "ambiguous"; options: { id: string; label: string }[] }
  | { kind: "none" };

/** Same rule on both sides of the wire; the parity test pins this. */
export const serverNameKey = nameKey;
export const sharedNameKey = engineNameKey;

export type NameIndex = { entries: NameEntry[]; labels: Map<string, string> };

// The index of a step's names is `nameIndexFor` (merge/rowchecks.ts): by stored keys only, never
// every customer or vendor of the plant (rule 7.3).

/** `customer_by_name` and `vendor_by_name`: exact key matches, a near key is ambiguous, never merged. */
export function resolveName(index: NameIndex, text: string): Resolution {
  const m = matchName(text, index.entries);
  if (m.kind === "exact") {
    if (m.ids.length === 1) return { kind: "match", id: m.ids[0]!, label: index.labels.get(m.ids[0]!) ?? text };
    return { kind: "ambiguous", options: m.ids.map((id) => ({ id, label: index.labels.get(id) ?? id })) };
  }
  if (m.kind === "near") return { kind: "ambiguous", options: m.options.map((o) => ({ id: o.id, label: o.label })) };
  return { kind: "none" };
}

export type SectionRow = { id: string; series: string; sectionCode: string; name: string | null; status?: string };

/** Live sections whose code is one of `codes` (chunked IN lists). */
export async function loadSections(ctx: Db, codes: readonly string[]): Promise<SectionRow[]> {
  return mapInChunks(sectionKeys(codes), (part) =>
    ctx.db
      .select({ id: die.id, series: die.series, sectionCode: die.sectionCode, name: die.name, status: die.status })
      .from(die)
      .where(and(eq(die.companyId, ctx.companyId), isNull(die.deletedAt), sectionCodeIn(part))),
  );
}

/** Section codes as the resolvers compare them: trimmed, upper case, unique, no blanks. */
export function sectionKeys(codes: readonly string[]): string[] {
  return [...new Set(codes.map((c) => c.trim().toUpperCase()).filter(Boolean))];
}

/** The SQL filter that compares section codes the way `resolveSection` does (A16). */
export function sectionCodeIn(keys: readonly string[]): SQL {
  return inArray(sql`upper(trim(${die.sectionCode}))`, [...keys]);
}

const norm = (s: string) => s.trim().toUpperCase();

/**
 * `section_by_code`: series + code exact; else the code alone when it is unique in the plant; else
 * ambiguous with the options; none means the `create_legacy_die` question.
 */
export function resolveSection(sections: readonly SectionRow[], series: string | null, code: string): Resolution {
  const byCode = sections.filter((s) => norm(s.sectionCode) === norm(code));
  if (series) {
    const exact = byCode.filter((s) => norm(s.series) === norm(series));
    if (exact.length === 1) return { kind: "match", id: exact[0]!.id, label: dieLabel(exact[0]!.series, exact[0]!.sectionCode) };
  }
  if (byCode.length === 1) return { kind: "match", id: byCode[0]!.id, label: dieLabel(byCode[0]!.series, byCode[0]!.sectionCode) };
  if (byCode.length > 1) return { kind: "ambiguous", options: byCode.map((s) => ({ id: s.id, label: dieLabel(s.series, s.sectionCode) })) };
  return { kind: "none" };
}

export type CopyRow = { id: string; code: string; makerDieNo: string | null; sectionId: string };

/** `die_copy_by_code`: the maker's die number, or the plant copy code. */
export async function loadCopies(ctx: Db, codes: readonly string[]): Promise<CopyRow[]> {
  const unique = [...new Set(codes.filter(Boolean))];
  const byMaker = await mapInChunks(unique, (part) =>
    ctx.db
      .select({ id: dieInstance.id, code: dieInstance.code, makerDieNo: dieInstance.makerDieNo, sectionId: dieInstance.sectionId })
      .from(dieInstance)
      .where(and(eq(dieInstance.companyId, ctx.companyId), inArray(dieInstance.makerDieNo, part))),
  );
  const byCode = await mapInChunks(unique, (part) =>
    ctx.db
      .select({ id: dieInstance.id, code: dieInstance.code, makerDieNo: dieInstance.makerDieNo, sectionId: dieInstance.sectionId })
      .from(dieInstance)
      .where(and(eq(dieInstance.companyId, ctx.companyId), inArray(dieInstance.code, part))),
  );
  const seen = new Map<string, CopyRow>();
  for (const r of [...byMaker, ...byCode]) seen.set(r.id, r);
  return [...seen.values()];
}

/** The copies with these die numbers, as a new number is compared: trimmed, any case. Keys are upper case. */
export async function loadCopiesByNo(ctx: Db, keys: readonly string[]): Promise<CopyRow[]> {
  return mapInChunks([...new Set(keys)], (part) =>
    ctx.db
      .select({ id: dieInstance.id, code: dieInstance.code, makerDieNo: dieInstance.makerDieNo, sectionId: dieInstance.sectionId })
      .from(dieInstance)
      .where(and(eq(dieInstance.companyId, ctx.companyId), inArray(sql`upper(trim(${dieInstance.code}))`, part))),
  );
}

export function resolveCopy(copies: readonly CopyRow[], code: string): Resolution {
  const hits = copies.filter((c) => c.makerDieNo === code || c.code === code);
  if (hits.length === 1) return { kind: "match", id: hits[0]!.id, label: hits[0]!.code };
  if (hits.length > 1) return { kind: "ambiguous", options: hits.map((h) => ({ id: h.id, label: h.code })) };
  return { kind: "none" };
}

/** `bundle_by_legacy_id`: a hit in `legacy_bundle_map` means the bundle is already in orrn. */
export async function loadLegacyBundles(ctx: Db, legacyIds: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(legacyIds.filter(Boolean))];
  const rows = await mapInChunks(unique, (part) =>
    ctx.db
      .select({ legacyId: legacyBundleMap.legacyId, bundleId: legacyBundleMap.bundleId })
      .from(legacyBundleMap)
      .where(and(eq(legacyBundleMap.companyId, ctx.companyId), inArray(legacyBundleMap.legacyId, part))),
  );
  return new Map(rows.map((r) => [r.legacyId, r.bundleId]));
}
