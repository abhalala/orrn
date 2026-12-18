import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Dialog } from "@orrn/ui/components/dialog";
import { EmptyState } from "@orrn/ui/components/empty-state";
import { HowToButton } from "@orrn/ui/components/how-to-button";
import { UiLink } from "@orrn/ui/components/link";
import { usePrefersReducedMotion } from "@orrn/ui/components/motion";
import { PageHeader } from "@orrn/ui/components/page-header";
import { Skeleton } from "@orrn/ui/components/skeleton";
import { Stepper } from "@orrn/ui/components/stepper";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { BundlesStep } from "@/features/pack/bundles-step";
import { DieStep, type DieOption } from "@/features/pack/die-step";
import { lengthUnitOf, type RangeState } from "@/features/pack/pack-ui";
import { ReviewStep } from "@/features/pack/review-step";
import { dropUnpackableCopy, isSettingUp } from "@/features/pack/source-gate";
import { VoidedNotice } from "@/features/pack/voided-notice";
import { LeaveDialog, type Leaving } from "@/features/pack/ways-out";
import { WholeSave } from "@/features/pack/whole-save";
import { reachableStep, sessionOpen, usePackDraft, type PackStep } from "@/features/pack/use-pack-draft";
import { usePackEach, type SaveProblem } from "@/features/pack/use-pack-each";
import { useCanPrintLabels } from "@/features/pack/use-print-labels";
import { useDieCopies } from "@/features/pack/use-pack-server";
import { useYards, writeLastYard } from "@/features/pack/use-yards";
import { can, useMe } from "@/shared/lib/me";
import { trpc } from "@/shared/utils/trpc";

export const Route = createFileRoute("/_tenant/pack/new")({
  component: NewPackSession,
});

/** How long the totals block pops before the session page opens (the `pop` keyframe is 600 ms). */
const POP_MS = 420;

function NewPackSession() {
  const { t } = useT();
  const { data: me } = useMe();
  if (!me?.company) return null;
  if (!can(me, "bundle.pack")) {
    return (
      <>
        <PageHeader title={t("pack.new.title")} back={{ to: "/pack", label: t("pack.title") }} />
        <div className="rounded-card border border-border bg-card">
          <EmptyState
            title={t("pack.new.forbidden")}
            action={
              <Button asChild variant="secondary">
                <UiLink to="/pack">{t("pack.title")}</UiLink>
              </Button>
            }
          />
        </div>
      </>
    );
  }
  return <PackFlow key={`${me.company.id}:${me.user.id}`} companyId={me.company.id} userId={me.user.id} settings={me.company.settings} />;
}

