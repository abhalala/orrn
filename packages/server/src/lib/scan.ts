/**
 * Dispatch scan classification (FP-PK-11/15, spec §E6 "Scan result order"). Every scanned code gets
 * exactly one outcome, checked in this order:
 *
 *   1 not_found            no bundle has this code
 *   2 ambiguous            the code matches several bundles (month-only number, shared party no, or a live
 *                          bundle and sold FCMS history with one number); `choices` lets the person pick
 *   3 void                 the bundle is void
 *   4 dispatched           the bundle already left (FCMS sold history, `historical`, always lands here,
 *                          whatever its status reads)
 *   5 held                 another dispatch holds it ("Bundle is held by {code}")
 *   5a held_for_order      held for another customer's open line (FP-OP-17, "Held for SO-n (customer)")
 *   5b reallocation_pending in an `order_reallocate` request still waiting on approval (W1-OP-S r1 m-4)
 *   6 unassigned           no sales order line and not moved to plant stock (C8); stock imported from
 *                          FCMS is let on instead, noted `unassigned` and audited (owner, 2026-12-17)
 *   7 wrong_customer       packed for another customer's order (moving it is `orders.reallocate`)
 *   7a outside_order       a plant that sends one sales order per packing list (`packingList.scope`
 *                          one_so): the bundle is on another order, or the order has no line for its die
 *   8 owned_die            made on a die owned by another customer, no live override (FP-PK-10)
 *   9 already_on_dispatch  listed on this dispatch already (a rescan is calm)
 *  10 added
 *
 * Every add path classifies the same way (D12): `dispatch.scan`, `addBundlesBySerial` and
 * `addBundle`. Only the office (`order.manage`) may lift outcome 6 with `allowUnassigned` on the
 * two add procedures, because legacy stock has no order line; outcome 7 always blocks (moving a
 * bundle to another customer is `orders.reallocate`).
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { bundleAllocation, dieOwnership, normalizeSerial, readFloorSettings, type DieOwnerSetupNote } from "@orrn/domain";
import { die } from "@orrn/db/schema/catalog";
import { customer } from "@orrn/db/schema/customers";
import { dieInstance } from "@orrn/db/schema/dies";
import { dispatch, dispatchItem } from "@orrn/db/schema/dispatch";
import { bundle } from "@orrn/db/schema/inventory";
import { legacyBundleMap } from "@orrn/db/schema/legacy";
import { bundleTransfer, salesOrder, salesOrderLine } from "@orrn/db/schema/sales";
import { company } from "@orrn/db/schema/tenant";

import { mapInChunks, type OrrnDb } from "./atomic";
import { checkDieAllowed, dieOwnedMessage, isSettingUp, type DieOwnerCheck } from "./dieOwner";
import { bundleChoices, resolveCode, type BundleChoice } from "./codeResolver";
import { otherCopyOwners } from "./copyOwners";
import { heldForOrderBlock, heldForOrderReason, holdsOf, linkLineFor, type BundleHold } from "./orderHold";
import { bundlesPendingReallocation } from "./reallocate";
import { isScanRefusal, type ScanRefusal } from "./scanRefusal";

export { isScanRefusal, SCAN_REFUSALS, ScanRefusalError, type ScanRefusal, type ScanRefusalCode } from "./scanRefusal";

export const SCAN_OUTCOMES = [
  "not_found",
  "ambiguous",
  "void",
  "dispatched",
  "held",
  "held_for_order",
  "reallocation_pending",
  "unassigned",
  "wrong_customer",
  "outside_order",
  "owned_die",
  "already_on_dispatch",
  "added",
] as const;
export type ScanOutcome = (typeof SCAN_OUTCOMES)[number];

export function refusalOf(r: ScanResult): ScanRefusal | null {
  if (!isScanRefusal(r.outcome)) return null;
  return {
    serial: r.serial ?? r.code,
    code: r.outcome,
    reason: r.message,
    heldBy: r.heldBy,
    customerName: r.customerName,
    candidates: r.candidates,
    ...(r.choices.length > 0 ? { choices: r.choices } : {}),
    ...(r.outcome === "held_for_order" || r.outcome === "outside_order" ? { orderNumber: r.orderNumber } : {}),
    ...(r.confirmFor ? { confirmFor: r.confirmFor } : {}),
  };
}

export type ScanResult = {
  /** The code as scanned (normalised). */
  code: string;
  outcome: ScanOutcome;
  /** English sentence for clients without the outcome key in their dictionary. */
  message: string;
  bundleId: string | null;
  serial: string | null;
  /** `held`: the dispatch holding it. */
  heldBy: string | null;
  /** `owned_die`: the owner; `wrong_customer`: the customer it was packed for; `held_for_order`: the order's customer. */
  customerName: string | null;
  /** `held_for_order`: the sales order it is held for; `outside_order`: the order this packing list is for. */
  orderNumber: string | null;
  /** `ambiguous`: a code for each bundle it could be (its number, or its address when the number is shared). */
  candidates: string[];
  /** `ambiguous`: those bundles with what tells them apart. */
  choices: BundleChoice[];
  /** Outcome 6 let through by the office (`allowUnassigned`), so the screen can still flag it. */
  note: "unassigned" | null;
  /**
   * `owned_die` while setting up, the die's owner still to name: this dispatch's customer, to ask "Send it to
   * {name}?". The add goes on when it is sent again with `confirmUnknownOwner`.
   */
  confirmFor?: string;
  /** Added after that question: who said yes is in the audit (`dispatch.add_owner_unknown`). */
  ownerUnknown?: DieOwnerSetupNote[];
};

