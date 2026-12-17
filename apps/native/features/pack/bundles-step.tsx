import Feather from "@expo/vector-icons/Feather";
import { formatKg, formatKgTotal, gToKg, type LengthUnit } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { useEffect, useRef, useState } from "react";
import { Alert, Keyboard, Text, View, type TextInput as InputHandle } from "react-native";

import { Can } from "@/components/can";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { Field } from "@/components/ui/field";
import { NumberInput } from "@/components/ui/number-input";
import { announce } from "@/lib/a11y";
import { feedback } from "@/lib/feedback";
import { useThemeColor } from "@/lib/theme";

import { ConfirmBundle } from "./confirm-bundle";
import { MAX_BUNDLES, sameFigures, sessionFull, sessionOpen, unsavedCount, type Session } from "./each-session";
import { kg12Text } from "./line-preview";
import { cardBundle, asksReason, type CardErrors } from "./pack-card";
import { newBundleKey, type PickedDie, type TypedBundle } from "./pack-form";
import { draftTotals, lengthFieldsToMm, lengthToFields, parsePieces, parseWeightG, type DraftBundle, type LengthFields } from "./pack-math";
import { partyNoLabel } from "./party";
import { RejectsPanel } from "./rejects-panel";
import { RemoveBundle } from "./remove-bundle";
import type { SaveProblem } from "./review-step";
import { gramsToFieldText, gramsToKgText, type ScaleView } from "./scale-view";
import { LiveReadout, VerdictChip, DriftChip } from "./verdict-chip";
import type { Outcome, PackEach } from "./use-pack-each";
import { useLinePreview, useLinesPreview, useScale } from "./use-pack-server";
import { FinishNote } from "./ways-out";

const BLANK_LENGTH: LengthFields = { mm: "", feet: "", inches: "" };
const BLANK: TypedBundle = { weight: "", pieces: "", override: false, lengthFields: BLANK_LENGTH, po: "" };

export type BundlesStepProps = {
  die: PickedDie;
  /** The die copy chosen on the Source step; its band judges the weight (D15). */
  dieInstanceId?: string;
  unit: LengthUnit;
  defaultLengthMm: number;
  formatLength: (mm: number) => string;
  /** The session's PO, for the popup. */
  defaultPo: string;
  session: Session;
  update: (fn: (s: Session) => Session) => void;
  /** Saves each bundle and prints its label. */
  each: PackEach;
  onBack: () => void;
  onNext: () => void;
  /** Ends a session with no bundle left in it (Review has nothing to show). */
  onFinish: () => void;
  finishProblem: SaveProblem | null;
  onSkipRejects: () => void;
  /** Asks before the stuck session is left behind. */
  onStartNew: () => void;
};

/** The bundle in the popup; `saved` is set when a saved one is being changed. */
type Confirming = { bundle: DraftBundle; saved: DraftBundle["saved"] | null };

/** The keyboard only opens on a field once the popup has gone. */
const REFOCUS_MS = 400;

function ScaleLine({ view }: { view: ScaleView }) {
  const { t } = useT();
  if (view.state === "off") return null;
  if (view.state === "stable") {
    return <Chip tone="green" label={`${t("pack.scale.stable")} ${gramsToKgText(view.grams)} ${t("units.kg")}${view.simulated ? ` ${t("pack.scale.simulated")}` : ""}`} />;
  }
  if (view.state === "waiting") return <Chip tone="amber" label={t("pack.scale.waiting")} />;
  return <Chip tone="amber" label={t("native.pack.scaleSilent")} />;
}

/**
 * Step 2: type each bundle, look at it in the popup, and it is saved with its number and its label prints.
 * The card is then empty for the next one. kg per 12 ft, the band word and the drift are the server's (`bundle.previewLine`),
 * never worked out on the phone. When the plant has a scale, a steady weight fills the field; typing over it
 * asks why (D12). Pieces taken out of the pile go in the rejects panel.
 */
