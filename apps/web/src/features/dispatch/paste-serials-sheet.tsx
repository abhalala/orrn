import { splitPastedSerials } from "@orrn/domain";
import { useT, type Translate } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Chip } from "@orrn/ui/components/chip";
import { Field } from "@orrn/ui/components/field";
import { TextArea } from "@orrn/ui/components/input";
import { Sheet } from "@orrn/ui/components/sheet";
import type { StatusTone } from "@orrn/domain";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import { sendOnce } from "./request-key";
import { blockMessage, blocksOf, renderScanMessage, scanErrorText, type AddBundlesReport, type BundleBlock } from "@/features/scan/scan-outcome";
import { CandidateList, choiceCode, type BundleChoice } from "@/features/scan/bundle-choice";
import { Can } from "@/shared/components/can";
import { trpcClient } from "@/shared/utils/trpc";

import { CapacityBanner } from "./capacity-banner";
import { overLineText } from "./over-tolerance";
import { addInChunks, askedRows, askOwnerRows, noOrderCodes, withPicked, type ChunkedAddResult } from "./paste";
import { useFmt } from "@/shared/lib/fmt";

type Props = {
  open: boolean;
  onOpenChange(open: boolean): void;
  dispatchId: string;
  /** Called after each run with what went in, so the screen refreshes and pops the new rows. */
  onAdded(report: AddBundlesReport): void;
};

type Phase = { kind: "edit" } | { kind: "sending"; done: number; total: number } | { kind: "report"; result: ChunkedAddResult; total: number };

/**
 * Paste serials from a sheet, a WhatsApp message or a scanner dump. Split
 * with `splitPastedSerials`, sent 100 at a time, then the server's report
 * per serial: added, already in this dispatch, not found, not available
 * (with the reason in the reader's language).
 */
