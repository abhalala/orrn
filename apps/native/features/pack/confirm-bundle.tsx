import Feather from "@expo/vector-icons/Feather";
import { formatKg, gToKg } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { cn } from "@orrn/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Keyboard, Text, View } from "react-native";

import { Can } from "@/components/can";
import { Button } from "@/components/ui/button";
import { Sheet } from "@/components/ui/sheet";
import { fitText, TierFitText } from "@/features/dies/tier-fit";
import { useThemeColor } from "@/lib/theme";
import { trpc } from "@/utils/trpc";

import { bandText, kg12Text, type LineVerdict } from "./line-preview";
import { effectiveBundle, type DraftBundle } from "./pack-math";
import { ProblemNote } from "./problem-note";
import type { SaveProblem } from "./review-step";
import { WaysOut } from "./ways-out";

/** The main button wakes up this long after the popup opens, so the second half of a double tap can't press it. */
const WAKE_MS = 300;

/**
 * The last look before a bundle is saved and its label printed, the same as the web's popup: what was typed,
 * large, with the kg per 12 ft against the die's range (the server's figures). Nothing is saved while it is
 * open. Go back, the close button and Android Back all go back to the card as it was.
 */
export function ConfirmBundle(p: {
  bundle: DraftBundle;
  dieId: string;
  dieLabel: string;
  dieInstanceId?: string;
  defaults: { lengthMm: number; po: string };
  formatLength: (mm: number) => string;
  /** The number of a saved bundle whose figures are being changed. */
  serial: string | null;
  canPrint: boolean;
  checking: boolean;
  busy: boolean;
  problem: SaveProblem | null;
  /** orrn gave no clear answer, so the bundle may be saved: the same save again, or leave the session. */
  mustRetry: boolean;
  onConfirm: () => void;
  onBack: () => void;
  onStartNew: () => void;
}) {
  const { t } = useT();
  const plain = useThemeColor("foreground");
  const green = useThemeColor("success");
  const [awake, setAwake] = useState(false);
  useEffect(() => {
    Keyboard.dismiss();
    const id = setTimeout(() => setAwake(true), WAKE_MS);
    return () => clearTimeout(id);
  }, []);

  const { lengthMm, po } = effectiveBundle(p.bundle, p.defaults);
  const preview = useQuery({
    ...trpc.bundle.previewLine.queryOptions({
      dieId: p.dieId,
      ...(p.dieInstanceId ? { dieInstanceId: p.dieInstanceId } : {}),
      lengthMm,
      weightG: p.bundle.weightG,
      pcs: p.bundle.pieces,
    }),
    staleTime: 60_000,
  });
  const verdict = (preview.data as LineVerdict | undefined) ?? null;
  // No verdict after one failed try (or while offline): say so instead of holding the packer up.
  const unchecked = !verdict && (preview.isError || preview.failureCount > 0 || preview.fetchStatus === "paused");
  const ready = awake && !p.checking && !p.busy && (verdict !== null || unchecked);

  const out = verdict?.position === "below" || verdict?.position === "above";
  const inside = verdict?.position === "in";
  const band = verdict?.band ? bandText(verdict.band, (v) => t("units.rangeTo", v)) : null;
  const kg12 = verdict ? kg12Text(verdict.kgPer12ftMilli) : null;
  const ink = out ? "text-tone-amber-ink" : inside ? "text-tone-green-ink" : "text-ink";
  const said = unchecked
    ? t("pack.each.unchecked")
    : !verdict
      ? t("common.loading")
      : !band || !verdict.position
        ? fitText(t, verdict.fit) || t("status.range.noRange")
        : t(verdict.position === "below" ? "pack.each.below" : verdict.position === "above" ? "pack.each.above" : "pack.each.inside", { band });

  return (
    <Sheet
      visible
      onClose={() => {
        if (awake && !p.busy && !p.mustRetry) p.onBack();
      }}
      title={p.serial ? t("pack.each.changeTitle", { serial: p.serial }) : t(p.canPrint ? "pack.each.printTitle" : "pack.each.saveTitle")}
    >
      <View className="flex-row flex-wrap gap-x-6 gap-y-3">
        <Big label={t("pack.new.weight")} value={`${formatKg(gToKg(p.bundle.weightG))} ${t("units.kg")}`} />
        <Big label={t("pack.new.pieces")} value={String(p.bundle.pieces)} />
      </View>
      <View className="flex-row flex-wrap gap-x-6 gap-y-3">
        <Fact label={t("pack.new.chosenDie")} value={p.dieLabel} />
        <Fact label={t("pack.new.cutLength")} value={p.formatLength(lengthMm)} />
        {po ? <Fact label={t("pack.new.po")} value={po} /> : null}
      </View>

      <View accessibilityLiveRegion="polite" testID="confirm-verdict" className={cn("flex-row items-start gap-3 rounded-input px-4 py-3", out ? "bg-tone-amber-tint" : inside ? "bg-tone-green-tint" : "bg-surface-sunken")}>
        {out || inside ? <Feather name={out ? "alert-triangle" : "check-circle"} size={24} color={out ? plain : green} importantForAccessibility="no" /> : null}
        <View className="min-w-0 flex-1 gap-0.5">
          {kg12 ? <Text className={cn("font-mono-semibold text-2xl", ink)}>{t("native.pack.readout", { value: kg12 })}</Text> : null}
          <Text className={cn("font-sans-medium text-base leading-6", ink)}>{said}</Text>
          {verdict?.position && verdict.fit.count > 0 ? <TierFitText fit={verdict.fit} was={verdict.wasTier} /> : null}
        </View>
      </View>

      {p.problem ? <ProblemNote problem={p.problem} testID="confirm-problem" /> : null}

      <Can do="bundle.pack">
        <Button
          size="lg"
          testID="confirm-bundle"
          label={p.problem ? t("pack.each.tryAgain") : t(p.canPrint ? "pack.each.print" : "pack.new.saveBundle")}
          loading={p.busy}
          loadingLabel={t("common.saving")}
          disabled={!ready}
          onPress={p.onConfirm}
        />
      </Can>
      {!p.mustRetry ? (
        <Button size="lg" variant="secondary" testID="confirm-back" label={t("pack.each.goBack")} disabled={p.busy} onPress={p.onBack} />
      ) : p.busy ? null : (
        <WaysOut onStartNew={p.onStartNew} />
      )}
    </Sheet>
  );
}

function Big({ label, value }: { label: string; value: string }) {
  return (
    <View className="min-w-[40%] shrink">
      <Text className="font-sans-semibold text-sm text-ink-muted">{label}</Text>
      <Text className="font-mono-semibold text-4xl text-ink">{value}</Text>
    </View>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <View className="min-w-[40%] shrink">
      <Text className="font-sans-semibold text-sm text-ink-muted">{label}</Text>
      <Text className="font-mono-semibold text-lg text-ink">{value}</Text>
    </View>
  );
}