export type ScanBundle = typeof bundle.$inferSelect;

type Ctx = { db: OrrnDb; companyId: string };

const MESSAGES: Record<ScanOutcome, (r: ScanResult) => string> = {
  not_found: () => "Not found",
  ambiguous: (r) => `Several bundles have this number: ${[...new Set(r.choices.map((c) => c.serial))].join(", ")}`,
  void: () => "Bundle is void",
  dispatched: () => "Bundle is already dispatched",
  held: (r) => (r.heldBy ? `Bundle is held by ${r.heldBy}` : "Bundle is held by another dispatch"),
  held_for_order: (r) => heldForOrderReason(r.orderNumber ?? "", r.customerName ?? ""),
  reallocation_pending: () => "Bundle is waiting on a reallocation approval",
  unassigned: () => "Not assigned to a sales order",
  wrong_customer: (r) => (r.customerName ? `Packed for ${r.customerName}` : "Packed for another customer"),
  outside_order: (r) => `This packing list is for ${r.orderNumber ?? "one sales order"} only`,
  owned_die: (r) => dieOwnedMessage(r.customerName),
  already_on_dispatch: () => "Already on this dispatch",
  added: () => "Added",
};

function result(code: string, outcome: ScanOutcome, extra: Partial<ScanResult> = {}): ScanResult {
  const r: ScanResult = {
    code,
    outcome,
    message: "",
    bundleId: null,
    serial: null,
    heldBy: null,
    customerName: null,
    orderNumber: null,
    candidates: [],
    choices: [],
    note: null,
    ...extra,
  };
  r.message = MESSAGES[outcome](r);
  return r;
}

/**
 * Bundles by code (D15): exact serial AND party number in bulk for every code, so a monthly party
 * number that reads like a plant serial (`26J12`) is never silently taken for the other bundle.
 * Both naming different bundles = ambiguous, and so is one serial on two bundles (a live one and sold
 * FCMS history). A code neither names goes to the resolver (old month-only number, legacy uid, bundle id).
 */
