import { useT } from "@orrn/i18n";
import { Button } from "@/components/ui/button";
import { ActionBar } from "@/features/dispatch/action-bar";

import { ProblemNote } from "./problem-note";
import type { SaveProblem } from "./review-step";

/** The bundles are saved already: the button saves the rejects and ends the session. */
export function PackReviewActionBar({ saving, problem, onSave, onBack }: { saving: boolean; problem: SaveProblem | null; onSave: () => void; onBack: () => void }) {
  const { t } = useT();
  return (
    <ActionBar>
      {problem ? <ProblemNote problem={problem} testID="pack-review-problem" /> : null}
      <Button size="lg" testID="pack-review-save" label={t("pack.each.finish")} loading={saving} loadingLabel={t("common.saving")} onPress={onSave} />
      <Button variant="ghost" testID="pack-review-edit" label={t("native.pack.editBundles")} disabled={saving} onPress={onBack} />
    </ActionBar>
  );
}
