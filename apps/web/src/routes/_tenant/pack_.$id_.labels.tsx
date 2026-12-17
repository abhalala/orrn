import { createFileRoute } from "@tanstack/react-router";

import { LabelSheet } from "@/features/pack/label-sheet";

/**
 * `/pack/$id/labels`: the A4 sticker sheet of a packing session, for plants with no label printer
 * connected. `?bundle=` (its id; a sold bundle may have the same number) or an old `?serial=` link limits
 * it to one. Not nested under `/pack/$id` (trailing underscore).
 */
export const Route = createFileRoute("/_tenant/pack_/$id_/labels")({
  validateSearch: (search: Record<string, unknown>): { bundle?: string; serial?: string } => {
    const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : undefined);
    const bundle = text(search.bundle);
    const serial = text(search.serial);
    return { ...(bundle ? { bundle } : {}), ...(serial ? { serial } : {}) };
  },
  component: LabelSheetPage,
});

function LabelSheetPage() {
  const { id } = Route.useParams();
  const { bundle, serial } = Route.useSearch();
  return <LabelSheet groupId={id} only={bundle ?? serial} />;
}