export async function lookupCodes(ctx: Ctx, codes: readonly string[]) {
  const direct = await mapInChunks([...codes], async (part) => [
    ...(await ctx.db
      .select()
      .from(bundle)
      .where(and(eq(bundle.companyId, ctx.companyId), inArray(bundle.serial, part)))),
    ...(await ctx.db
      .select()
      .from(bundle)
      .where(and(eq(bundle.companyId, ctx.companyId), inArray(bundle.partyNo, part)))),
  ]);
  const hits = new Map<string, Map<string, ScanBundle>>();
  const want = new Set(codes);
  for (const b of direct) {
    for (const key of new Set([b.serial, b.partyNo])) {
      if (!key || !want.has(key)) continue;
      const m = hits.get(key) ?? new Map<string, ScanBundle>();
      m.set(b.id, b);
      hits.set(key, m);
    }
  }
  const found = new Map<string, ScanBundle>();
  const ambiguous = new Map<string, BundleChoice[]>();
  for (const [code, m] of hits) {
    if (m.size === 1) found.set(code, [...m.values()][0]!);
    else ambiguous.set(code, await bundleChoices(ctx.db, ctx.companyId, [...m.keys()]));
  }
  const misses = codes.filter((c) => !hits.has(c));
  const resolvedIds = new Map<string, string>();
  for (const code of misses) {
    const r = await resolveCode(ctx.db, ctx.companyId, code);
    if (r.kind === "bundle") resolvedIds.set(code, r.bundleId);
    else if (r.kind === "ambiguous") ambiguous.set(code, r.candidates);
  }
  if (resolvedIds.size > 0) {
    const rows = await mapInChunks([...new Set(resolvedIds.values())], (ids) =>
      ctx.db
        .select()
        .from(bundle)
        .where(and(eq(bundle.companyId, ctx.companyId), inArray(bundle.id, ids))),
    );
    const byId = new Map(rows.map((b) => [b.id, b]));
    for (const [code, id] of resolvedIds) {
      const b = byId.get(id);
      if (b) found.set(code, b);
    }
  }
  return { found, ambiguous };
}

/** Customer of each bundle's current line, and whether a line-less bundle was moved to plant stock. */
async function allocations(ctx: Ctx, bundles: readonly ScanBundle[]) {
  const lineIds = [...new Set(bundles.flatMap((b) => (b.salesOrderLineId ? [b.salesOrderLineId] : [])))];
  const lineCustomer = new Map<string, { customerId: string; name: string }>();
  if (lineIds.length > 0) {
    const rows = await mapInChunks(lineIds, (ids) =>
      ctx.db
        .select({ lineId: salesOrderLine.id, customerId: salesOrder.customerId, name: customer.name })
        .from(salesOrderLine)
        .innerJoin(salesOrder, and(eq(salesOrder.id, salesOrderLine.salesOrderId), eq(salesOrder.companyId, ctx.companyId)))
        .innerJoin(customer, and(eq(customer.id, salesOrder.customerId), eq(customer.companyId, ctx.companyId)))
        .where(and(eq(salesOrderLine.companyId, ctx.companyId), inArray(salesOrderLine.id, ids))),
    );
    for (const r of rows) lineCustomer.set(r.lineId, { customerId: r.customerId, name: r.name });
  }
  const lineless = bundles.filter((b) => !b.salesOrderLineId).map((b) => b.id);
  const latestTransfer = new Map<string, { toSalesOrderLineId: string | null }>();
  if (lineless.length > 0) {
    const rows = await mapInChunks(lineless, (ids) =>
      ctx.db
        .select({ bundleId: bundleTransfer.bundleId, to: bundleTransfer.toSalesOrderLineId, at: bundleTransfer.createdAt })
        .from(bundleTransfer)
        .where(and(eq(bundleTransfer.companyId, ctx.companyId), inArray(bundleTransfer.bundleId, ids)))
        .orderBy(desc(bundleTransfer.createdAt), desc(bundleTransfer.serverSeq)),
    );
    for (const r of rows) if (!latestTransfer.has(r.bundleId)) latestTransfer.set(r.bundleId, { toSalesOrderLineId: r.to });
  }
  return { lineCustomer, latestTransfer };
}

/** The bundles that came in with the FCMS cutover (they have an old QR link). */
async function importedFromFcms(ctx: Ctx, bundleIds: readonly string[]): Promise<Set<string>> {
  if (bundleIds.length === 0) return new Set();
  const rows = await mapInChunks([...bundleIds], (ids) =>
    ctx.db
      .select({ id: legacyBundleMap.bundleId })
      .from(legacyBundleMap)
      .where(and(eq(legacyBundleMap.companyId, ctx.companyId), inArray(legacyBundleMap.bundleId, ids))),
  );
  return new Set(rows.map((r) => r.id));
}

/**
 * Owned-die refusals for `customerId` (purpose dispatch): bundle id → owner name, null while the name is
 * still to fill in. A bundle whose section or copy belongs to someone else passes only with a live `die_owner_override` for its copy
 * and this customer (`checkDieAllowed`); a legacy bundle without a copy on an owned section never does.
 */
