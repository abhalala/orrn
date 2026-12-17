import { readFloorSettings } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Chip } from "@orrn/ui/components/chip";
import { EmptyState } from "@orrn/ui/components/empty-state";
import { Field, TextInput } from "@orrn/ui/components/field";
import { Select } from "@orrn/ui/components/select";
import { Sheet } from "@orrn/ui/components/sheet";
import { Skeleton } from "@orrn/ui/components/skeleton";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileImage, Plus } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";

import { requestIdFor, sendOnce } from "@/features/dispatch/request-key";
import { Can } from "@/shared/components/can";
import { PlantInput } from "@/shared/components/plant-input";
import { useFmt } from "@/shared/lib/fmt";
import { sectionUnit } from "@/shared/lib/fmt-text";
import { useMe } from "@/shared/lib/me";
import { SECTION_KG12 } from "@/shared/lib/plant-input";
import { INLINE_ERROR_META } from "@/shared/lib/query-errors";
import { trpc, trpcClient } from "@/shared/utils/trpc";

import { parseKgToMilli, rangeTitle } from "./die-room-model";
import { useRefreshDieRoom, useRefusal } from "./use-die-room";

/** Whether this plant lets a die be added from the press (`dieRoom.floorOnboarding`). Off means the screens show nothing of it. */
export function useFloorAddOn(): boolean {
  const { data: me } = useMe();
  return readFloorSettings(me?.company?.settings).dieRoom.floorOnboarding;
}

/**
 * "Add the die" for a released run that waits for one: opens the sheet, where one confirm gives the die its
 * record and the run its die. Shown only where the plant switched it on and to `die.onboard` holders.
 */
export function AddDieButton({ runId, size = "md", variant = "secondary", hint = false }: { runId: string; size?: "md" | "lg"; variant?: "primary" | "secondary"; hint?: boolean }) {
  const { t } = useT();
  const on = useFloorAddOn();
  const [open, setOpen] = useState(false);
  if (!on) return null;
  return (
    <Can do="die.onboard">
      <div className="flex min-w-0 flex-col items-start gap-2">
        {hint ? <p className="m-0 text-[16px] leading-6">{t("dieRoom.floor.lockedHint")}</p> : null}
        <Button size={size} variant={variant} onClick={() => setOpen(true)} data-testid="floor-add-open">
          <Plus aria-hidden="true" className="size-4" />
          {t("dieRoom.floor.open")}
        </Button>
      </div>
      {open ? <AddDieSheet runId={runId} onClose={() => setOpen(false)} /> : null}
    </Can>
  );
}