export function PasteSerialsSheet({ open, onOpenChange, dispatchId, onAdded }: Props) {
  const { t } = useT();
  const fmt = useFmt();
  const [text, setText] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "edit" });
  const [error, setError] = useState<string | undefined>();
  const serials = useMemo(() => splitPastedSerials(text), [text]);

  const reset = () => {
    setText("");
    setError(undefined);
    setPhase({ kind: "edit" });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (serials.length === 0) {
      setError(t("dispatch.paste.nothingFound"));
      return;
    }
    setError(undefined);
    const total = serials.length;
    const result = await addInChunks(
      serials,
      (chunk) => sendOnce((clientRequestId) => trpcClient.dispatch.scan.mutate({ id: dispatchId, serials: chunk, clientRequestId })) as Promise<AddBundlesReport>,
      (done) => setPhase({ kind: "sending", done, total }),
    );
    if (result.report.added.length > 0) onAdded(result.report);
    setPhase({ kind: "report", result, total });
  };

  // The office adds the refused "not on a sales order" bundles anyway (D12, order.manage): the report
  // moves them from refused to added and the screen behind refreshes.
  const [addingAnyway, setAddingAnyway] = useState(false);
  const addAnyway = async (serials: string[], lift: { allowUnassigned: true } | { confirmUnknownOwner: true }) => {
    if (phase.kind !== "report" || serials.length === 0) return;
    setAddingAnyway(true);
    try {
      // A long paste can hold more than one call takes.
      const sent = await addInChunks(
        serials,
        (chunk) =>
          sendOnce((clientRequestId) =>
            "allowUnassigned" in lift
              ? trpcClient.dispatch.addBundlesBySerial.mutate({ id: dispatchId, serials: chunk, ...lift, clientRequestId })
              : trpcClient.dispatch.scan.mutate({ id: dispatchId, serials: chunk, ...lift, clientRequestId }),
          ) as Promise<AddBundlesReport>,
      );
      if (sent.error && sent.report.added.length === 0) throw sent.error;
      const r = sent.report;
      const done = new Set(r.added);
      const next: AddBundlesReport = {
        ...phase.result.report,
        added: [...phase.result.report.added, ...r.added],
        unavailable: phase.result.report.unavailable.filter((u) => !done.has(u.serial)),
        refused: (phase.result.report.refused ?? []).filter((x) => !done.has(x.serial)),
        ...(r.overTolerance?.length ? { overTolerance: r.overTolerance } : {}),
        ...(r.capacity ? { capacity: r.capacity } : {}),
      };
      if (r.added.length > 0) onAdded(r);
      setPhase({ kind: "report", result: { ...phase.result, report: next, ...(sent.error ? { error: sent.error } : {}) }, total: phase.total });
    } catch (e) {
      setPhase({ kind: "report", result: { ...phase.result, error: e }, total: phase.total });
    } finally {
      setAddingAnyway(false);
    }
  };

  // A pasted number two bundles share: the person picks, and only that one is added.
  const pick = async (typed: string, choice: BundleChoice) => {
    if (phase.kind !== "report" || addingAnyway) return;
    setAddingAnyway(true);
    const code = choiceCode(choice, typed);
    try {
      const r = (await sendOnce((clientRequestId) =>
        trpcClient.dispatch.scan.mutate({ id: dispatchId, serials: [code], clientRequestId }),
      )) as AddBundlesReport;
      if (r.added.length > 0) onAdded(r);
      setPhase({ kind: "report", result: { ...phase.result, report: withPicked(phase.result.report, typed, r, code) }, total: phase.total });
    } catch (e) {
      setPhase({ kind: "report", result: { ...phase.result, error: e }, total: phase.total });
    } finally {
      setAddingAnyway(false);
    }
  };

  const sending = phase.kind === "sending";
  const close = () => {
    onOpenChange(false);
    reset();
  };
  // The report replaces the form (and the focused Add bundles button): focus its heading so a
  // keyboard or screen reader user lands on what happened.
  const reportHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (phase.kind === "report") reportHeading.current?.focus();
  }, [phase.kind]);
  // One live region stays mounted through edit, sending and report: a region inserted together
  // with its text is often not announced (WCAG 4.1.3).
  const announcement =
    phase.kind === "sending"
      ? t("dispatch.paste.adding", { done: phase.done, total: phase.total })
      : phase.kind === "report"
        ? reportSummary(t, phase.result)
        : serials.length > 0
          ? t("dispatch.paste.found", { count: serials.length })
          : "";

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (sending) return; // a run in flight finishes first
        onOpenChange(next);
        if (!next) reset();
      }}
      title={t("dispatch.paste.title")}
      footer={
        phase.kind === "report" ? (
          <>
            <Button variant="secondary" onClick={reset}>
              {t("dispatch.paste.pasteMore")}
            </Button>
            <Button onClick={close}>{t("common.done")}</Button>
          </>
        ) : (
          <>
            <Button variant="secondary" disabled={sending} onClick={close}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" form="paste-serials-form" loading={sending} disabled={serials.length === 0}>
              {t("dispatch.paste.submit")}
            </Button>
          </>
        )
      }
    >
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
      {phase.kind === "report" ? (
        <PasteReport
          result={phase.result}
          total={phase.total}
          headingRef={reportHeading}
          onAddAnyway={(serials) => void addAnyway(serials, { allowUnassigned: true })}
          onSendUnknownOwner={(serials) => void addAnyway(serials, { confirmUnknownOwner: true })}
          onPick={(typed, choice) => void pick(typed, choice)}
          addingAnyway={addingAnyway}
        />
      ) : (
        <form id="paste-serials-form" onSubmit={(e) => void submit(e)} className="flex flex-col gap-3 pt-1" noValidate>
          <Field id="paste-serials" label={t("dispatch.paste.label")} hint={t("dispatch.paste.hint")} error={error}>
            <TextArea
              id="paste-serials"
              value={text}
              onChangeText={(v) => {
                setText(v);
                if (error) setError(undefined);
              }}
              rows={8}
              autoFocus
              spellCheck={false}
              autoCapitalize="characters"
              autoComplete="off"
              readOnly={sending}
              className="font-mono text-[15px] leading-6"
              aria-describedby={["paste-serials-hint", error ? "paste-serials-error" : ""].filter(Boolean).join(" ")}
              aria-invalid={error ? true : undefined}
            />
          </Field>
          <p aria-hidden="true" className="m-0 min-h-6 text-[14px] font-medium text-muted-foreground tabular-nums">
            {phase.kind === "sending"
              ? t("dispatch.paste.adding", { done: phase.done, total: phase.total })
              : serials.length > 0
                ? t("dispatch.paste.found", { count: serials.length })
                : ""}
          </p>
        </form>
      )}
    </Sheet>
  );
}

type LineKind = "added" | "already" | "notFound" | "unavailable";
const TONE: Record<LineKind, StatusTone> = { added: "green", already: "neutral", notFound: "amber", unavailable: "red" };

type ReportLine = { kind: LineKind; count: number; text: string; serials: { serial: string; why?: string; code?: string; choices?: BundleChoice[] }[] };

function reportLines(t: Translate, report: AddBundlesReport): ReportLine[] {
  // A code that asks which bundle is listed once, with its choices, not also under "not found".
  const asked = askedRows(report);
  const notFound = report.notFound.filter((s) => !asked.some((a) => a.serial === s));
  const blocks = blocksOf({ ...report, refused: (report.refused ?? []).filter((x) => x.code !== "ambiguous") });
  const why = (u: BundleBlock) => renderScanMessage(t, blockMessage(u));
  return [
    { kind: "added" as const, count: report.added.length, text: t("dispatch.paste.added", { count: report.added.length }), serials: report.added.map((serial) => ({ serial })) },
    {
      kind: "already" as const,
      count: report.alreadyInDispatch.length,
      text: t("dispatch.paste.already", { count: report.alreadyInDispatch.length }),
      serials: report.alreadyInDispatch.map((serial) => ({ serial })),
    },
    { kind: "notFound" as const, count: notFound.length, text: t("dispatch.paste.notFound", { count: notFound.length }), serials: notFound.map((serial) => ({ serial })) },
    {
      kind: "unavailable" as const,
      count: blocks.length + asked.length,
      text: t("dispatch.paste.unavailable", { count: blocks.length + asked.length }),
      serials: [
        ...blocks.map((u) => ({ serial: u.serial, why: why(u), code: u.code })),
        ...asked.map((u) => ({ serial: u.serial, why: why(u), code: u.code, choices: u.choices })),
      ],
    },
  ].filter((l) => l.count > 0);
}

