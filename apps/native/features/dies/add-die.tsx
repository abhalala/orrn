import { readFloorSettings } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Linking, Text, View } from "react-native";

import { Can } from "@/components/can";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Field } from "@/components/ui/field";
import { Sheet } from "@/components/ui/sheet";
import { ErrorBlock, LoadingBlock } from "@/components/ui/state";
import { announce } from "@/lib/a11y";
import { feedback } from "@/lib/feedback";
import { randomId } from "@/lib/random-id";
import { replayKey, sendOnce, type ReplayAttempt } from "@/lib/replay-key";
import { useMe } from "@/utils/me";
import { trpc } from "@/utils/trpc";

import { ChoiceRow } from "./choice-row";
import { parseKgToMilli } from "./copy-model";
import { dieErrorText } from "./errors";
import { rangeLine } from "./tier-fit";
import { useRefreshDieRoom } from "./use-die-write";

/**
 * "Add the die" for a released run that waits for one (`dieRoom.floorOnboarding`): opens the sheet, where one
 * confirm gives the die its record and the run its die. Shown only where the plant switched it on and to
 * `die.onboard` holders. The phone's side of the web's `features/die-room/floor-add.tsx`.
 */
export function AddDieButton({ runId, primary = false }: { runId: string; primary?: boolean }) {
  const { t } = useT();
  const { data: me } = useMe();
  const [open, setOpen] = useState(false);
  if (!readFloorSettings(me?.company?.settings as Record<string, unknown> | null | undefined).dieRoom.floorOnboarding) return null;
  return (
    <Can do="die.onboard">
      <View className="gap-2">
        {primary ? <Text className="font-sans text-[15px] leading-6 text-ink">{t("dieRoom.floor.lockedHint")}</Text> : null}
        <Button size={primary ? "lg" : undefined} variant={primary ? undefined : "secondary"} label={t("dieRoom.floor.open")} onPress={() => setOpen(true)} />
      </View>
      {open ? <AddDieSheet runId={runId} onClose={() => setOpen(false)} /> : null}
    </Can>
  );
}

