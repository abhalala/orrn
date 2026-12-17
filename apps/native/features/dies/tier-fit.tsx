import { tierFitWords, usableRange, wallMmText, type TierFit, type WasTier, type WeightTier } from "@orrn/domain";
import { useT, type Translate } from "@orrn/i18n";
import { Text, View } from "react-native";

import { bandRangeText } from "./copy-model";

/** The server's `fit`: which of the section's tiers (weight ranges, lightest = tier 1) a measured weight falls in. */
export type Fit = TierFit & { count: number; ranges?: readonly WeightTier[] };

/** "Tier 2", "Lighter than tier 1", "Between tier 1 and tier 2", "No known weight range"; the web's words. Empty without a weight. */
export function fitText(t: Translate, fit: Fit | null | undefined): string {
  const words = fit ? tierFitWords(fit) : null;
  return words ? t(`dieRoom.fit.${words.key}`, words.vars) : "";
}

/** "1.2 mm · 2.100–2.400 kg/12ft", or "No known weight range": a guess never leaves the server. */
export function rangeLine(t: Translate, r: { wallHundredthMm?: number | null; weightMinG: number; weightMaxG: number }): string {
  if (!usableRange(r.weightMinG, r.weightMaxG)) return t("status.range.noRange");
  const wall = wallMmText(r.wallHundredthMm);
  return [wall ? `${wall} ${t("units.mm")}` : null, `${bandRangeText(r.weightMinG, r.weightMaxG)} ${t("units.kgPer12ft")}`].filter(Boolean).join(" · ");
}

/** "An earlier weight of this die was in tier 1.": a plain line, never a warning; the web's words. Empty when nothing shows it. */
export function wasTierText(t: Translate, was: WasTier | null | undefined): string {
  return was ? t(was.seen === "reading" ? "dieRoom.fit.wasReading" : "dieRoom.fit.wasRange", { tier: was.tier }) : "";
}

/** The tier in words; `detail` names the wall and kg of every tier the weight matches. Words only, never a gate. */
export function TierFitText({ fit, was, detail = false }: { fit: Fit | null | undefined; was?: WasTier | null; detail?: boolean }) {
  const { t } = useT();
  const text = fitText(t, fit);
  if (!text) return null;
  const ranges = detail && fit?.state === "in" ? (fit.ranges ?? []) : [];
  return (
    <View className="gap-0.5">
      <Text className="font-sans-semibold text-sm text-ink">{text}</Text>
      {ranges.map((r) => (
        <Text key={r.id ?? "section"} className="font-mono text-[13px] text-ink-muted">
          {rangeLine(t, r)}
        </Text>
      ))}
      {was ? <Text className="font-sans text-[13px] text-ink-muted">{wasTierText(t, was)}</Text> : null}
    </View>
  );
}
