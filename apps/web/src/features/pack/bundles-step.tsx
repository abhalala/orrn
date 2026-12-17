import { gToKg, type LengthUnit } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Chip } from "@orrn/ui/components/chip";
import { NumberInput, TextInput } from "@orrn/ui/components/field";
import { TextArea } from "@orrn/ui/components/input";
import { Skeleton } from "@orrn/ui/components/skeleton";
import { cn } from "@orrn/ui/lib/utils";
import { AlertCircle, AlertTriangle, CheckCircle2, ChevronDown, Pencil, Scale } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";

import type { DieOption } from "./die-step";
import {
  bandText,
  driftChipTone,
  driftText,
  positionKey,
  positionTone,
  type LineVerdict } from "./line-preview";
import { TierFitText, fitText } from "@/features/die-room/tier-fit";
import { LengthThreeBoxes } from "./length-three-boxes";
import { EMPTY_LENGTH, lengthMmOf, lengthTyped, lengthTypedFromMm, type LengthTyped } from "./length-three";
import { parsePieces, parseWeightG } from "./pack-math";
import { Measure, PackBar, dieRangeText, type RangeState } from "./pack-ui";
import { ConfirmBundle } from "./confirm-bundle";
import { LabelFallback } from "./print-panel";
import { RejectsPanel } from "./rejects-panel";
import { RemoveBundle } from "./remove-bundle";
import { FinishNotice } from "./save-error-notice";
import type { Outcome, PackEach, SaveProblem } from "./use-pack-each";
import {
  gramsToFieldText,
  gramsToKgText,
  typedWeightNeedsReason,
  weightProvenance,
  type ScaleView } from "./scale-view";
import { useLinePreview, useLinesPreview, useScale } from "./use-pack-server";
import { focusSelected, stillMayFocus } from "./focus-weight";
import {
  MAX_BUNDLES,
  addReject,
  removeBundle,
  removeReject,
  sessionFull,
  sessionOpen,
  type DraftBundle,
  type PackDraft } from "./use-pack-draft";
import { Can } from "@/shared/components/can";
import { useFmt } from "@/shared/lib/fmt";
import { countText, kgGrouped1, kgGrouped2, kgGrouped3, massUnit, sectionOrNull, sectionUnit } from "@/shared/lib/fmt-text";
import { PlantInput } from "@/shared/components/plant-input";
import { LENGTH_MM, MASS_KG, type EntrySpec } from "@/shared/lib/plant-input";

type Props = {
  draft: PackDraft;
  update(fn: (d: PackDraft) => PackDraft): void;
  unit: LengthUnit;
  die: DieOption | null;
  dieLoading: boolean;
  /** Whether the die's range is known yet; until then chips and announcements do not judge. */
  rangeState: RangeState;
  onRetryDie(): void;
  /** The session's yard code ("Y3"), or null when the company packs without yards. */
  yardCode: string | null;
  onChangeDefaults(): void;
  onReview(): void;
  announce(message: string): void;
  /** Saves each bundle and prints its label. */
  each: PackEach;
  canPrint: boolean;
  checking: boolean;
  /** Ends a session with no bundle left in it (Review has nothing to show). */
  onFinish(): void;
  finishing: boolean;
  finishProblem: SaveProblem | null;
  onSkipRejects(): void;
  /** Asks before the stuck session is left behind. */
  onStartNew(): void;
  /** That question is open: the popup makes room for it. */
  leaving: boolean;
};

/** The bundle in the popup: a new one (`at` null), a row typed earlier but not saved, or a saved one changed. */
type Confirming = { bundle: DraftBundle; at: number | null; saved: DraftBundle["saved"] | null };

/** "52.4" for the weight field from stored grams (no grouping, no trailing zeros). */
const weightText = (g: number) => String(Number(gToKg(g).toFixed(3)));

/**
 * Step 2: one open card per bundle with just Weight (kg) and Pieces. Enter in
 * Weight moves to Pieces; Enter in Pieces opens the popup that shows the bundle
 * large. Its button saves the bundle, prints its label and empties the card for
 * the next one. kg/12ft is worked out live and coloured against the die's range.
 * Saved bundles are rows above the card, each with its number and its label; a
 * row opens that bundle for changes (a new label) or removal (void). The bar keeps the running total and Review in reach.
 */
