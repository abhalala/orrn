import { useT } from "@orrn/i18n";
import { useEffect } from "react";
import { Text, View } from "react-native";

import { Button } from "@/components/ui/button";
import { announce } from "@/lib/a11y";

/** Bundles made void elsewhere before their label printed: their rows are gone, and packing goes on. */
export function VoidedNotice({ serials, onClose }: { serials: readonly string[]; onClose: () => void }) {
  const { t } = useT();
  const newest = serials.at(-1);
  useEffect(() => {
    if (newest) announce(t("pack.each.voided", { serial: newest }), { shownInLiveRegion: true });
  }, [newest, t]);
  return (
    <View accessibilityLiveRegion="polite" testID="pack-voided" className="gap-3 rounded-card bg-tone-amber-tint px-4 py-3">
      {serials.map((serial) => (
        <Text key={serial} className="font-sans-medium text-[15px] leading-6 text-tone-amber-ink">
          {t("pack.each.voided", { serial })}
        </Text>
      ))}
      <Button variant="secondary" label={t("common.close")} onPress={onClose} />
    </View>
  );
}
