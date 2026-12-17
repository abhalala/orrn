import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Checkbox } from "@orrn/ui/components/checkbox";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId } from "react";
import { toast } from "sonner";

import { Can } from "@/shared/components/can";
import { useFmt } from "@/shared/lib/fmt";
import { sectionText, sectionUnit } from "@/shared/lib/fmt-text";
import { INLINE_ERROR_META } from "@/shared/lib/query-errors";
import { trpc } from "@/shared/utils/trpc";

import { shortDateTime } from "./die-room-model";
import { useRefreshDieRoom, useRefusal } from "./use-die-room";

const KEEPERS = ["die.card", "masters.publish"] as const;

/**
 * "Added on the floor, to check": the dies people added from the press, until somebody who keeps the die cards has
 * looked at them. With `dieInstanceId` only that die (its card). Nothing to check shows nothing.
 */
export function FloorCheckList({ dieInstanceId }: { dieInstanceId?: string }) {
  const { t } = useT();
  const fmt = useFmt();
  const titleId = useId();
  const refresh = useRefreshDieRoom();
  const refusal = useRefusal();
  const list = useQuery({
    ...trpc.dieInstance.floor.toCheck.queryOptions({ limit: 50, ...(dieInstanceId ? { dieInstanceId } : {}) }),
    meta: INLINE_ERROR_META,
  });
  const check = useMutation({
    ...trpc.dieInstance.floor.check.mutationOptions(),
    onSuccess: async (_r, input) => {
      const code = list.data?.items.find((i) => i.dieInstanceId === input.dieInstanceId)?.code ?? "";
      toast.success(t("dieRoom.floor.checked", { code }));
      await refresh();
    },
    onError: (e) => toast.error(refusal(e)),
  });
  if (!list.data || list.data.total === 0) return null;
  return (
    <Can do={[...KEEPERS]}>
      <section aria-labelledby={titleId} data-testid="floor-to-check" className="flex min-w-0 flex-col gap-3 rounded-card border border-border bg-tone-amber-tint p-4 text-foreground">
        <h2 id={titleId} className="m-0 text-[17px] leading-6 font-semibold tracking-[-0.01em]">
          {t("dieRoom.floor.toCheck")}
          {dieInstanceId ? "" : ` (${list.data.total})`}
        </h2>
        <p className="m-0 text-[14px] leading-6">{t("dieRoom.floor.toCheckNote")}</p>
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {list.data.items.map((d) => (
            <li key={d.dieInstanceId} className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-card border border-border bg-card px-4 py-3">
              <div className="flex min-w-0 flex-1 basis-[14rem] flex-col gap-0.5">
                {dieInstanceId ? null : (
                  <Link to="/dies/copies/$copyId" params={{ copyId: d.dieInstanceId }} className="inline-flex min-h-11 items-center self-start font-mono text-[16px] font-semibold tabular-nums text-foreground">
                    {d.code}
                  </Link>
                )}
                <span className="text-[14px] leading-5">{t("dieRoom.floor.addedBy", { name: d.addedByName ?? "-", run: d.runNumber ?? "-" })}</span>
                <span className="text-[13px] leading-5 text-muted-foreground">
                  {[
                    shortDateTime(fmt, d.addedAt),
                    d.markedNo ? t("dieRoom.floor.markedIs", { number: d.markedNo }) : null,
                    d.latestMilli == null ? null : `${sectionText(fmt, d.latestMilli)} ${sectionUnit(fmt)}`,
                    d.tookPlaceholder ? t("dieRoom.floor.tookEntry") : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </div>
              <Button
                variant="secondary"
                loading={check.isPending && check.variables?.dieInstanceId === d.dieInstanceId}
                onClick={() => check.mutate({ dieInstanceId: d.dieInstanceId })}
                aria-label={`${t("dieRoom.floor.check")}: ${d.code}`}
              >
                {t("dieRoom.floor.check")}
              </Button>
            </li>
          ))}
        </ul>
      </section>
    </Can>
  );
}

/** The plant switch `dieRoom.floorOnboarding` (default off). Owner and admin only (`settings.update`). */
export function FloorAddSetting() {
  const { t } = useT();
  const id = useId();
  const queryClient = useQueryClient();
  const refusal = useRefusal();
  const settings = useQuery({ ...trpc.company.getSettings.queryOptions(), meta: INLINE_ERROR_META, staleTime: 30_000 });
  const save = useMutation({
    ...trpc.company.updateSettings.mutationOptions(),
    onSuccess: async () => {
      // The press screens read the switch from `auth.me`.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: trpc.company.getSettings.queryKey() }),
        queryClient.invalidateQueries({ queryKey: trpc.auth.me.queryKey() }),
      ]);
      toast.success(t("dieRoom.floor.settingSaved"));
    },
    onError: (e) => toast.error(refusal(e)),
  });
  if (!settings.data) return null;
  return (
    <Can do="settings.update">
      <div className="flex min-w-0 items-start gap-3 rounded-card border border-border bg-card p-4" data-testid="floor-add-setting">
        <Checkbox
          id={id}
          checked={settings.data.dieRoom.floorOnboarding}
          disabled={save.isPending}
          onCheckedChange={(v) => save.mutate({ dieRoom: { floorOnboarding: v === true } })}
          className="mt-0.5"
        />
        <label htmlFor={id} className="flex min-w-0 flex-col gap-0.5">
          <span className="text-[15px] leading-6 font-semibold">{t("dieRoom.floor.settingTitle")}</span>
          <span className="text-[13px] leading-5 text-muted-foreground">{t("dieRoom.floor.settingBody")}</span>
        </label>
      </div>
    </Can>
  );
}
