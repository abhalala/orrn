import Feather from "@expo/vector-icons/Feather";
import { plPartChoices, type PackingListSnapshot, type PlPart } from "@orrn/documents/packing-list/model";
import { plSameParts, plSaveHide, plWithPart } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Switch, Text, View } from "react-native";

import { Button } from "@/components/ui/button";
import { PressableScale } from "@/components/ui/pressable-scale";
import { Sheet } from "@/components/ui/sheet";
import { announce } from "@/lib/a11y";
import { feedback } from "@/lib/feedback";
import { saveErrorText } from "@/lib/save-error";
import { useThemeColor } from "@/lib/theme";
import { can, useMe } from "@/utils/me";
import { queryClient, trpc } from "@/utils/trpc";

/** One switch per part a packing list may leave off. Which ones, and which can change, is `plPartChoices`, as on the web. */
function PartSwitches({
  pl,
  code,
  hide,
  onChange,
  disabled,
}: {
  pl: PackingListSnapshot | null;
  code: string | null;
  hide: readonly PlPart[];
  onChange: (hide: PlPart[]) => void;
  disabled: boolean;
}) {
  const { t } = useT();
  return (
    <View className="gap-2" testID="pl-parts">
      {plPartChoices(pl, code, hide).map((c) => {
        const label = t(`packingList.parts.${c.part}`);
        const hint = c.hint ? t(`packingList.parts.${c.hint}`, c.vars) : null;
        return (
          <View key={c.part} className="min-h-11 flex-row items-center justify-between gap-3">
            <View className="min-w-0 flex-1">
              <Text className="font-sans-semibold text-[15px] text-ink">{label}</Text>
              {hint ? <Text className="font-sans text-sm text-ink-muted">{hint}</Text> : null}
            </View>
            <Switch
              accessibilityLabel={label}
              accessibilityHint={hint ?? undefined}
              value={c.on}
              disabled={disabled || c.locked}
              onValueChange={(on) => onChange(plWithPart(hide, c.part, on))}
              testID={`pl-part-${c.part}`}
            />
          </View>
        );
      })}
    </View>
  );
}

/**
 * The popup with the switches, for one packing list and for a client's defaults. It starts from what applies
 * now; `onSave` gets the parts left out, or null to go back to what applies without this choice.
 */
