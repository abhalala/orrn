import { useT } from "@orrn/i18n";

import { useFmt } from "@/shared/lib/fmt";
import { kgGrouped2, massUnit } from "@/shared/lib/fmt-text";

/**
 * The client's PO numbers on this load, each with its bundles and kg (the server's sums). One truck can carry
 * several; the bundles with none are named last. Nothing to show when no bundle has a PO.
 */
export function PoList({ pos }: { pos: readonly { po: string | null; bundles: number; weightG: number }[] }) {
  const { t } = useT();
  const fmt = useFmt();
  if (!pos.some((p) => p.po)) return null;
  return (
    <section aria-labelledby="dispatch-pos" data-testid="dispatch-pos" className="flex min-w-0 flex-col gap-2 rounded-card border border-border bg-card px-4 py-3 sm:px-5">
      <h2 id="dispatch-pos" className="m-0 text-[14px] font-semibold text-muted-foreground">
        {t("packingList.parts.pos.title")}
      </h2>
      <ul className="m-0 flex min-w-0 list-none flex-col gap-1.5 p-0">
        {pos.map((p) => (
          <li key={p.po ?? ""} className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4">
            <span className={p.po ? "min-w-0 font-mono text-[16px] font-semibold [overflow-wrap:anywhere]" : "text-[15px] text-muted-foreground"}>
              {p.po ?? t("packingList.parts.pos.none")}
            </span>
            <span data-no-truncate="" className="text-[14px] tabular-nums">
              {t("units.bundles", { count: p.bundles })}, {kgGrouped2(fmt, p.weightG)} {massUnit(fmt)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
