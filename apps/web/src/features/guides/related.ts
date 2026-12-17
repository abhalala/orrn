import type { GuideSlug, MessageKey } from "@orrn/i18n";
import { canAny, type Action, type Me } from "@orrn/server/lib/permissions";

import { moduleOn, type NavModule } from "@/shell/nav-items";

/**
 * Screens each guide points to. A link shows only when the person can open the
 * screen: `requires` and `module` mirror the nav item for the same page.
 */
export type RelatedScreen = {
  to: string;
  labelKey: MessageKey;
  requires?: readonly Action[];
  /** Left out while the plant has this module switched off, as in the nav. */
  module?: NavModule;
};

const PACK: RelatedScreen = { to: "/pack", labelKey: "nav.pack", requires: ["bundle.create"], module: "bundles" };
const STOCK: RelatedScreen = { to: "/stock", labelKey: "nav.stock", module: "bundles" };
const BUNDLES: RelatedScreen = { to: "/stock/bundles", labelKey: "stock.list.title", module: "bundles" };
const COUNT: RelatedScreen = { to: "/stock/count", labelKey: "stock.count.title", module: "bundles" };
const DISPATCH: RelatedScreen = { to: "/dispatch", labelKey: "nav.dispatch", module: "dispatches" };
const PRINTING: RelatedScreen = { to: "/printing", labelKey: "nav.printing", requires: ["spool.view_queue"] };
const TODAY: RelatedScreen = { to: "/today", labelKey: "nav.today" };
const PURCHASE: RelatedScreen = {
  to: "/purchase",
  labelKey: "nav.purchase",
  requires: ["purchase.receipt", "purchase.dcnote", "reports.read", "masters.publish"],
};
const STORE: RelatedScreen = { to: "/store", labelKey: "nav.store", requires: ["store.txn", "masters.publish"], module: "store" };

const ORDERS: RelatedScreen = { to: "/orders", labelKey: "nav.orders", requires: ["order.manage", "order.plan"] };
const PLAN: RelatedScreen = { to: "/orders/plan", labelKey: "press.plan.title", requires: ["order.manage", "order.plan"] };
const PRESS: RelatedScreen = { to: "/press", labelKey: "nav.press", requires: ["press.run", "press.close", "reports.read"], module: "press" };
const DIES: RelatedScreen = { to: "/dies", labelKey: "nav.dies", module: "dies" };
const ISSUES: RelatedScreen = { to: "/dies/issues", labelKey: "dieRoom.issues.title", module: "dies" };
const CUSTOMERS: RelatedScreen = { to: "/customers", labelKey: "nav.customers", module: "customers" };
const MASTERS: RelatedScreen = { to: "/masters", labelKey: "nav.masters", requires: ["masters.publish", "masters.draft"] };
const REASONS: RelatedScreen = { to: "/masters/reasons", labelKey: "masters.reasons.title", requires: ["masters.publish", "masters.draft"] };
const APPROVALS: RelatedScreen = {
  to: "/approvals",
  labelKey: "nav.approvals",
  requires: ["masters.publish", "purchase.dcnote", "die.rerank", "cast.close", "cast.enter"],
};

const FOUNDRY: RelatedScreen = {
  to: "/casts",
  labelKey: "nav.foundry",
  requires: ["cast.enter", "cast.close", "melt.enter", "reports.read"],
  module: "foundry",
};
const AGEING: RelatedScreen = { to: "/ageing", labelKey: "nav.ageing", requires: ["ageing.view", "ageing.enter"], module: "ageing" };
const AGEING_LOAD: RelatedScreen = { to: "/ageing/load", labelKey: "ageing.load.title", requires: ["ageing.load"], module: "ageing" };

export const RELATED_SCREENS: Record<GuideSlug, readonly RelatedScreen[]> = {
  "pack-session": [PACK, BUNDLES],
  "reprint-label": [BUNDLES, PRINTING],
  "scan-bundle": [STOCK, BUNDLES],
  "build-dispatch": [DISPATCH, STOCK],
  "hold-and-dispatch": [DISPATCH],
  "void-bundle": [BUNDLES, STOCK],
  "edit-die": [DIES],
  "add-customer": [CUSTOMERS],
  "invite-member": [
    {
      to: "/settings",
      labelKey: "nav.settings",
      requires: ["settings.update", "member.invite", "member.updateRole", "member.remove", "users.manage", "member.pin"],
    },
  ],
  "printer-trouble": [PRINTING],
  "weigh-scrap-lot": [PURCHASE],
  "store-entries": [STORE],
  "stock-by-die": [STOCK, BUNDLES],
  "stock-count": [COUNT, STOCK],
  "approve-access-request": [{ to: "/admin/requests", labelKey: "nav.adminRequests", requires: ["platform.waitlist.review"] }],
  "floor-tablet-signin": [TODAY, PACK],
  "book-order": [ORDERS, CUSTOMERS],
  "hold-for-order": [ORDERS, BUNDLES],
  "reallocate-bundles": [ORDERS, APPROVALS],
  "plan-press-run": [PLAN, PRESS],
  "press-station-day": [PRESS, TODAY],
  "press-late-entry": [PRESS, APPROVALS],
  "press-downtime": [PRESS],
  "die-reading": [DIES],
  "die-issue-return": [ISSUES, PRESS],
  "die-trial": [DIES, PRESS],
  "bulk-drawings": [DIES],
  "dispatch-from-order": [DISPATCH, ORDERS],
  "truck-capacity": [DISPATCH],
  "packing-list-revisions": [DISPATCH],
  "combine-packing-lists": [DISPATCH],
  "settle-count": [COUNT, APPROVALS],
  "portal-login": [CUSTOMERS, { to: "/settings", labelKey: "nav.settings", requires: ["settings.update", "users.manage"] }],
  "issue-certificate": [DISPATCH],
  "reason-codes": [REASONS],
  "open-cast": [FOUNDRY, MASTERS],
  "melt-entry": [FOUNDRY],
  "spectro-attach": [FOUNDRY],
  "cast-close-count": [FOUNDRY, APPROVALS],
  "load-trolley": [AGEING_LOAD, AGEING],
  "age-and-release": [AGEING, APPROVALS],
  "pack-from-trolley": [PACK, AGEING],
  "die-share-link": [DIES],
  "approvals-review": [APPROVALS],
  "internet-down": [DISPATCH, APPROVALS],
};

/** The related screens this person can open. */
export function relatedScreensFor(slug: GuideSlug, me: Me | null | undefined): RelatedScreen[] {
  return RELATED_SCREENS[slug].filter(
    (screen) => (!screen.requires || canAny(me, screen.requires)) && (!screen.module || moduleOn(me, screen.module)),
  );
}
