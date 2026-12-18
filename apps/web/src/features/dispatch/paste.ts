import type { AddBundlesReport, OverToleranceLine, RefusedRow } from "@/features/scan/scan-outcome";

/** `dispatch.addBundlesBySerial` takes at most 100 serials per call (and keeps D1 statements under 100 params). */
export const PASTE_CHUNK = 100;

export function emptyReport(): AddBundlesReport {
  return { added: [], alreadyInDispatch: [], notFound: [], unavailable: [] };
}

export function reportTotal(r: AddBundlesReport): number {
  return r.added.length + r.alreadyInDispatch.length + r.notFound.length + r.unavailable.length;
}

export type ChunkedAddResult = {
  report: AddBundlesReport;
  /** Set when a request failed; the chunks before it are already in `report`. */
  error?: unknown;
  /** Serials not sent because of the error. */
  unsent: string[];
};

/**
 * Adds serials to a dispatch 100 at a time, one request after another (so a
 * long paste never races itself), merging the per-serial reports. A failure
 * stops the run and keeps what already went in.
 */
export async function addInChunks(
  serials: readonly string[],
  send: (chunk: string[]) => Promise<AddBundlesReport>,
  onProgress?: (done: number, total: number) => void,
): Promise<ChunkedAddResult> {
  const report = emptyReport();
  const total = serials.length;
  if (total === 0) return { report, unsent: [] };
  onProgress?.(0, total);
  for (let start = 0; start < total; start += PASTE_CHUNK) {
    const chunk = serials.slice(start, start + PASTE_CHUNK);
    try {
      const r = await send(chunk);
      report.added.push(...r.added);
      report.alreadyInDispatch.push(...r.alreadyInDispatch);
      report.notFound.push(...r.notFound);
      report.unavailable.push(...r.unavailable);
      if (r.refused?.length) (report.refused ??= []).push(...r.refused);
      if (r.overTolerance?.length) report.overTolerance = mergeLines(report.overTolerance, r.overTolerance);
      // The last chunk's capacity is the dispatch's load after everything that went in.
      if (r.capacity) report.capacity = r.capacity;
    } catch (error) {
      return { report, error, unsent: serials.slice(start) };
    }
    onProgress?.(Math.min(start + PASTE_CHUNK, total), total);
  }
  return { report, unsent: [] };
}

/** Lines past their tolerance, the newest figure of each. */
function mergeLines(a: readonly OverToleranceLine[] | undefined, b: readonly OverToleranceLine[]): OverToleranceLine[] {
  return [...new Map([...(a ?? []), ...b].map((l) => [l.lineId, l])).values()];
}

/**
 * The pasted codes that name several bundles; they wait for the person to pick one. Kept apart from the
 * other refusals: the sold bundle of the pair, pasted by its old id, is refused under the same number.
 */
export function askedRows(r: AddBundlesReport): RefusedRow[] {
  return (r.refused ?? []).filter((x) => x.code === "ambiguous");
}

/** What "Add anyway" sends: the bundles on no order, a picked one by the code that names it alone. */
export function noOrderCodes(r: AddBundlesReport): string[] {
  return (r.refused ?? []).filter((x) => x.code === "unassigned").map((x) => x.sendCode ?? x.serial);
}

/** What "Send to {customer}" sends: the bundles whose die has no named owner yet ("Setting up"), and that customer. */
export function askOwnerRows(r: AddBundlesReport): { codes: string[]; customer: string } | null {
  const rows = (r.refused ?? []).filter((x) => x.confirmFor);
  return rows.length > 0 ? { codes: rows.map((x) => x.sendCode ?? x.serial), customer: rows[0]!.confirmFor! } : null;
}

/** The report after `typed` was answered by adding the picked bundle: the question goes, the answer takes its place. */
export function withPicked(r: AddBundlesReport, typed: string, picked: AddBundlesReport, sent: string): AddBundlesReport {
  const not = (s: string) => s !== typed;
  return {
    ...r,
    added: [...r.added, ...picked.added],
    alreadyInDispatch: [...r.alreadyInDispatch, ...picked.alreadyInDispatch.filter((s) => !r.alreadyInDispatch.includes(s))],
    notFound: [...r.notFound.filter(not), ...picked.notFound],
    unavailable: [...r.unavailable, ...picked.unavailable],
    refused: [...(r.refused ?? []).filter((x) => x.code !== "ambiguous" || not(x.serial)), ...(picked.refused ?? []).map((x) => ({ ...x, sendCode: sent }))],
    ...(picked.overTolerance?.length ? { overTolerance: mergeLines(r.overTolerance, picked.overTolerance) } : {}),
    ...(picked.capacity ? { capacity: picked.capacity } : {}),
  };
}