export function BundlesStep(p: BundlesStepProps) {
  const { t } = useT();
  const ink = useThemeColor("foreground");
  const { session, each } = p;
  const { bundles } = session;
  // A save orrn never answered (the app was closed in the middle of it) opens on its popup again.
  const [confirm, setConfirm] = useState<Confirming | null>(() => (session.pending?.unsure ? { bundle: session.pending.bundle, saved: null } : null));
  const [failed, setFailed] = useState<Extract<Outcome, { ok: false }> | null>(null);
  const [removing, setRemoving] = useState<{ id: string; serial: string } | null>(null);
  const [removeProblem, setRemoveProblem] = useState<SaveProblem | null>(null);
  const [typed, setTyped] = useState<TypedBundle>(BLANK);
  const [editing, setEditing] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const [errors, setErrors] = useState<CardErrors>({});
  const weightRef = useRef<InputHandle>(null);

  // The scale: the steady weight fills the field; `filledFrom` is the grams it was filled with.
  const scale = useScale(true);
  const [filledFrom, setFilledFrom] = useState<number | null>(null);
  const [armed, setArmed] = useState(true);
  const [reason, setReason] = useState("");

  const stable = scale.view.state === "stable" ? scale.view.grams : null;
  const latest = useRef({ weight: typed.weight, filledFrom });
  latest.current = { weight: typed.weight, filledFrom };
  // A steady weight fills an empty weight field (or one still holding the last scale fill). After a bundle is
  // saved it waits for the scale to settle on something new, so the same bundle is never filled twice.
  useEffect(() => {
    if (stable === null) {
      setArmed(true);
      return;
    }
    // Nor while the popup is open: Go back finds the card as it was.
    if (editing !== null || !armed || confirm !== null) return;
    const { weight: w, filledFrom: f } = latest.current;
    const holdsScaleFill = f !== null && w === gramsToFieldText(f);
    if (w.trim() !== "" && !holdsScaleFill) return;
    setTyped((v) => ({ ...v, weight: gramsToFieldText(stable) }));
    setFilledFrom(stable);
  }, [stable, armed, editing, confirm]);

  const weightG = parseWeightG(typed.weight);
  const pieces = parsePieces(typed.pieces);
  const ownLength = typed.override ? lengthFieldsToMm(p.unit, typed.lengthFields) : null;
  const live = useLinePreview({ dieId: p.die.id, dieInstanceId: p.dieInstanceId, lengthMm: ownLength ?? p.defaultLengthMm, weightG, pieces });
  const saved = useLinesPreview(
    p.die.id,
    p.dieInstanceId,
    bundles.map((b) => ({ lengthMm: b.lengthMm ?? p.defaultLengthMm, weightG: b.weightG, pcs: b.pieces })),
  );
  const totals = draftTotals(bundles);
  const whyField = asksReason(scale.reasonView, weightG, filledFrom);

  const reset = () => {
    setTyped(BLANK);
    setEditing(null);
    setTried(false);
    setErrors({});
    setFilledFrom(null);
    setReason("");
  };

  const row = editing ? (bundles.find((b) => b.key === editing) ?? null) : null;
  // Its bundle was made void elsewhere and left the list: the card must not save those figures as a new one.
  const gone = editing !== null && row === null;
  useEffect(() => {
    if (!gone) return;
    reset();
    setConfirm((c) => (c?.saved ? null : c));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the row leaves
  }, [gone]);
  const full = row === null && sessionFull(session);
  const open = sessionOpen(session);
  const unsaved = unsavedCount(session);

  const refocus = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(refocus.current), []);
  const focusWeight = () => {
    clearTimeout(refocus.current);
    refocus.current = setTimeout(() => weightRef.current?.focus(), REFOCUS_MS);
  };

  const readCard = () => cardBundle({ key: editing ?? newBundleKey(), unit: p.unit, typed, scale: scale.reasonView, filledFromG: filledFrom, lastStableG: scale.lastStableG, reason });

  /** Opens the popup for the card; nothing is saved yet. */
  const check = () => {
    if (confirm || each.busy) return;
    setTried(true);
    const res = readCard();
    if (!res.ok) {
      setErrors(res.errors);
      return;
    }
    setErrors({});
    // Nothing changed on a saved bundle: nothing to save and no new label.
    if (row?.saved && sameFigures(res.bundle, row)) {
      reset();
      return;
    }
    setFailed(null);
    setConfirm({ bundle: res.bundle, saved: row?.saved ?? null });
  };

  const settle = (was: Confirming, res: Outcome) => {
    if (!res.ok) {
      feedback.error();
      announce(`${res.problem.title}. ${res.problem.body}`, { shownInLiveRegion: true });
      setFailed(res);
      return;
    }
    feedback.success();
    announce(t(was.saved ? "pack.each.changed" : "pack.each.saved", { serial: res.serial }));
    setFailed(null);
    setConfirm(null);
    reset();
    // The bundle stays on the scale for a moment: wait for the next steady weight.
    setArmed(false);
    // Bundles typed before orrn saved each one at once: the next of them opens by itself.
    const wasTyped = bundles.some((b) => b.key === was.bundle.key && !b.saved);
    const next = wasTyped ? bundles.find((b) => !b.saved && b.key !== was.bundle.key) : undefined;
    if (next) fill(next);
    // A stack is usually the same count, so the pieces stay for the next new bundle.
    else if (!was.saved) setTyped({ ...BLANK, pieces: String(was.bundle.pieces) });
    focusWeight();
  };

  const go = async () => {
    if (!confirm) return;
    const was = confirm;
    const res = await (was.saved ? each.correct(was.bundle, was.saved) : each.save(was.bundle));
    if (res) settle(was, res);
  };

  // The save sent again after the app was closed has its answer.
  const { resent, clearResent } = each;
  useEffect(() => {
    if (!resent || !confirm) return;
    clearResent();
    settle(confirm, resent);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per answer
  }, [resent]);

  // A bundle that did not get saved is back in the card.
  useEffect(() => {
    if (session.pending) fill(session.pending.bundle);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, []);

  const fill = (b: DraftBundle) => {
    const own = b.lengthMm !== null || !!b.po;
    setEditing(bundles.some((x) => x.key === b.key) ? b.key : null);
    setTried(false);
    setErrors({});
    setTyped({
      weight: gramsToFieldText(b.weightG),
      pieces: String(b.pieces),
      override: own,
      lengthFields: b.lengthMm !== null ? lengthToFields(b.lengthMm, p.unit) : BLANK_LENGTH,
      po: b.po ?? "",
    });
    setFilledFrom(b.weightSource === "scale" ? (b.scaleReadingG ?? null) : null);
    setReason(b.weightOverrideReason ?? "");
  };

  /** Typing that is not saved yet: a weight in the card, or a row with other figures. */
  const dirty = (): boolean => {
    if (!row) return typed.weight.trim() !== "";
    const res = readCard();
    return !res.ok || !sameFigures(res.bundle, row);
  };

  const edit = (b: DraftBundle) => {
    if (b.key === editing || each.busy) return;
    // Never drop typing silently: the open card is checked first.
    if (dirty()) {
      check();
      return;
    }
    fill(b);
    weightRef.current?.focus();
  };

  const remove = (b: DraftBundle) => {
    if (each.busy) return;
    if (b.saved) {
      Keyboard.dismiss();
      setRemoveProblem(null);
      setRemoving(b.saved);
      return;
    }
    Alert.alert(t("native.pack.removeTitle"), undefined, [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("pack.new.removeBundle"),
        style: "destructive",
        onPress: () => {
          p.update((s) => ({ ...s, bundles: s.bundles.filter((x) => x.key !== b.key) }));
          if (editing === b.key) reset();
        },
      },
    ]);
  };

  const removeSaved = async (why: string) => {
    if (!removing) return;
    const res = await each.remove(removing, why);
    if (!res) return;
    if (!res.ok) {
      feedback.error();
      setRemoveProblem(res.problem);
      return;
    }
    feedback.success();
    announce(t("pack.each.removed", { serial: res.serial }));
    if (row?.saved?.id === removing.id) reset();
    setRemoving(null);
  };

  const emptied = open && bundles.length === 0;
  const review = () => {
    // A bundle typed or changed but not saved yet is checked first, so Review never drops it.
    if (dirty() || (row && !row.saved)) check();
    else if (unsaved > 0) edit(bundles.find((b) => !b.saved)!);
    else if (emptied) p.onFinish();
    else p.onNext();
  };

  const setOwn = (lengthFields: LengthFields) => setTyped((v) => ({ ...v, lengthFields }));
  const typedCount = bundles.filter((b) => b.weightSource === "manual").length;

  return (
    <View className="gap-4">
      <View className="gap-1 rounded-card border border-hairline bg-surface p-4">
        <Text className="font-display-bold text-lg text-ink">{p.die.label}</Text>
        <Text className="font-sans text-sm text-ink-muted">{p.formatLength(p.defaultLengthMm)}</Text>
      </View>

      {full ? (
        <Text accessibilityLiveRegion="polite" className="rounded-card bg-tone-amber-tint px-4 py-3 font-sans-medium text-[15px] text-tone-amber-ink">
          {t("pack.each.full", { max: MAX_BUNDLES })}
        </Text>
      ) : (
      <>
      {row ? (
        <Text accessibilityRole="header" className="font-display-bold text-lg text-ink">
          {row.saved ? t("pack.each.changeTitle", { serial: row.saved.serial }) : t("pack.new.editingBundle", { n: bundles.indexOf(row) + 1 })}
        </Text>
      ) : null}
      <ScaleLine view={scale.view} />

      <NumberInput
        ref={weightRef}
        label={t("pack.new.weight")}
        unit={t("units.kg")}
        value={typed.weight}
        onChangeText={(weight) => setTyped((v) => ({ ...v, weight }))}
        error={tried && errors.weight ? t("native.pack.weightError") : null}
      />
      {scale.view.state === "stable" && filledFrom !== scale.view.grams ? (
        <Button variant="secondary" label={t("pack.scale.useScale")} onPress={() => { setTyped((v) => ({ ...v, weight: gramsToFieldText((scale.view as { grams: number }).grams) })); setFilledFrom((scale.view as { grams: number }).grams); }} />
      ) : null}
      {whyField ? (
        <Field
          label={t("pack.scale.typedReason")}
          hint={t("pack.scale.typedReasonHint")}
          value={reason}
          onChangeText={setReason}
          multiline
          maxLength={500}
          error={tried && errors.reason ? t("pack.scale.reasonRequired") : null}
        />
      ) : null}
      <NumberInput
        label={t("pack.new.pieces")}
        integer
        value={typed.pieces}
        onChangeText={(pcs) => setTyped((v) => ({ ...v, pieces: pcs }))}
        error={tried && errors.pieces ? t("native.pack.piecesError") : null}
      />

      <Button
        variant="ghost"
        label={t("pack.new.differentLengthPo")}
        icon={<Feather name={typed.override ? "chevron-up" : "chevron-down"} size={18} color={ink} importantForAccessibility="no" />}
        onPress={() => setTyped((v) => ({ ...v, override: !v.override }))}
        className="self-start"
      />
      {typed.override ? (
        <View className="gap-3">
          {p.unit === "mm" ? (
            <NumberInput
              label={t("native.pack.overrideLength")}
              unit={t("units.mm")}
              integer
              value={typed.lengthFields.mm}
              onChangeText={(mm) => setOwn({ ...typed.lengthFields, mm })}
              error={tried && errors.length ? t("native.pack.cutLengthError") : null}
              hint={t("native.pack.overrideLengthHint")}
            />
          ) : (
            <View className="flex-row gap-3">
              <NumberInput
                className="flex-1"
                label={`${t("native.pack.overrideLength")}, ${t("pack.new.cutLengthFeet")}`}
                unit={t("units.ft")}
                integer
                value={typed.lengthFields.feet}
                onChangeText={(feet) => setOwn({ ...typed.lengthFields, feet })}
                error={tried && errors.length ? t("native.pack.cutLengthError") : null}
              />
              <NumberInput className="flex-1" label={t("pack.new.cutLengthInches")} unit={t("units.inch")} value={typed.lengthFields.inches} onChangeText={(inches) => setOwn({ ...typed.lengthFields, inches })} />
            </View>
          )}
          <Field label={t("native.pack.overridePo")} value={typed.po} onChangeText={(po) => setTyped((v) => ({ ...v, po }))} autoCapitalize="characters" autoCorrect={false} />
        </View>
      ) : null}

      <LiveReadout verdict={live.verdict} loading={live.loading} />

      <Can do="bundle.pack">
        <Button size="lg" testID="check-bundle" label={t("pack.each.check")} onPress={check} />
      </Can>
      {editing ? <Button variant="ghost" label={t("native.pack.cancelEdit")} onPress={reset} /> : null}
      </>
      )}

      <View className="gap-2">
        <Text accessibilityRole="header" className="font-display-bold text-lg text-ink">
          {t("native.pack.bundlesTitle")}
        </Text>
        {unsaved > 0 ? <Text className="rounded-card bg-tone-amber-tint px-4 py-3 font-sans-medium text-[15px] text-tone-amber-ink">{t("pack.each.unsavedHint", { count: unsaved })}</Text> : null}
        {bundles.length === 0 ? <Text className="font-sans text-[15px] text-ink-muted">{t("native.pack.noBundles")}</Text> : null}
        {/* The newest first, so the bundle just saved and its label are right under the card. */}
        {bundles.map((b, i) => ({ b, i, v: saved.verdicts[i] ?? null })).reverse().map(({ b, i, v }) => {
          const party = b.saved ? partyNoLabel(b.saved) : null;
          return (
            <View key={b.key} className="gap-2 rounded-card border border-hairline bg-surface p-3">
              <View className="flex-row flex-wrap items-center justify-between gap-2">
                <Text className="font-sans-semibold text-base text-ink">
                  {t("pack.new.bundleNumber", { n: i + 1 })}
                  {b.saved ? <Text className="font-mono-semibold">{`  ${b.saved.serial}`}</Text> : null}
                </Text>
                <View className="flex-row flex-wrap items-center gap-2">
                  <VerdictChip verdict={v} />
                  <DriftChip verdict={v} />
                </View>
              </View>
              {party ? <Text className="font-mono text-sm text-ink-muted">{t("pack.partyNo1", { number: party })}</Text> : null}
              <Text className="font-mono text-sm text-ink">
                {b.lengthMm !== null || b.po
                  ? t("native.pack.bundleLineOwn", { kg: formatKg(gToKg(b.weightG)), pieces: b.pieces, length: p.formatLength(b.lengthMm ?? p.defaultLengthMm), po: b.po ?? "-" })
                  : t("native.pack.bundleLine", { kg: formatKg(gToKg(b.weightG)), pieces: b.pieces })}
              </Text>
              {v?.kgPer12ftMilli != null ? <Text className="font-mono text-sm text-ink-muted">{t("native.pack.readout", { value: kg12Text(v.kgPer12ftMilli) ?? "" })}</Text> : null}
              {b.weightSource === "manual" ? <Text className="font-sans text-sm text-ink-muted">{t("pack.scale.typed")}</Text> : null}
              <LabelLine bundle={b} sending={Boolean(b.saved && each.sending.has(b.saved.id))} canPrint={each.canPrint} onPrint={(another) => each.printAgain(b, another)} />
              <View className="flex-row gap-2">
                <Can do="bundle.pack">
                  <Button variant="secondary" label={t("pack.new.editBundle")} onPress={() => edit(b)} className="flex-1" />
                </Can>
                <Can do={b.saved ? "bundle.void" : "bundle.pack"}>
                  <Button variant="secondary" label={t("pack.new.removeBundle")} onPress={() => remove(b)} className="flex-1" />
                </Can>
              </View>
            </View>
          );
        })}
      </View>

      <RejectsPanel rejects={session.rejects} locked={session.rejectsSent === true} onAdd={(r) => p.update((s) => ({ ...s, rejects: [...s.rejects, r] }))} onRemove={(i) => p.update((s) => ({ ...s, rejects: s.rejects.filter((_, n) => n !== i) }))} />

      <View className="flex-row items-baseline justify-between gap-3 rounded-card bg-surface-sunken px-4 py-3">
        <Text className="font-sans-medium text-[15px] text-ink">
          {t("units.bundles", { count: totals.bundles })}, {t("units.pieces", { count: totals.pieces })}
        </Text>
        <Text className="font-mono-semibold text-lg text-ink">
          {formatKgTotal(gToKg(totals.weightG))} {t("units.kg")}
        </Text>
      </View>
      {typedCount > 0 ? <Text className="font-sans text-sm text-ink-muted">{t("pack.scale.typedCount", { count: typedCount })}</Text> : null}

      <View className="gap-2">
        {p.finishProblem ? <FinishNote problem={p.finishProblem} busy={each.busy} onSkip={p.onSkipRejects} /> : null}
        <Button size="lg" label={emptied && !dirty() ? t("pack.each.finish") : t("native.pack.review")} loading={each.busy && !confirm && !removing} disabled={bundles.length === 0 && !open} onPress={review} />
        {/* Saved bundles fix the die, the yard and the order: another source is another session. */}
        {open ? null : <Button variant="ghost" label={t("common.back")} onPress={p.onBack} />}
      </View>

      {confirm ? (
        <ConfirmBundle
          bundle={confirm.bundle}
          dieId={p.die.id}
          dieLabel={p.die.label}
          dieInstanceId={p.dieInstanceId}
          defaults={{ lengthMm: p.defaultLengthMm, po: p.defaultPo }}
          formatLength={p.formatLength}
          serial={confirm.saved?.serial ?? null}
          canPrint={each.canPrint}
          checking={each.checking}
          // A save left from before the app was closed is sent again by itself.
          busy={each.busy || (Boolean(session.pending?.unsure) && !failed)}
          problem={failed?.problem ?? null}
          mustRetry={failed?.unsure === true}
          onConfirm={() => void go()}
          onStartNew={p.onStartNew}
          onBack={() => {
            setConfirm(null);
            setFailed(null);
          }}
        />
      ) : null}
      {removing ? <RemoveBundle serial={removing.serial} busy={each.busy} problem={removeProblem} onRemove={(why) => void removeSaved(why)} onClose={() => setRemoving(null)} /> : null}
    </View>
  );
}

/** What became of a saved bundle's label, and the button that prints it (again). */
function LabelLine({ bundle, sending, canPrint, onPrint }: { bundle: DraftBundle; sending: boolean; canPrint: boolean; onPrint: (another: boolean) => void }) {
  const { t } = useT();
  if (!bundle.saved) return <Chip tone="amber" label={t("pack.draft.chip")} />;
  const state = sending || !bundle.label ? "sending" : bundle.label.state;
  if (state === "none" && !canPrint) return null;
  const out = state === "printed" || state === "sent";
  const tone = out ? "green" : state === "sending" ? "blue" : state === "none" ? "neutral" : "amber";
  return (
    <View className="flex-row flex-wrap items-center justify-between gap-2">
      <Chip tone={tone} label={t(`pack.each.label.${state}`)} />
      {state !== "sending" && canPrint ? (
        <Can do="spool.create_jobs">
          <Button
            variant={out ? "ghost" : "secondary"}
            label={t(out ? "pack.each.printAgain" : "pack.each.print")}
            accessibilityLabel={t("pack.each.printFor", { serial: bundle.saved.serial })}
            onPress={() => onPrint(out)}
          />
        </Can>
      ) : null}
    </View>
  );
}