/** The report in one sentence, for the sheet's live region. */
function reportSummary(t: Translate, result: ChunkedAddResult): string {
  const lines = reportLines(t, result.report).map((l) => l.text);
  if (result.error) lines.push(scanErrorText(t, result.error, "dispatch"));
  return lines.join(". ");
}

function PasteReport({
  result,
  total,
  headingRef,
  onAddAnyway,
  onSendUnknownOwner,
  onPick,
  addingAnyway,
}: {
  result: ChunkedAddResult;
  total: number;
  headingRef: React.Ref<HTMLHeadingElement>;
  onAddAnyway(serials: string[]): void;
  onSendUnknownOwner(serials: string[]): void;
  onPick(typed: string, choice: BundleChoice): void;
  addingAnyway: boolean;
}) {
  const { t } = useT();
  const fmt = useFmt();
  const lines = reportLines(t, result.report);
  const done = total - result.unsent.length;
  const noOrder = noOrderCodes(result.report);
  const ask = askOwnerRows(result.report);

  return (
    <div className="flex flex-col gap-4 pt-1">
      <div className="flex flex-col gap-1">
        <h3 ref={headingRef} tabIndex={-1} className="m-0 text-[15px] font-semibold focus:outline-none">
          {t("dispatch.paste.reportTitle")}
        </h3>
        <p className="m-0 text-[15px] leading-6">{lines.map((l) => l.text).join(". ")}</p>
        {result.error ? (
          <p className="m-0 text-[14px] font-medium text-destructive">
            {t("dispatch.paste.stopped", { done, total })} {scanErrorText(t, result.error, "dispatch")}
          </p>
        ) : null}
      </div>
      <CapacityBanner capacity={result.report.capacity} compact />
      {result.report.overTolerance && result.report.overTolerance.length > 0 ? (
        <ul data-over-tolerance="" className="m-0 flex list-none flex-col gap-1 rounded-card bg-tone-amber-tint p-3 text-[14px] font-semibold text-tone-amber-ink">
          {result.report.overTolerance.map((l) => (
            <li key={l.lineId}>{overLineText(t, l, fmt)}</li>
          ))}
          <li className="font-normal">{t("dispatch.overTolerance.pending")}</li>
        </ul>
      ) : null}
      {noOrder.length > 0 ? (
        <Can do="order.manage">
          <div className="flex min-w-0 flex-col gap-1.5">
            <Button variant="secondary" size="lg" loading={addingAnyway} onClick={() => onAddAnyway(noOrder)} data-testid="add-anyway">
              {t("scan.continuous.addAnyway")} ({noOrder.length})
            </Button>
            <p className="m-0 text-[13px] leading-5 text-muted-foreground">{t("scan.continuous.addAnywayHint")}</p>
          </div>
        </Can>
      ) : null}
      {ask ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          <p className="m-0 text-[14px] leading-5">{t("scan.continuous.askUnknownOwner", { customer: ask.customer })}</p>
          <Button variant="secondary" size="lg" loading={addingAnyway} onClick={() => onSendUnknownOwner(ask.codes)} data-testid="send-unknown-owner">
            {t("scan.continuous.sendUnknownOwner", { customer: ask.customer })} ({ask.codes.length})
          </Button>
        </div>
      ) : null}
      {lines.map((l) => (
        <section key={l.kind} aria-label={l.text} className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <Chip tone={TONE[l.kind]}>{l.text}</Chip>
          </div>
          {l.kind === "added" && l.count > 12 ? null : (
            <ul className="m-0 flex list-none flex-col divide-y divide-border rounded-card border border-border p-0">
              {l.serials.map((s) => (
                <li key={`${s.serial} ${s.code ?? ""}`} className="flex min-h-11 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-0.5 px-3.5 py-2">
                  <span className="font-mono text-[15px] font-semibold [overflow-wrap:anywhere]">{s.serial}</span>
                  {s.why ? <span className="text-[14px] text-muted-foreground">{s.why}</span> : null}
                  {s.choices?.length ? (
                    <div className="w-full min-w-0 pt-1">
                      <CandidateList label={t("scan.ambiguous")} candidates={s.choices} disabled={addingAnyway} onPick={(c) => onPick(s.serial, c)} />
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}
