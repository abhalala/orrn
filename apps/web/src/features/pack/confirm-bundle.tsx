import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Dialog } from "@orrn/ui/components/dialog";
import { Skeleton } from "@orrn/ui/components/skeleton";
import { cn } from "@orrn/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { TierFitText, fitText } from "@/features/die-room/tier-fit";
import { Can } from "@/shared/components/can";
import { useFmt } from "@/shared/lib/fmt";
import { countText, kgGrouped2, massUnit, sectionOrNull, sectionUnit } from "@/shared/lib/fmt-text";
import { trpc } from "@/shared/utils/trpc";

import { bandText, type LineVerdict } from "./line-preview";
import { SaveErrorNotice } from "./save-error-notice";
import type { DraftBundle, PackDraft } from "./use-pack-draft";
import type { SaveProblem } from "./use-pack-each";
import { WaysOut } from "./ways-out";

/** The main button wakes up this long after the popup opens, so the tap or key that opened it can't press it. */
const WAKE_MS = 300;

/**
 * The last look before a bundle is saved and its label printed: what was typed, large, with the kg per
 * 12 ft against the die's range. Nothing is saved while it is open. Enter is the main button; Esc, Go
 * back and the close button all go back to the card as it was.
 */
export function ConfirmBundle({
  bundle,
  draft,
  dieCode,
  serial,
  canPrint,
  checking,
  busy,
  problem,
  mustRetry,
  onConfirm,
  onBack,
  onStartNew,
}: {
  bundle: DraftBundle;
  draft: PackDraft;
  dieCode: string;
  /** The number of a saved bundle whose figures are being changed. */
  serial: string | null;
  canPrint: boolean;
  checking: boolean;
  busy: boolean;
  problem: SaveProblem | null;
  /** orrn gave no clear answer, so the bundle may be saved: the same save again, or leave the session. */
  mustRetry: boolean;
  onConfirm(): void;
  onBack(): void;
  onStartNew(): void;
}) {
  const { t } = useT();
  const fmt = useFmt();
  const mainRef = useRef<HTMLButtonElement | null>(null);
  const [awake, setAwake] = useState(false);
  useEffect(() => {
    const id = window.setTimeout(() => setAwake(true), WAKE_MS);
    return () => window.clearTimeout(id);
  }, []);

  const lengthMm = bundle.lengthMm ?? draft.defaults.lengthMm;
  const preview = useQuery({
    ...trpc.bundle.previewLine.queryOptions({
      dieId: draft.dieId ?? "",
      ...(draft.defaults.dieInstanceId ? { dieInstanceId: draft.defaults.dieInstanceId } : {}),
      lengthMm,
      weightG: bundle.weightG,
      pcs: bundle.pieces,
    }),
    staleTime: 60_000,
    meta: { inlineError: true },
  });
  const verdict = (preview.data as LineVerdict | undefined) ?? null;
  // No verdict after one failed try (or while offline): say so instead of holding the packer up.
  const unchecked = !verdict && (preview.isError || preview.failureCount > 0 || preview.fetchStatus === "paused");
  const ready = awake && !checking && !busy && (verdict !== null || unchecked);

  // The notice of a failed save pushes the button down: keep the keyboard on it.
  useEffect(() => {
    if (problem && !busy) mainRef.current?.focus();
  }, [problem, busy]);

  const po = (bundle.po ?? draft.defaults.po ?? "").trim();
  const out = verdict?.position === "below" || verdict?.position === "above";
  const band = verdict?.band ? bandText(verdict.band, fmt) : null;
  const mainText = problem ? t("pack.each.tryAgain") : canPrint ? t("pack.each.print") : t("pack.new.saveBundle");

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        // The second half of a double tap lands outside the popup: it does not close it.
        if (!open && awake && !busy && !mustRetry) onBack();
      }}
      title={serial ? t("pack.each.changeTitle", { serial }) : canPrint ? t("pack.each.printTitle") : t("pack.each.saveTitle")}
      maxWidth={520}
      actions={
        <>
          {mustRetry ? (
            busy ? null : <WaysOut onStartNew={onStartNew} />
          ) : (
            <Button variant="secondary" size="lg" onClick={onBack} disabled={busy}>
              {t("pack.each.goBack")}
            </Button>
          )}
          <Can do="bundle.pack">
            <Button
              ref={mainRef}
              autoFocus
              size="lg"
              data-testid="confirm-bundle"
              // Stays focusable while it waits: a disabled button would drop the focus to the page.
              aria-disabled={!ready || undefined}
              aria-busy={busy || undefined}
              className={cn("sm:min-w-[200px]", !ready && "opacity-60")}
              // A key still held down from the card repeats here: only a fresh press counts.
              onKeyDown={(e) => {
                if (e.repeat) e.preventDefault();
              }}
              onClick={() => {
                if (ready) onConfirm();
              }}
            >
              {mainText}
            </Button>
          </Can>
        </>
      }
    >
      <div data-slot="confirm-bundle" className="flex flex-col gap-4">
        <dl className="m-0 grid grid-cols-2 gap-x-4 gap-y-4">
          <Big label={t("pack.new.weight")} value={kgGrouped2(fmt, bundle.weightG)} />
          <Big label={t("pack.new.pieces")} value={countText(fmt, bundle.pieces)} />
          <Fact label={t("pack.new.chosenDie")}>{dieCode}</Fact>
          <Fact label={t("pack.new.cutLength")}>{fmt.q("bundle.length", lengthMm)}</Fact>
          {po ? (
            <Fact label={t("pack.new.po")} className="col-span-2">
              {po}
            </Fact>
          ) : null}
        </dl>

        <div
          data-slot="confirm-verdict"
          data-verdict={verdict ? (verdict.position ?? "none") : unchecked ? "unchecked" : "loading"}
          role={out ? "alert" : undefined}
          className={cn(
            "flex items-start gap-3 rounded-input px-4 py-3",
            out ? "bg-tone-amber-tint text-tone-amber-ink" : verdict?.position === "in" ? "bg-tone-green-tint text-tone-green-ink" : "bg-surface-sunken",
          )}
        >
          {out ? <AlertTriangle aria-hidden="true" strokeWidth={2} className="mt-1 size-6 shrink-0" /> : verdict?.position === "in" ? <CheckCircle2 aria-hidden="true" strokeWidth={2} className="mt-1 size-6 shrink-0" /> : null}
          <div className="flex min-w-0 flex-col gap-0.5">
            {verdict ? (
              <p className="m-0 text-[22px] leading-8 font-bold">
                <span className="font-mono tabular-nums">{sectionOrNull(fmt, verdict.kgPer12ftMilli) ?? ""}</span> <span className="text-[15px] font-semibold">{sectionUnit(fmt)}</span>
              </p>
            ) : unchecked ? null : (
              <Skeleton className="h-8 w-40" />
            )}
            <p className="m-0 text-[15px] leading-6 font-medium">
              {unchecked
                ? t("pack.each.unchecked")
                : !verdict
                  ? t("common.loading")
                  : !band || !verdict.position
                    ? fitText(t, verdict.fit) || t("status.range.noRange")
                    : verdict.position === "below"
                      ? t("pack.each.below", { band })
                      : verdict.position === "above"
                        ? t("pack.each.above", { band })
                        : t("pack.each.inside", { band })}
            </p>
            {verdict?.position && verdict.fit.count > 0 ? <TierFitText fit={verdict.fit} was={verdict.wasTier} /> : null}
          </div>
        </div>

        {problem ? <SaveErrorNotice problem={problem} /> : null}
      </div>
    </Dialog>
  );
}

function Big({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-col">
      <dt className="text-[14px] font-semibold text-muted-foreground">{label}</dt>
      <dd className="m-0 font-mono text-[40px] leading-[1.15] font-bold tracking-[-0.02em] break-words tabular-nums sm:text-[48px]">{value}</dd>
    </div>
  );
}

function Fact({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex min-w-0 flex-col", className)}>
      <dt className="text-[14px] font-semibold text-muted-foreground">{label}</dt>
      <dd className="m-0 font-mono text-[20px] leading-7 font-semibold break-words">{children}</dd>
    </div>
  );
}