export async function ownedDieBlocks(
  db: OrrnDb,
  companyId: string,
  customerId: string,
  bundles: readonly Pick<ScanBundle, "id" | "dieId" | "dieInstanceId">[],
  approvalId?: string | null,
  /** Filled with the blocked bundles a person may still send after being asked ("Setting up", owner not named), and what is missing. */
  confirmable?: Map<string, DieOwnerSetupNote[]>,
): Promise<Map<string, string | null>> {
  const checks = new Map<string, Promise<DieOwnerCheck>>();
  const out = new Map<string, string | null>();
  if (bundles.length === 0) return out;
  const dieIds = [...new Set(bundles.map((b) => b.dieId))];
  const copyIds = [...new Set(bundles.flatMap((b) => (b.dieInstanceId ? [b.dieInstanceId] : [])))];
  const sections = new Map(
    (
      await mapInChunks(dieIds, (ids) =>
        db
          .select({ id: die.id, owner: die.ownerCustomerId, unknown: die.ownerUnknown })
          .from(die)
          .where(and(eq(die.companyId, companyId), inArray(die.id, ids))),
      )
    ).map((r) => [r.id, r]),
  );
  const copies = new Map(
    copyIds.length
      ? (
          await mapInChunks(copyIds, (ids) =>
            db
              .select({ id: dieInstance.id, owner: dieInstance.ownerCustomerId, unknown: dieInstance.ownerUnknown })
              .from(dieInstance)
              .where(and(eq(dieInstance.companyId, companyId), inArray(dieInstance.id, ids))),
          )
        ).map((r) => [r.id, r])
      : [],
  );
  const owners = new Set<string>();
  const decided = new Map<string, string | null>();
  for (const b of bundles) {
    const copy = b.dieInstanceId ? copies.get(b.dieInstanceId) : null;
    const section = sections.get(b.dieId);
    const { customerOwned, ownerId: owner } = dieOwnership({ copyOwnerId: copy?.owner, copyOwnerUnknown: copy?.unknown, sectionOwnerId: section?.owner, sectionOwnerUnknown: section?.unknown });
    if (!customerOwned || owner === customerId) continue;
    const copyId = b.dieInstanceId && copies.has(b.dieInstanceId) ? b.dieInstanceId : null;
    if (copyId || owner === null) {
      const key = `${b.dieId}|${copyId ?? ""}`;
      if (!checks.has(key)) {
        checks.set(key, checkDieAllowed(db, companyId, { dieId: b.dieId, dieInstanceId: copyId, customerId, purpose: "dispatch", approvalId: approvalId ?? null }));
      }
      const check = await checks.get(key)!;
      if (check.ok && !check.setupNotes?.includes("owner_unknown")) continue;
      if (check.ok) confirmable?.set(b.id, check.setupNotes!);
    }
    decided.set(b.id, owner);
    if (owner) owners.add(owner);
  }
  // No copy named on the plant's own section: the bundle may have come off a customer's copy of it.
  const unnamed = bundles.filter((b) => {
    const section = sections.get(b.dieId);
    return !(b.dieInstanceId && copies.has(b.dieInstanceId)) && section && section.owner === null && !section.unknown;
  });
  const others = unnamed.length > 0 ? await otherCopyOwners(db, companyId, unnamed.map((b) => b.dieId), customerId) : new Map<string, string | null>();
  const ask = confirmable && [...others.values()].includes(null) && (await isSettingUp(db, companyId));
  for (const b of unnamed) {
    const owner = others.get(b.dieId);
    if (owner === undefined) continue;
    if (owner === null && ask) confirmable.set(b.id, ["no_copy", "owner_unknown"]);
    decided.set(b.id, owner);
    if (owner) owners.add(owner);
  }
  const names = new Map(
    owners.size
      ? (
          await mapInChunks([...owners], (ids) =>
            db
              .select({ id: customer.id, name: customer.name })
              .from(customer)
              .where(and(eq(customer.companyId, companyId), inArray(customer.id, ids))),
          )
        ).map((r) => [r.id, r.name])
      : [],
  );
  for (const [bundleId, owner] of decided) out.set(bundleId, owner ? (names.get(owner) ?? null) : null);
  return out;
}

