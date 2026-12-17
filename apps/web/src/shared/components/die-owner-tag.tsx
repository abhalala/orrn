import { dieOwnerTag } from "@orrn/domain";
import { useT, type Translate } from "@orrn/i18n";
import { Chip } from "@orrn/ui/components/chip";
import { cn } from "@orrn/ui/lib/utils";

import { useFmt } from "@/shared/lib/fmt";
import { countText } from "@/shared/lib/fmt-text";

/** What every die payload carries about its owner (server `ownershipFields`). */
export type OwnedDie = { customerOwned?: boolean | null; ownerName?: string | null };

/**
 * "Proprietary, owned by X" on a customer's die, or "Proprietary, owner to fill in" while the name is not
 * known. Nothing on the plant's own die. Screens of the plant only: never in the party portal, on a share
 * page or on a paper that leaves the plant, so one customer never reads another's name.
 */
export function DieOwnerTag({ die, className }: { die: OwnedDie; className?: string }) {
  const { t } = useT();
  const tag = dieOwnerTag({ customerOwned: Boolean(die.customerOwned), ownerName: die.ownerName ?? null });
  if (!tag) return null;
  return (
    <Chip tone="amber" truncate={false} className={cn("h-auto whitespace-normal text-left leading-4", className)} data-testid="die-owner-tag">
      {t(tag.key, tag.vars)}
    </Chip>
  );
}

/** The same words for an option label or a hint, where a chip can't go; null on the plant's own die. */
export function dieOwnerText(t: Translate, die: OwnedDie): string | null {
  const tag = dieOwnerTag({ customerOwned: Boolean(die.customerOwned), ownerName: die.ownerName ?? null });
  return tag ? t(tag.key, tag.vars) : null;
}

/** The customers' dies beside a count of the plant's own dies: "3 customer-owned". Nothing when there are none. */
export function CustomerDieCount({ count, className }: { count: number | null | undefined; className?: string }) {
  const { t } = useT();
  const fmt = useFmt();
  if (!count) return null;
  return (
    <span className={cn("text-[12px] leading-4 text-muted-foreground", className)} data-testid="customer-die-count">
      {t("dieRoom.owner.count", { count: countText(fmt, count) })}
    </span>
  );
}

/** The line above a list that holds both: "12 plant dies, 3 customer-owned". Nothing when no customer's die is in it. */
export function DieSplitLine({ own, customers }: { own: number | undefined; customers: number | undefined }) {
  const { t } = useT();
  if (!customers) return null;
  return (
    <p className="m-0 text-[14px] leading-5 text-muted-foreground tabular-nums" data-testid="die-split">
      {t("dieRoom.owner.split", { own: own ?? 0, customers })}
    </p>
  );
}
