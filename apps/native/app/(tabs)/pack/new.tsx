import { useT } from "@orrn/i18n";
import { cn } from "@orrn/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { Stack, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Text, View } from "react-native";

import { Can } from "@/components/can";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Screen } from "@/components/ui/screen";
import { PackReviewActionBar } from "@/features/pack/review-action-bar";
import { BundlesStep } from "@/features/pack/bundles-step";
import { DieStep } from "@/features/pack/die-step";
import { DRAFT_VERSION, wholeSave, type PackDraft } from "@/features/pack/draft-store";
import { EMPTY_SESSION, sessionOpen, unsavedCount, type Session } from "@/features/pack/each-session";
import { canLeaveDefaults, draftOwner, type PickedDie } from "@/features/pack/pack-form";
import {
  activeYards,
  DEFAULT_SOURCE,
  lengthFieldsToMm,
  lengthToFields,
  receiptPayload,
  type LengthFields,
  type PackSource,
} from "@/features/pack/pack-math";
import { newSessionKey, validSessionKey } from "@/features/pack/pack-submit";
import { partyRange } from "@/features/pack/party";
import { ReviewStep, type SaveProblem } from "@/features/pack/review-step";
import { useSourceGate } from "@/features/pack/source-panel";
import { usePackEach } from "@/features/pack/use-pack-each";
import { VoidedNotice } from "@/features/pack/voided-notice";
import { askSkipRejects, askStartNew } from "@/features/pack/ways-out";
import { WholeSave } from "@/features/pack/whole-save";
import { announce } from "@/lib/a11y";
import { feedback } from "@/lib/feedback";
import { clearPackDraft, readPackDraft, writePackDraft } from "@/lib/pack-draft-file";
import { randomId } from "@/lib/random-id";
import { useLengthUnit } from "@/utils/length";
import { useMe } from "@/utils/me";
import { trpc } from "@/utils/trpc";

const BLANK_LENGTH: LengthFields = { mm: "", feet: "", inches: "" };
const STEPS = ["pack.new.steps.die", "pack.new.steps.bundles", "pack.new.steps.review"] as const;

type Saved = { groupId: string; code: string; bundles: { serial: string; partyNo: string | null }[] };

/** The part of a kept draft the session rules read. */
const offeredSession = (d: PackDraft): Session => ({ ...d, rejects: d.rejects ?? [] });

