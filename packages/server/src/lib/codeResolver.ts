import { classifyCode, monthLetter, parseBundleNo } from "@orrn/domain";
import { bundle, die, legacyBundleMap } from "@orrn/db/schema";
import { and, asc, eq, inArray, type SQL } from "drizzle-orm";
import { TRPCError } from "@trpc/server";

import { mapInChunks, type OrrnDb } from "./atomic";

/**
 * One of several bundles a code names, with the facts a person tells them apart by.
 *
 * A bundle number may name two bundles: FCMS gave some live bundles a number an older, sold bundle also
 * has, and both keep the number printed on their label. So `serial` is the printed number and `number` is
 * the code that names this one bundle: the serial while it is alone, else its address (`bundleCodes`).
 * Open, scan and add with `number`; show `serial`.
 */
export type BundleChoice = {
  bundleId: string;
  number: string;
  serial: string;
  year: number;
  section: string;
  weightG: number;
  pieces: number;
  lengthMm: number;
  /** Epoch milliseconds. */
  packedAt: number;
  /** FCMS sold history always reads `dispatched`. */
  status: (typeof bundle.$inferSelect)["status"];
};

export type ResolveResult =
  | { kind: "bundle"; bundleId: string; number: string; serial: string }
  | { kind: "ambiguous"; candidates: BundleChoice[] }
  | { kind: "not_found" };

/**
 * Old month-only numbers (`J540`) carry no year. Candidates are the plant numbers `YYJ540` for the
 * years the plant could have printed them (2020-2049), looked up through the (company, serial) index.
 * 30 serials + company id stay well under D1's 100 bound parameters.
 */
const FIRST_YY = 20;
const LAST_YY = 49;
/** Bundles one typed code can name directly (serial + party numbers of several customers). */
const DIRECT_LIMIT = 20;

type Named = { id: string; serial: string };

/** Year of a candidate: from a plant number (`26J12` = 2026), else the year it was packed. */
function numberYear(number: string, createdAt: Date): number {
  const parsed = parseBundleNo(number);
  return parsed?.year !== undefined ? parsed.year : createdAt.getFullYear();
}

/** The address of each bundle whatever its number: the FCMS id its old label carries, else its own id. */
async function addressesOf(db: OrrnDb, companyId: string, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map(ids.map((id) => [id, id]));
  const legacy = await mapInChunks([...ids], (part) =>
    db
      .select({ bundleId: legacyBundleMap.bundleId, legacyId: legacyBundleMap.legacyId })
      .from(legacyBundleMap)
      .where(and(eq(legacyBundleMap.companyId, companyId), inArray(legacyBundleMap.bundleId, part)))
      .orderBy(asc(legacyBundleMap.legacyId)),
  );
  for (const row of legacy) if (out.get(row.bundleId) === row.bundleId) out.set(row.bundleId, row.legacyId);
  return out;
}

/**
 * The code that names each bundle: its serial, or its address when another bundle has the same serial.
 * `resolveCode` takes both. This is what the label QR and the bundle page's address carry.
 */
export async function bundleCodes(db: OrrnDb, companyId: string, rows: readonly Named[]): Promise<Map<string, string>> {
  const out = new Map(rows.map((r) => [r.id, r.serial]));
  const same = await mapInChunks([...new Set(out.values())], (part) =>
    db.select({ id: bundle.id, serial: bundle.serial }).from(bundle).where(and(eq(bundle.companyId, companyId), inArray(bundle.serial, part))),
  );
  const holders = new Map<string, number>();
  for (const r of same) holders.set(r.serial, (holders.get(r.serial) ?? 0) + 1);
  const shared = rows.filter((r) => (holders.get(r.serial) ?? 0) > 1).map((r) => r.id);
  for (const [id, code] of await addressesOf(db, companyId, shared)) out.set(id, code);
  return out;
}

