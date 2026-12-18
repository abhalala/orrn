import { useT } from "@orrn/i18n";
import { Text, View } from "react-native";

import { kgTotal } from "./format";

/**
 * The client's PO numbers on this load, each with its bundles and kg (the server's sums). One truck can carry
 * several; the bundles with none are named last. Nothing to show when no bundle has a PO.
 */
export function PoList({ pos }: { pos: readonly { po: string | null; bundles: number; weightG: number }[] }) {
  const { t } = useT();
  if (!pos.some((p) => p.po)) return null;
  return (
    <View className="gap-1.5 rounded-card border border-hairline bg-surface px-4 py-3" testID="dispatch-pos">
      <Text accessibilityRole="header" className="font-sans-semibold text-sm text-ink-muted">
        {t("packingList.parts.pos.title")}
      </Text>
      {pos.map((p) => {
        const name = p.po ?? t("packingList.parts.pos.none");
        const load = `${t("units.bundles", { count: p.bundles })}, ${kgTotal(p.weightG)} kg`;
        return (
          <View key={p.po ?? ""} accessible accessibilityLabel={`${name}, ${load}`} className="flex-row flex-wrap items-baseline justify-between gap-x-4">
            <Text className={p.po ? "font-mono-semibold text-base text-ink" : "font-sans text-[15px] text-ink-muted"}>{name}</Text>
            <Text className="font-sans text-sm text-ink">{load}</Text>
          </View>
        );
      })}
    </View>
  );
}