function PackFlow({ companyId, userId, settings }: { companyId: string; userId: string; settings: unknown }) {
  const { t } = useT();
  const navigate = useNavigate();
  const reduced = usePrefersReducedMotion();
  const unit = lengthUnitOf(settings);
  const settingUp = isSettingUp(settings);
  const { draft, update, current, discard, finish, restored } = usePackDraft(companyId, userId, unit);
  const { canPrint, checking } = useCanPrintLabels();
  const yards = useYards();
  const each = usePackEach({ draft, update, current, unit, yards, canPrint, checking });
  const open = sessionOpen(draft);
  // While the yards load, a restored draft waits on its own step (no flash of step 1 then back to the yard).
  const step: PackStep = yards.loading ? draft.step : reachableStep(draft, { yardIds: yards.yardIds });
  const yardCode = yards.yards.find((y) => y.id === draft.defaults.locationId)?.code ?? null;
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [finishProblem, setFinishProblem] = useState<SaveProblem | null>(null);
  const [popped, setPopped] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [showRestored, setShowRestored] = useState(restored);
  const stepChanged = useRef(false);

  const die = useQuery({
    ...trpc.die.get.queryOptions({ id: draft.dieId ?? "" }),
    enabled: draft.dieId !== null,
  });
  const dieOption = (die.data as DieOption | undefined) ?? null;
  // Chips and announcements wait for the die's range instead of saying "No range set".
  const rangeState: RangeState = dieOption
    ? "ready"
    : draft.dieId === null
      ? "ready"
      : die.isError
        ? "failed"
        : "loading";

  // A kept draft can open on Bundles or Review, past the Source step: a die copy that cannot be packed from
  // leaves the draft here too, so the save does not send it.
  const copies = useDieCopies(draft.dieId).data?.items;
  useEffect(() => {
    // Saved bundles carry their copy already; the rest of the session stays on it.
    if (open) return;
    const defaults = dropUnpackableCopy(draft.defaults, copies, settingUp);
    if (defaults !== draft.defaults) update((d) => ({ ...d, defaults: dropUnpackableCopy(d.defaults, copies, settingUp) }));
  }, [copies, draft.defaults, settingUp, update, open]);

  const goTo = (next: PackStep) => {
    stepChanged.current = true;
    setFinishProblem(null);
    update((d) => ({ ...d, step: next }));
  };

  // Each step change starts at its heading (step 2 moves on to the weight field itself).
  useEffect(() => {
    if (!stepChanged.current) return;
    stepChanged.current = false;
    // Step 2 focuses its weight field, which scrolls the open card into view.
    if (step === 1) return;
    headingRef.current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
  }, [step, reduced]);

  // Leaving before the pop finishes cancels the hop to the session page.
  const leaveTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(leaveTimer.current), []);

  const announce = (message: string) => {
    // Same text twice in a row still has to be read out: clear first.
    setAnnouncement("");
    requestAnimationFrame(() => setAnnouncement(message));
  };

  // A restored draft opens on its next bundle (focus there, the notice above may be off screen): say it politely.
  const unsaved = draft.bundles.some((b) => !b.saved);
  const restoredText = draft.groupId && !unsaved ? t("pack.each.sessionOpen", { code: draft.code ?? "" }) : t("pack.new.draftKept");
  useEffect(() => {
    if (!restored) return;
    const id = window.setTimeout(() => setAnnouncement(restoredText), 300);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- said once, when the screen opens
  }, []);

  // The yard is remembered for the next session as soon as a bundle is saved into it.
  const groupId = draft.groupId;
  const yardId = draft.defaults.locationId;
  useEffect(() => {
    if (groupId && yardId) writeLastYard(companyId, yardId);
  }, [groupId, yardId, companyId]);

  /** The bundles are saved already: this saves the rejects, forgets the draft and opens the session. */
  const finishSession = async () => {
    if (!groupId || popped) return;
    setFinishProblem(null);
    const res = await each.finishRejects();
    if (!res) return;
    if (!res.ok) {
      setFinishProblem(res.problem);
      return;
    }
    closeSession(groupId);
  };

  const closeSession = (id: string) => {
    finish();
    setPopped(true);
    announce(t("pack.each.finished"));
    toast.success(t("pack.each.finished"));
    leaveTimer.current = window.setTimeout(() => navigate({ to: "/pack/$id", params: { id } }), reduced ? 0 : POP_MS);
  };

  // A save, or the rejects, never got a clear answer: the packer can leave it behind, after a warning.
  const [leaving, setLeaving] = useState<Leaving | null>(null);
  const startEmpty = () => {
    setShowRestored(false);
    setFinishProblem(null);
    stepChanged.current = true;
    discard();
  };
  const leave = () => {
    setLeaving(null);
    if (leaving === "session") startEmpty();
    else if (groupId && !popped) {
      setFinishProblem(null);
      closeSession(groupId);
    }
  };

  const steps = [t("pack.new.steps.die"), t("pack.new.steps.bundles"), t("pack.new.steps.review")];

  return (
    <>
      <PageHeader
        title={t("pack.new.title")}
        back={{ to: "/pack", label: t("pack.title") }}
        actions={<HowToButton slug="pack-session" />}
      />

      <p aria-live="polite" role="status" className="sr-only">
        {announcement}
      </p>

      {showRestored && (draft.bundles.length > 0 || draft.groupId) ? (
        <div
          data-slot="draft-restored"
          className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-card border border-border bg-card px-4 py-2.5"
        >
          {/* A real basis: the row wraps the buttons below before it squeezes the text (long Hindi labels). */}
          <p className="m-0 min-w-0 flex-1 basis-[14rem] text-[14px] font-medium">{restoredText}</p>
          <div className="flex flex-wrap gap-2">
            {/* Saved bundles are stock: they are removed one by one, never discarded. */}
            {open ? null : (
              <Button variant="ghost" onClick={() => setDiscardOpen(true)}>
                {t("pack.new.discardDraft")}
              </Button>
            )}
            <Button variant="secondary" onClick={() => setShowRestored(false)}>
              {t("common.close")}
            </Button>
          </div>
        </div>
      ) : null}

      {each.voided.length > 0 ? <VoidedNotice serials={each.voided} onClose={each.clearVoided} /> : null}

      <Stepper steps={steps} current={step} />

      <section aria-labelledby="pack-step-heading" className="flex flex-col gap-4">
        <h2
          id="pack-step-heading"
          ref={headingRef}
          tabIndex={-1}
          className="m-0 font-display text-[22px] font-bold tracking-[-0.025em] outline-none max-sm:sr-only"
        >
          {steps[step]}
        </h2>

        {step === 0 ? (
          <DieStep draft={draft} update={update} unit={unit} yards={yards} settings={settings} onNext={() => goTo(1)} />
        ) : yards.loading ? (
          <div aria-busy="true" className="flex flex-col gap-3">
            <Skeleton className="h-12 rounded-card" />
            <Skeleton className="h-[220px] rounded-card" />
          </div>
        ) : draft.pending?.whole ? (
          <WholeSave count={draft.bundles.length} busy={each.busy || !each.wholeProblem} problem={each.wholeProblem} onRetry={() => void each.sendWhole()} onStartNew={() => setLeaving("session")} />
        ) : step === 1 ? (
          <BundlesStep
            draft={draft}
            update={update}
            unit={unit}
            die={dieOption}
            dieLoading={die.isPending && draft.dieId !== null}
            rangeState={rangeState}
            onRetryDie={() => void die.refetch()}
            yardCode={yardCode}
            onChangeDefaults={() => goTo(0)}
            onReview={() => goTo(2)}
            announce={announce}
            each={each}
            canPrint={canPrint}
            checking={checking}
            onFinish={() => void finishSession()}
            finishing={popped}
            finishProblem={finishProblem}
            onSkipRejects={() => setLeaving("rejects")}
            onStartNew={() => setLeaving("session")}
            leaving={leaving !== null}
          />
        ) : (
          <ReviewStep
            draft={draft}
            unit={unit}
            die={dieOption}
            rangeState={rangeState}
            yardCode={yardCode}
            finishing={each.busy || popped}
            problem={finishProblem}
            onSkipRejects={() => setLeaving("rejects")}
            popped={popped}
            onBack={() => goTo(1)}
            onFinish={() => void finishSession()}
          />
        )}
      </section>

      {leaving ? <LeaveDialog leaving={leaving} draft={draft} onLeave={leave} onClose={() => setLeaving(null)} /> : null}

      <Dialog
        open={discardOpen}
        onOpenChange={setDiscardOpen}
        title={t("pack.new.discardTitle")}
        description={t("pack.new.discardBody", { count: draft.bundles.length })}
        actions={
          <>
            <Button variant="secondary" onClick={() => setDiscardOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setDiscardOpen(false);
                startEmpty();
              }}
            >
              {t("pack.new.discard")}
            </Button>
          </>
        }
      />
    </>
  );
}