/** The choices for several bundles one code names, in stock first, then the newest. */
export async function bundleChoices(db: OrrnDb, companyId: string, ids: readonly string[]): Promise<BundleChoice[]> {
  const rows = await mapInChunks([...ids], (part) =>
    db
      .select({
        id: bundle.id,
        serial: bundle.serial,
        series: die.series,
        sectionCode: die.sectionCode,
        weightG: bundle.weightG,
        pieces: bundle.quantity,
        lengthMm: bundle.lengthMm,
        createdAt: bundle.createdAt,
        status: bundle.status,
        historical: bundle.historical,
      })
      .from(bundle)
      .innerJoin(die, and(eq(die.id, bundle.dieId), eq(die.companyId, bundle.companyId)))
      .where(and(eq(bundle.companyId, companyId), inArray(bundle.id, part))),
  );
  const codes = await bundleCodes(db, companyId, rows);
  const inStock = (c: BundleChoice) => Number(c.status === "available" || c.status === "reserved");
  return rows
    .map((r): BundleChoice => ({
      bundleId: r.id,
      number: codes.get(r.id)!,
      serial: r.serial,
      year: numberYear(r.serial, r.createdAt),
      section: [r.series, r.sectionCode].filter(Boolean).join(" "),
      weightG: r.weightG,
      pieces: r.pieces,
      lengthMm: r.lengthMm,
      packedAt: r.createdAt.getTime(),
      status: r.historical ? "dispatched" : r.status,
    }))
    .sort((a, b) => inStock(b) - inStock(a) || b.year - a.year || b.packedAt - a.packedAt || a.serial.localeCompare(b.serial));
}

/** A bundle by its address: the FCMS id on its old label, or its own id (how a shared number is told apart). */
async function bundleByAddress(db: OrrnDb, companyId: string, code: string): Promise<Named | null> {
  const address = code.toLowerCase();
  const [mapped] = await db
    .select({ id: bundle.id, serial: bundle.serial })
    .from(legacyBundleMap)
    .innerJoin(bundle, and(eq(bundle.id, legacyBundleMap.bundleId), eq(bundle.companyId, legacyBundleMap.companyId)))
    .where(and(eq(legacyBundleMap.companyId, companyId), eq(legacyBundleMap.legacyId, address)))
    .limit(1);
  if (mapped) return mapped;
  const [own] = await db
    .select({ id: bundle.id, serial: bundle.serial })
    .from(bundle)
    .where(and(eq(bundle.companyId, companyId), eq(bundle.id, address)))
    .limit(1);
  return own ?? null;
}

async function one(db: OrrnDb, companyId: string, row: Named): Promise<ResolveResult> {
  const codes = await bundleCodes(db, companyId, [row]);
  return { kind: "bundle", bundleId: row.id, number: codes.get(row.id)!, serial: row.serial };
}

/**
 * Resolve whatever a scanner, a typed entry or a pasted QR URL holds to a bundle of `companyId`:
 * plant number `26I4086`, old month-only `J540`, legacy FCMS cuid (via `legacy_bundle_map`), a
 * current serial such as `BG-000001-B001`, or a bundle's own id. A cuid or an id names one bundle even
 * when its number is shared. Every query is scoped by company.
 */
