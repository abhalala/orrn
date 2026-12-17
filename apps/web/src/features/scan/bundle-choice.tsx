import { useT, type Translate } from "@orrn/i18n";
import type { BundleChoice } from "@orrn/server/lib/codeResolver";
import { Chip } from "@orrn/ui/components/chip";
import type { StatusTone } from "@orrn/domain";

import { useFmt } from "@/shared/lib/fmt";
import { dateText, kgWithUnit } from "@/shared/lib/fmt-text";
import { useLengthUnit } from "@/shared/lib/length";

export type { BundleChoice } from "@orrn/server/lib/codeResolver";

/** In stock or Sold, the two a shared number is usually split by; anything else in the bundle's own status word. */
export function choiceStatus(t: Translate, status: BundleChoice["status"]): { text: string; tone: StatusTone } {
  if (status === "available") return { text: t("scan.choice.inStock"), tone: "green" };
  if (status === "dispatched") return { text: t("scan.choice.sold"), tone: "neutral" };
  return { text: t(`status.bundle.${status}`), tone: status === "void" ? "red" : "amber" };
}

/** The code that opens this choice: never the typed one again, which would ask the same question. */
export function choiceCode(choice: Pick<BundleChoice, "bundleId" | "number">, typed: string): string {
  return choice.number.toUpperCase() === typed.trim().toUpperCase() ? choice.bundleId : choice.number;
}

/** What tells one bundle from another that has the same number: section, weight, pieces, length, packed day, and if it is sold. */
export function BundleChoiceRow({ choice }: { choice: BundleChoice }) {
  const { t } = useT();
  const fmt = useFmt();
  const lu = useLengthUnit();
  const status = choiceStatus(t, choice.status);
  const facts = [
    kgWithUnit(fmt, choice.weightG),
    t("scan.choice.pieces", { count: choice.pieces }),
    lu.formatLength(choice.lengthMm),
    t("scan.choice.packed", { date: dateText(fmt, choice.packedAt) }),
  ];
  return (
    <span className="flex w-full min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-left whitespace-normal">
      <span className="flex min-w-0 flex-1 basis-48 flex-col gap-0.5">
        <span className="font-mono text-[17px] font-semibold [overflow-wrap:anywhere]">{choice.serial}</span>
        <span className="text-[15px] font-semibold [overflow-wrap:anywhere]">{choice.section}</span>
        <span className="text-[14px] font-medium leading-5 text-muted-foreground">{facts.join(", ")}</span>
      </span>
      <Chip tone={status.tone}>{status.text}</Chip>
    </span>
  );
}
