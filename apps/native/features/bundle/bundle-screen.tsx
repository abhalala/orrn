import { bundleTone, type BundleStatus } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useMemo, useState } from "react";
import { Text, View } from "react-native";

import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { HowToButton } from "@/components/ui/how-to-button";
import { ListRow } from "@/components/ui/list-row";
import { PageHeader } from "@/components/ui/page-header";
import { Screen } from "@/components/ui/screen";
import { ErrorBlock, LoadingBlock } from "@/components/ui/state";
import { StatusBlock } from "@/components/ui/status-block";
import { BundleAgeing } from "@/features/ageing/bundle-ageing";
import { CandidateList } from "@/features/scan/bundle-choice";
import { bundleHref, needsResolve } from "@/features/scan/scan-flow";
import { useRefresh } from "@/features/stock/use-refresh";
import { announce } from "@/lib/a11y";
import { feedback } from "@/lib/feedback";
import { useFormat } from "@/lib/use-format";
import { can, useMe } from "@/utils/me";
import { trpc } from "@/utils/trpc";

import { AddToDispatchSheet } from "./add-to-dispatch-sheet";
import { BundleFacts } from "./facts";
import { canReprint, printErrorKey } from "./reprint";
import { NoticeBanner, type BundleNotice } from "./notice";
import { saleLine } from "./sale";
import { buildTimeline } from "./timeline";
import { BundleTimeline } from "./timeline-view";
import { TransitionSheet } from "./transition-sheet";

function useBundleBySerial(serial: string, enabled: boolean) {
  return useQuery({ ...trpc.bundle.getBySerial.queryOptions({ serial }), enabled });
}

function errorCode(error: unknown): unknown {
  return (error as { data?: { code?: unknown } } | null)?.data?.code;
}

/**
 * `/b/<serial>`: what a label QR and a scan open. The code can be any printed
 * format (plant number `26I4086`, old month-only `J540`, legacy id, `BG-`
 * serial): a stored number is read straight away; the others are resolved
 * first (`resolve.byCode`), and a number that fits several bundles asks which.
 * A list in the app that knows the bundle passes its `id`, so a shared number never asks there.
 */
export function BundleScreen() {
  const { t } = useT();
  const router = useRouter();
  const raw = useLocalSearchParams<{ serial: string; id?: string }>();
  const serial = Array.isArray(raw.serial) ? raw.serial[0]! : raw.serial;
  const linkedId = (Array.isArray(raw.id) ? raw.id[0] : raw.id) || undefined;
  const old = linkedId === undefined && needsResolve(serial);
  const stored = useBundleBySerial(serial, linkedId === undefined && !old);
  // The server refuses a stored number two bundles share: ask which, like an old number.
  const needs = old || (linkedId === undefined && stored.isError && errorCode(stored.error) === "BAD_REQUEST");

  const resolved = useQuery({ ...trpc.resolve.byCode.queryOptions({ code: serial }), enabled: needs });
  const hit = resolved.data;
  const id = linkedId ?? (needs && hit?.kind === "bundle" ? hit.bundleId : undefined);
  const byId = useQuery({ ...trpc.bundle.getBundle.queryOptions({ id: id ?? "" }), enabled: id !== undefined });
  const detail = id === undefined ? stored : byId;
  const { refreshing, onRefresh } = useRefresh([resolved.refetch, detail.refetch]);
  const [notice, setNotice] = useState<BundleNotice | null>(null);

  const title = <Stack.Screen options={{ title: t("bundle.title", { serial }) }} />;

  if (needs && resolved.isPending) return <Screen>{title}<LoadingBlock /></Screen>;
  if (needs && resolved.isError) {
    return (
      <Screen>
        {title}
        <ErrorBlock error={resolved.error} onRetry={() => void resolved.refetch()} retrying={resolved.isFetching} />
      </Screen>
    );
  }
  if (needs && hit?.kind === "ambiguous") {
    return (
      <Screen>
        {title}
        <PageHeader title={t("bundle.ambiguousTitle")} subtitle={t("bundle.ambiguousBody", { code: serial })} />
        <CandidateList label={t("bundle.ambiguousTitle")} candidates={hit.candidates} onPick={(c) => router.replace(bundleHref({ id: c.bundleId, serial: c.serial ?? c.number }))} />
      </Screen>
    );
  }
  const notFound = (needs && hit?.kind === "not_found") || (detail.isError && errorCode(detail.error) === "NOT_FOUND");
  if (notFound) {
    return (
      <Screen>
        {title}
        <EmptyState title={t("errors.notFoundInCompany")} body={serial} actionLabel={t("errors.goToday")} onAction={() => router.replace("/today")} />
      </Screen>
    );
  }
  if (detail.isError && !detail.data) {
    return (
      <Screen>
        {title}
        <ErrorBlock error={detail.error} onRetry={() => void detail.refetch()} retrying={detail.isFetching} />
      </Screen>
    );
  }
  if (!detail.data) return <Screen>{title}<LoadingBlock /></Screen>;

  return (
    <BundleDetail
      data={detail.data}
      notice={notice}
      onNotice={setNotice}
      refreshing={refreshing}
      onRefresh={onRefresh}
      refetch={() => void detail.refetch()}
    />
  );
}

type DetailData = NonNullable<ReturnType<typeof useBundleBySerial>["data"]>;