export async function resolveCode(db: OrrnDb, companyId: string, code: string): Promise<ResolveResult> {
  const parsed = classifyCode(code);
  if (parsed.kind === "unknown") return { kind: "not_found" };

  if (parsed.kind === "cuid") {
    const hit = await bundleByAddress(db, companyId, parsed.id);
    return hit ? one(db, companyId, hit) : { kind: "not_found" };
  }

  // Exact serial AND party number every time (D15): a monthly party number can read like a plant
  // serial (`26J12`), so the code may name two different bundles. Then it is ambiguous, never a pick.
  // Two reads, not one OR: SQLite answers the OR by walking every bundle of the company.
  const find = (where: SQL) =>
    db.select({ id: bundle.id, serial: bundle.serial }).from(bundle).where(and(eq(bundle.companyId, companyId), where)).orderBy(asc(bundle.serial)).limit(DIRECT_LIMIT);
  const direct = [
    ...new Map([...(await find(eq(bundle.serial, parsed.serial))), ...(await find(eq(bundle.partyNo, parsed.serial)))].map((r) => [r.id, r])).values(),
  ];
  if (direct.length === 1) {
    const hit = direct[0]!;
    // The code names this bundle alone, so its own serial can stand as its number.
    return hit.serial === parsed.serial ? { kind: "bundle", bundleId: hit.id, number: hit.serial, serial: hit.serial } : one(db, companyId, hit);
  }
  if (direct.length > 1) return { kind: "ambiguous", candidates: await bundleChoices(db, companyId, direct.map((r) => r.id)) };

  if (parsed.kind === "serial") {
    const hit = await bundleByAddress(db, companyId, parsed.serial);
    return hit ? one(db, companyId, hit) : { kind: "not_found" };
  }
  if (parsed.kind !== "monthOnly") return { kind: "not_found" };

  const letter = monthLetter(parsed.month);
  const serials = Array.from(
    { length: LAST_YY - FIRST_YY + 1 },
    (_, i) => `${FIRST_YY + i}${letter}${parsed.seq}`,
  );
  const rows = await db
    .select({ id: bundle.id, serial: bundle.serial })
    .from(bundle)
    .where(and(eq(bundle.companyId, companyId), inArray(bundle.serial, serials)));
  if (rows.length === 0) return { kind: "not_found" };
  if (rows.length === 1) return one(db, companyId, rows[0]!);
  return { kind: "ambiguous", candidates: await bundleChoices(db, companyId, rows.map((r) => r.id)) };
}

/**
 * For work only stock can take (a yard move, a stock count): a number one live bundle shares with sold
 * FCMS history means the live one. Anything else that names several bundles still asks.
 */
export function liveMatch(r: ResolveResult): ResolveResult {
  if (r.kind !== "ambiguous" || new Set(r.candidates.map((c) => c.serial)).size !== 1) return r;
  const live = r.candidates.filter((c) => c.status !== "dispatched");
  return live.length === 1 ? { kind: "bundle", bundleId: live[0]!.bundleId, number: live[0]!.number, serial: live[0]!.serial } : r;
}

/** Refusal of a typed number that names several bundles, where the screen has no list to pick from. */
export const SHARED_NUMBER = "More than one bundle has that number. Scan the bundle QR.";

/**
 * The one bundle a form's typed serial (or address) names: null when none, SHARED_NUMBER when several.
 * `live` is for work only a bundle in orrn's own books can take (a quality hold, a trace): sold FCMS
 * history is passed over when a live bundle has the number, and live numbers are unique.
 */
export async function bundleBySerial(
  db: OrrnDb,
  companyId: string,
  raw: string,
  opts: { live?: boolean } = {},
): Promise<typeof bundle.$inferSelect | null> {
  const parsed = classifyCode(raw);
  const serial = parsed.kind === "unknown" ? raw.trim().toUpperCase() : parsed.kind === "cuid" ? parsed.id.toUpperCase() : parsed.serial;
  const rows = await db
    .select()
    .from(bundle)
    .where(and(eq(bundle.companyId, companyId), eq(bundle.serial, serial)))
    .orderBy(asc(bundle.historical))
    .limit(DIRECT_LIMIT);
  if (rows.length > 1 && !(opts.live && !rows[0]!.historical)) throw new TRPCError({ code: "BAD_REQUEST", message: SHARED_NUMBER });
  if (rows[0]) return rows[0];
  if (parsed.kind !== "cuid" && parsed.kind !== "serial") return null;
  const hit = await bundleByAddress(db, companyId, serial);
  if (!hit) return null;
  const [row] = await db.select().from(bundle).where(and(eq(bundle.companyId, companyId), eq(bundle.id, hit.id))).limit(1);
  return row ?? null;
}
