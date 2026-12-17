import { canReturnToParty } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { Card, CardTitle } from "@orrn/ui/components/card";
import { Chip } from "@orrn/ui/components/chip";
import { Field, TextInput } from "@orrn/ui/components/field";
import { Sheet } from "@orrn/ui/components/sheet";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import { Can } from "@/shared/components/can";
import { useFmt } from "@/shared/lib/fmt";
import { trpc } from "@/shared/utils/trpc";

import { shortDate } from "./die-room-model";
import { CustomerSearchPicker, type PickedParty } from "./pickers";
import type { CardData } from "./types";
import { useRefreshDieRoom, useRefusal } from "./use-die-room";
import { todayYmd, ymdToWorkedAt } from "./work-model";

/**
 * A customer's die going back to its party and coming in again, with the dates, newest first. Nothing
 * shows on the plant's own die: only a customer's die can go back.
 */
export function PartyPanel({ card }: { card: CardData }) {
  const fmt = useFmt();
  const { t } = useT();
  const [sheet, setSheet] = useState<"out" | "in" | null>(null);
  const status = card.instance.status;
  const trips = card.partyReturns;
  const canGive = card.customerOwned && canReturnToParty(status);
  const canBack = status === "returned_to_party";
  if (!canGive && !canBack && trips.length === 0) return null;
  return (
    <Card className="min-w-0" data-testid="party-panel">
      <CardTitle>{t("dieRoom.party.title")}</CardTitle>
      <Can do={["die.card", "masters.publish"]}>
        {canGive ? (
          <Button variant="secondary" className="self-start" onClick={() => setSheet("out")} data-testid="party-give-back">
            {t("dieRoom.party.giveBack")}
          </Button>
        ) : null}
        {canBack ? (
          <Button className="self-start" onClick={() => setSheet("in")} data-testid="party-came-back">
            {t("dieRoom.party.cameBack")}
          </Button>
        ) : null}
      </Can>
      {trips.length > 0 ? (
        <ol className="m-0 flex list-none flex-col gap-3 p-0" aria-label={t("dieRoom.party.history")} data-testid="party-history">
          {trips.map((r) => (
            <li key={r.id} className="flex min-w-0 flex-col gap-1 border-t border-border pt-3 text-[14px] leading-5">
              <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-semibold break-words">{t("dieRoom.party.out", { name: r.partyName ?? "" })}</span>
                <span className="tabular-nums">{shortDate(fmt, r.returnedAt)}</span>
                {r.actorName ? <span className="text-muted-foreground">{t("dieRoom.work.by", { name: r.actorName })}</span> : null}
              </span>
              {r.note ? <span className="break-words text-muted-foreground">{r.note}</span> : null}
              {r.backAt ? (
                <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="font-semibold">{t("dieRoom.party.in")}</span>
                  <span className="tabular-nums">{shortDate(fmt, r.backAt)}</span>
                  {r.backNote ? <span className="break-words text-muted-foreground">{r.backNote}</span> : null}
                </span>
              ) : (
                <Chip tone="neutral" truncate={false} className="self-start">
                  {t("dieRoom.party.stillOut")}
                </Chip>
              )}
            </li>
          ))}
        </ol>
      ) : null}
      {sheet ? <TripSheet kind={sheet} card={card} onClose={() => setSheet(null)} /> : null}
    </Card>
  );
}

function TripSheet({ kind, card, onClose }: { kind: "out" | "in"; card: CardData; onClose(): void }) {
  const { t } = useT();
  const refresh = useRefreshDieRoom();
  const refusal = useRefusal();
  const today = todayYmd();
  const [day, setDay] = useState(today);
  const [note, setNote] = useState("");
  const [party, setParty] = useState<PickedParty | null>(null);
  const [error, setError] = useState<string | null>(null);
  const code = card.instance.code;
  const ownerKnown = card.owner !== null;
  const done = async (message: string) => {
    await refresh();
    toast.success(message);
    onClose();
  };
  const giveBack = useMutation({
    ...trpc.dieInstance.party.giveBack.mutationOptions(),
    onSuccess: () => done(t("dieRoom.party.givenToast", { code, name: card.owner?.name ?? party?.name ?? "" })),
    onError: (e) => setError(refusal(e)),
  });
  const cameBack = useMutation({
    ...trpc.dieInstance.party.cameBack.mutationOptions(),
    onSuccess: () => done(t("dieRoom.party.backToast", { code })),
    onError: (e) => setError(refusal(e)),
  });
  const dayInvalid = ymdToWorkedAt(day) === null || day > today;

  const submit = () => {
    const at = ymdToWorkedAt(day);
    if (at === null || day > today) return setError(t("dieRoom.work.dayInvalid"));
    if (kind === "out" && !ownerKnown && !party) return setError(t("refusal.pickReturnParty"));
    setError(null);
    const common = { dieInstanceId: card.instance.id, ...(note.trim() ? { note: note.trim() } : {}) };
    if (kind === "out") giveBack.mutate({ ...common, returnedAt: at, ...(!ownerKnown && party ? { customerId: party.id } : {}) });
    else cameBack.mutate({ ...common, backAt: at });
  };

  return (
    <Sheet
      open
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={t(kind === "out" ? "dieRoom.party.giveBackTitle" : "dieRoom.party.cameBackTitle", { code })}
      description={t(kind === "out" ? "dieRoom.party.giveBackBody" : "dieRoom.party.cameBackBody")}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button onClick={submit} loading={giveBack.isPending || cameBack.isPending} data-testid="party-confirm">
            {t(kind === "out" ? "dieRoom.party.giveBack" : "dieRoom.party.cameBack")}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {kind === "out" ? (
          ownerKnown ? (
            <p className="m-0 text-[15px] leading-6">{card.owner?.name ? t("dieRoom.owner.belongsTo", { name: card.owner.name }) : t("pack.dieOwnedOther")}</p>
          ) : (
            <CustomerSearchPicker
              label={t("dieRoom.party.who")}
              hint={t("dieRoom.party.whoHint")}
              value={party?.id ?? null}
              valueLabel={party?.name}
              placeholder={t("dieRoom.owner.partySearch")}
              onChange={setParty}
            />
          )
        ) : null}
        <Field label={t(kind === "out" ? "dieRoom.party.dateOut" : "dieRoom.party.dateIn")} error={error && dayInvalid ? error : undefined}>
          <TextInput type="date" max={today} value={day} onChange={(e) => setDay(e.currentTarget.value)} data-testid="party-day" />
        </Field>
        <Field label={t("dieRoom.party.note")}>
          <TextInput value={note} onChangeText={setNote} maxLength={500} />
        </Field>
        {error && !dayInvalid ? (
          <p role="alert" className="m-0 text-[14px] leading-5 font-medium text-destructive">
            {error}
          </p>
        ) : null}
      </form>
    </Sheet>
  );
}
