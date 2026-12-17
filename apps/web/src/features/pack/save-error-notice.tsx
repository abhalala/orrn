import { useT } from "@orrn/i18n";
import { Button } from "@orrn/ui/components/button";
import { AlertCircle } from "lucide-react";

import type { SaveProblem } from "./use-pack-each";

/** Why the session did not finish. Rejects with no clear answer don't hold it up: it can finish without them. */
export function FinishNotice({ problem, onSkip }: { problem: SaveProblem; onSkip(): void }) {
  const { t } = useT();
  return (
    <div className="flex flex-col gap-2">
      <SaveErrorNotice problem={problem} rejects />
      {problem.kind === "unsure" ? (
        <Button variant="secondary" className="self-start max-sm:w-full" onClick={onSkip}>
          {t("pack.each.skipRejects")}
        </Button>
      ) : null}
    </div>
  );
}

/** Why a bundle (or the session's rejects) did not save, in the packer's words. */
export function SaveErrorNotice({ problem: { kind, ownerName, text: said }, rejects = false }: { problem: SaveProblem; rejects?: boolean }) {
  const { t } = useT();
  const text =
    kind === "forbidden"
      ? t("pack.new.forbidden")
      : kind === "yard"
        ? t("pack.each.yardClosed")
        : kind === "unsure"
          ? t(rejects ? "pack.each.rejectsUnsure" : "pack.each.unsure")
          : kind === "owned"
            ? ownerName
              ? t("pack.dieOwned", { name: ownerName })
              : t("pack.dieOwnedOther")
            : kind === "cast"
              ? t("pack.new.saveCast")
              : kind === "copy"
                ? t("pack.new.saveCopy")
                : kind === "reason"
                  ? t("pack.new.saveReason")
                  : kind === "scale"
                    ? t("pack.new.saveScale")
                    : kind === "order"
                      ? t("pack.new.saveOrder")
                      : (kind === "trolley" || kind === "pending") && said
                        ? said
                        : [t(rejects ? "pack.each.rejectsFailed" : "pack.each.failed"), said].filter(Boolean).join(" ");
  return (
    <div
      role="alert"
      data-slot="pack-save-error"
      className="flex items-start gap-3 rounded-input bg-tone-red-tint px-3 py-2.5 text-[14px] leading-5 font-medium text-tone-red-ink"
    >
      <AlertCircle aria-hidden="true" strokeWidth={2} className="mt-px size-5 shrink-0" />
      <span className="min-w-0 flex-1">{text}</span>
    </div>
  );
}