export default function NewPackSessionScreen() {
  const { t } = useT();
  const router = useRouter();
  const me = useMe().data;
  const length = useLengthUnit();
  const unit = length.unit;
  const owner = draftOwner(me?.user?.id, me?.company?.id);

  const [step, setStep] = useState(0);
  const [die, setDie] = useState<PickedDie | null>(null);
  const [source, setSource] = useState<PackSource>(DEFAULT_SOURCE);
  const [lengthFields, setLengthFields] = useState<LengthFields>(BLANK_LENGTH);
  const [po, setPo] = useState("");
  const [locationId, setLocationId] = useState<string | null>(null);
  // The bundles, each saved as it is packed. `latest` is ahead of React, for answers that come back later.
  const [session, setSession] = useState<Session>(EMPTY_SESSION);
  const latest = useRef(session);
  const update = useCallback((fn: (s: Session) => Session) => {
    latest.current = fn(latest.current);
    setSession(latest.current);
  }, []);
  const [tried, setTried] = useState(false);
  // This session's nonce for the request id of its rejects (each bundle has a key of its own, in `session.pending`).
  const [sessionKey, setSessionKey] = useState(() => newSessionKey(randomId));

  // The unsaved draft on the phone: offered back once, then kept in step with the screen.
  const [offered, setOffered] = useState<PackDraft | null>(null);
  const [draftReady, setDraftReady] = useState(false);
  const [done, setDone] = useState<Saved | null>(null);

  const [problem, setProblem] = useState<SaveProblem | null>(null);

  const locations = useQuery(trpc.stock.locations.list.queryOptions());
  const yards = activeYards(locations.data?.items);
  const yard = yards.find((y) => y.id === locationId) ?? null;
  useEffect(() => {
    if (yards.length === 1 && !locationId) setLocationId(yards[0]!.id);
  }, [yards, locationId]);

  const gate = useSourceGate(die?.id ?? null, source, me?.company?.settings);
  const defaultLengthMm = lengthFieldsToMm(unit, lengthFields);

  useEffect(() => {
    if (!owner) return;
    let alive = true;
    void readPackDraft(owner).then((d) => {
      if (!alive) return;
      setOffered(d);
      setDraftReady(true);
    });
    return () => {
      alive = false;
    };
  }, [owner]);

  const screen = { owner, die, unit, lengthFields, po, locationId, source, sessionKey };
  const screenRef = useRef(screen);
  screenRef.current = screen;
  // An answer that comes after the screen closed writes nothing: the file may be the next screen's by then,
  // which sends the same save again and gets the same answer.
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  // An empty screen removes only a draft it kept itself, never one it could not read.
  const kept = useRef(false);
  /** Writes the session as it is now; resolves once it is in the file, so a key is kept before it is used. */
  const persist = useCallback(async () => {
    const { owner: who, die: d, ...rest } = screenRef.current;
    const now = latest.current;
    if (!who || !open.current) return;
    if (!d || (now.bundles.length === 0 && !now.groupId && !now.pending)) {
      if (!kept.current) return;
      kept.current = false;
      return clearPackDraft();
    }
    kept.current = true;
    return writePackDraft({ version: DRAFT_VERSION, owner: who, die: d, ...rest, ...now, savedAt: Date.now() });
  }, []);
  useEffect(() => {
    if (!draftReady || offered || done) return;
    void persist();
  }, [persist, draftReady, offered, done, owner, die, unit, lengthFields, po, locationId, session, source, sessionKey]);

  const each = usePackEach({
    ready: draftReady && !offered && !done,
    session,
    latest,
    update,
    persist,
    payload: (bundles, rejects) =>
      die && defaultLengthMm !== null ? receiptPayload({ dieId: die.id, unit, defaults: { lengthMm: defaultLengthMm, po }, locationId: locationId ?? undefined, bundles, source, rejects }) : null,
    defaults: { lengthMm: defaultLengthMm ?? 0, po },
    sessionKey,
  });

  const resume = useCallback(
    (d: PackDraft) => {
      // A draft typed in the other unit still holds the same mm; show it in today's unit.
      const mm = lengthFieldsToMm(d.unit, d.lengthFields);
      setDie(d.die);
      setSource(d.source ?? DEFAULT_SOURCE);
      setLengthFields(mm !== null ? lengthToFields(mm, unit) : BLANK_LENGTH);
      setPo(d.po);
      setLocationId(d.locationId);
      const { groupId, code, removed, rejectsSent } = d;
      // A draft of the older app may be saved already: its own request goes before anything else.
      const pending = d.pending ?? wholeSave(d);
      kept.current = true;
      update(() => ({
        bundles: d.bundles,
        rejects: d.rejects ?? [],
        ...(groupId ? { groupId } : {}),
        ...(code ? { code } : {}),
        ...(removed ? { removed } : {}),
        ...(pending ? { pending } : {}),
        ...(rejectsSent ? { rejectsSent } : {}),
      }));
      if (validSessionKey(d.sessionKey)) setSessionKey(d.sessionKey);
      setOffered(null);
      setStep(mm !== null ? 1 : 0);
    },
    [unit, update],
  );

  const discard = () => {
    Alert.alert(t("native.pack.discardTitle"), t("native.pack.discardBody"), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("pack.new.discardDraft"),
        style: "destructive",
        onPress: () => {
          void clearPackDraft();
          setOffered(null);
        },
      },
    ]);
  };

  /** A clean screen for the next session, with its own request-id nonce. */
  const startAnother = () => {
    setDone(null);
    setStep(0);
    setDie(null);
    setSource(DEFAULT_SOURCE);
    setLengthFields(BLANK_LENGTH);
    setPo("");
    update(() => EMPTY_SESSION);
    each.restart();
    setTried(false);
    setProblem(null);
    setSessionKey(newSessionKey(randomId));
  };

  /** The bundles are saved already: this saves the rejects and lets the session go. */
  const finish = async () => {
    setProblem(null);
    const res = await each.finishRejects();
    if (!res) return;
    if (!res.ok) {
      feedback.error();
      announce(`${res.problem.title}. ${res.problem.body}`, { shownInLiveRegion: true });
      setProblem(res.problem);
      return;
    }
    await letGo();
  };
  const letGo = async () => {
    const { groupId, code, bundles } = latest.current;
    if (!groupId || !open.current) return;
    setDone({ groupId, code: code ?? "", bundles: bundles.flatMap((b) => (b.saved ? [{ serial: b.saved.serial, partyNo: b.saved.partyNo }] : [])) });
    await clearPackDraft();
    feedback.success();
    announce(t("pack.each.finished"));
  };

  // A save, or the rejects, never got a clear answer: the packer can leave it behind, after a warning.
  const startNew = () => askStartNew(t, latest.current, startAnother);
  const skipRejects = () => askSkipRejects(t, () => void letGo());

  const canNext = canLeaveDefaults({ die, lengthMm: defaultLengthMm, yardCount: yards.length, locationId }) && gate.blockers.length === 0 && !gate.loading;
  const next = () => {
    setTried(true);
    if (canNext) setStep(1);
  };

  const summary = {
    forOrder: source.salesOrderLineId && gate.line ? `${gate.line.orderNumber}/${gate.line.lineNo}` : null,
    copy: source.dieInstanceId ? (gate.copies.data?.items.find((c) => c.id === source.dieInstanceId)?.code ?? null) : null,
    cast: source.castId ? (gate.liveCasts.find((c) => c.id === source.castId)?.number ?? null) : null,
  };

  if (done) {
    const party = partyRange(done.bundles);
    const first = done.bundles[0]?.serial;
    const last = done.bundles[done.bundles.length - 1]?.serial;
    return (
      <>
        <Stack.Screen options={{ title: t("pack.new.title") }} />
        <Screen>
          <View accessibilityLiveRegion="polite" className="gap-2 rounded-block bg-tone-green p-[18px]">
            <Text className="font-display-bold text-xl text-tone-green-on">{t("pack.each.finished")}</Text>
            <Text className="font-mono-semibold text-2xl text-tone-green-on">{done.code}</Text>
            {first && last ? (
              <Text className="font-sans-medium text-[15px] text-tone-green-on">
                {done.bundles.length === 1 ? t("native.pack.serialOne", { serial: first }) : t("native.pack.serialsLine", { count: done.bundles.length, from: first, to: last })}
              </Text>
            ) : null}
            {party ? (
              <Text className="font-mono-semibold text-[17px] text-tone-green-on">
                {party.from === party.to ? t("pack.partyNo1", { number: party.from }) : t("pack.partyNos", { from: party.from, to: party.to })}
              </Text>
            ) : null}
          </View>
          <Button size="lg" label={t("native.pack.openSession", { code: done.code })} onPress={() => router.replace({ pathname: "/pack/[id]", params: { id: done.groupId } } as never)} />
          <Button variant="secondary" label={t("native.pack.packAnother")} onPress={startAnother} />
        </Screen>
      </>
    );
  }

  return (
    <>
      <Stack.Screen options={{ title: t("pack.new.title") }} />
      <View className="flex-1 bg-canvas">
        <Screen>
          <Can do="bundle.create" fallback={<EmptyState title={t("errors.forbidden")} />}>
          {offered ? (
            <View accessibilityLiveRegion="polite" className="gap-3 rounded-card border border-hairline bg-surface-sunken p-4">
              <Text className="font-sans-semibold text-base text-ink">{offered.code && unsavedCount(offeredSession(offered)) === 0 ? t("pack.each.sessionOpen", { code: offered.code }) : t("pack.new.draftKept")}</Text>
              <Text className="font-sans text-[15px] text-ink-muted">{t("native.pack.resumeLine", { die: offered.die.label, count: offered.bundles.length })}</Text>
              <Button size="lg" label={t("native.pack.resume")} onPress={() => resume(offered)} />
              {/* Saved bundles are stock: they are removed one by one, never discarded. */}
              {sessionOpen(offeredSession(offered)) ? null : <Button variant="secondary" label={t("pack.new.discardDraft")} onPress={discard} />}
            </View>
          ) : null}

          {!offered ? (
            <>
              <View className="gap-2">
                <Text accessibilityRole="header" className="font-display-bold text-xl text-ink">
                  {t("native.pack.stepOf", { n: step + 1, total: STEPS.length, name: t(STEPS[step]!) })}
                </Text>
                <View importantForAccessibility="no-hide-descendants" className="flex-row gap-1.5">
                  {STEPS.map((key, i) => (
                    <View key={key} className={cn("h-1.5 flex-1 rounded-full", i <= step ? "bg-primary" : "bg-surface-sunken")} />
                  ))}
                </View>
              </View>

              {each.voided.length > 0 ? <VoidedNotice serials={each.voided} onClose={each.clearVoided} /> : null}

              {step === 0 ? (
                <DieStep
                  die={die}
                  onPickDie={(d) => {
                    if (d.id !== die?.id) setSource(DEFAULT_SOURCE);
                    setDie(d);
                  }}
                  unit={unit}
                  lengthFields={lengthFields}
                  onLengthFields={setLengthFields}
                  lengthError={tried && defaultLengthMm === null}
                  po={po}
                  onPo={setPo}
                  yards={yards}
                  locationId={locationId}
                  onLocation={setLocationId}
                  yardError={tried && yards.length > 0 && !locationId}
                  canNext={!tried || canNext}
                  onNext={next}
                  source={source}
                  onSource={setSource}
                  gate={gate}
                  sourceError={tried}
                />
              ) : null}

              {step === 1 && session.pending?.whole ? (
                <WholeSave bundles={session.bundles} sent={session.pending.unsure} busy={each.busy || each.checking || (session.pending.unsure && !each.wholeProblem)} problem={each.wholeProblem} onSave={() => void each.sendWhole()} onStartNew={startNew} />
              ) : null}
              {step === 1 && die && defaultLengthMm !== null && !session.pending?.whole ? (
                <BundlesStep
                  die={die}
                  dieInstanceId={source.dieInstanceId}
                  unit={unit}
                  defaultLengthMm={defaultLengthMm}
                  formatLength={length.formatLength}
                  defaultPo={po}
                  session={session}
                  update={update}
                  each={each}
                  onBack={() => setStep(0)}
                  onNext={() => {
                    setProblem(null);
                    setStep(2);
                  }}
                  onFinish={() => void finish()}
                  finishProblem={problem}
                  onSkipRejects={skipRejects}
                  onStartNew={startNew}
                />
              ) : null}

              {step === 2 && die && defaultLengthMm !== null ? (
                <ReviewStep
                  die={die}
                  dieInstanceId={source.dieInstanceId}
                  defaultLengthMm={defaultLengthMm}
                  formatLength={length.formatLength}
                  po={po}
                  yard={yard}
                  source={summary}
                  bundles={session.bundles}
                  rejects={session.rejects}
                />
              ) : null}
            </>
          ) : null}
          </Can>
        </Screen>
        {step === 2 && die && defaultLengthMm !== null ? (
          <PackReviewActionBar saving={each.busy} problem={problem} onSave={() => void finish()} onSkipRejects={skipRejects} onBack={() => { setProblem(null); setStep(1); }} />
        ) : null}
      </View>
    </>
  );
}
