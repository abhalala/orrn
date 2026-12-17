import { formatKg, gToKg } from "@orrn/domain";
import { useT } from "@orrn/i18n";
import { Text, View } from "react-native";

import { Can } from "@/components/can";
import { Button } from "@/components/ui/button";

import type { DraftBundle } from "./pack-math";
import { ProblemNote } from "./problem-note";
import type { SaveProblem } from "./review-step";
import { WaysOut } from "./ways-out";

/**
 * In place of the bundles for a draft of the older app, which saved a session whole: all of it may be in
 * orrn already, so it is saved once as it was before anything can be typed or changed. A failed try offers
 * the ways out.
 */
export function WholeSave({ bundles, sent, busy, problem, onSave, onStartNew }: { bundles: readonly DraftBundle[]; sent: boolean; busy: boolean; problem: SaveProblem | null; onSave(): void; onStartNew(): void }) {
  const { t } = useT();
  const count = bundles.length;
  return (
    <View testID="whole-save" className="gap-3 rounded-card border border-hairline bg-surface p-4">
      <Text accessibilityLiveRegion="polite" className="font-sans-medium text-[15px] leading-6 text-ink">
        {t(sent ? "pack.each.checkingOld" : "pack.each.oldBody", { count })}
      </Text>
      {bundles.map((b) => (
        <Text key={b.key} className="font-mono text-base text-ink">
          {t("native.pack.bundleLine", { kg: formatKg(gToKg(b.weightG)), pieces: b.pieces })}
        </Text>
      ))}
      {problem && !busy ? <ProblemNote problem={problem} /> : null}
      <Can do="bundle.create">
        <Button size="lg" testID="whole-save-go" label={problem ? t("pack.each.tryAgain") : t("pack.each.saveOld", { count })} loading={busy} disabled={busy} onPress={onSave} />
      </Can>
      {problem && !busy ? <WaysOut onStartNew={onStartNew} /> : null}
    </View>
  );
}