/**
 * Classify `rawCodes` for dispatch `d` (one result per distinct normalised code, in scan order).
 * Returns the results and the bundles to add (outcome `added`).
 */
export async function classifyScan(
  ctx: Ctx,
  d: { id: string; customerId: string; salesOrderId?: string | null },
  rawCodes: readonly string[],
  opts: ClassifyOpts,
): Promise<Classified> {
  const codes = Array.from(new Set(rawCodes.map(normalizeSerial).filter(Boolean)));
  const { found, ambiguous } = await lookupCodes(ctx, codes);
  return classifyBundles(ctx, d, codes, found, ambiguous, opts);
}

export type Classified = {
  results: ScanResult[];
  toAdd: ScanBundle[];
  holds: ReadonlyMap<string, BundleHold>;
  /** Q37 one_so: the order this packing list is limited to (null in every other mode). */
  oneSo: { orderId: string; number: string } | null;
  /** Bundles let on with no order while setting up: never linked to an order line by themselves. */
  noOrder: ReadonlySet<string>;
};

export type ClassifyOpts = {
  approvalId?: string | null;
  /**
   * D12: the office may add bundles with no sales order line (legacy stock is unassigned). Lifts
   * ONLY `unassigned`; the caller checks `order.manage`. Never set on the scan path.
   */
  allowUnassigned?: boolean;
  /** The add paths: "Setting up" lets a bundle with no order line on. Suggestions leave it out. */
  adding?: boolean;
  /** The person was asked about a die whose owner is not named yet, and said yes. */
  confirmUnknownOwner?: boolean;
};

