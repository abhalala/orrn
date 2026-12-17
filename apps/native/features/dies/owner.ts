import { dieOwnerTag } from "@orrn/domain";
import type { Translate } from "@orrn/i18n";

/** What every die payload carries about its owner (server `ownershipFields`). */
export type OwnedDie = { customerOwned?: boolean | null; ownerName?: string | null };

/**
 * "Proprietary, owned by X", or "Proprietary, owner to fill in" while the name is not known; null on the
 * plant's own die. The same rule as the web's `DieOwnerTag` (`dieOwnerTag` in @orrn/domain).
 */
export function dieOwnerText(t: Translate, die: OwnedDie): string | null {
  const tag = dieOwnerTag({ customerOwned: Boolean(die.customerOwned), ownerName: die.ownerName ?? null });
  return tag ? t(tag.key, tag.vars) : null;
}
