import { useQuery } from "@tanstack/react-query";

import { trpc } from "@/utils/trpc";

/** The server takes this many ids of a kind in one call (`die.owners`). */
const MAX_IDS = 60;

const distinct = (ids: readonly (string | null | undefined)[]) => [...new Set(ids.filter((id): id is string => Boolean(id)))].sort().slice(0, MAX_IDS);

type Owner = { customerOwned: boolean; ownerName: string | null };
const PLANT: Owner = { customerOwned: false, ownerName: null };

/** Whose dies these are, for a screen that knows a die by its id only: one read for the whole screen, never one a row. */
export function useDieOwners(ids: { copyIds?: readonly (string | null | undefined)[]; sectionIds?: readonly (string | null | undefined)[] }) {
  const copyIds = distinct(ids.copyIds ?? []);
  const sectionIds = distinct(ids.sectionIds ?? []);
  const q = useQuery({ ...trpc.die.owners.queryOptions({ copyIds, sectionIds }), enabled: copyIds.length + sectionIds.length > 0, staleTime: 60_000 });
  const byId = new Map<string, Owner>([...(q.data?.copies ?? []), ...(q.data?.sections ?? [])].map((d) => [d.id, d]));
  return ({ copyId, sectionId }: { copyId?: string | null; sectionId?: string | null }): Owner =>
    (copyId ? byId.get(copyId) : undefined) ?? (sectionId ? byId.get(sectionId) : undefined) ?? PLANT;
}
