import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";

import { Can } from "@/shared/components/can";

import { SaveErrorNotice } from "./save-error-notice";
import type { SaveProblem } from "./use-pack-each";
import { WaysOut } from "./ways-out";

/**
 * In place of the bundles while the save of an older version of this screen has no answer: nothing can be
 * typed or changed, because all of it may be in orrn already. A failed retry offers the ways out.
 */
export function WholeSave({ count, busy, problem, onRetry, onStartNew }: { count: number; busy: boolean; problem: SaveProblem | null; onRetry(): void; onStartNew(): void }) {
  const { t } = useT();
  return (
    <div data-slot="whole-save" aria-busy={busy || undefined} className="flex flex-col items-start gap-4 rounded-card border border-border bg-card p-4">
      <p role="status" className="m-0 text-[15px] leading-6 font-medium">
        {t("pack.each.checkingOld", { count })}
      </p>
      {problem && !busy ? (
        <>
          <SaveErrorNotice problem={problem} />
          <div className="flex flex-wrap gap-2 max-sm:w-full max-sm:flex-col">
            <Can do="bundle.pack">
              <Button size="lg" onClick={onRetry}>
                {t("pack.each.tryAgain")}
              </Button>
            </Can>
            <WaysOut onStartNew={onStartNew} />
          </div>
        </>
      ) : null}
    </div>
  );
}
