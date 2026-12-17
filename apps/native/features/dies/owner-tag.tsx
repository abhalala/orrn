import { useT } from "@orrn/i18n";
import { Text, View } from "react-native";

import { dieOwnerText, type OwnedDie } from "./owner";

/** The owner tag on a customer's die. The name can be long, so the text wraps (a status chip is one line). Nothing on the plant's own die. */
export function DieOwnerTag({ die }: { die: OwnedDie }) {
  const { t } = useT();
  const text = dieOwnerText(t, die);
  if (!text) return null;
  return (
    <View accessible accessibilityLabel={text} className="self-start rounded-card bg-tone-amber-tint px-2.5 py-1">
      <Text className="font-sans-semibold text-xs leading-4 text-tone-amber-ink">{text}</Text>
    </View>
  );
}