/** The §E6 order for bundles already looked up (`dispatch.addBundle` passes its one bundle). */
export async function classifyBundles(
  ctx: Ctx,
  d: { id: string; customerId: string; salesOrderId?: string | null },
  codes: readonly string[],
  found: ReadonlyMap<string, ScanBundle>,
  ambiguous: ReadonlyMap<string, BundleChoice[]>,
  opts: ClassifyOpts,
): Promise<Classified> {
  // One outcome per bundle: a bundle scanned twice (serial and party no) repeats its first outcome.
  const firstOutcome = new Map<string, ScanResult>();
  const bundles = [...new Map([...found.values()].map((b) => [b.id, b])).values()];

  const onThisDispatch = new Set(
    (
      await mapInChunks(
        bundles.map((b) => b.id),
        (ids) =>
          ctx.db
            .select({ bundleId: dispatchItem.bundleId })
            .from(dispatchItem)
            .where(and(eq(dispatchItem.companyId, ctx.companyId), eq(dispatchItem.dispatchId, d.id), inArray(dispatchItem.bundleId, ids))),
      )
    ).map((r) => r.bundleId),
  );
  const holderIds = [
    ...new Set(bundles.filter((b) => b.status === "reserved" && b.currentDispatchId && b.currentDispatchId !== d.id).map((b) => b.currentDispatchId!)),
  ];
  const holders = new Map(
    holderIds.length
      ? (
          await mapInChunks(holderIds, (ids) =>
            ctx.db
              .select({ id: dispatch.id, code: dispatch.code })
              .from(dispatch)
              .where(and(eq(dispatch.companyId, ctx.companyId), inArray(dispatch.id, ids))),
          )
        ).map((r) => [r.id, r.code])
      : [],
  );
  // FCMS sold history (`historical`) left the plant before ORRN; it is refused whatever its status reads.
  const live = bundles.filter((b) => !b.historical && b.status !== "void" && b.status !== "dispatched");
  const { lineCustomer, latestTransfer } = await allocations(ctx, live);
  const confirmable = new Map<string, DieOwnerSetupNote[]>();
  const owned = await ownedDieBlocks(ctx.db, ctx.companyId, d.customerId, live, opts.approvalId, confirmable);
  let confirmFor: string | undefined;
  if (confirmable.size > 0) {
    const [c] = await ctx.db.select({ name: customer.name }).from(customer).where(and(eq(customer.id, d.customerId), eq(customer.companyId, ctx.companyId))).limit(1);
    confirmFor = c?.name;
  }
  // FP-OP-17: holds of the live bundles (held for another customer's open line = refused; for this
  // customer = linked to the held line, so it counts as assigned).
  const holds = await holdsOf(
    ctx.db,
    ctx.companyId,
    live.map((b) => b.id),
  );
  // Q37 one_so: this packing list is for the dispatch's own sales order only.
  const oneSo = await oneSoScope(ctx, d);
  const pendingReallocation = await bundlesPendingReallocation(
    ctx.db,
    ctx.companyId,
    live.filter((b) => !onThisDispatch.has(b.id)).map((b) => b.id),
  );

  const imported = await importedFromFcms(
    ctx,
    live.filter((b) => !b.salesOrderLineId).map((b) => b.id),
  );

  // "One sales order per packing list" stays strict: a bundle on no order has no place there.
  const noOrderOk = opts.adding === true && !oneSo && live.some((b) => !b.salesOrderLineId) && (await isSettingUp(ctx.db, ctx.companyId));
  const noOrder = new Set<string>();

  const results: ScanResult[] = [];
  const toAdd: ScanBundle[] = [];
  const decide = (code: string, b: ScanBundle): ScanResult => {
    const base = { bundleId: b.id, serial: b.serial };
    // Explicit, not via its status: sold history is `dispatched` today, but nothing may ever load it again.
    if (b.historical) return result(code, "dispatched", base);
    if (b.status === "void") return result(code, "void", base);
    if (b.status === "dispatched") return result(code, "dispatched", base);
    if (b.status === "reserved" && b.currentDispatchId !== d.id) {
      return result(code, "held", { ...base, heldBy: (b.currentDispatchId && holders.get(b.currentDispatchId)) || null });
    }
    const heldFor = heldForOrderBlock(holds.get(b.id), d.customerId);
    if (heldFor) {
      return result(code, "held_for_order", { ...base, orderNumber: heldFor.orderNumber, customerName: heldFor.customerName });
    }
    if (pendingReallocation.has(b.id)) return result(code, "reallocation_pending", base);
    let note: ScanResult["note"] = null;
    const allocation = bundleAllocation({
      salesOrderLineId: linkLineFor(b, holds, d.customerId),
      latestTransfer: latestTransfer.get(b.id) ?? null,
    });
    if (allocation === "unassigned") {
      // Stock brought over from FCMS never had an order line, so the gun takes it (noted and audited).
      if (noOrderOk && !imported.has(b.id)) noOrder.add(b.id);
      else if (!opts.allowUnassigned && !imported.has(b.id)) return result(code, "unassigned", base);
      note = "unassigned";
    }
    const lineOwner = b.salesOrderLineId ? lineCustomer.get(b.salesOrderLineId) : undefined;
    if (lineOwner && lineOwner.customerId !== d.customerId) {
      return result(code, "wrong_customer", { ...base, customerName: lineOwner.name });
    }
    if (oneSo) {
      const link = linkLineFor(b, holds, d.customerId);
      const inside = link ? oneSo.lineIds.has(link) : oneSo.dieIds.has(b.dieId);
      if (!inside) return result(code, "outside_order", { ...base, orderNumber: oneSo.number });
    }
    const asked = confirmable.has(b.id) && opts.confirmUnknownOwner === true;
    if (onThisDispatch.has(b.id) && confirmable.has(b.id)) return result(code, "already_on_dispatch", base);
    if (owned.has(b.id) && !asked) {
      return result(code, "owned_die", { ...base, customerName: owned.get(b.id) ?? null, ...(confirmable.has(b.id) && confirmFor ? { confirmFor } : {}) });
    }
    if (onThisDispatch.has(b.id)) return result(code, "already_on_dispatch", base);
    return result(code, "added", { ...base, note, ...(asked ? { ownerUnknown: confirmable.get(b.id)! } : {}) });
  };
  for (const code of codes) {
    const amb = ambiguous.get(code);
    const b = found.get(code);
    if (!b && !amb) {
      results.push(result(code, "not_found"));
      continue;
    }
    if (!b) {
      results.push(result(code, "ambiguous", { candidates: amb!.map((c) => c.number), choices: amb! }));
      continue;
    }
    const first = firstOutcome.get(b.id);
    if (first) {
      // The same bundle by its other number: a refusal repeats, an add is now "already on".
      const { outcome: firstOutcomeName, message: _message, ...rest } = first;
      const outcome = firstOutcomeName === "added" ? "already_on_dispatch" : firstOutcomeName;
      results.push(result(code, outcome, { ...rest, code, note: outcome === "already_on_dispatch" ? null : rest.note }));
      continue;
    }
    const r = decide(code, b);
    firstOutcome.set(b.id, r);
    results.push(r);
    if (r.outcome === "added") toAdd.push(b);
  }
  return { results, toAdd, holds, noOrder, oneSo: oneSo && d.salesOrderId ? { orderId: d.salesOrderId, number: oneSo.number } : null };
}

