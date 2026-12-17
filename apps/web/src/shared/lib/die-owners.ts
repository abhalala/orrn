import { useQueries } from "@tanstack/react-query";

import { INLINE_ERROR_META } from "@/shared/lib/query-errors";
import { trpc } from "@/shared/utils/trpc";

/** The server takes this many ids of a kind in one call (`die.owners`). */
const CHUNK = 60;

const distinct = (ids: readonly (string | null | undefined)[]) => [...new Set(ids.filter((id): id is string => Boolean(id)))].sort();

export type DieOwnerOf = (die: { copyId?: string | null; sectionId?: string | null }) => { customerOwned: boolean; ownerName: string | null };

/**
 * Whose dies these are, for screens that know a die by its id only. One small read for the whole screen,
 * never one a row. A copy's answer wins over its section's; until the answer is back nothing is tagged.
 */
export function useDieOwners(ids: { copyIds?: readonly (string | null | undefined)[]; sectionIds?: readonly (string | null | undefined)[] }): DieOwnerOf {
  const copies = distinct(ids.copyIds ?? []);
  const sections = distinct(ids.sectionIds ?? []);
  const calls = Math.ceil(Math.max(copies.length, sections.length) / CHUNK);
  const results = useQueries({
    queries: Array.from({ length: calls }, (_, i) => ({
      ...trpc.die.owners.queryOptions({ copyIds: copies.slice(i * CHUNK, (i + 1) * CHUNK), sectionIds: sections.slice(i * CHUNK, (i + 1) * CHUNK) }),
      staleTime: 60_000,
      meta: INLINE_ERROR_META,
    })),
  });
  const byId = new Map<string, { customerOwned: boolean; ownerName: string | null }>();
  for (const r of results) for (const d of [...(r.data?.copies ?? []), ...(r.data?.sections ?? [])]) byId.set(d.id, d);
  return ({ copyId, sectionId }) => (copyId ? byId.get(copyId) : undefined) ?? (sectionId ? byId.get(sectionId) : undefined) ?? { customerOwned: false, ownerName: null };
}