function AddDieSheet({ runId, onClose }: { runId: string; onClose: () => void }) {
  const { t } = useT();
  const queryClient = useQueryClient();
  const refreshDies = useRefreshDieRoom();
  const query = useQuery({ ...trpc.dieInstance.floor.sheet.queryOptions({ pressRunId: runId }), staleTime: 0 });
  const add = useMutation(trpc.dieInstance.floor.add.mutationOptions());
  const use = useMutation(trpc.dieInstance.floor.use.mutationOptions());
  // One key per content: a lost reply is sent again with it, so the die is never made twice.
  const attempt = useRef<ReplayAttempt>(null);
  const [marked, setMarked] = useState("");
  const [weight, setWeight] = useState("");
  const [lineId, setLineId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const data = query.data;
  const busy = add.isPending || use.isPending;
  const typed = data?.next.code === null;

  const refresh = () => {
    refreshDies();
    void queryClient.invalidateQueries(trpc.press.pathFilter());
  };
  const say = (text: string) => {
    feedback.error();
    setError(text);
  };
  const done = (text: string) => {
    attempt.current = null;
    feedback.success();
    announce(text);
    refresh();
    onClose();
  };
  /** The run may have got a die meanwhile: read it again, so the sheet and the screen behind it say so. */
  const failed = (e: unknown) => {
    say(dieErrorText(t, e));
    refresh();
  };
  /** The press, when the run has none and the plant has several; null = still to pick. */
  const press = (): { pressLineId?: string } | null => {
    if (!data || data.lines.length < 2) return {};
    if (lineId) return { pressLineId: lineId };
    say(t("dieRoom.floor.pickPressFirst"));
    return null;
  };

  async function confirm() {
    const line = press();
    if (!line) return;
    const markedNo = marked.trim();
    if (typed && !markedNo) return say(t("dieRoom.floor.typeNumber"));
    const milli = weight.trim() ? parseKgToMilli(weight.trim()) : undefined;
    if (milli === null) return say(t("dieRoom.floor.weightBad"));
    setError(null);
    const body = { pressRunId: runId, ...line, ...(markedNo ? { markedNo } : {}), ...(milli ? { kgPer12ftMilli: milli } : {}) };
    const next = replayKey(attempt.current, body, randomId);
    attempt.current = next.attempt;
    try {
      const r = await sendOnce((clientRequestId) => add.mutateAsync({ ...body, clientRequestId }), next.id);
      done(t(r.already ? "dieRoom.floor.already" : "dieRoom.floor.added", { code: r.code, run: r.runNumber }));
    } catch (e) {
      failed(e);
    }
  }

  async function take(dieInstanceId: string) {
    const line = press();
    if (!line) return;
    setError(null);
    try {
      const r = await use.mutateAsync({ pressRunId: runId, dieInstanceId, ...line });
      done(t(r.already ? "dieRoom.floor.already" : "dieRoom.floor.used", { code: r.code, run: r.runNumber }));
    } catch (e) {
      failed(e);
    }
  }

  async function openDrawing() {
    try {
      const signed = await queryClient.fetchQuery({ ...trpc.press.runs.drawing.queryOptions({ id: runId }), staleTime: 0 });
      if (signed.url) await Linking.openURL(signed.url);
      else say(t("dieRoom.floor.noDrawing"));
    } catch {
      say(t("native.dies.fileFailed"));
    }
  }

  return (
    <Sheet visible onClose={() => (busy ? undefined : onClose())} title={t("dieRoom.floor.title", { run: data?.run.number ?? "" })}>
      {!data ? (
        query.isError ? (
          <ErrorBlock error={query.error} onRetry={() => void query.refetch()} retrying={query.isRefetching} />
        ) : (
          <LoadingBlock />
        )
      ) : !data.run.waiting ? (
        <Text className="font-sans text-base leading-6 text-ink">
          {data.run.dieCode ? t("dieRoom.floor.already", { run: data.run.number, code: data.run.dieCode }) : t("refusal.unknown")}
        </Text>
      ) : (
        <>
          <Text className="font-sans text-[15px] text-ink-muted">{[data.section.code, data.section.name ?? data.section.series].filter(Boolean).join(" · ")}</Text>

          <View className="gap-1 rounded-card bg-surface-sunken p-4">
            {data.ideal ? (
              <>
                <Text className="font-sans-semibold text-sm text-ink-muted">{t("dieRoom.floor.ideal")}</Text>
                <Text className="font-mono-semibold text-[17px] text-ink">{rangeLine(t, data.ideal)}</Text>
                <Text className="font-sans text-sm text-ink-muted">{t("dieRoom.floor.idealNote")}</Text>
              </>
            ) : (
              <Text className="font-sans text-[15px] leading-6 text-ink">{t("dieRoom.floor.noRange")}</Text>
            )}
            {data.section.hasDrawing ? (
              <Button variant="secondary" className="mt-2" label={t("dieRoom.floor.openDrawing")} onPress={() => void openDrawing()} />
            ) : (
              <Text className="font-sans text-sm text-ink-muted">{t("dieRoom.floor.noDrawing")}</Text>
            )}
          </View>

          {data.lines.length > 1 ? (
            <View accessibilityRole="radiogroup" accessibilityLabel={t("dieRoom.floor.pickPress")} className="gap-2">
              <Text className="font-sans-medium text-sm text-ink">{t("dieRoom.floor.pickPress")}</Text>
              {data.lines.map((l) => (
                <ChoiceRow key={l.id} label={l.code} detail={l.name === l.code ? undefined : l.name} selected={lineId === l.id} onPress={() => setLineId(l.id)} />
              ))}
            </View>
          ) : null}

          {data.dies.length > 0 ? (
            <View className="gap-2">
              <Text accessibilityRole="header" className="font-sans-semibold text-base text-ink">
                {t("dieRoom.floor.here")}
              </Text>
              {data.dies.map((d) => (
                <View key={d.id} className="flex-row flex-wrap items-center justify-between gap-2 rounded-card border border-hairline px-3 py-2">
                  <View className="min-w-0 shrink">
                    <Text className="font-mono-semibold text-base text-ink">{d.code}</Text>
                    {d.markedNo ? <Text className="font-sans text-sm text-ink-muted">{t("dieRoom.floor.markedIs", { number: d.markedNo })}</Text> : null}
                  </View>
                  {d.usable ? (
                    <Button variant="secondary" label={t("dieRoom.floor.useThis", { code: d.code })} loading={use.isPending && use.variables?.dieInstanceId === d.id} disabled={busy} onPress={() => void take(d.id)} />
                  ) : (
                    <Chip tone="neutral" label={t(`dieRoom.status.${d.status}`)} />
                  )}
                </View>
              ))}
              <Text className="font-sans text-[15px] leading-6 text-ink">{t("dieRoom.floor.notInList")}</Text>
            </View>
          ) : null}

          {data.next.takesPlaceholder ? <Text className="font-sans text-sm text-ink-muted">{t("dieRoom.floor.takesEntry", { code: data.next.code ?? "" })}</Text> : null}

          <Field label={t(typed ? "dieRoom.floor.markedTyped" : "dieRoom.floor.marked")} value={marked} onChangeText={setMarked} maxLength={40} autoCapitalize="characters" autoCorrect={false} mono />
          <Field label={t("dieRoom.floor.weight", { unit: t("units.kgPer12ft") })} value={weight} onChangeText={setWeight} keyboardType="decimal-pad" mono />

          {error ? (
            <Text accessibilityRole="alert" accessibilityLiveRegion="polite" className="rounded-input bg-tone-red-tint px-4 py-3 font-sans-medium text-[15px] leading-6 text-tone-red-ink">
              {error}
            </Text>
          ) : null}
          <Button
            size="lg"
            label={typed ? t("dieRoom.floor.confirmTyped") : t("dieRoom.floor.confirm", { code: data.next.code ?? "" })}
            loading={add.isPending}
            loadingLabel={t("common.saving")}
            disabled={busy}
            onPress={() => void confirm()}
          />
        </>
      )}
    </Sheet>
  );
}
