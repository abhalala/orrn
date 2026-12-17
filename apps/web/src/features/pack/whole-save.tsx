import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";

import { Can } from "@/shared/components/can";

import { SaveErrorNotice } from "./save-error-notice";
import type { SaveProblem } from "./use-pack-each";

/**
 * In place of the bundles while the save of an older version of this screen has no answer: nothing can be
 * typed, changed or discarded, because all of it may be in orrn already.
 */
export function WholeSave({ count, busy, problem, onRetry }: { count: number; busy: boolean; problem: SaveProblem | null; onRetry(): void }) {
  const { t } = useT();
  return (
    <div data-slot="whole-save" aria-busy={busy || undefined} className="flex flex-col items-start gap-4 rounded-card border border-border bg-card p-4">
      <p role="status" className="m-0 text-[15px] leading-6 font-medium">
        {t("pack.each.checkingOld", { count })}
      </p>
      {problem && !busy ? (
        <>
          <SaveErrorNotice problem={problem} />
          <Can do="bundle.pack">
            <Button size="lg" onClick={onRetry}>
              {t("pack.each.tryAgain")}
            </Button>
          </Can>
        </>
      ) : null}
    </div>
  );
}
