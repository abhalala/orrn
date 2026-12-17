import Feather from "@expo/vector-icons/Feather";
import { useT } from "@orrn/i18n";
import { cn } from "@orrn/ui/lib/utils";
import { useMutation } from "@tanstack/react-query";
import { CameraView, useCameraPermissions } from "expo-camera";
import { useIsFocused, useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Linking, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Field } from "@/components/ui/field";
import { ScreenTitle } from "@/components/ui/screen-title";
import { LoadingBlock } from "@/components/ui/state";
import { announce } from "@/lib/a11y";
import { toEntering } from "@/lib/entering";
import { feedback } from "@/lib/feedback";
import { popEntering } from "@/lib/motion";
import { randomId } from "@/lib/random-id";
import { replayKey, sendOnce, type ReplayAttempt } from "@/lib/replay-key";
import { isSpeechOn, setSpeechOn, speakResult } from "@/lib/speak";
import type { ScanResultKind } from "@/lib/speech";
import { AnimatedView } from "@/lib/nativewind-interop";
import { useReduceMotion } from "@/lib/reduced-motion";
import { writeFailureKind } from "@/lib/request-timeout";
import { saveErrorText } from "@/lib/save-error";
import { useThemeColor } from "@/lib/theme";
import { reachableTabs, tabSetFor } from "@/lib/nav";
import { can, useMe } from "@/utils/me";
import { queryClient, trpc } from "@/utils/trpc";

import { copyCodeQuery, copyIdFromLink, looksLikeCopyCode, mayBeDieNumber } from "@/features/dies/copy-model";
import { queuedRunFor } from "@/features/press/press-model";

import { CapacityBanner } from "@/features/dispatch/capacity-banner";
import { overCapacityLine } from "@/features/dispatch/capacity";

import { CandidateList } from "./bundle-choice";
import { createDeduper } from "./dedupe";
import { addOutcome, addWarningText, renderScanMessage, scanErrorKey, type AddBundlesReport, type CapacityReport } from "./outcome";
import {
  bundleHref,
  bundlesOf,
  choiceCode,
  dedupeKey,
  lookupTarget,
  needsResolve,
  numberQuestion,
  pushScanLog,
  readSerial,
  scanLogEntry,
  scanMode,
  type Candidate,
  type ResolveHit,
  type ScanLogEntry,
  type ScanLogKind,
} from "./scan-flow";

type DieMatch = { kind: "die" | "section"; id: string; code: string };
type DieChoice = DieMatch & { of: string | null };
type LineTone = "progress" | "success" | "neutral" | "error";
type Line = { id: number; tone: LineTone; message: string; serial?: string };

const LINE_ICON = { progress: "loader", success: "check-circle", neutral: "info", error: "alert-circle" } as const;
const LINE_TEXT: Record<LineTone, string> = {
  progress: "text-ink-muted",
  success: "text-tone-green-ink",
  neutral: "text-ink",
  error: "text-destructive",
};
const LOG_TONE = { added: "green", already: "neutral", rejected: "red", notFound: "amber", opened: "blue", error: "red" } as const;

/**
 * The Scan tab. Lookup mode (no params): a read opens the bundle page.
 * Dispatch mode (`dispatchId` and `code` params, set by the dispatch screen):
 * every read is added to that building dispatch, and the screen stays open
 * with a running count until "Done scanning". The camera and the typed entry
 * feed one handler; the camera is paused whenever the tab is not in front.
 */