function AddDieSheet({ runId, onClose }: { runId: string; onClose(): void }) {
  const { t } = useT();
  const fmt = useFmt();
  const qc = useQueryClient();
  const refresh = useRefreshDieRoom();
  const refusal = useRefusal();
  const query = useQuery({ ...trpc.dieInstance.floor.sheet.queryOptions({ pressRunId: runId }), staleTime: 0, meta: INLINE_ERROR_META });
  const [marked, setMarked] = useState("");
  const [weight, setWeight] = useState("");
  const [lineId, setLineId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const sent = useRef<{ id: string; body: string } | null>(null);

  const done = async (text: string) => {
    sent.current = null;
    toast.success(text);
    onClose();
    await Promise.all([refresh(), qc.invalidateQueries({ queryKey: trpc.press.pathKey() })]);
  };
  /** The run may have got a die meanwhile: the screen behind the sheet has to say so too. */
  const failed = (e: unknown) => {
    setError(refusal(e));
    void qc.invalidateQueries({ queryKey: trpc.press.pathKey() });
    void query.refetch();
  };
  const add = useMutation({
    // Offline the call must fail and say so, not wait unseen; the same key goes with the next tap.
    networkMode: "always",
    mutationFn: (input: { pressRunId: string; pressLineId?: string; markedNo?: string; kgPer12ftMilli?: number }) => {
      sent.current = requestIdFor(sent.current, input);
      return sendOnce((clientRequestId) => trpcClient.dieInstance.floor.add.mutate({ ...input, clientRequestId }), sent.current.id);
    },
    onSuccess: (r) => done(t(r.already ? "dieRoom.floor.already" : "dieRoom.floor.added", { code: r.code, run: r.runNumber })),
    onError: failed,
  });
  const use = useMutation({
    networkMode: "always",
    mutationFn: (input: { pressRunId: string; pressLineId?: string; dieInstanceId: string }) => trpcClient.dieInstance.floor.use.mutate(input),
    onSuccess: (r) => done(t(r.already ? "dieRoom.floor.already" : "dieRoom.floor.used", { code: r.code, run: r.runNumber })),
    onError: failed,
  });
  const drawing = useMutation({
    mutationFn: () => trpcClient.press.runs.drawing.query({ id: runId }),
    onSuccess: (out) => {
      if (out.url) window.open(out.url, "_blank", "noopener");
      else setError(t("dieRoom.floor.noDrawing"));
    },
    onError: (e) => setError(refusal(e)),
  });

  const data = query.data;
  const busy = add.isPending || use.isPending;
  const typed = data?.next.code === null;
  const unit = sectionUnit(fmt);

  /** The press, when the run has none and the plant has several. Undefined = the server knows it. */
  const press = (): { ok: boolean; pressLineId?: string } => {
    if (!data || data.lines.length < 2) return { ok: true };
    if (lineId) return { ok: true, pressLineId: lineId };
    setError(t("dieRoom.floor.pickPressFirst"));
    return { ok: false };
  };
  const confirm = () => {
    const { ok, pressLineId } = press();
    if (!ok) return;
    if (typed && !marked.trim()) return setError(t("dieRoom.floor.typeNumber"));
    const milli = weight.trim() ? parseKgToMilli(weight.trim()) : undefined;
    if (milli === null) return setError(t("dieRoom.floor.weightBad"));
    setError(null);
    add.mutate({ pressRunId: runId, ...(pressLineId ? { pressLineId } : {}), ...(marked.trim() ? { markedNo: marked.trim() } : {}), ...(milli ? { kgPer12ftMilli: milli } : {}) });
  };
  const take = (dieInstanceId: string) => {
    const { ok, pressLineId } = press();
    if (!ok) return;
    setError(null);
    use.mutate({ pressRunId: runId, dieInstanceId, ...(pressLineId ? { pressLineId } : {}) });
  };

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      dismissible={!busy}
      title={t("dieRoom.floor.title", { run: data?.run.number ?? "" })}
      description={data ? [data.section.code, data.section.name ?? data.section.series].filter(Boolean).join(" · ") : undefined}
      footer={
        data?.run.waiting ? (
          <Button size="lg" loading={add.isPending} disabled={busy} onClick={confirm} data-testid="floor-add-confirm">
            {typed ? t("dieRoom.floor.confirmTyped") : t("dieRoom.floor.confirm", { code: data.next.code ?? "" })}
          </Button>
        ) : undefined
      }
    >
      {query.isError && !data ? (
        <div role="alert">
          <EmptyState
            title={t("dieRoom.floor.loadFailed")}
            action={
              <Button variant="secondary" onClick={() => void query.refetch()}>
                {t("common.retry")}
              </Button>
            }
          />
        </div>
      ) : !data ? (
        <div aria-busy="true" className="flex flex-col gap-3">
          <span className="sr-only">{t("common.loading")}</span>
          <Skeleton className="h-24 rounded-card" />
          <Skeleton className="h-24 rounded-card" />
        </div>
      ) : !data.run.waiting ? (
        <p role="status" className="m-0 text-[16px] leading-6">
          {data.run.dieCode ? t("dieRoom.floor.already", { run: data.run.number, code: data.run.dieCode }) : t("refusal.unknown")}
        </p>
      ) : (
        <div className="flex min-w-0 flex-col gap-4" data-testid="floor-add-sheet">
          {error ? (
            <p role="alert" className="m-0 text-[15px] leading-6 font-medium text-destructive">
              {error}
            </p>
          ) : null}

          <section className="flex min-w-0 flex-col gap-1 rounded-card bg-surface-sunken p-4" data-testid="floor-ideal">
            {data.ideal ? (
              <>
                <h3 className="m-0 text-[14px] leading-5 font-semibold text-muted-foreground">{t("dieRoom.floor.ideal")}</h3>
                <p className="m-0 font-mono text-[17px] leading-6 font-semibold tabular-nums">{rangeTitle(t, fmt, data.ideal)}</p>
                <p className="m-0 text-[13px] leading-5 text-muted-foreground">{t("dieRoom.floor.idealNote")}</p>
              </>
            ) : (
              <p className="m-0 text-[15px] leading-6">{t("dieRoom.floor.noRange")}</p>
            )}
            {data.section.hasDrawing ? (
              <Button variant="ghost" size="md" className="self-start" disabled={drawing.isPending} onClick={() => drawing.mutate()}>
                <FileImage aria-hidden="true" className="size-4" />
                {t("dieRoom.floor.openDrawing")}
              </Button>
            ) : (
              <p className="m-0 text-[13px] leading-5 text-muted-foreground">{t("dieRoom.floor.noDrawing")}</p>
            )}
          </section>

          {data.lines.length > 1 ? (
            <Field label={t("dieRoom.floor.pickPress")}>
              <Select value={lineId} onValueChange={setLineId} options={data.lines.map((l) => ({ value: l.id, label: l.code === l.name ? l.code : `${l.code} · ${l.name}` }))} placeholder={t("dieRoom.floor.pickPressFirst")} />
            </Field>
          ) : null}

          {data.dies.length > 0 ? (
            <section className="flex min-w-0 flex-col gap-2" data-testid="floor-dies-here">
              <h3 className="m-0 text-[15px] leading-6 font-semibold">{t("dieRoom.floor.here")}</h3>
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {data.dies.map((d) => (
                  <li key={d.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-card border border-border px-3 py-2">
                    <span className="min-w-0">
                      <span className="font-mono text-[16px] font-semibold tabular-nums">{d.code}</span>
                      {d.markedNo ? <span className="text-[13px] text-muted-foreground"> · {t("dieRoom.floor.markedIs", { number: d.markedNo })}</span> : null}
                    </span>
                    {d.usable ? (
                      <Button variant="secondary" size="md" loading={use.isPending && use.variables?.dieInstanceId === d.id} disabled={busy} onClick={() => take(d.id)}>
                        {t("dieRoom.floor.useThis", { code: d.code })}
                      </Button>
                    ) : (
                      <Chip tone="neutral" truncate={false}>
                        {t(`dieRoom.status.${d.status}`)}
                      </Chip>
                    )}
                  </li>
                ))}
              </ul>
              <p className="m-0 text-[15px] leading-6">{t("dieRoom.floor.notInList")}</p>
            </section>
          ) : null}

          {data.next.takesPlaceholder ? <p className="m-0 text-[14px] leading-5 text-muted-foreground">{t("dieRoom.floor.takesEntry", { code: data.next.code ?? "" })}</p> : null}

          <Field label={t(typed ? "dieRoom.floor.markedTyped" : "dieRoom.floor.marked")}>
            <TextInput value={marked} onChange={(e) => setMarked(e.currentTarget.value)} maxLength={40} autoCapitalize="characters" autoComplete="off" data-testid="floor-marked" />
          </Field>
          <Field label={t("dieRoom.floor.weight", { unit })}>
            <PlantInput spec={SECTION_KG12} value={weight} onValueChange={setWeight} data-testid="floor-weight" />
          </Field>
        </div>
      )}
    </Sheet>
  );
}