export function PartsSheet({
  visible,
  onClose,
  title,
  description,
  source,
  pl = null,
  code = null,
  own,
  start,
  fallback,
  backLabel,
  saveLabel,
  saving = false,
  error = null,
  onSave,
}: {
  visible: boolean;
  onClose: () => void;
  title: string;
  description: string;
  /** Where the choice on show comes from. */
  source?: string;
  pl?: PackingListSnapshot | null;
  code?: string | null;
  own: PlPart[] | null;
  start: readonly PlPart[];
  /** What applies without `own`: the client's defaults, or everything. */
  fallback: readonly PlPart[];
  backLabel: string;
  saveLabel: string;
  saving?: boolean;
  error?: string | null;
  onSave: (hide: PlPart[] | null) => void;
}) {
  const { t } = useT();
  const [draft, setDraft] = useState<PlPart[]>([...start]);
  const [back, setBack] = useState(false);
  // Every open starts from what applies now; a refetch while it is open never undoes a switch.
  useEffect(() => {
    if (!visible) return;
    setDraft([...start]);
    setBack(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const save = () => {
    const next = plSaveHide({ own, start }, draft, back);
    if (next === undefined) onClose();
    else onSave(next);
  };

  return (
    <Sheet visible={visible} onClose={saving ? () => undefined : onClose} title={title}>
      <Text className="font-sans text-[15px] leading-6 text-ink-muted">{description}</Text>
      {source && !back ? <Text className="font-sans-semibold text-[15px] text-ink">{source}</Text> : null}
      <PartSwitches
        pl={pl}
        code={code}
        hide={draft}
        disabled={saving}
        onChange={(next) => {
          setDraft(next);
          setBack(false);
        }}
      />
      {own && !back && !plSameParts(draft, fallback) ? (
        <Button
          variant="ghost"
          label={backLabel}
          disabled={saving}
          onPress={() => {
            setDraft([...fallback]);
            setBack(true);
          }}
        />
      ) : null}
      {error ? (
        <Text accessibilityLiveRegion="polite" className="font-sans-medium text-[15px] leading-6 text-destructive">
          {error}
        </Text>
      ) : null}
      <Button size="lg" label={saveLabel} loading={saving} loadingLabel={t("common.saving")} onPress={save} />
    </Sheet>
  );
}

/**
 * The parts one dispatch's packing list prints, as the server has them (`packingList.printParts`). A person
 * who may not change the dispatch can still choose for the copy in hand; that lives on this screen only.
 */
export function usePrintParts(dispatchId: string) {
  const saved = useQuery(trpc.packingList.printParts.queryOptions({ dispatchId }));
  const [copy, setCopy] = useState<{ dispatchId: string; hide: PlPart[] } | null>(null);
  const forCopy = copy?.dispatchId === dispatchId ? copy.hide : null;
  return {
    saved,
    /** Undefined until the saved choice is read: nothing may be shared before that. */
    hide: forCopy ?? saved.data?.hide,
    forCopy,
    setForCopy: (hide: PlPart[] | null) => setCopy(hide ? { dispatchId, hide } : null),
  };
}

/** The three-dot button of one packing list, issued or still to come, and the "What to print" popup it opens. */
export function PrintPartsButton({
  dispatchId,
  parts,
  pl = null,
  code = null,
}: {
  dispatchId: string;
  parts: ReturnType<typeof usePrintParts>;
  pl?: PackingListSnapshot | null;
  code?: string | null;
}) {
  const { t } = useT();
  const ink = useThemeColor("foreground");
  const { data: me } = useMe();
  const maySave = can(me, "dispatch.update");
  const update = useMutation(trpc.packingList.setPrintParts.mutationOptions());
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const data = parts.saved.data;
  if (!data) return null;

  const source =
    data.source === "own"
      ? t("packingList.parts.sourceOwn")
      : data.source === "customer"
        ? t("packingList.parts.sourceCustomer", { name: data.customerName ?? "" })
        : t("packingList.parts.sourceFull");
  const save = async (hide: PlPart[] | null) => {
    if (!maySave) {
      parts.setForCopy(hide);
      setOpen(false);
      return;
    }
    setError(null);
    try {
      await update.mutateAsync({ dispatchId, hide });
      await queryClient.invalidateQueries(trpc.packingList.printParts.pathFilter());
      feedback.success();
      announce(t("packingList.parts.saved"));
      setOpen(false);
    } catch (err) {
      feedback.error();
      setError(saveErrorText(t, err).body);
    }
  };

  return (
    <>
      <PressableScale
        accessibilityRole="button"
        accessibilityLabel={t("packingList.parts.menu")}
        accessibilityHint={t("packingList.parts.title")}
        onPress={() => {
          setError(null);
          setOpen(true);
        }}
        className="h-11 w-11 items-center justify-center rounded-full"
        testID="pl-options"
      >
        <Feather name="more-vertical" size={22} color={ink} />
      </PressableScale>
      <PartsSheet
        visible={open}
        onClose={() => setOpen(false)}
        title={t("packingList.parts.title")}
        description={t(maySave ? "packingList.parts.forList" : "packingList.parts.forCopy")}
        source={parts.forCopy ? undefined : source}
        pl={pl}
        code={code}
        own={maySave ? data.own : parts.forCopy}
        start={parts.hide ?? data.hide}
        fallback={maySave ? (data.customerDefault ?? []) : data.hide}
        backLabel={t(data.customerDefault ? "packingList.parts.useDefaults" : "packingList.parts.printAll")}
        saveLabel={t(maySave ? "common.save" : "packingList.parts.useCopy")}
        saving={update.isPending}
        error={error}
        onSave={(hide) => void save(hide)}
      />
    </>
  );
}

/** "Not printed: PO numbers, Notes", or null when everything prints. */
export function useNotPrinted(hide: readonly PlPart[]): string | null {
  const { t } = useT();
  const off = plPartChoices(null, null, hide).filter((c) => !c.on);
  return off.length > 0 ? t("packingList.parts.notPrinted", { parts: off.map((c) => t(`packingList.parts.${c.part}`)).join(", ") }) : null;
}
