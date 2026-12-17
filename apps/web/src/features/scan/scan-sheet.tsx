import { parseScan } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Chip } from "@orrn/ui/components/chip";
import { Field } from "@orrn/ui/components/field";
import { ScanField } from "@orrn/ui/components/scan-field";
import { Sheet } from "@orrn/ui/components/sheet";
import { useMediaQuery } from "@orrn/ui/hooks/use-media-query";
import { cn } from "@orrn/ui/lib/utils";
import type { StatusTone } from "@orrn/domain";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { AlertCircle, CheckCircle2, Info, Loader2 } from "lucide-react";
import { forwardRef, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { toast } from "sonner";

import { sendOnce } from "@/features/dispatch/request-key";
import { trpc, trpcClient } from "@/shared/utils/trpc";

import { CapacityBanner } from "@/features/dispatch/capacity-banner";
import { Can } from "@/shared/components/can";
import { can, useMe } from "@/shared/lib/me";

import { CandidateList, choiceCode, type BundleChoice } from "./bundle-choice";
import { CameraScanner } from "./camera-scanner";
import { createDeduper } from "./dedupe";
import {
  addOutcome,
  offBandText,
  overToleranceText,
  renderScanMessage,
  resultOutcome,
  scanErrorKey,
  scanErrorText,
  type AddBundlesReport,
  type BundleBlockCode,
  type CapacityReport } from "./scan-outcome";
import { isSpeechOn, speak, toggleSpeech } from "./speak";
import { useResolveScan } from "./use-resolve-scan";
import { useFmt } from "@/shared/lib/fmt";
import { kgGrouped3 } from "@/shared/lib/fmt-text";

export type { AddBundlesReport } from "./scan-outcome";

/**
 * Where a scan goes. `lookup` (the tab bar, rail and sidebar Scan) opens the
 * bundle page. `dispatch` (a dispatch's Build step) adds every scan to that
 * dispatch and stays open; `onAdded` gets each report with added bundles so
 * the screen behind can refresh. `dispatchCode` titles the sheet.
 */
export type ScanMode =
  | { kind: "lookup" }
  | { kind: "dispatch"; dispatchId: string; dispatchCode?: string; onAdded(report: AddBundlesReport): void };

type ScanSheetProps = { mode: ScanMode; open: boolean; onOpenChange(open: boolean): void };

/** Haptic tick where the device has one. Never the only feedback: text and the pop always come with it. */
function buzz(pattern: number | number[]) {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // Some browsers throw without a user gesture; the visible feedback is enough.
  }
}

/**
 * The scan sheet: camera (phones and iPads, camera first) and the manual /
 * wedge-scanner field (laptops, field first and focused) feed one handler.
 */
export function ScanSheet({ mode, open, onOpenChange }: ScanSheetProps) {
  const { t } = useT();
  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const title =
    mode.kind === "dispatch" && mode.dispatchCode ? t("scan.continuous.title", { code: mode.dispatchCode }) : t("scan.title");
  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      footer={
        mode.kind === "dispatch" ? (
          <Button size="lg" onClick={close}>
            {t("scan.continuous.done")}
          </Button>
        ) : undefined
      }
    >
      {mode.kind === "dispatch" ? (
        <DispatchPanel mode={mode} active={open} />
      ) : (
        <LookupPanel active={open} onDone={close} />
      )}
    </Sheet>
  );
}

/* -------------------------------------------------------------------------- */
/* Inputs: camera + field                                                      */
/* -------------------------------------------------------------------------- */

type ScanWindow = Window & { __orrnFakeScan?: (value: string) => void };

/** Phones and iPads: camera first, keyboard kept down. Laptops: the field first and focused. */
function useCoarsePointer() {
  return useMediaQuery("(pointer: coarse)");
}

/**
 * Camera and field, with the panel's feedback (count, status) placed where the
 * eye already is: right under the viewfinder on phones and iPads, so a small
 * screen shows the result without scrolling while the camera runs; under the
 * field on laptops, where a wedge scanner types into it.
 */
