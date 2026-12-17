import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { EmptyState } from "@orrn/ui/components/empty-state";
import { Sheet } from "@orrn/ui/components/sheet";
import { Skeleton } from "@orrn/ui/components/skeleton";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { dieLabel } from "@orrn/domain";
import { useState } from "react";

import { DieOwnerTag, DieSplitLine } from "@/shared/components/die-owner-tag";
import { INLINE_ERROR_META } from "@/shared/lib/query-errors";
import { trpc } from "@/shared/utils/trpc";

import { StatusChip } from "./drift-chips";

const PAGE = 100;

/** A bolster opened: every die whose card names it, each a link to its card. */
export function BolsterDiesSheet({ bolster, onClose }: { bolster: { id: string; code: string } | null; onClose(): void }) {
  return bolster ? <DiesOnBolster key={bolster.id} bolster={bolster} onClose={onClose} /> : null;
}

function DiesOnBolster({ bolster, onClose }: { bolster: { id: string; code: string }; onClose(): void }) {
  const { t } = useT();
  const [limit, setLimit] = useState(PAGE);
  const query = useQuery({ ...trpc.toolRoom.tooling.dies.queryOptions({ id: bolster.id, limit }), placeholderData: keepPreviousData, meta: INLINE_ERROR_META });
  const rows = query.data?.items ?? [];
  return (
    <Sheet open onOpenChange={(open) => (open ? undefined : onClose())} title={t("dieRoom.bolsterDies.title", { code: bolster.code })} description={t("dieRoom.bolsterDies.body")}>
      {query.isPending ? (
        <div aria-busy="true" className="flex flex-col gap-3">
          <span className="sr-only">{t("common.loading")}</span>
          <Skeleton className="h-16 rounded-card" />
          <Skeleton className="h-16 rounded-card" />
        </div>
      ) : query.isError && !query.data ? (
        <div role="alert">
          <EmptyState
            title={t("dieRoom.board.loadFailed")}
            action={
              <Button variant="secondary" onClick={() => void query.refetch()}>
                {t("common.retry")}
              </Button>
            }
          />
        </div>
      ) : rows.length === 0 ? (
        <EmptyState title={t("dieRoom.bolsterDies.none")} />
      ) : (
        <div className="flex min-w-0 flex-col gap-3">
          <DieSplitLine own={query.data?.companyCount} customers={query.data?.customerOwnedCount} />
          <ul className="m-0 flex list-none flex-col gap-2 p-0" data-testid="bolster-dies">
            {rows.map((d) => (
              <li key={d.id}>
                <Link
                  to="/dies/copies/$copyId"
                  params={{ copyId: d.id }}
                  className="flex min-h-11 min-w-0 flex-col gap-1 rounded-card border border-border bg-surface-sunken p-3 text-foreground no-underline hover:border-foreground/60"
                >
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-mono text-[15px] font-semibold">{d.code}</span>
                    <StatusChip status={d.status} />
                    <DieOwnerTag die={d} />
                  </span>
                  <span className="text-[13px] leading-5 text-muted-foreground break-words">
                    {[dieLabel(d.series, d.sectionCode), d.name, d.dieSize].filter(Boolean).join(", ")}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
          {query.data && query.data.total > rows.length && limit < 200 ? (
            <Button variant="secondary" loading={query.isFetching} onClick={() => setLimit(200)}>
              {t("common.showingOf", { shown: rows.length, total: query.data.total })}
            </Button>
          ) : null}
        </div>
      )}
    </Sheet>
  );
}