export function BundlesStep({
  draft,
  update,
  unit,
  die,
  dieLoading,
  rangeState,
  onRetryDie,
  yardCode,
  onChangeDefaults,
  onReview,
  announce,
  each,
  canPrint,
  checking,
  onFinish,
  finishing,
  finishProblem,
  onSkipRejects,
  onStartNew,
  leaving,
}: Props) {
  const fmt = useFmt();
  const { t } = useT();
  const uid = useId();
  const weightRef = useRef<HTMLInputElement | null>(null);
  const piecesRef = useRef<HTMLInputElement | null>(null);
  const cardRef = useRef<HTMLFormElement | null>(null);
  // Bumped whenever the card should come back into view (after the list above it has re-rendered).
  const [revealTick, setRevealTick] = useState(0);

  const [editIndex, setEditIndex] = useState<number | null>(null);
  const [weight, setWeight] = useState("");
  const [pieces, setPieces] = useState("");
  const [override, setOverride] = useState(false);
  const [len, setLen] = useState<LengthTyped>(EMPTY_LENGTH);
  const [po, setPo] = useState("");
  const [errors, setErrors] = useState<{ weight?: string; pieces?: string; length?: string }>({});
  const [popped, setPopped] = useState<number | null>(null);
  // The scale (FP-PK-02): the steady weight fills the field; typing over it, or typing with the scale
  // silent, asks a reason. `filledFrom` is the steady grams the field was filled with.
  const scale = useScale(true);
  const [filledFrom, setFilledFrom] = useState<number | null>(null);
  const [armed, setArmed] = useState(true);
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState(false);
  // Optional note when this bundle is cut shorter than the trolley line it came from.
  const [recut, setRecut] = useState("");
  const reasonRef = useRef<HTMLTextAreaElement | null>(null);

  const defaultLength = draft.defaults.lengthMm;
  const full = editIndex === null && sessionFull(draft);
  // A save without an answer (a reload in the middle of it) opens on its popup again.
  const [confirm, setConfirm] = useState<Confirming | null>(() =>
    draft.pending?.unsure ? { bundle: draft.pending.bundle, at: draft.pending.at, saved: null } : null,
  );
  const [failed, setFailed] = useState<Extract<Outcome, { ok: false }> | null>(null);
  const [removing, setRemoving] = useState<{ id: string; serial: string } | null>(null);
  const [removeProblem, setRemoveProblem] = useState<SaveProblem | null>(null);

  /**
   * Focus Weight without the browser's own scroll (it can leave it under the sticky bar), its text
   * selected so the first keystroke replaces it and never lands in front of it (BACKLOG 64).
   */
  const focusWeight = () => {
    focusSelected(weightRef.current);
    setRevealTick((n) => n + 1);
  };

  // Land on the weight field when the step opens, with a bundle that did not get saved back in the card.
  useEffect(() => {
    if (draft.pending) fillCard(draft.pending.bundle, draft.pending.at);
    focusWeight();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, []);

  // A row can leave the list by itself (a bundle made void elsewhere): the open card stays with its own bundle.
  const rowsBefore = useRef(draft.bundles);
  useLayoutEffect(() => {
    const before = rowsBefore.current;
    const now = draft.bundles;
    rowsBefore.current = now;
    if (now.length >= before.length) return;
    const moved = (i: number) => {
      const was = before[i];
      return now.findIndex((b) => b === was || (b.saved !== undefined && b.saved.id === was?.saved?.id));
    };
    setPopped(null);
    if (editIndex !== null) {
      const i = moved(editIndex);
      if (i < 0) resetCard();
      else setEditIndex(i);
    }
    setConfirm((c) => (c && c.at !== null ? { ...c, at: Math.max(moved(c.at), 0) } : c));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the rows change
  }, [draft.bundles]);

  // The popup closed (saved, or Go back): the cursor is in Weight, after the dialog has let go of focus.
  const wasOpen = useRef(false);
  useEffect(() => {
    const open = confirm !== null;
    const closed = wasOpen.current && !open;
    wasOpen.current = open;
    if (!closed) return;
    const id = window.setTimeout(focusWeight, 0);
    return () => window.clearTimeout(id);
  }, [confirm]);

  // Keep the whole open card above the sticky bar and tab bar (its scroll margins), once rows above it have rendered.
  useLayoutEffect(() => {
    if (revealTick > 0) cardRef.current?.scrollIntoView({ block: "nearest" });
  }, [revealTick]);

  const resetCard = () => {
    setEditIndex(null);
    setWeight("");
    setPieces("");
    setOverride(false);
    setLen(EMPTY_LENGTH);
    setPo("");
    setErrors({});
    setFilledFrom(null);
    setReason("");
    setReasonError(false);
    setRecut("");
  };

  // A steady weight fills an empty weight field (or one still holding the last scale fill). After a
  // bundle is saved it waits for the scale to settle on something new, so the same bundle is never
  // filled twice.
  const stable = scale.view.state === "stable" ? scale.view.grams : null;
  const latest = useRef({ weight, filledFrom });
  latest.current = { weight, filledFrom };
  useEffect(() => {
    if (stable === null) {
      setArmed(true);
      return;
    }
    // Nor while the popup is open: Go back finds the card as it was.
    if (editIndex !== null || !armed || confirm !== null) return;
    const { weight: w, filledFrom: f } = latest.current;
    const holdsScaleFill = f !== null && w === gramsToFieldText(f);
    if (w.trim() !== "" && !holdsScaleFill) return;
    setWeight(gramsToFieldText(stable));
    setFilledFrom(stable);
    setErrors((x) => (x.weight ? { ...x, weight: undefined } : x));
  }, [stable, armed, editIndex, confirm]);

  const overrideLengthTyped = override && lengthTyped(len);
  const overrideLength = overrideLengthTyped ? lengthMmOf(len) : null;
  const liveLength = overrideLength ?? defaultLength;
  // A trolley line is the source and this bundle is shorter than the line's cut length.
  const trolleyCut = draft.defaults.ageingRowId ? (draft.defaults.trolleyCutMm ?? 0) : 0;
  const recutShown = (len: number) => trolleyCut > 0 && len > 0 && len < trolleyCut;
  const liveWeightG = parseWeightG(weight);
  const livePieces = parsePieces(pieces);
  // The verdict is the server's (kg/12 ft, band position, drift): nothing is worked out on this screen.
  const live = useLinePreview({
    dieId: draft.dieId,
    dieInstanceId: draft.defaults.dieInstanceId,
    lengthMm: liveLength,
    weightG: liveWeightG,
    pieces: livePieces,
  });
  const viewState = scale.view;
  const typedOverScale = liveWeightG !== null && !(filledFrom !== null && filledFrom === liveWeightG);
  const askReason = typedWeightNeedsReason(viewState) && typedOverScale;
  // Verdicts for the saved bundles, one call.
  const saved = useLinesPreview(
    draft.dieId,
    draft.defaults.dieInstanceId,
    draft.bundles.map((b) => ({ lengthMm: b.lengthMm ?? defaultLength, weightG: b.weightG, pcs: b.pieces })),
  );

  /** Validates the card; returns the bundle or null (errors shown, focus on the first bad field). */
  const readCard = (): DraftBundle | null => {
    const weightG = parseWeightG(weight);
    const pcs = parsePieces(pieces);
    const next: typeof errors = {};
    if (weightG === null) next.weight = t("pack.new.weightRequired");
    if (pcs === null) next.pieces = t("pack.new.piecesRequired");
    if (overrideLengthTyped && overrideLength === null) next.length = t("pack.new.cutLengthRequired");
    // A typed weight with a scale connected says why (D12); the server asks again at save.
    const typedNeedsWhy = weightG !== null && typedWeightNeedsReason(viewState) && !(filledFrom !== null && filledFrom === weightG);
    if (typedNeedsWhy && !reason.trim()) {
      setReasonError(true);
      if (!next.weight && !next.pieces && !next.length) reasonRef.current?.focus();
    } else setReasonError(false);
    setErrors(next);
    if (next.weight) weightRef.current?.focus();
    else if (next.pieces) piecesRef.current?.focus();
    if (weightG === null || pcs === null || next.length || (typedNeedsWhy && !reason.trim())) return null;
    const ownPo = override ? po.trim() : "";
    const recutNote = recutShown(overrideLength ?? defaultLength) ? recut.trim() : "";
    // Provenance is sent only when a scale is connected; without one every weight is typed.
    const prov = typedWeightNeedsReason(viewState)
      ? weightProvenance({ weightG, filledFromG: filledFrom, lastStableG: scale.lastStableG })
      : null;
    return {
      weightG,
      pieces: pcs,
      ...(overrideLength !== null && overrideLength !== defaultLength ? { lengthMm: overrideLength } : {}),
      ...(ownPo && ownPo !== (draft.defaults.po ?? "") ? { po: ownPo } : {}),
      ...(prov ? { weightSource: prov.weightSource, ...(prov.scaleReadingG ? { scaleReadingG: prov.scaleReadingG } : {}) } : {}),
      ...(prov?.weightSource === "manual" && reason.trim() ? { weightOverrideReason: reason.trim() } : {}),
      ...(recutNote ? { recutReason: recutNote } : {}),
    };
  };

  /** Opens the popup for the card; nothing is saved yet. */
  const check = () => {
    if (confirm || each.busy) return;
    const old = editIndex !== null ? draft.bundles[editIndex] : undefined;
    // Nothing changed on a saved bundle: nothing to save and no new label.
    if (old?.saved && !cardDirty()) {
      resetCard();
      focusWeight();
      return;
    }
    const b = readCard();
    if (!b) return;
    setFailed(null);
    setConfirm({ bundle: b, at: old?.saved ? null : editIndex, saved: old?.saved ?? null });
  };

  const settle = (res: Outcome | null) => {
    if (!res) return;
    if (!res.ok) {
      setFailed(res);
      return;
    }
    const was = confirm;
    const row = was?.saved ? draft.bundles.findIndex((b) => b.saved?.id === was.saved?.id) : (was?.at ?? draft.bundles.length);
    announce(t(was?.saved ? "pack.each.changed" : "pack.each.saved", { serial: res.serial }));
    setPopped(row);
    setFailed(null);
    setConfirm(null);
    resetCard();
    // The bundle stays on the scale for a moment: wait for the next steady weight.
    setArmed(false);
    // Bundles typed before orrn saved each one at once: the next of them opens by itself.
    const next = draft.bundles.findIndex((b, i) => !b.saved && i !== was?.at);
    if (was && !was.saved && was.at !== null && next >= 0) fillCard(draft.bundles[next]!, next);
  };

  const go = async () => {
    if (!confirm) return;
    settle(confirm.saved ? await each.correct(confirm.bundle, confirm.saved) : await each.save(confirm.bundle, confirm.at));
  };

  // The save sent again after a reload has its answer.
  const { resent, clearResent } = each;
  useEffect(() => {
    if (!resent) return;
    clearResent();
    settle(resent);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per answer
  }, [resent]);

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    check();
  };

  const onWeightKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (parseWeightG(weight) === null) {
      setErrors((x) => ({ ...x, weight: t("pack.new.weightRequired") }));
      return;
    }
    setErrors((x) => ({ ...x, weight: undefined }));
    piecesRef.current?.focus();
  };

  /**
   * True when the open card holds typing that is not saved: a new bundle with
   * anything typed, or a saved bundle whose fields were changed.
   */
  const cardDirty = (): boolean => {
    if (editIndex === null) return weight.trim() !== "" || pieces.trim() !== "";
    const b = draft.bundles[editIndex];
    if (!b) return false;
    const was = lengthTypedFromMm(b.lengthMm ?? 0);
    return (
      parseWeightG(weight) !== b.weightG ||
      parsePieces(pieces) !== b.pieces ||
      (recutShown(b.lengthMm ?? defaultLength) ? recut.trim() : "") !== (b.recutReason ?? "").trim() ||
      override !== (b.lengthMm !== undefined || b.po !== undefined) ||
      (override &&
        (lengthMmOf(len) !== lengthMmOf(was) || po !== (b.po ?? "")))
    );
  };

  const fillCard = (b: DraftBundle, i: number | null) => {
    setEditIndex(i);
    setWeight(weightText(b.weightG));
    setPieces(String(b.pieces));
    const own = b.lengthMm !== undefined || b.po !== undefined;
    setOverride(own);
    setLen(lengthTypedFromMm(b.lengthMm ?? 0));
    setPo(b.po ?? "");
    setErrors({});
    setFilledFrom(b.weightSource === "scale" ? (b.scaleReadingG ?? null) : null);
    setReason(b.weightOverrideReason ?? "");
    setReasonError(false);
    setRecut(b.recutReason ?? "");
  };

  const startEdit = (i: number) => {
    const b = draft.bundles[i];
    if (!b || i === editIndex || each.busy) return;
    // Never drop typing silently: the open card is checked first.
    if (cardDirty()) {
      check();
      return;
    }
    fillCard(b, i);
    // After React has written the bundle's values; skipped if the person moved on in that frame.
    const before = typeof document === "undefined" ? null : document.activeElement;
    requestAnimationFrame(() => {
      if (stillMayFocus(before, document.activeElement, document.body)) focusWeight();
    });
  };

  const editing = editIndex !== null ? draft.bundles[editIndex] : undefined;

  const remove = () => {
    if (editIndex === null) return;
    if (editing?.saved) {
      setRemoveProblem(null);
      setRemoving(editing.saved);
      return;
    }
    const n = editIndex + 1;
    update((d) => removeBundle(d, editIndex));
    announce(t("pack.new.bundleRemoved", { n }));
    setPopped(null);
    resetCard();
    focusWeight();
  };

  const removeSaved = async (reason: string) => {
    if (!removing) return;
    const res = await each.remove(removing, reason);
    if (!res) return;
    if (!res.ok) {
      setRemoveProblem(res.problem);
      return;
    }
    announce(t("pack.each.removed", { serial: res.serial }));
    setRemoving(null);
    setPopped(null);
    resetCard();
    window.setTimeout(focusWeight, 0);
  };

  const unsaved = draft.bundles.filter((b) => !b.saved).length;
  const open = sessionOpen(draft);
  const emptied = open && draft.bundles.length === 0;

  const review = () => {
    // A bundle typed (or changed) but not saved yet is checked first, so Review never drops it.
    if (cardDirty() || (editing && !editing.saved)) check();
    else if (unsaved > 0) startEdit(draft.bundles.findIndex((b) => !b.saved));
    else if (emptied) onFinish();
    else onReview();
  };

  const totals = draft.bundles.reduce(
    (acc, b) => ({ pieces: acc.pieces + b.pieces, weightG: acc.weightG + b.weightG }),
    { pieces: 0, weightG: 0 },
  );
  const rejectPcs = (draft.rejects ?? []).reduce((s, r) => s + r.pcs, 0);
  const cardNumber = editIndex !== null ? editIndex + 1 : draft.bundles.length + 1;
  const overrideId = `${uid}-override`;

  return (
    <div className="flex flex-col gap-4">
      <SessionStrip
        draft={draft}
        unit={unit}
        die={die}
        dieLoading={dieLoading}
        yardCode={yardCode}
        // Saved bundles fix the die, the yard and the order: another source is another session.
        onChange={open ? null : onChangeDefaults}
      />

      {rangeState === "failed" ? (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-card bg-tone-red-tint px-4 py-2.5 text-tone-red-ink"
        >
          <p className="m-0 min-w-0 flex-1 basis-[14rem] text-[14px] font-medium">{t("pack.new.rangeFailed")}</p>
          <Button variant="secondary" onClick={onRetryDie}>
            {t("common.retry")}
          </Button>
        </div>
      ) : null}

      <section aria-labelledby={`${uid}-saved`} className="flex flex-col gap-2">
        <h3 id={`${uid}-saved`} className="m-0 text-[15px] font-semibold">
          {t("pack.new.savedBundles")}
        </h3>
        {draft.bundles.length === 0 ? (
          <p className="m-0 text-[14px] text-muted-foreground">{t("pack.new.noBundlesYet")}</p>
        ) : (
          <>
          {unsaved > 0 ? (
            <p role="status" className="m-0 rounded-card bg-tone-amber-tint px-4 py-3 text-[14px] font-medium text-tone-amber-ink">
              {t("pack.each.unsavedHint", { count: unsaved })}
            </p>
          ) : null}
          <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
            {draft.bundles.map((b, i) => (
              <li key={b.saved?.id ?? `${i}-${b.weightG}-${b.pieces}`} className="flex flex-col gap-1.5 md:flex-row md:items-center md:gap-3">
                <SavedRow
                  index={i}
                  bundle={b}
                  unit={unit}
                  defaultLength={defaultLength}
                  verdict={saved.verdicts[i] ?? null}
                  editing={editIndex === i}
                  popped={popped === i}
                  onEdit={() => startEdit(i)}
                />
                <LabelCell
                  bundle={b}
                  sending={Boolean(b.saved && each.sending.has(b.saved.id))}
                  canPrint={canPrint}
                  onPrint={() => each.printAgain(b)}
                />
              </li>
            ))}
          </ol>
          </>
        )}
      </section>

      {full ? (
        <p
          role="status"
          className="m-0 rounded-card bg-tone-amber-tint px-4 py-3 text-[14px] font-medium text-tone-amber-ink"
        >
          {t("pack.each.full", { max: MAX_BUNDLES })}
        </p>
      ) : (
        <form
          ref={cardRef}
          noValidate
          onSubmit={onSubmit}
          aria-labelledby={`${uid}-card`}
          data-slot="bundle-card"
          data-editing={editIndex !== null || undefined}
          className={cn(
            "flex scroll-mt-24 scroll-mb-[calc(var(--shell-tabbar-offset)+108px)] flex-col gap-4 rounded-card border bg-card p-4 shadow-md sm:p-5",
            editIndex !== null ? "border-foreground" : "border-border",
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 id={`${uid}-card`} className="m-0 font-display text-[20px] font-bold tracking-[-0.02em]">
              {editing?.saved
                ? t("pack.each.changeTitle", { serial: editing.saved.serial })
                : editIndex !== null
                ? t("pack.new.editingBundle", { n: cardNumber })
                : t("pack.new.bundleNumber", { n: cardNumber })}
            </h3>
            {editIndex !== null ? (
              <Button variant="ghost" onClick={resetCard}>
                {t("common.cancel")}
              </Button>
            ) : null}
          </div>

          <div className="grid grid-cols-2 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.1fr)] md:gap-4">
            <BigNumberField
              id={`${uid}-w`}
              inputRef={weightRef}
              label={t("pack.new.weight")}
              value={weight}
              onChange={(v) => {
                setWeight(v);
                if (errors.weight) setErrors((x) => ({ ...x, weight: undefined }));
              }}
              onKeyDown={onWeightKey}
              spec={MASS_KG}
              error={errors.weight}
              enterKeyHint="next"
            />
            <BigNumberField
              id={`${uid}-p`}
              inputRef={piecesRef}
              label={t("pack.new.pieces")}
              value={pieces}
              onChange={(v) => {
                setPieces(v);
                if (errors.pieces) setErrors((x) => ({ ...x, pieces: undefined }));
              }}
              suffix={t("units.pcs")}
              error={errors.pieces}
              enterKeyHint="next"
            />
            <LiveReadout
              verdict={live.verdict}
              loading={live.loading}
              rangeState={rangeState}
              die={die}
              copyCode={null}
              className="col-span-2 md:col-span-1"
            />
          </div>

          <ScaleStrip
            view={viewState}
            weightText={weight}
            onUse={(grams) => {
              setWeight(gramsToFieldText(grams));
              setFilledFrom(grams);
              setErrors((x) => ({ ...x, weight: undefined }));
              setReasonError(false);
            }}
            filledFrom={filledFrom}
            typed={askReason}
            reason={reason}
            reasonError={reasonError}
            reasonRef={reasonRef}
            onReason={(v) => {
              setReason(v);
              if (v.trim()) setReasonError(false);
            }}
            uid={uid}
          />

          <div className="flex flex-col gap-3">
            <button
              type="button"
              aria-expanded={override}
              aria-controls={overrideId}
              onClick={() => {
                // Opening the panel makes the card taller: bring Save bundle back above the bar.
                if (!override) setRevealTick((n) => n + 1);
                setOverride((o) => !o);
              }}
              className="animate-press -ml-2 inline-flex min-h-11 items-center gap-1.5 self-start rounded-full px-2 text-[15px] font-semibold text-foreground transition-colors duration-[var(--dur-fast)] hover:bg-accent"
            >
              <ChevronDown
                aria-hidden="true"
                strokeWidth={2}
                className={cn("size-5 transition-transform duration-[var(--dur-fast)]", override && "rotate-180")}
              />
              {t("pack.new.differentLengthPo")}
            </button>
            <div
              id={overrideId}
              hidden={!override}
              className="grid gap-3 rounded-input bg-surface-sunken p-3 sm:grid-cols-2 sm:p-4"
            >
              <OverrideLength value={len} onChange={setLen} error={errors.length} uid={uid} />
              <div className="flex min-w-0 flex-col gap-1.5">
                <label htmlFor={`${uid}-po`} className="text-[14px] font-semibold leading-5">
                  {t("pack.new.poForBundle")}
                </label>
                <TextInput
                  id={`${uid}-po`}
                  value={po}
                  onChange={(e) => setPo(e.currentTarget.value)}
                  maxLength={500}
                  autoComplete="off"
                  placeholder={draft.defaults.po ?? ""}
                  className="h-12 font-mono text-[16px]"
                />
              </div>
            </div>
          </div>

          {recutShown(liveLength) ? (
            <div data-slot="recut-reason" className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor={`${uid}-recut`} className="text-[14px] font-semibold leading-5">
                {t("reg.recut.label")}
              </label>
              <TextInput
                id={`${uid}-recut`}
                value={recut}
                onChange={(e) => setRecut(e.currentTarget.value)}
                maxLength={200}
                autoComplete="off"
                placeholder={t("reg.recut.placeholder")}
                aria-describedby={`${uid}-recut-hint`}
                className="h-12 text-[16px]"
              />
              <p id={`${uid}-recut-hint`} className="m-0 text-[13px] text-muted-foreground">
                {t("reg.recut.hint")}
              </p>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="lg" className="max-sm:flex-1 sm:min-w-[200px]">
              {t("pack.each.check")}
            </Button>
            {editing?.saved && canPrint ? (
              <Can do="spool.create_jobs">
                <Button
                  variant="secondary"
                  size="lg"
                  disabled={each.sending.has(editing.saved.id)}
                  onClick={() => each.printAgain(editing, editing.label?.state === "sent" || editing.label?.state === "printed")}
                >
                  {t("pack.each.printAgain")}
                </Button>
              </Can>
            ) : null}
            {editIndex !== null ? (
              <Can do={editing?.saved ? "bundle.void" : "bundle.pack"}>
                <Button variant="ghost" size="lg" onClick={remove} className="text-destructive">
                  {t("pack.new.removeBundle")}
                </Button>
              </Can>
            ) : null}
          </div>
        </form>
      )}

      {!canPrint && !checking && draft.groupId ? <LabelFallback groupId={draft.groupId} /> : null}

      <RejectsPanel
        locked={draft.rejectsSent === true}
        rejects={draft.rejects ?? []}
        onAdd={(r) => {
          update((d) => addReject(d, r));
          announce(t("pack.reject.added", { count: r.pcs }));
        }}
        onRemove={(i) => update((d) => removeReject(d, i))}
      />

      <PackBar
        notice={finishProblem ? <FinishNotice problem={finishProblem} onSkip={onSkipRejects} /> : null}
        summary={
          <div className="flex min-w-0 flex-col">
            <span className="text-[12px] font-medium text-muted-foreground max-sm:sr-only">
              {t("pack.new.runningTotal")}
            </span>
            <span className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[15px] font-semibold">
              <span data-testid="pack-total-bundles" className="whitespace-nowrap">
                {t("units.bundles", { count: draft.bundles.length })}
              </span>
              <Measure value={countText(fmt, totals.pieces)} unit={t("units.pcs")} />
              <Measure value={kgGrouped3(fmt, totals.weightG)} unit={massUnit(fmt)} />
              {rejectPcs > 0 ? <Measure value={countText(fmt, rejectPcs)} unit={t("pack.reject.unit")} /> : null}
            </span>
          </div>
        }
      >
        <Button size="lg" onClick={review} loading={finishing} disabled={draft.bundles.length === 0 && !open && !(weight.trim() && pieces.trim())}>
          {emptied && !cardDirty() ? t("pack.each.finish") : t("pack.new.review")}
        </Button>
      </PackBar>

      {confirm && !leaving ? (
        <ConfirmBundle
          bundle={confirm.bundle}
          draft={draft}
          dieCode={die?.sectionCode ?? ""}
          serial={confirm.saved?.serial ?? null}
          canPrint={canPrint}
          checking={checking}
          // A save left from before a reload is sent again by itself.
          busy={each.busy || (Boolean(draft.pending?.unsure) && !failed)}
          problem={failed?.problem ?? null}
          mustRetry={failed?.unsure === true}
          onConfirm={() => void go()}
          onStartNew={onStartNew}
          onBack={() => {
            setConfirm(null);
            setFailed(null);
          }}
        />
      ) : null}
      {removing ? (
        <RemoveBundle serial={removing.serial} busy={each.busy} problem={removeProblem} onRemove={(reason) => void removeSaved(reason)} onClose={() => setRemoving(null)} />
      ) : null}
    </div>
  );
}

/**
 * Weight or Pieces. Both accept a typed "." (NumberInput with decimals on):
 * a whole-number-only input drops the "." silently, so "20.5" pieces would
 * become 205; instead parsePieces refuses it with "Enter the pieces as a
 * whole number." (Same for the mm cut length: it rounds to whole mm.)
 */
function BigNumberField({
  id,
  inputRef,
  label,
  value,
  onChange,
  onKeyDown,
  suffix,
  spec,
  error,
  enterKeyHint,
}: {
  id: string;
  inputRef: React.RefObject<HTMLInputElement | null>;
  label: string;
  value: string;
  onChange(v: string): void;
  onKeyDown?(e: KeyboardEvent<HTMLInputElement>): void;
  suffix?: string;
  /** A weight or length box: takes the plant's unit while the draft stays in the unit the model reads. */
  spec?: EntrySpec;
  error?: string;
  enterKeyHint?: "next" | "done";
}) {
  const errorId = `${id}-error`;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="text-[14px] font-semibold leading-5">
        {label}
      </label>
      {spec ? (
        <PlantInput spec={spec}
        id={id}
        ref={inputRef}
        value={value}
        onValueChange={onChange}
        onKeyDown={onKeyDown}
                enterKeyHint={enterKeyHint}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        className="h-16 text-[28px] font-semibold tracking-[-0.01em] pointer-coarse:h-16"
      />
      ) : (
        <NumberInput
        id={id}
        ref={inputRef}
        value={value}
        onValueChange={onChange}
        onKeyDown={onKeyDown}
                enterKeyHint={enterKeyHint}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        className="h-16 text-[28px] font-semibold tracking-[-0.01em] pointer-coarse:h-16"
       suffix={suffix} />
      )}
      {error ? (
        <p id={errorId} role="alert" className="m-0 flex items-start gap-1.5 text-[13px] font-medium leading-5 text-destructive">
          <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0" strokeWidth={2} />
          <span>{error}</span>
        </p>
      ) : null}
    </div>
  );
}

/**
 * The card's one loud element: kg/12ft as it is typed, worked out by the server (`bundle.previewLine`).
 * The colour IS the band position (green in the die's band, amber outside) and the word says it too;
 * the drift chip is the percent against the band start. Quiet until weight and pieces read as
 * numbers. Not a live region: the verdict is announced once, when the bundle is saved.
 */
function LiveReadout({
  verdict,
  loading,
  rangeState,
  die,
  copyCode,
  className,
}: {
  verdict: LineVerdict | null;
  loading: boolean;
  rangeState: RangeState;
  die: DieOption | null;
  copyCode: string | null;
  className?: string;
}) {
  const fmt = useFmt();
  const { t } = useT();
  const key = verdict ? positionKey(verdict.position) : null;
  const tone = verdict === null ? "idle" : verdict.position === "in" ? "green" : verdict.position ? "amber" : "neutral";
  const Icon = verdict?.position === "in" ? CheckCircle2 : AlertTriangle;
  const chip = verdict ? driftChipTone(verdict.driftTone) : null;
  const drift = verdict ? driftText(verdict.driftPercentTenths) : null;
  // The copy's band when the bundle names a copy, else the section's; the die range text until the server answers.
  const range = verdict?.band
    ? verdict.band.source === "tier"
      ? null // the tier line under the figure already names its range
      : t(verdict.band.source === "copy" ? "pack.new.liveBandCopy" : "pack.new.liveBand", { band: bandText(verdict.band, fmt) })
    : die
      ? dieRangeText(t, fmt, die)
      : null;
  void copyCode;
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <span className="text-[14px] font-semibold leading-5">{sectionUnit(fmt)}</span>
      <div
        data-slot="live-k12"
        data-tone={tone}
        data-verdict={verdict ? (verdict.position ?? "none") : undefined}
        data-loading={loading || undefined}
        className={cn(
          "flex min-h-16 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-input px-4 py-2 transition-colors duration-[var(--dur-base)]",
          tone === "idle" && "bg-surface-sunken text-muted-foreground",
          tone === "neutral" && "bg-surface-sunken text-foreground",
          tone === "green" &&
            "bg-[linear-gradient(160deg,var(--tone-green-from),var(--tone-green-to))] text-tone-green-on shadow-block",
          tone === "amber" &&
            "bg-[linear-gradient(160deg,var(--tone-amber-from),var(--tone-amber-to))] text-tone-amber-on shadow-block",
        )}
      >
        {verdict === null ? (
          <span className="text-[13px] leading-5 font-medium">
            {rangeState === "failed" ? t("pack.new.rangeUnknown") : t("pack.new.liveIncomplete")}
          </span>
        ) : (
          <>
            <span data-no-truncate="" data-testid="live-k12-value" className="font-mono text-[28px] font-semibold tracking-[-0.02em] tabular-nums">
              {sectionOrNull(fmt, verdict.kgPer12ftMilli) ?? ""}
            </span>
            <span className="inline-flex items-center gap-1.5 text-[14px] font-bold">
              {key ? <Icon aria-hidden="true" strokeWidth={2} className="size-[18px]" /> : null}
              {key ? t(key) : fitText(t, verdict.fit) || t("status.range.noRange")}
            </span>
          </>
        )}
      </div>
      {verdict && verdict.fit.count > 0 ? <TierFitText fit={verdict.fit} was={verdict.wasTier} detail /> : null}
      {verdict && chip && drift ? (
        <p className="m-0 flex flex-wrap items-center gap-2 text-[13px] leading-5 text-muted-foreground" data-slot="drift">
          <Chip tone={chip} data-testid="drift-chip" data-drift-tone={verdict.driftTone}>
            {t("pack.new.drift", { percent: drift })}
          </Chip>
          <span>{t("pack.new.driftBasis")}</span>
        </p>
      ) : null}
      {range ? (
        <span className="text-[13px] leading-5 font-medium text-muted-foreground tabular-nums">{range}</span>
      ) : null}
    </div>
  );
}

/**
 * The scale line under the weight: what the scale says, a button to take a steady weight, and (when
 * a scale is connected and the weight was typed) why it was typed.
 */
function ScaleStrip({
  view,
  weightText,
  onUse,
  filledFrom,
  typed,
  reason,
  reasonError,
  reasonRef,
  onReason,
  uid,
}: {
  view: ScaleView;
  weightText: string;
  onUse(grams: number): void;
  filledFrom: number | null;
  typed: boolean;
  reason: string;
  reasonError: boolean;
  reasonRef: React.RefObject<HTMLTextAreaElement | null>;
  onReason(v: string): void;
  uid: string;
}) {
  const fmt = useFmt();
  const { t } = useT();
  if (view.state === "off") return null;
  const usingScale = view.state === "stable" && filledFrom === view.grams && weightText === gramsToFieldText(view.grams);
  const chip =
    view.state === "stable" ? (
      <Chip tone="green" data-testid="scale-chip" data-scale="stable">
        {t("pack.scale.stable")} {gramsToKgText(view.grams, fmt)} {massUnit(fmt)}
      </Chip>
    ) : view.state === "waiting" ? (
      <Chip tone="amber" data-testid="scale-chip" data-scale="waiting">
        {t("pack.scale.waiting")}
      </Chip>
    ) : (
      <Chip tone="amber" data-testid="scale-chip" data-scale="silent">
        {t("pack.scale.stale")}
      </Chip>
    );
  const reasonId = `${uid}-why`;
  return (
    <div data-slot="scale-strip" className="flex flex-col gap-3 rounded-input bg-surface-sunken p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="inline-flex items-center gap-2 text-[14px] font-semibold">
          <Scale aria-hidden="true" className="size-4" strokeWidth={2} />
          {t("pack.scale.title")}
          {view.simulated ? <span className="text-[12px] font-medium text-muted-foreground">{t("pack.scale.simulated")}</span> : null}
        </span>
        <span aria-live="polite">{chip}</span>
        {view.state === "stable" && !usingScale ? (
          <Button variant="secondary" onClick={() => onUse(view.grams)} data-testid="use-scale">
            {t("pack.scale.useScale")}
          </Button>
        ) : null}
        {usingScale ? <span className="text-[13px] text-muted-foreground">{t("pack.scale.fromScale")}</span> : null}
      </div>
      {typed ? (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={reasonId} className="text-[14px] font-semibold leading-5">
            {t("pack.scale.typedReason")}
          </label>
          <TextArea
            id={reasonId}
            ref={reasonRef}
            value={reason}
            onChangeText={onReason}
            rows={2}
            maxLength={500}
            aria-invalid={reasonError ? true : undefined}
            aria-describedby={reasonError ? `${reasonId}-error` : undefined}
            placeholder={t("pack.scale.typedReasonHint")}
          />
          {reasonError ? (
            <p id={`${reasonId}-error`} role="alert" className="m-0 flex items-start gap-1.5 text-[13px] font-medium text-destructive">
              <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0" strokeWidth={2} />
              {t("pack.scale.reasonRequired")}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function OverrideLength({
  value,
  onChange,
  error,
  uid,
}: {
  value: LengthTyped;
  onChange(v: LengthTyped): void;
  error?: string;
  uid: string;
}) {
  const { t } = useT();
  const errorId = `${uid}-len-error`;
  return (
    <fieldset aria-describedby={error ? errorId : undefined} className="m-0 flex min-w-0 flex-col gap-1.5 border-0 p-0">
      <legend className="mb-1.5 p-0 text-[14px] font-semibold leading-5">{t("pack.new.lengthForBundle")}</legend>
      <LengthThreeBoxes
        value={value}
        onChange={onChange}
        idPrefix={`${uid}-len`}
        invalid={Boolean(error)}
        describedBy={error ? errorId : undefined}
        size="md"
      />
      {error ? (
        <p id={errorId} role="alert" className="m-0 flex items-start gap-1.5 text-[13px] font-medium text-destructive">
          <AlertCircle aria-hidden="true" className="mt-0.5 size-4 shrink-0" strokeWidth={2} />
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

function SavedRow({
  index,
  bundle,
  unit,
  defaultLength,
  verdict,
  editing,
  popped,
  onEdit,
}: {
  index: number;
  bundle: DraftBundle;
  unit: LengthUnit;
  defaultLength: number;
  verdict: LineVerdict | null;
  editing: boolean;
  popped: boolean;
  onEdit(): void;
}) {
  const fmt = useFmt();
  const { t } = useT();
  const lengthMm = bundle.lengthMm ?? defaultLength;
  return (
    <button
      type="button"
      onClick={onEdit}
      data-slot="saved-bundle"
      className={cn(
        "animate-press grid min-h-14 w-full grid-cols-[2.25rem_minmax(0,1fr)_auto] items-center gap-x-3 rounded-card border bg-card px-3 py-2 text-left",
        "transition-[background-color,border-color,scale] duration-[var(--dur-fast)] hover:bg-surface-sunken/60",
        editing ? "border-foreground" : "border-border",
        popped && "animate-pop",
      )}
    >
      <span className="sr-only">{t("pack.new.editBundleN", { n: index + 1 })}</span>
      <span
        aria-hidden="true"
        className="flex size-8 items-center justify-center rounded-full bg-surface-sunken font-mono text-[13px] font-semibold tabular-nums"
      >
        {index + 1}
      </span>
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-0.5 text-[15px]">
        {bundle.saved ? (
          <span data-slot="bundle-serial" className="font-mono font-bold whitespace-nowrap">
            {bundle.saved.serial}
          </span>
        ) : null}
        {bundle.saved?.partyNo ? (
          <span className="text-[13px] text-muted-foreground">
            {t("pack.partyNo")} <span className="font-mono font-semibold text-foreground">{bundle.saved.partyNo}</span>
          </span>
        ) : null}
        <Measure value={kgGrouped2(fmt, (bundle.weightG))} unit={massUnit(fmt)} className="font-semibold" />
        <Measure value={String(bundle.pieces)} unit={t("units.pcs")} />
        <span className="font-mono text-[14px] whitespace-nowrap">{fmt.q("bundle.length", lengthMm)}</span>
        {bundle.po !== undefined ? (
          <span className="text-[13px] whitespace-nowrap text-muted-foreground">
            {t("pack.new.poValue", { po: bundle.po })}
          </span>
        ) : null}
        {verdict?.kgPer12ftMilli != null ? (
          <Measure value={sectionOrNull(fmt, verdict.kgPer12ftMilli) ?? ""} unit={sectionUnit(fmt)} className="text-[14px]" />
        ) : null}
        {bundle.weightSource === "manual" && bundle.weightOverrideReason ? (
          <span className="text-[13px] text-muted-foreground">{t("pack.scale.typed")}</span>
        ) : null}
      </span>
      <span className="flex items-center gap-2">
        {/* Phones: the tier goes under the chip, so the row keeps room for the length. */}
        <VerdictChip verdict={verdict} className="max-md:flex-col max-md:items-end" />
        <Pencil aria-hidden="true" strokeWidth={2} className="hidden size-4 text-muted-foreground sm:block" />
      </span>
    </button>
  );
}

/** How this bundle's label is doing, with the button that prints one that is missing. */
function LabelCell({ bundle, sending, canPrint, onPrint }: { bundle: DraftBundle; sending: boolean; canPrint: boolean; onPrint(): void }) {
  const { t } = useT();
  const state = !bundle.saved ? "unsaved" : sending || !bundle.label ? "sending" : bundle.label.state;
  const missing = state === "failed" || state === "unknown" || state === "none";
  // With no printer there is nothing to say per row: the label sheet below prints them all.
  if (state === "none" && !canPrint) return null;
  const tone = state === "printed" || state === "sent" ? "green" : state === "sending" ? "blue" : state === "none" ? "neutral" : "amber";
  return (
    <span data-slot="label-state" data-label={state} className="flex shrink-0 flex-wrap items-center gap-2 max-md:pl-3 md:min-w-[9rem] md:justify-end">
      <Chip tone={tone}>{t(state === "unsaved" ? "pack.draft.chip" : `pack.each.label.${state}`)}</Chip>
      {missing && bundle.saved && canPrint ? (
        <Can do="spool.create_jobs">
          <Button variant="secondary" onClick={onPrint} aria-label={t("pack.each.printFor", { serial: bundle.saved.serial })}>
            {t("pack.each.print")}
          </Button>
        </Can>
      ) : null}
    </span>
  );
}

/**
 * The server's position as a chip ("In range" / "Below range" / "Above range" / "No known weight range"), and the tier
 * the weight falls in beside it. Between two tiers there is no position: the chip says which two.
 */
export function VerdictChip({ verdict, className }: { verdict: { position: LineVerdict["position"]; fit?: LineVerdict["fit"] } | null; className?: string }) {
  const { t } = useT();
  if (!verdict) return <Skeleton aria-hidden="true" className={cn("inline-block h-6 w-20 rounded-full", className)} />;
  const key = positionKey(verdict.position);
  const tier = verdict.fit && verdict.fit.count > 0 ? verdict.fit : null;
  return (
    <span className={cn("inline-flex flex-wrap items-center justify-end gap-x-2 gap-y-0.5", className)}>
      <Chip tone={positionTone(verdict.position)} data-verdict={verdict.position ?? "none"}>
        {key ? t(key) : fitText(t, tier) || t("status.range.noRange")}
      </Chip>
      {key ? <TierFitText fit={tier} /> : null}
    </span>
  );
}

function SessionStrip({
  draft,
  unit,
  die,
  dieLoading,
  yardCode,
  onChange,
}: {
  draft: PackDraft;
  unit: LengthUnit;
  die: DieOption | null;
  dieLoading: boolean;
  yardCode: string | null;
  /** Null once bundles are saved: their source can't change. */
  onChange: (() => void) | null;
}) {
  const fmt = useFmt();
  const { t } = useT();
  return (
    <div
      data-slot="session-strip"
      className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-card bg-surface-sunken px-4 py-2.5"
    >
      <dl className="m-0 flex min-w-0 flex-1 flex-wrap items-baseline gap-x-5 gap-y-1">
        <div className="flex items-baseline gap-2">
          <dt className="text-[13px] font-medium text-muted-foreground">{t("pack.new.chosenDie")}</dt>
          <dd className="m-0 font-mono text-[15px] font-semibold">
            {dieLoading ? <Skeleton className="inline-block h-4 w-16 align-middle" /> : (die?.sectionCode ?? "")}
          </dd>
        </div>
        <div className="flex items-baseline gap-2">
          <dt className="text-[13px] font-medium text-muted-foreground">{t("pack.new.cutLength")}</dt>
          <dd className="m-0 font-mono text-[15px] font-semibold whitespace-nowrap">
            {fmt.q("bundle.length", draft.defaults.lengthMm)}
          </dd>
        </div>
        {yardCode ? (
          <div className="flex items-baseline gap-2">
            <dt className="text-[13px] font-medium text-muted-foreground">{t("pack.new.yard")}</dt>
            <dd className="m-0 font-mono text-[15px] font-semibold" data-testid="session-yard">
              {yardCode}
            </dd>
          </div>
        ) : null}
        <div className="flex items-baseline gap-2">
          <dt className="text-[13px] font-medium text-muted-foreground">{t("pack.new.po")}</dt>
          <dd
            className={cn("m-0 text-[15px] font-semibold", draft.defaults.po ? "font-mono" : "text-muted-foreground")}
          >
            {draft.defaults.po || t("pack.new.noPo")}
          </dd>
        </div>
      </dl>
      {onChange ? (
        <Button variant="ghost" onClick={onChange} className="-mr-2">
          {t("pack.new.change")}
        </Button>
      ) : null}
    </div>
  );
}