function BundleDetail({
  data,
  notice,
  onNotice,
  refreshing,
  onRefresh,
  refetch,
}: {
  data: DetailData;
  notice: BundleNotice | null;
  onNotice: (n: BundleNotice | null) => void;
  refreshing: boolean;
  onRefresh: () => void;
  refetch: () => void;
}) {
  const { t } = useT();
  const router = useRouter();
  const fmt = useFormat();
  const { bundle, die, group, activeDispatch, events, sale } = data;
  const [addOpen, setAddOpen] = useState(false);
  const [transitionOpen, setTransitionOpen] = useState(false);
  const timeline = useMemo(() => buildTimeline(events, bundle, sale), [events, bundle, sale]);
  const section = die ? [die.series, die.sectionCode].filter(Boolean).join(" ") : null;
  const sub = [sale ? saleLine(t, sale, fmt.day) : null, section, die?.name].filter(Boolean).join(" · ");
  const status: BundleStatus = bundle.status;
  const { data: me } = useMe();
  const transitionTo = status === "available" ? "void" : status === "void" ? "available" : null;
  const canAdd = status === "available" && can(me, "dispatch.addBundle");
  const canTransition = transitionTo !== null && can(me, transitionTo === "void" ? "bundle.void" : "bundle.restore");
  const packedAt = [fmt.day(bundle.createdAt), fmt.time(bundle.createdAt)].filter(Boolean).join(", ");
  // Reprint goes through the plant's print service (`spool.printBundleLabel`); the person who may print sees the button.
  const reprint = useMutation(trpc.spool.printBundleLabel.mutationOptions());
  const [printNote, setPrintNote] = useState<{ ok: boolean; text: string } | null>(null);
  const canPrint = canReprint(status) && can(me, "spool.create_jobs");
  const printLabel = async () => {
    // A second tap while the first label is still going to the printer must not print another.
    if (reprint.isPending) return;
    setPrintNote(null);
    try {
      await reprint.mutateAsync({ bundleId: bundle.id, reprint: true });
      feedback.success();
      announce(t("pack.detail.labelSent"));
      setPrintNote({ ok: true, text: t("pack.detail.labelSent") });
    } catch (error) {
      const text = t(printErrorKey(error));
      feedback.error();
      announce(text, { shownInLiveRegion: true });
      setPrintNote({ ok: false, text });
    }
  };

  const done = (next: BundleNotice) => {
    onNotice(next);
    refetch();
  };

  return (
    <Screen onRefresh={onRefresh} refreshing={refreshing}>
      <Stack.Screen options={{ title: t("bundle.title", { serial: bundle.serial }) }} />
      {notice ? (
        <NoticeBanner
          notice={notice}
          actionLabel={notice.dispatchId ? t("bundle.openDispatchPlain") : undefined}
          onAction={notice.dispatchId ? () => router.push(`/dispatch/${encodeURIComponent(notice.dispatchId!)}`) : undefined}
        />
      ) : null}

      <StatusBlock tone={bundleTone(status)} title={sale?.beforeOrrn ? t("bundle.sale.before") : t(`status.bundle.${status}`)} meta={sub || undefined} value={bundle.serial} />

      {activeDispatch ? (
        <ListRow title={t("bundle.inDispatch", { code: activeDispatch.code })} accessibilityHint={t("bundle.openDispatchPlain")} onPress={() => router.push(`/dispatch/${encodeURIComponent(activeDispatch.id)}`)} />
      ) : null}

      {canAdd || canTransition || canPrint ? (
        <View accessibilityLabel={t("bundle.actionsLabel")} className="gap-2">
          {canAdd ? <Button size="lg" label={t("bundle.addToDispatch")} onPress={() => setAddOpen(true)} /> : null}
          {canPrint ? <Button variant="secondary" label={t("bundle.reprint")} loading={reprint.isPending} onPress={() => void printLabel()} /> : null}
          {printNote ? (
            <Text accessibilityLiveRegion="polite" className={printNote.ok ? "font-sans-medium text-[15px] text-tone-green-ink" : "font-sans-medium text-[15px] text-destructive"}>
              {printNote.text}
            </Text>
          ) : null}
          {canTransition ? (
            <Button variant="secondary" label={t(transitionTo === "void" ? "bundle.void" : "bundle.restore")} onPress={() => setTransitionOpen(true)} />
          ) : null}
        </View>
      ) : null}

      <BundleFacts
        bundle={bundle}
        die={die}
        group={group}
        packedAt={packedAt}
        extras={{ band: data.band, range12ft: data.range12ft, location: data.location, dieCopy: data.dieCopy, cast: data.cast, order: data.order, packedFor: data.packedFor, sale }}
      />
      <BundleAgeing bundleId={bundle.id} />
      <BundleTimeline entries={timeline} activeDispatch={activeDispatch} />

      <View className="flex-row flex-wrap gap-x-2">
        <HowToButton slug="reprint-label" label={t("bundle.howToReprint")} />
        <HowToButton slug="void-bundle" label={t("bundle.howToVoid")} />
      </View>

      {canAdd ? <AddToDispatchSheet visible={addOpen} onClose={() => setAddOpen(false)} bundleId={bundle.id} serial={bundle.serial} onDone={done} /> : null}
      {canTransition && transitionTo ? (
        <TransitionSheet visible={transitionOpen} onClose={() => setTransitionOpen(false)} bundleId={bundle.id} to={transitionTo} onDone={done} />
      ) : null}
    </Screen>
  );
}
