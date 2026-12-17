import { useT } from "@orrn/i18n";
import { Button } from "@/components/ui/button";
import { ActionBar } from "@/features/dispatch/action-bar";

import type { SaveProblem } from "./review-step";
import { FinishNote } from "./ways-out";

/** The bundles are saved already: the button saves the rejects and ends the session. */
export function PackReviewActionBar({ saving, problem, onSave, onSkipRejects, onBack }: { saving: boolean; problem: SaveProblem | null; onSave: () => void; onSkipRejects: () => void; onBack: () => void }) {
  const { t } = useT();
  return (
    <ActionBar>
      {problem ? <FinishNote problem={problem} busy={saving} onSkip={onSkipRejects} testID="pack-review-problem" /> : null}
      <Button size="lg" testID="pack-review-save" label={t("pack.each.finish")} loading={saving} loadingLabel={t("common.saving")} onPress={onSave} />
      <Button variant="ghost" testID="pack-review-edit" label={t("native.pack.editBundles")} disabled={saving} onPress={onBack} />
    </ActionBar>
  );
}