/**
 * Q37 one_so, after the line picks (review r1 I-3): a bundle that is not the order's own and found
 * no line of its die and cut length with baki left on the order is refused `outside_order`
 * ("This packing list is for SO-n only"), never linked to another of the party's orders. Returns
 * the bundles still to add; `results` are rewritten in place.
 */
export function refuseOutsideOrder(c: Classified, picked: ReadonlySet<string>): ScanBundle[] {
  if (!c.oneSo) return c.toAdd;
  const out = new Set(c.toAdd.filter((b) => !picked.has(b.id)).map((b) => b.id));
  if (out.size === 0) return c.toAdd;
  for (const [i, r] of c.results.entries()) {
    if (!r.bundleId || !out.has(r.bundleId) || (r.outcome !== "added" && r.outcome !== "already_on_dispatch")) continue;
    c.results[i] = result(r.code, "outside_order", { bundleId: r.bundleId, serial: r.serial, orderNumber: c.oneSo.number });
  }
  return c.toAdd.filter((b) => !out.has(b.id));
}

/**
 * The order a `one_so` plant's dispatch is limited to: its line ids and the dies it has lines for,
 * and its number. Null for every other mode, and for a dispatch not opened from an order.
 */
async function oneSoScope(ctx: Ctx, d: { salesOrderId?: string | null }) {
  if (!d.salesOrderId) return null;
  const [co] = await ctx.db.select({ settings: company.settings }).from(company).where(eq(company.id, ctx.companyId)).limit(1);
  if (readFloorSettings(co?.settings).packingList.scope !== "one_so") return null;
  const [order] = await ctx.db
    .select({ number: salesOrder.number })
    .from(salesOrder)
    .where(and(eq(salesOrder.id, d.salesOrderId), eq(salesOrder.companyId, ctx.companyId)))
    .limit(1);
  if (!order) return null;
  const lines = await ctx.db
    .select({ id: salesOrderLine.id, dieId: salesOrderLine.dieId })
    .from(salesOrderLine)
    .where(and(eq(salesOrderLine.companyId, ctx.companyId), eq(salesOrderLine.salesOrderId, d.salesOrderId)));
  return { number: order.number, lineIds: new Set(lines.map((l) => l.id)), dieIds: new Set(lines.map((l) => l.dieId)) };
}

/**
 * Grams on a dispatch right now (Σ bundle weight of its items). A dispatch on a shared truck (Q37
 * `per_truck`, `dispatch.truck_id`) counts the whole truck: every live dispatch with the same
 * truck id, since the vehicle's capacity is the truck's.
 */
export async function dispatchLoadG(db: OrrnDb, companyId: string, dispatchId: string): Promise<number> {
  const [row] = await db
    .select({ g: sql<number>`coalesce(sum(${bundle.weightG}), 0)` })
    .from(dispatchItem)
    .innerJoin(bundle, and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, dispatchItem.companyId)))
    .where(and(eq(dispatchItem.companyId, companyId), inArray(dispatchItem.dispatchId, truckDispatchIds(companyId, dispatchId))));
  return Number(row?.g ?? 0);
}

/** The dispatch ids that share a truck with `dispatchId` (itself included; just itself without a truck). */
export function truckDispatchIds(companyId: string, dispatchId: string) {
  return sql`(select td.id from dispatch td where td.company_id = ${companyId} and (td.id = ${dispatchId} or (td.truck_id is not null and td.truck_id = (select tt.truck_id from dispatch tt where tt.id = ${dispatchId} and tt.company_id = ${companyId}) and td.status <> 'cancelled' and td.deleted_at is null)))`;
}