export function ScanView() {
  const { t, locale } = useT();
  const router = useRouter();
  const params = useLocalSearchParams<{ dispatchId?: string; code?: string }>();
  const mode = useMemo(() => scanMode(params), [params]);
  const focused = useIsFocused();
  const reduceMotion = useReduceMotion();
  const ink = useThemeColor("foreground");

  const [torch, setTorch] = useState(false);
  const [cameraOn, setCameraOn] = useState(true);
  const [line, setLine] = useState<Line | null>(null);
  const [candidates, setCandidates] = useState<{ typed: string; list: Candidate[] } | null>(null);
  // A number that is both a section and a die, or two dies: the person picks (`resolve.dieCode`).
  const [dieChoices, setDieChoices] = useState<readonly DieChoice[] | null>(null);
  const [log, setLog] = useState<ScanLogEntry[]>([]);
  const [count, setCount] = useState(0);
  const [lastAdded, setLastAdded] = useState<string | null>(null);
  const [typed, setTyped] = useState("");
  const [capacity, setCapacity] = useState<CapacityReport | null>(null);
  // A bundle with no order line, refused: the office may add it anyway (D12). The floor scan never lifts it.
  const [unassigned, setUnassigned] = useState<string | null>(null);
  // A die whose owner is not named yet ("Setting up"): one tap sends it to this dispatch's customer.
  const [askOwner, setAskOwner] = useState<{ serial: string; customer: string } | null>(null);
  const [speaking, setSpeaking] = useState(isSpeechOn);
  const attempt = useRef<ReplayAttempt>(null);

  const dedupe = useMemo(() => createDeduper(), []);
  const seq = useRef(0);
  const countRef = useRef(0);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // A die label opens the copy card only for people who can open the Dies screens; for anyone else it is just a bundle lookup.
  const { data: me } = useMe();
  const diesRef = useRef(false);
  diesRef.current = reachableTabs(me).includes("dies");
  // The press role's die label opens that copy's queued run, never the card: the phone does not start runs.
  const pressRef = useRef(false);
  pressRef.current = tabSetFor(me) === "press" && reachableTabs(me).includes("press");
  // Reads are handled one after another, in the order they were made, so a quick burst never races itself on the server.
  const queue = useRef<Promise<void>>(Promise.resolve());

  // The floor scan (`dispatch.scan`) never lifts "not on a sales order"; the office's add path does, on request.
  const scan = useMutation(trpc.dispatch.scan.mutationOptions());
  const scanRef = useRef(scan);
  scanRef.current = scan;
  const addOffice = useMutation(trpc.dispatch.addBundlesBySerial.mutationOptions());
  const addOfficeRef = useRef(addOffice);
  addOfficeRef.current = addOffice;
  const canAddAnyway = can(me, "order.manage");
  const localeRef = useRef(locale);
  localeRef.current = locale;

  // Leaving the tab: torch off, and the same label may be read again when the person comes back.
  useEffect(() => {
    if (!focused) {
      setTorch(false);
      dedupe.reset();
    }
  }, [focused, dedupe]);

  // A different dispatch (or lookup) starts a fresh count.
  const modeKey = mode.kind === "dispatch" ? mode.dispatchId : "lookup";
  useEffect(() => {
    countRef.current = 0;
    setCount(0);
    setLastAdded(null);
    setLine(null);
    setCandidates(null);
    setDieChoices(null);
    setLog([]);
    setCapacity(null);
    setUnassigned(null);
    attempt.current = null;
  }, [modeKey]);

  const remember = useCallback((serial: string, kind: ScanLogKind) => {
    setLog((list) => pushScanLog(list, scanLogEntry({ serial, kind }, ++seq.current)));
  }, []);

  const fail = useCallback((id: number, message: string, serial?: string, kind: ScanResultKind = "error") => {
    feedback.error();
    announce(serial ? `${message}. ${serial}` : message, { shownInLiveRegion: true });
    setLine({ id, tone: "error", message, serial });
    // A refusal is said aloud in the app language, so a clerk watching the truck hears it.
    speakResult(kind, message, localeRef.current);
  }, []);

  const resolveCode = useCallback(
    (code: string) => queryClient.fetchQuery({ ...trpc.resolve.byCode.queryOptions({ code }), staleTime: 0 }) as Promise<ResolveHit>,
    [],
  );

  const refreshDispatches = useCallback(() => {
    void queryClient.invalidateQueries(trpc.dispatch.pathFilter());
    void queryClient.invalidateQueries(trpc.bundle.pathFilter());
  }, []);

  /** Every section and die with this number. A failed read is no match: the bundle lookup reports the network. */
  const findDies = useCallback(async (raw: string): Promise<DieChoice[]> => {
    try {
      const matches = await queryClient.fetchQuery({ ...trpc.resolve.dieCode.queryOptions({ code: copyCodeQuery(raw).toUpperCase() }), staleTime: 0 });
      return matches.map((m) => ({ kind: m.kind, id: m.id, code: m.code, of: m.kind === "die" ? m.sectionLabel : m.name }));
    } catch {
      return [];
    }
  }, []);

  /** Asks which one a number means: the bundles and the dies that carry it, all of them. */
  const ask = useCallback(
    (id: number, serial: string, bundles: readonly Candidate[], dies: readonly DieChoice[]) => {
      const q = numberQuestion(bundles, dies);
      const message = q.dies ? `${t(q.key, { code: serial })}. ${t("dieRoom.lookup.body")}` : t(q.key);
      setLine({ id, tone: "neutral", message, ...(q.dies ? {} : { serial }) });
      announce(message, { shownInLiveRegion: true });
      setCandidates(q.bundles ? { typed: serial, list: q.bundles } : null);
      setDieChoices(q.dies);
    },
    [t],
  );

  const lookup = useCallback(
    async (id: number, serial: string, orDie?: () => Promise<boolean>) => {
      setLine({ id, tone: "progress", message: t("ui.searching") });
      try {
        const target = lookupTarget(await resolveCode(serial));
        if (target.kind === "open") {
          feedback.success();
          announce(t("bundle.title", { serial }), { shownInLiveRegion: false });
          remember(serial, "opened");
          setLine(null);
          router.push(target.href);
        } else if (target.kind === "choose") {
          ask(id, serial, target.candidates, orDie && mayBeDieNumber(serial) ? await findDies(serial) : []);
        } else if (!(await orDie?.())) {
          remember(serial, "notFound");
          fail(id, t(target.key), serial);
        }
      } catch (error) {
        remember(serial, "error");
        fail(id, t(scanErrorKey(error, "lookup")), serial);
      }
    },
    [ask, fail, findDies, remember, resolveCode, router, t],
  );

  const addToDispatch = useCallback(
    async (id: number, scanned: string, dispatchId: string, opts: { allowUnassigned?: boolean; confirmUnknownOwner?: boolean } = {}) => {
      let serial = scanned;
      setLine({ id, tone: "progress", message: t("scan.continuous.adding", { serial }) });
      setUnassigned(null);
      setAskOwner(null);
      const confirm = opts.confirmUnknownOwner ? { confirmUnknownOwner: true } : {};
      try {
        // Old month-only numbers and legacy ids: find the bundle's own number first.
        if (needsResolve(serial)) {
          const hit = await resolveCode(serial);
          if (hit.kind === "ambiguous") {
            setLine({ id, tone: "neutral", message: t("scan.ambiguous"), serial });
            announce(t("scan.ambiguous"), { shownInLiveRegion: true });
            setCandidates({ typed: serial, list: hit.candidates });
            return;
          }
          if (hit.kind === "not_found") {
            remember(serial, "notFound");
            fail(id, t("scan.notFound"), serial, "notFound");
            return;
          }
          serial = hit.number;
        }
        // BACKLOG 50: one key per scanned code. A lost reply is sent once more with it and never adds twice.
        const next = replayKey(attempt.current, { dispatchId, serial, allowUnassigned: !!opts.allowUnassigned, ...confirm }, randomId);
        attempt.current = next.attempt;
        const report = (await sendOnce(
          (clientRequestId) =>
            opts.allowUnassigned
              ? addOfficeRef.current.mutateAsync({ id: dispatchId, serials: [serial], allowUnassigned: true, ...confirm, clientRequestId })
              : scanRef.current.mutateAsync({ id: dispatchId, serials: [serial], ...confirm, clientRequestId }),
          next.id,
        )) as AddBundlesReport;
        attempt.current = null;
        if (report.capacity) setCapacity(report.capacity);
        const outcome = addOutcome(report, serial);
        switch (outcome.kind) {
          case "added": {
            countRef.current += 1;
            setCount(countRef.current);
            setLastAdded(outcome.serial);
            feedback.success();
            const noOrder = outcome.noOrder || !!opts.allowUnassigned;
            const added = noOrder ? t("scan.continuous.addedNoOrder", { serial: outcome.serial }) : t("scan.continuous.added", { serial: outcome.serial });
            // Q36 off band and pl-flow 61 over tolerance: added, but a manager has to approve (said aloud too).
            const warn = addWarningText(t, report, outcome.serial);
            announce(`${added}. ${t("scan.continuous.count", { count: countRef.current })}${warn ? `. ${warn}` : ""}`, { shownInLiveRegion: true });
            setLine({ id, tone: "success", message: warn ? `${added}. ${warn}` : added, serial: outcome.serial });
            remember(outcome.serial, "added");
            // A scan that tips the truck over its capacity says so, aloud too.
            const over = overCapacityLine(report.capacity);
            if (over) speakResult("rejected", t(over.key, over.vars), localeRef.current);
            refreshDispatches();
            break;
          }
          case "already":
            // Calm: a second read of a bundle already on the list is not an error.
            announce(t("scan.continuous.already"), { shownInLiveRegion: true });
            setLine({ id, tone: "neutral", message: t("scan.continuous.already"), serial: outcome.serial });
            remember(outcome.serial, "already");
            break;
          case "rejected":
            remember(outcome.serial, "rejected");
            fail(id, renderScanMessage(t, outcome.message), outcome.serial, "rejected");
            if (outcome.code === "ambiguous" && outcome.candidates?.length) {
              const list = outcome.choices?.length ? outcome.choices : outcome.candidates.map((number) => ({ bundleId: number, number, year: 0 }));
              setCandidates({ typed: serial, list });
            }
            if (outcome.code === "unassigned") setUnassigned(outcome.serial);
            // The code that was sent: a sold bundle may share the number.
            if (outcome.confirmFor) setAskOwner({ serial, customer: outcome.confirmFor });
            break;
          case "notFound":
            remember(outcome.serial, "notFound");
            fail(id, t("scan.notFound"), outcome.serial, "notFound");
            break;
        }
      } catch (error) {
        remember(serial, "error");
        // A save that did not answer may have gone through: say so, never retry on the person's behalf.
        const message = writeFailureKind(error) === "unsure" ? saveErrorText(t, error).body : t(scanErrorKey(error, "dispatch"));
        fail(id, message, serial, "error");
        if (writeFailureKind(error) === "unsure") refreshDispatches();
      }
    },
    [fail, refreshDispatches, remember, resolveCode, t],
  );

  /**
   * Opens one match of a die number: a copy's card (the press role: its queued run) or the section's page.
   */
  const openMatch = useCallback(
    async (id: number, match: DieMatch) => {
      const { id: copyId, code } = match;
      if (match.kind === "section") {
        feedback.success();
        announce(t("dieRoom.lookup.section", { code }), { shownInLiveRegion: false });
        remember(code, "opened");
        setLine(null);
        router.push({ pathname: "/more/dies/[id]", params: { id: copyId } });
        return;
      }
      {
        if (pressRef.current) {
          // Press role: the copy's queued run (or the one with its die issued). Nothing here starts it.
          try {
            const runs = await queryClient.fetchQuery({
              ...trpc.press.runs.list.queryOptions({ dieInstanceId: copyId, status: ["queued", "die_issued"], limit: 10 }),
              staleTime: 0,
            });
            const run = queuedRunFor(runs.items);
            if (run) {
              feedback.success();
              announce(t("native.press.scanOpened", { number: run.number }), { shownInLiveRegion: false });
              remember(code, "opened");
              setLine(null);
              router.push({ pathname: "/press/run/[id]", params: { id: run.id } } as never);
              return;
            }
            // No run waits for this copy: say so, then show the card (read only) rather than nothing.
            announce(t("native.press.scanNoRun"), { shownInLiveRegion: true });
            setLine({ id, tone: "neutral", message: t("native.press.scanNoRun"), serial: code });
          } catch {
            // The run lookup failed: the card below still opens.
          }
        }
        feedback.success();
        announce(t("dieRoom.card.title"), { shownInLiveRegion: false });
        remember(code, "opened");
        if (!pressRef.current) setLine(null);
        router.push({ pathname: "/dies/[id]", params: { id: copyId } });
      }
    },
    [remember, router, t],
  );

  /**
   * Lookup mode, die room: a die copy label (a card link, or a code like 12170-2) opens the copy's card.
   * A number that names several things (section 12170-2 beside the second die of 12170) opens none of
   * them: every match is shown and the person picks. False: no die has this number.
   */
  const openDieCopy = useCallback(
    async (id: number, raw: string, afterBundle = false): Promise<boolean> => {
      const linked = copyIdFromLink(raw);
      if (linked) {
        await openMatch(id, { kind: "die", id: linked, code: linked });
        return true;
      }
      const code = copyCodeQuery(raw).toUpperCase();
      // A typed die number or a plain section number could be a bundle: those are tried after the bundle lookup.
      if (afterBundle ? looksLikeCopyCode(code) || !mayBeDieNumber(code) : !looksLikeCopyCode(code)) return false;
      const matches = await findDies(code);
      if (matches.length === 0) return false;
      if (matches.length === 1) {
        setLine({ id, tone: "progress", message: t("ui.searching") });
        await openMatch(id, matches[0]!);
        return true;
      }
      const read = readSerial(raw);
      const hit: ResolveHit = read.kind === "serial" ? await resolveCode(read.serial).catch(() => ({ kind: "not_found" as const })) : { kind: "not_found" };
      ask(id, code, bundlesOf(hit), matches);
      return true;
    },
    [ask, findDies, openMatch, resolveCode, t],
  );

  const handle = useCallback(
    async (raw: string) => {
      const id = ++seq.current;
      if (modeRef.current.kind === "lookup" && diesRef.current && (await openDieCopy(id, raw))) return;
      const read = readSerial(raw);
      if (read.kind === "unrecognised") {
        fail(id, t("scan.unrecognised"));
        return;
      }
      const current = modeRef.current;
      if (current.kind === "dispatch") await addToDispatch(id, read.serial, current.dispatchId);
      else await lookup(id, read.serial, diesRef.current ? () => openDieCopy(id, raw, true) : undefined);
    },
    [addToDispatch, fail, lookup, openDieCopy, t],
  );

  const onScan = useCallback(
    (raw: string) => {
      setCandidates(null);
      setDieChoices(null);
      // One read that throws must never stall the ones queued behind it.
      queue.current = queue.current.then(() => handle(raw)).catch(() => undefined);
    },
    [handle],
  );

  // The camera reads the label on every frame: one read per label per 1.5 s, and none while the tab is not in front.
  const onDetect = useCallback(
    (raw: string) => {
      const value = raw.trim();
      if (!value) return;
      if (!dedupe.accept(dedupeKey(value))) return;
      onScan(value);
    },
    [dedupe, onScan],
  );

  const submitTyped = () => {
    const value = typed.trim();
    if (!value) return;
    setTyped("");
    // Typed entries are deliberate: they skip the de-dupe.
    onScan(value);
  };

  const addAnyway = () => {
    const serial = unassigned;
    const current = modeRef.current;
    if (!serial || current.kind !== "dispatch") return;
    setUnassigned(null);
    const id = ++seq.current;
    queue.current = queue.current.then(() => addToDispatch(id, serial, current.dispatchId, { allowUnassigned: true })).catch(() => undefined);
  };

  const sendUnknownOwner = () => {
    const ask = askOwner;
    const current = modeRef.current;
    if (!ask || current.kind !== "dispatch") return;
    setAskOwner(null);
    const id = ++seq.current;
    queue.current = queue.current.then(() => addToDispatch(id, ask.serial, current.dispatchId, { confirmUnknownOwner: true })).catch(() => undefined);
  };

  const pick = (c: Candidate) => {
    const code = choiceCode(c, candidates?.typed ?? "");
    setCandidates(null);
    setDieChoices(null);
    if (mode.kind === "dispatch") onScan(code);
    else router.push(bundleHref({ id: c.bundleId, serial: c.serial ?? c.number }));
  };

  const done = () => {
    const dispatchId = mode.kind === "dispatch" ? mode.dispatchId : null;
    router.setParams({ dispatchId: undefined, code: undefined });
    if (dispatchId) router.navigate({ pathname: "/dispatch/[id]", params: { id: dispatchId } });
  };

  const title = mode.kind === "dispatch" && mode.code ? t("scan.continuous.title", { code: mode.code }) : t("scan.title");
  const logWord: Record<ScanLogKind, string> = {
    added: t("scan.continuous.result.added"),
    already: t("scan.continuous.result.already"),
    rejected: t("scan.continuous.result.rejected"),
    notFound: t("scan.continuous.result.notFound"),
    opened: t("native.scan.opened"),
    error: t("native.scan.failed"),
  };

  return (
    <SafeAreaView className="flex-1 bg-canvas" edges={["top", "left", "right"]}>
      <ScrollView contentContainerClassName="gap-4 px-4 pb-12 pt-4" keyboardShouldPersistTaps="handled">
        <View className="w-full max-w-[720px] gap-4 self-center">
          <ScreenTitle>{title}</ScreenTitle>

          {mode.kind === "dispatch" ? (
            <AnimatedView
              key={count}
              entering={count > 0 ? toEntering(popEntering(reduceMotion)) : undefined}
              accessible
              accessibilityLabel={t("scan.continuous.count", { count })}
              className={cn("min-h-[88px] flex-row flex-wrap items-end justify-between gap-x-4 gap-y-1 rounded-block p-[18px]", count > 0 ? "bg-tone-green" : "border border-hairline bg-surface")}
            >
              <Text className={cn("font-display-extrabold text-[34px] leading-[46px]", count > 0 ? "text-tone-green-on" : "text-ink")}>
                {t("scan.continuous.count", { count })}
              </Text>
              {lastAdded ? <Text className="shrink font-mono-semibold text-[15px] text-tone-green-on">{lastAdded}</Text> : null}
            </AnimatedView>
          ) : null}

          {mode.kind === "dispatch" ? <CapacityBanner capacity={capacity} /> : null}

          <CameraPanel focused={focused} cameraOn={cameraOn} torch={torch} onDetect={onDetect} onToggleCamera={() => setCameraOn((v) => !v)} onToggleTorch={() => setTorch((v) => !v)} ink={ink} />

          <View accessibilityLiveRegion="polite" className="min-h-6">
            {line ? (
              <View key={line.id} className="flex-row items-start gap-2">
                <Feather name={LINE_ICON[line.tone]} size={18} color={ink} importantForAccessibility="no" />
                <Text className={cn("min-w-0 flex-1 font-sans-semibold text-[15px] leading-6", LINE_TEXT[line.tone])}>
                  {line.message}
                  {line.serial ? <Text className="font-mono text-ink-muted">{`  ${line.serial}`}</Text> : null}
                </Text>
              </View>
            ) : null}
          </View>

          {unassigned && canAddAnyway ? (
            <View className="gap-2">
              <Button variant="secondary" size="lg" label={t("scan.continuous.addAnyway")} onPress={addAnyway} />
              <Text className="font-sans text-sm text-ink-muted">{t("scan.continuous.addAnywayHint")}</Text>
            </View>
          ) : null}

          {askOwner ? <Button variant="secondary" size="lg" testID="send-unknown-owner" label={t("scan.continuous.sendUnknownOwner", { customer: askOwner.customer })} onPress={sendUnknownOwner} /> : null}

          {candidates ? (
            <CandidateList label={t("scan.ambiguous")} candidates={candidates.list} onPick={pick} />
          ) : null}

          {dieChoices ? (
            <View accessibilityLabel={t("dieRoom.lookup.body")} className="gap-2">
              {dieChoices.map((m) => (
                <Button
                  key={`${m.kind}:${m.id}`}
                  variant="secondary"
                  label={[
                    t(m.kind === "section" ? "dieRoom.lookup.section" : "dieRoom.lookup.die", { code: m.code }),
                    m.kind === "die" && m.of ? t("dieRoom.lookup.dieOf", { section: m.of }) : m.of,
                  ]
                    .filter(Boolean)
                    .join(", ")}
                  onPress={() => {
                    setCandidates(null);
                    setDieChoices(null);
                    void openMatch(++seq.current, m);
                  }}
                />
              ))}
            </View>
          ) : null}

          <Button
            variant="ghost"
            label={t("scan.continuous.speak")}
            accessibilityRole="switch"
            accessibilityState={{ checked: speaking }}
            icon={<Feather name={speaking ? "volume-2" : "volume-x"} size={18} color={ink} />}
            onPress={() => {
              setSpeechOn(!speaking);
              setSpeaking(!speaking);
            }}
          />

          <View className="gap-2">
            <Field
              label={t("scan.manualLabel")}
              hint={t("scan.manualHint")}
              mono
              value={typed}
              onChangeText={setTyped}
              placeholder="26I4086"
              autoCapitalize="characters"
              autoCorrect={false}
              autoComplete="off"
              spellCheck={false}
              returnKeyType="search"
              onSubmitEditing={submitTyped}
            />
            <Button label={t("scan.find")} variant="secondary" disabled={!typed.trim()} onPress={submitTyped} />
          </View>

          {log.length > 0 ? (
            <View accessibilityLabel={t("scan.recent")} className="gap-2">
              <Text accessibilityRole="header" className="font-display-bold text-lg text-ink">
                {t("scan.recent")}
              </Text>
              {log.map((entry) => (
                <View key={entry.id} accessible accessibilityLabel={`${entry.serial}, ${logWord[entry.kind]}`} className="min-h-12 flex-row items-center justify-between gap-3 border-b border-hairline py-2">
                  <Text className="min-w-0 flex-1 font-mono text-[15px] text-ink">{entry.serial}</Text>
                  <Chip tone={LOG_TONE[entry.kind]} label={logWord[entry.kind]} />
                </View>
              ))}
            </View>
          ) : mode.kind === "dispatch" ? (
            <Text className="font-sans text-sm text-ink-muted">{t("scan.continuous.empty")}</Text>
          ) : null}

          {mode.kind === "dispatch" ? <Button size="lg" label={t("scan.continuous.done")} onPress={done} /> : null}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

type CameraPanelProps = {
  focused: boolean;
  cameraOn: boolean;
  torch: boolean;
  onDetect: (raw: string) => void;
  onToggleCamera: () => void;
  onToggleTorch: () => void;
  ink: string;
};

/**
 * Camera permission flow and the viewfinder. States: asking for the camera
 * (not asked yet), blocked (denied for good: open the phone's settings), no
 * camera, starting, failed, and running. Every state leaves the typed entry
 * below usable.
 */
function CameraPanel({ focused, cameraOn, torch, onDetect, onToggleCamera, onToggleTorch, ink }: CameraPanelProps) {
  const { t } = useT();
  const [permission, requestPermission] = useCameraPermissions();
  const [available, setAvailable] = useState<boolean | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    CameraView.isAvailableAsync()
      .then((ok) => live && setAvailable(ok))
      .catch(() => live && setAvailable(true));
    return () => {
      live = false;
    };
  }, []);

  if (available === false) return <Notice body={t("scan.noCamera")} />;
  if (!permission || available === null) return <LoadingBlock />;

  if (!permission.granted) {
    if (permission.canAskAgain) {
      return (
        <Notice title={t("scan.cameraTitle")} body={t("scan.cameraBody")}>
          <Button size="lg" label={t("scan.allowCamera")} onPress={() => void requestPermission()} />
        </Notice>
      );
    }
    return (
      <Notice body={t("native.scan.cameraBlockedPhone")}>
        <Button label={t("native.scan.openSettings")} onPress={() => void Linking.openSettings()} />
      </Notice>
    );
  }

  if (failed) {
    return (
      <Notice body={t("scan.cameraFailed")}>
        <Button
          label={t("common.retry")}
          onPress={() => {
            setFailed(false);
            setReady(false);
            setAttempt((n) => n + 1);
          }}
        />
      </Notice>
    );
  }

  if (!cameraOn) {
    return (
      <Notice body={t("scan.pointAtLabel")}>
        <Button variant="secondary" label={t("scan.allowCamera")} onPress={onToggleCamera} />
      </Notice>
    );
  }

  return (
    <View className="gap-3">
      <View accessible accessibilityLabel={t("native.scan.cameraView")} className="aspect-[4/3] w-full overflow-hidden rounded-block bg-surface-sunken">
        {focused ? (
          <CameraView
            key={attempt}
            style={{ flex: 1 }}
            facing="back"
            enableTorch={torch}
            barcodeScannerSettings={{ barcodeTypes: ["qr", "code128"] }}
            onBarcodeScanned={({ data }) => onDetect(data)}
            onCameraReady={() => setReady(true)}
            onMountError={() => setFailed(true)}
          />
        ) : null}
        {focused && !ready ? (
          <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
            <Text className="font-sans-medium text-sm text-ink-muted">{t("scan.cameraStarting")}</Text>
          </View>
        ) : null}
      </View>
      <View className="flex-row gap-2">
        <Button
          className="flex-1"
          variant="secondary"
          label={torch ? t("scan.torchOff") : t("scan.torchOn")}
          icon={<Feather name={torch ? "zap-off" : "zap"} size={18} color={ink} />}
          onPress={onToggleTorch}
        />
        <Button className="flex-1" variant="ghost" label={t("scan.cameraOff")} onPress={onToggleCamera} />
      </View>
    </View>
  );
}

function Notice({ title, body, children }: { title?: string; body: string; children?: ReactNode }) {
  return (
    <View className="gap-3 rounded-card border border-hairline bg-surface p-5">
      {title ? (
        <Text accessibilityRole="header" className="font-display-bold text-lg text-ink">
          {title}
        </Text>
      ) : null}
      <Text className="font-sans text-[15px] leading-6 text-ink-muted">{body}</Text>
      {children}
    </View>
  );
}