function ScanInputs({
  onScan,
  active,
  fieldRef,
  feedback,
}: {
  onScan(raw: string): void;
  active: boolean;
  fieldRef: RefObject<HTMLInputElement | null>;
  feedback: ReactNode;
}) {
  const { t } = useT();
  const coarse = useCoarsePointer();
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;
  const dedupe = useMemo(() => createDeduper(), []);

  // Camera reads repeat every frame: one per value per 1.5 s. The key is the
  // parsed code, so the same label read as a link and as a bare number (or in
  // another case) counts once. Typed and wedge entries are deliberate and
  // always go through.
  const onDetect = useCallback(
    (raw: string) => {
      const value = raw.trim();
      if (!value) return;
      const parsed = parseScan(value);
      if (!dedupe.accept(parsed.kind === "serial" ? parsed.serial : value)) return;
      onScanRef.current(value);
    },
    [dedupe],
  );

  // Test seam (dev server only; the branch is dropped from production builds):
  // stands in for a camera read, through the same de-dupe.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const w = window as ScanWindow;
    w.__orrnFakeScan = onDetect;
    return () => {
      if (w.__orrnFakeScan === onDetect) delete w.__orrnFakeScan;
    };
  }, [onDetect]);

  const camera = (
    <CameraScanner
      onDetect={onDetect}
      active={active}
      autoStart={coarse}
      emphasis={coarse ? "primary" : "secondary"}
    />
  );
  const field = (
    <Field label={t("scan.manualLabel")} hint={t("scan.manualHint")}>
      <ScanField ref={fieldRef} onScan={(raw) => onScanRef.current(raw)} placeholder="26I4086" autoFocus={!coarse} />
    </Field>
  );
  return (
    <div className={cn("flex flex-col", coarse ? "gap-3" : "gap-4")}>
      {coarse ? camera : field}
      {feedback}
      {coarse ? field : camera}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Status line (the polite live region)                                        */
/* -------------------------------------------------------------------------- */

type LineTone = "progress" | "success" | "neutral" | "error";

type Line = { id: number; tone: LineTone; message: string; serial?: string; extra?: string; /** Q36: the bundle is off its order line's weight (a warning, it was added). */ warn?: string };

const LINE_ICON: Record<LineTone, ReactNode> = {
  progress: <Loader2 aria-hidden="true" className="mt-0.5 size-[18px] shrink-0 animate-spin text-muted-foreground" />,
  success: <CheckCircle2 aria-hidden="true" strokeWidth={2} className="mt-0.5 size-[18px] shrink-0 text-tone-green-ink" />,
  neutral: <Info aria-hidden="true" strokeWidth={2} className="mt-0.5 size-[18px] shrink-0 text-muted-foreground" />,
  error: <AlertCircle aria-hidden="true" strokeWidth={2} className="mt-0.5 size-[18px] shrink-0 text-destructive" />,
};

const LINE_TEXT: Record<LineTone, string> = {
  progress: "text-muted-foreground",
  success: "text-tone-green-ink",
  neutral: "text-foreground",
  error: "text-destructive",
};

/**
 * One polite live region for every result. Each new result replaces the
 * inner node (keyed), so a repeat ("Already in this dispatch" twice) is
 * announced again. Progress ("Searching", "Adding X") is shown next to it but
 * outside the region: only outcomes are announced.
 */
const StatusLine = forwardRef<HTMLDivElement, { line: Line | null }>(function StatusLine({ line }, ref) {
  const progress = line?.tone === "progress" ? line : null;
  const result = line && line.tone !== "progress" ? line : null;
  return (
    <div ref={ref} tabIndex={-1} className="min-h-6 min-w-0 text-[15px] leading-6 outline-none">
      {progress ? (
        <p className="m-0 flex min-w-0 items-start gap-2">
          {LINE_ICON.progress}
          <span className={cn("min-w-0 flex-1 break-words font-semibold", LINE_TEXT.progress)}>{progress.message}</span>
        </p>
      ) : null}
      <StatusRegion line={result} />
    </div>
  );
});

function StatusRegion({ line }: { line: Line | null }) {
  return (
    <p role="status" aria-live="polite" className="m-0 min-w-0">
      {line ? (
        <span key={line.id} className="flex min-w-0 items-start gap-2">
          {LINE_ICON[line.tone]}
          <span className="min-w-0 flex-1 break-words">
            <span className={cn("font-semibold", LINE_TEXT[line.tone])}>{line.message}</span>
            {line.serial ? (
              <>
                {" "}
                <span className="font-mono text-muted-foreground [overflow-wrap:anywhere]">{line.serial}</span>
              </>
            ) : null}
            {line.extra ? <span className="sr-only">. {line.extra}</span> : null}
            {line.warn ? (
              <span data-scan-warning="" className="mt-0.5 block text-[14px] font-semibold text-tone-amber-ink">
                {line.warn}
              </span>
            ) : null}
          </span>
        </span>
      ) : null}
    </p>
  );
}

/* -------------------------------------------------------------------------- */
/* Lookup: open the bundle page                                                */
/* -------------------------------------------------------------------------- */

function LookupPanel({ active, onDone }: { active: boolean; onDone(): void }) {
  const { t } = useT();
  const navigate = useNavigate();
  const resolve = useResolveScan();
  const fieldRef = useRef<HTMLInputElement>(null);
  const [line, setLine] = useState<Line | null>(null);
  const [candidates, setCandidates] = useState<{ code: string; bundles: BundleChoice[] } | null>(null);
  // Only the newest scan may act (a wedge scanner or the camera can fire twice quickly).
  const latest = useRef(0);

  const go = (number: string) => {
    onDone();
    void navigate({ to: "/b/$serial", params: { serial: number } });
  };

  const onScan = async (raw: string) => {
    const ticket = ++latest.current;
    setCandidates(null);
    setLine({ id: ticket, tone: "progress", message: t("ui.searching") });
    try {
      const result = await resolve(raw);
      if (ticket !== latest.current) return;
      if (result.ok) {
        buzz(20);
        go(result.bundle.number);
      } else if (result.reason === "unrecognised") {
        buzz([30, 50, 30]);
        setLine({ id: ticket, tone: "error", message: t("scan.unrecognised") });
      } else if (result.reason === "not_found") {
        buzz([30, 50, 30]);
        setLine({ id: ticket, tone: "error", message: t("scan.notFound"), serial: result.code });
      } else {
        setLine({ id: ticket, tone: "neutral", message: t("scan.ambiguous"), serial: result.code });
        setCandidates({ code: result.code, bundles: result.candidates });
      }
    } catch (error) {
      if (ticket !== latest.current) return;
      setLine({ id: ticket, tone: "error", message: t(scanErrorKey(error, "lookup")) });
    }
  };

  return (
    <div className="flex flex-col gap-4 pt-1">
      <ScanInputs
        onScan={(raw) => void onScan(raw)}
        active={active}
        fieldRef={fieldRef}
        feedback={
          <>
            <StatusLine line={line} />
            {candidates ? <CandidateList label={t("scan.ambiguous")} candidates={candidates.bundles} onPick={(c) => go(choiceCode(c, candidates.code))} /> : null}
          </>
        }
      />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Dispatch: continuous add with pop and a running count                       */
/* -------------------------------------------------------------------------- */

type ResultKind = "added" | "already" | "rejected" | "notFound";

type Recent = { id: number; serial: string; kind: ResultKind; code?: BundleBlockCode; note?: boolean };

const RESULT_TONE: Record<ResultKind, StatusTone> = {
  added: "green",
  already: "neutral",
  rejected: "red",
  notFound: "amber",
};

const RECENT_LIMIT = 8;

function DispatchPanel({ mode, active }: { mode: Extract<ScanMode, { kind: "dispatch" }>; active: boolean }) {
  const { t, locale } = useT();
  const fmt = useFmt();
  const { data: me } = useMe();
  const canAddAnyway = can(me, "order.manage");
  const coarse = useCoarsePointer();
  const fieldRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(0);
  const [lastAdded, setLastAdded] = useState<string | null>(null);
  const [line, setLine] = useState<Line | null>(null);
  const [recent, setRecent] = useState<Recent[]>([]);
  const [candidates, setCandidates] = useState<BundleChoice[] | null>(null);
  const [capacity, setCapacity] = useState<CapacityReport | null>(null);
  // A bundle with no order line, refused: the office may add it anyway (D12).
  const [unassigned, setUnassigned] = useState<{ code: string; serial: string } | null>(null);
  // A die whose owner is not named yet ("Setting up"): one tap sends it to this dispatch's customer.
  const [ask, setAsk] = useState<{ code: string; serial: string; customer: string } | null>(null);
  const [speaking, setSpeaking] = useState(isSpeechOn);
  const seq = useRef(0);
  const countRef = useRef(0);
  // FP-PK-17: a dispatch opened from a sales order shows that order's live baki here. The page behind
  // reads the dispatch again after every add, so this follows each scan with no query of its own.
  const dispatchRead = useQuery({ ...trpc.dispatch.getDispatch.queryOptions({ id: mode.dispatchId }), staleTime: Infinity });
  const orderProgress = dispatchRead.data?.salesOrder;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  // Scans are added one after another, in the order they were read, so a fast
  // wedge burst never races itself on the server.
  const queue = useRef<Promise<void>>(Promise.resolve());

  const remember = (serial: string, kind: ResultKind, extra: Pick<Recent, "code" | "note"> = {}) =>
    setRecent((list) => [{ id: ++seq.current, serial, kind, ...extra }, ...list].slice(0, RECENT_LIMIT));

  // `serial` is the printed number when `raw` is a picked bundle's own id (two bundles share the number).
  const process = async (raw: string, opts: { allowUnassigned?: boolean; confirmUnknownOwner?: boolean; serial?: string } = {}) => {
    const id = ++seq.current;
    const parsed = parseScan(raw);
    // A label link or a bare serial is cleaned up; anything else (a party number such as 2026-27/12) goes
    // to the server as typed, which looks up the serial AND the party number (D15).
    const code = parsed.kind === "serial" ? parsed.serial : raw.trim().slice(0, 200);
    if (!code) {
      buzz([30, 50, 30]);
      setLine({ id, tone: "error", message: t("scan.unrecognised") });
      return;
    }
    setLine({ id, tone: "progress", message: t("scan.continuous.adding", { serial: opts.serial ?? code }) });
    setUnassigned(null);
    setAsk(null);
    const confirm = opts.confirmUnknownOwner ? { confirmUnknownOwner: true } : {};
    let addedReport: AddBundlesReport | null = null;
    try {
      // The floor scan never lifts "not on a sales order" (D12): only the office add path does, and
      // only for a person holding order.manage (the server checks again).
      // BACKLOG 50: one key per scan; a lost reply is sent once more with it and never adds twice.
      const dispatchId = modeRef.current.dispatchId;
      const report = (await sendOnce((clientRequestId) =>
        opts.allowUnassigned
          ? trpcClient.dispatch.addBundlesBySerial.mutate({ id: dispatchId, serials: [code], allowUnassigned: true, ...confirm, clientRequestId })
          : trpcClient.dispatch.scan.mutate({ id: dispatchId, serials: [code], ...confirm, clientRequestId }),
      )) as AddBundlesReport;
      if (report.capacity) setCapacity(report.capacity);
      const result = report.results?.[0];
      // "Add anyway" sends the bundle's id, and its report names an added bundle by number, a refused one by the code sent.
      const byCode = result ? resultOutcome(result) : addOutcome(report, code);
      const outcome = byCode.kind === "notFound" && opts.serial ? addOutcome(report, opts.serial) : byCode;
      switch (outcome.kind) {
        case "added": {
          countRef.current += 1;
          setCount(countRef.current);
          setLastAdded(outcome.serial);
          buzz(25);
          const noOrder = result?.note === "unassigned" || Boolean(opts.allowUnassigned);
          setLine({
            id,
            tone: "success",
            message: noOrder ? t("scan.continuous.addedNoOrder", { serial: outcome.serial }) : t("scan.continuous.added", { serial: outcome.serial }),
            extra: t("scan.continuous.count", { count: countRef.current }),
            // Q36 off band and pl-flow 61 over tolerance: both amber, both need a manager.
            warn: [offBandText(t, report, outcome.serial, fmt), overToleranceText(t, report, outcome.serial)].filter(Boolean).join(" ") || undefined,
          });
          remember(outcome.serial, "added", { note: noOrder });
          addedReport = report;
          break;
        }
        case "already": {
          // Calm: a second read of a bundle already on the list is not an error.
          // The status line announces it; the toast is visual only (hidden from
          // assistive tech) so it isn't said twice.
          setLine({ id, tone: "neutral", message: t("scan.continuous.already"), serial: outcome.serial });
          // At the top: a bottom toast would sit on the sheet's field and Done button.
          toast(<span aria-hidden="true">{t("scan.continuous.already")}</span>, {
            description: <span aria-hidden="true">{outcome.serial}</span>,
            id: `scan-already-${outcome.serial}`,
            position: "top-center",
            duration: 2500,
          });
          remember(outcome.serial, "already");
          break;
        }
        case "rejected": {
          buzz([30, 50, 30]);
          const said = renderScanMessage(t, outcome.message);
          setLine({ id, tone: "error", message: said, serial: outcome.serial });
          remember(outcome.serial, "rejected", { code: outcome.code });
          // The wording is spoken as well as shown (in the screen's language).
          speak(said, locale);
          if (outcome.code === "ambiguous" && outcome.choices?.length) setCandidates(outcome.choices);
          if (outcome.code === "unassigned") setUnassigned({ code: result?.bundleId ?? outcome.serial, serial: outcome.serial });
          if (outcome.confirmFor) setAsk({ code: result?.bundleId ?? outcome.serial, serial: outcome.serial, customer: outcome.confirmFor });
          break;
        }
        case "notFound": {
          buzz([30, 50, 30]);
          setLine({ id, tone: "error", message: t("scan.notFound"), serial: opts.serial ?? outcome.serial });
          remember(opts.serial ?? outcome.serial, "notFound");
          speak(t("scan.notFound"), locale);
          break;
        }
      }
    } catch (error) {
      buzz([30, 50, 30]);
      const said = scanErrorText(t, error, "dispatch");
      setLine({ id, tone: "error", message: said, serial: opts.serial ?? code });
      speak(said, locale);
    }
    // Outside the try: a problem in the screen behind must not read as a failed add.
    if (addedReport) {
      try {
        modeRef.current.onAdded(addedReport);
      } catch (error) {
        console.error("scan: onAdded failed", error);
      }
    }
  };

  const onScan = (raw: string, opts?: { allowUnassigned?: boolean; confirmUnknownOwner?: boolean; serial?: string }) => {
    setCandidates(null);
    // One scan that throws must never stall the ones queued behind it.
    queue.current = queue.current
      .then(() => process(raw, opts))
      .catch((error: unknown) => console.error("scan: processing failed", error));
  };

  const resultWord: Record<ResultKind, string> = {
    added: t("scan.continuous.result.added"),
    already: t("scan.continuous.result.already"),
    rejected: t("scan.continuous.result.rejected"),
    notFound: t("scan.continuous.result.notFound"),
  };

  return (
    <div className="flex flex-col gap-4 pt-1">
      <ScanInputs
        onScan={onScan}
        active={active}
        fieldRef={fieldRef}
        feedback={
          <>
            {/* The one loud element: the running count, which pops on every add. */}
            <div
              key={count}
              data-slot="scan-count-block"
              className={cn(
                // Compact on phones so count and status stay above the fold under a live camera.
                "flex min-h-[72px] min-w-0 flex-wrap items-end justify-between gap-x-4 gap-y-1 p-[14px] sm:min-h-[88px] sm:p-[18px]",
                count > 0 ? "orrn-block orrn-block-green animate-pop" : "rounded-block border border-border bg-card",
              )}
            >
              <p
                data-testid="scan-count"
                data-no-truncate=""
                className="m-0 font-display text-[30px] font-extrabold leading-none tracking-[-0.035em] tabular-nums sm:text-[34px]"
              >
                {t("scan.continuous.count", { count })}
              </p>
              {lastAdded ? (
                <p className="m-0 min-w-0 font-mono text-[15px] font-semibold [overflow-wrap:anywhere]">{lastAdded}</p>
              ) : null}
            </div>

            <CapacityBanner capacity={capacity} compact />

            {orderProgress ? (
              <p data-scan-order={orderProgress.number} aria-live="polite" className="m-0 rounded-card bg-surface-sunken px-3 py-2 text-[14px] leading-5">
                {t("scan.continuous.orderBaki", {
                  order: orderProgress.number,
                  baki: kgGrouped3(fmt, orderProgress.progress.bakiG),
                  left: kgGrouped3(fmt, orderProgress.progress.leftG),
                })}
                {orderProgress.progress.overG > 0 ? ` ${t("scan.continuous.orderOver", { kg: kgGrouped3(fmt, orderProgress.progress.overG) })}` : ""}
              </p>
            ) : null}

            <StatusLine ref={statusRef} line={line} />

            {unassigned && canAddAnyway ? (
              <Can do="order.manage">
                <div className="flex min-w-0 flex-col gap-1.5">
                  <Button variant="secondary" size="lg" onClick={() => onScan(unassigned.code, { allowUnassigned: true, serial: unassigned.serial })} data-testid="add-anyway">
                    {t("scan.continuous.addAnyway")}
                  </Button>
                  <p className="m-0 text-[13px] leading-5 text-muted-foreground">{t("scan.continuous.addAnywayHint")}</p>
                </div>
              </Can>
            ) : null}

            {ask ? (
              <Button variant="secondary" size="lg" onClick={() => onScan(ask.code, { confirmUnknownOwner: true, serial: ask.serial })} data-testid="send-unknown-owner">
                {t("scan.continuous.sendUnknownOwner", { customer: ask.customer })}
              </Button>
            ) : null}

            {candidates ? (
              <CandidateList
                label={t("scan.continuous.pickOne")}
                candidates={candidates}
                onPick={(c) => {
                  // The bundle's own id: its number may be the one just typed. The server still refuses a sold one.
                  onScan(c.bundleId, { serial: c.serial });
                  // Keep focus in the sheet; on a phone, not on the field (no keyboard over the camera).
                  if (coarse) statusRef.current?.focus();
                  else fieldRef.current?.focus();
                }}
              />
            ) : null}
          </>
        }
      />

      <button
        type="button"
        role="switch"
        aria-checked={speaking}
        onClick={() => {
          toggleSpeech(!speaking);
          setSpeaking(!speaking);
        }}
        className="inline-flex min-h-11 items-center gap-3 self-start rounded-full text-left text-[14px] font-semibold"
      >
        <span
          aria-hidden="true"
          className={cn("relative h-6 w-10 shrink-0 rounded-full transition-colors duration-[var(--dur-fast)]", speaking ? "bg-foreground" : "bg-control/45")}
        >
          <span
            className={cn(
              "absolute top-1 left-1 size-4 rounded-full bg-background transition-transform duration-[var(--dur-fast)]",
              speaking ? "translate-x-4" : "translate-x-0",
            )}
          />
        </span>
        {t("scan.continuous.speak")}
      </button>

      {recent.length > 0 ? (
        <ul aria-label={t("scan.recent")} className="m-0 flex list-none flex-col divide-y divide-border p-0">
          {recent.map((r) => (
            <li key={r.id} className="flex min-h-12 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2">
              <span className="min-w-0 font-mono text-[15px] [overflow-wrap:anywhere]">{r.serial}</span>
              <span className="flex items-center gap-2">
                {r.note ? <span className="text-[13px] text-muted-foreground">{t("scan.continuous.noOrderTag")}</span> : null}
                <Chip tone={RESULT_TONE[r.kind]}>{resultWord[r.kind]}</Chip>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="m-0 text-[14px] leading-5 text-muted-foreground">{t("scan.continuous.empty")}</p>
      )}
    </div>
  );
}
