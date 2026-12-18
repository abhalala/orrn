import { invoiceSource } from "@orrn/db/schema/billing";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, exists, inArray, isNotNull, isNull, like, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { approval } from "@orrn/db/schema/approval";
import { auditLog } from "@orrn/db/schema/audit";
import { die } from "@orrn/db/schema/catalog";
import { customer } from "@orrn/db/schema/customers";
import {
  dispatch,
  dispatchItem,
  dispatchStatuses,
  transporter,
  type DispatchStatus,
} from "@orrn/db/schema/dispatch";
import { bundle, bundleStatusEvent } from "@orrn/db/schema/inventory";
import { packingList } from "@orrn/db/schema/packing";
import { openSalesOrderStatuses, salesOrder, salesOrderLine } from "@orrn/db/schema/sales";
import { company } from "@orrn/db/schema/tenant";
import {
  bundleKgPer12ftMilli,
  capacityCheck,
  DISPATCH_TRANSITIONS,
  dispatchValue,
  LATE_REASON_MAX,
  lateDispatchGate,
  normalizeSerial,
  offLineBand,
} from "@orrn/domain";

import type { Context } from "../context";
import { actionProcedure, companyProcedure, router } from "../index";
import { requestApprovalInsert } from "../lib/approval";
import { assertDispatchAgeing, dispatchAgeingGuardStatements, isAgeingAbort } from "../lib/ageing";
import { auditInsert, auditInsertGuarded } from "../lib/audit";
import { clientRequestIdSchema } from "../lib/importReplay";
import { natural } from "../lib/packingListSnapshot";
import { lostReplayRace, openReplay, readReplay, replayMeta, type Replay } from "../lib/requestReplay";
import {
  atomicBatch,
  chunk,
  mapInChunks,
  pushChunkedInserts,
  type OrrnDb,
  type SqliteBatchItem,
} from "../lib/atomic";
import { heldElsewhere, type BundleBlock } from "../lib/bundleHold";
import { assertNoQaHold, isQaAbort, qaHoldGuardStatements } from "../lib/qa";
import { now as clockNow } from "../lib/clock";
import { formatDispatchCode } from "../lib/dispatchCode";
import { nextDocNumber } from "../lib/docNumber";
import { dispatchRows } from "../lib/ledger";
import {
  batchAbortUnless,
  dispatchOverdraw,
  effectiveToleranceBp,
  isBatchAbort,
  kgText,
  overdrawGuard,
  suggestLines,
  lineBalances,
  type LineBalance,
  type OverdrawLine,
} from "../lib/orders";
import {
  dispatchHasForeignHoldSql,
  heldForOrderBlock,
  heldForOtherCustomerSql,
  holdsOf,
  linkLineFor,
  releaseOnDispatchStatements,
} from "../lib/orderHold";
import { orderProgress, suggestBundlesFor, SUGGEST_MAX } from "../lib/dispatchOrder";
import { companyFloor } from "../lib/orderLines";
import { isSettingUp } from "../lib/dieOwner";
import { dispatchShipDay } from "../lib/dispatchFigures";
import {
  guessedLines,
  noPendingOffBandSql,
  offBandRequestStatements,
  offBandRowOf,
  offBandRows,
  offBandStates,
  offBandSummary,
  withdrawOffBandStatement,
  type OffBandRow,
  type OffBandState,
} from "../lib/dispatchOffBand";
import { assertOwnerAnswerByPerson, dieOwnersStampSql, OWNER_UNKNOWN_ACTION, refuseOtherOwnersDies, type OwnerUnknownSend } from "../lib/dispatchOwners";
import { can } from "../lib/permissions";
import { bundlesPendingReallocation, pendingReallocationOf } from "../lib/reallocate";
import {
  classifyBundles,
  classifyScan,
  refuseOutsideOrder,
  dispatchLoadG,
  truckDispatchIds,
  refusalOf,
  ScanRefusalError,
  type ScanRefusal,
  type ScanResult,
} from "../lib/scan";
import { nextCompanySeq } from "../lib/sequence";
import { dispatchReturnRouter, returnsOfDispatch } from "./dispatchReturn";
import { packingListWriteBatch } from "./packingList";

/*
 * State predicates (audit S6). Each procedure reads and checks state first, so
 * sequential misuse (complete after cancel, …) errors. The writes then re-state
 * what they expect, because D1 runs each batch serially but can't abort it when
 * a guarded UPDATE matches 0 rows:
 *   - dispatch UPDATEs carry `status IN (<allowed from>)` and `deleted_at IS NULL`;
 *   - bundle UPDATEs carry `status = <expected>`, plus `current_dispatch_id =
 *     <this dispatch>` when releasing or dispatching;
 *   - every UPDATE that reserves a bundle also requires the dispatch row to be
 *     live and reserved right now (EXISTS); `reserve` runs its dispatch UPDATE
 *     first and requires that its own write landed (`server_seq = <seq>`);
 *   - cancel and unreserve release every bundle still reserved to the dispatch
 *     (not just the items they read); complete releases and unlists any bundle
 *     reserved to it after its read;
 *   - complete runs its dispatch UPDATE first; its bundle → dispatched UPDATEs,
 *     releases and stock-ledger rows (− kg per bundle at its location, ADR-004)
 *     all require that exact write to have landed (completedBySeq).
 *
 * Guaranteed, whatever the interleaving of these procedures: no bundle is left
 * reserved against a dispatch that is not live and reserved, and neither status
 * moves along a transition the domain table forbids.
 *
 * Not guaranteed (audit S6, FLAG; needs real transactions, Postgres rebuild):
 * the losing request's INSERTs still land beside its no-op UPDATEs. That means
 * stray dispatch_item rows (e.g. an add that lost to a cancel lists the bundle
 * on the cancelled dispatch), stray bundle_status_event and audit rows, and,
 * for complete racing cancel, a packing list (with lines) for a dispatch that
 * ended up cancelled.
 */

/** Statuses a dispatch may move to `to` from, per the shared domain table. */
function dispatchStatusesInto(to: DispatchStatus): DispatchStatus[] {
  return (Object.keys(DISPATCH_TRANSITIONS) as DispatchStatus[]).filter((from) =>
    DISPATCH_TRANSITIONS[from].includes(to),
  );
}

function assertDispatchTransition(from: DispatchStatus, to: DispatchStatus) {
  const allowed = DISPATCH_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Dispatch transition ${from} -> ${to} is not allowed.`,
    });
  }
}

/** WHERE for a dispatch UPDATE: this tenant's live row, still in one of `statuses`. */
function dispatchInStatus(companyId: string, id: string, statuses: DispatchStatus[]) {
  return and(
    eq(dispatch.companyId, companyId),
    eq(dispatch.id, id),
    isNull(dispatch.deletedAt),
    inArray(dispatch.status, statuses),
  );
}

const EDITABLE_DISPATCH: DispatchStatus[] = ["draft", "reserved"];

/**
 * IN-list size for bundle UPDATEs that also carry an EXISTS guard: SET (3) +
 * company/status (2) + guard (3-4) bound params on top of the ids stays < 100.
 */
const GUARDED_IN_CHUNK = 80;

/**
 * EXISTS guard for bundle-reserving UPDATEs: the dispatch is live and reserved
 * at write time. With `serverSeq`, it must also be this request's own write.
 */
function dispatchIsHeld(db: OrrnDb, companyId: string, id: string, serverSeq?: number) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(dispatch)
      .where(
        and(
          eq(dispatch.companyId, companyId),
          eq(dispatch.id, id),
          isNull(dispatch.deletedAt),
          eq(dispatch.status, "reserved"),
          serverSeq === undefined ? undefined : eq(dispatch.serverSeq, serverSeq),
        ),
      ),
  );
}

/** EXISTS guard: this request's complete() write landed on the dispatch. */
function completedBySeq(db: OrrnDb, companyId: string, id: string, serverSeq: number) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(dispatch)
      .where(
        and(
          eq(dispatch.companyId, companyId),
          eq(dispatch.id, id),
          eq(dispatch.status, "completed"),
          eq(dispatch.serverSeq, serverSeq),
        ),
      ),
  );
}

/** Catch-all release: every bundle still reserved to this dispatch, read or not. */
function releaseAllHolds(db: OrrnDb, companyId: string, dispatchId: string, seq: number) {
  return db
    .update(bundle)
    .set({ status: "available", currentDispatchId: null, serverSeq: seq })
    .where(
      and(
        eq(bundle.companyId, companyId),
        eq(bundle.currentDispatchId, dispatchId),
        eq(bundle.status, "reserved"),
      ),
    );
}

/** The UNIQUE(dispatch_id, bundle_id) index fired: a concurrent add of the same bundle won. */
function isDuplicateItemError(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur && depth < 5; depth += 1) {
    const message = cur instanceof Error ? cur.message : String(cur);
    if (message.includes("UNIQUE constraint failed: dispatch_item.dispatch_id, dispatch_item.bundle_id")) {
      return true;
    }
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

type ReleaseCtx = {
  db: OrrnDb;
  companyId: string;
  session: { user: { id: string } };
};

/**
 * Writes that free every bundle reserved to `dispatchId`: one status event per
 * bundle read as held, then the catch-all UPDATE (which also catches bundles
 * reserved after the read). A partly lost hold no longer blocks release.
 */
async function releaseStatements(ctx: ReleaseCtx, dispatchId: string, seq: number, reason: string) {
  const held = await ctx.db
    .select({ id: bundle.id })
    .from(bundle)
    .where(
      and(
        eq(bundle.companyId, ctx.companyId),
        eq(bundle.currentDispatchId, dispatchId),
        eq(bundle.status, "reserved"),
      ),
    );
  const statements: SqliteBatchItem[] = [];
  pushChunkedInserts(
    statements,
    (rows) => ctx.db.insert(bundleStatusEvent).values(rows),
    held.map((b) => ({
      id: crypto.randomUUID(),
      companyId: ctx.companyId,
      bundleId: b.id,
      fromStatus: "reserved" as const,
      toStatus: "available" as const,
      reason,
      actorId: ctx.session.user.id,
      dispatchId,
    })),
  );
  statements.push(releaseAllHolds(ctx.db, ctx.companyId, dispatchId, seq));
  return { statements, releasedCount: held.length };
}

/**
 * Q36: a bundle added to a dispatch whose kg/12ft is more than 0.1 off the order line it was linked
 * to (the line's own basis, not the die band; pack keeps D15). A warning, never a refusal.
 */
export type OffBandWarning = {
  serial: string;
  orderNumber: string;
  lineNo: number;
  /** The bundle's kg/12ft and the line's, in milli (grams per 12 ft), and the difference. */
  bundleMilli: number;
  lineMilli: number;
  diffMilli: number;
};

/** The off-band warnings of bundles just linked (`picks`: bundle id -> line). */
function offBandWarnings(
  bundles: readonly { id: string; serial: string; weightG: number; quantity: number; lengthMm: number; kgPer12ftMilli: number | null }[],
  picks: ReadonlyMap<string, LineBalance>,
): OffBandWarning[] {
  const out: OffBandWarning[] = [];
  for (const b of bundles) {
    const line = picks.get(b.id);
    if (!line) continue;
    const bundleMilli = b.kgPer12ftMilli ?? bundleKgPer12ftMilli({ weightG: b.weightG, pieces: b.quantity, lengthMm: b.lengthMm });
    const band = offLineBand(bundleMilli, line.kgPer12ftMilli);
    if (band?.off && bundleMilli !== null && line.kgPer12ftMilli !== null) {
      out.push({ serial: b.serial, orderNumber: line.orderNumber, lineNo: line.lineNo, bundleMilli, lineMilli: line.kgPer12ftMilli, diffMilli: band.diffMilli });
    }
  }
  return out;
}

/** The picks an off-band weight is asked about: not a line whose weight is only a stand-in ("Setting up"). */
async function measuredPicks(db: OrrnDb, companyId: string, picks: ReadonlyMap<string, LineBalance>): Promise<ReadonlyMap<string, LineBalance>> {
  const guessed = await guessedLines(
    db,
    companyId,
    [...picks.values()].map((l) => l.lineId),
  );
  return guessed.size === 0 ? picks : new Map([...picks].filter(([, l]) => !guessed.has(l.lineId)));
}

/** The off-band rows of bundles just added (`itemIdOf`: bundle id -> the item id the add inserts). */
function offBandRowsOf(
  bundles: readonly { id: string; serial: string; weightG: number; quantity: number; lengthMm: number; kgPer12ftMilli: number | null }[],
  picks: ReadonlyMap<string, LineBalance>,
  itemIdOf: ReadonlyMap<string, string>,
): OffBandRow[] {
  return bundles.flatMap((b) => {
    const line = picks.get(b.id);
    const itemId = itemIdOf.get(b.id);
    if (!line || !itemId) return [];
    const row = offBandRowOf({
      itemId,
      bundleId: b.id,
      serial: b.serial,
      bundleMilli: b.kgPer12ftMilli,
      weightG: b.weightG,
      quantity: b.quantity,
      lengthMm: b.lengthMm,
      line: { lineId: line.lineId, orderNumber: line.orderNumber, lineNo: line.lineNo, kgPer12ftMilli: line.kgPer12ftMilli },
    });
    return row ? [row] : [];
  });
}

/** Q36 decided: the refusal while off-band rows are not approved for the line they are on. */
function offBandMessage(states: readonly OffBandState[]): string {
  const waiting = states.filter((s) => s.status !== "approved" && s.status !== "rejected").map((s) => s.serial);
  const rejected = states.filter((s) => s.status === "rejected").map((s) => s.serial);
  const parts: string[] = [];
  if (waiting.length > 0) {
    parts.push(`${waiting.join(", ")} ${waiting.length === 1 ? "is" : "are"} more than 0.1 kg/12ft off the order line. A manager has to approve before this dispatch can complete.`);
  }
  if (rejected.length > 0) {
    parts.push(`${rejected.join(", ")} ${rejected.length === 1 ? "was" : "were"} rejected for the order line. Take ${rejected.length === 1 ? "it" : "them"} off the dispatch or link ${rejected.length === 1 ? "it" : "them"} to a line that fits.`);
  }
  return parts.join(" ");
}

/** Review 6: the newest server_seq of the order lines this dispatch's items are linked to (0 with none). */
function linkedLinesSeqSql(companyId: string, dispatchId: string): SQL {
  return sql`(select coalesce(max(sl.server_seq), 0) from dispatch_item sdi join sales_order_line sl on sl.id = sdi.sales_order_line_id and sl.company_id = ${companyId} where sdi.company_id = ${companyId} and sdi.dispatch_id = ${dispatchId})`;
}

export const ORDER_EDITED = "The order was edited while you pressed Dispatch. Press Dispatch again.";

async function linkedLinesSeq(db: OrrnDb, companyId: string, dispatchId: string): Promise<number> {
  const [row] = await db.select({ seq: sql<number>`${linkedLinesSeqSql(companyId, dispatchId)}` }).from(company).where(eq(company.id, companyId));
  return Number(row?.seq ?? 0);
}

/** Review 7: what a late-time request was asked for: the bundles on the dispatch and their grams. */
type LateLoad = { bundles: number; weightG: number; bundlesHash: string };

/** Check N3: an approved late time can be used for 7 days after the approval; then Complete asks again. */
export const LATE_APPROVAL_LIFE_MS = 7 * 24 * 60 * 60 * 1000;

function lateApprovalFresh(decidedAt: Date | null, now: number): boolean {
  return decidedAt !== null && now - decidedAt.getTime() <= LATE_APPROVAL_LIFE_MS;
}

/** Check N7: the load names its bundles too, as a SHA-256 of the sorted bundle ids (an equal-weight swap differs). */
async function lateLoadOf(rows: readonly { id: string; weightG: number }[]): Promise<LateLoad> {
  const ids = rows.map((r) => r.id).sort().join(",");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ids)));
  return {
    bundles: rows.length,
    weightG: rows.reduce((sum, r) => sum + r.weightG, 0),
    bundlesHash: [...digest].map((b) => b.toString(16).padStart(2, "0")).join(""),
  };
}

function sameLateLoad(meta: Record<string, unknown> | null | undefined, load: LateLoad): boolean {
  return meta?.bundles === load.bundles && meta?.weightG === load.weightG && meta?.bundlesHash === load.bundlesHash;
}

/** The PO a bundle goes out on, as its packing list prints it: the linked order's, else the bundle's own. */
const poOnPackingList = () => sql<string | null>`coalesce(nullif(trim(${salesOrder.poNumber}), ''), nullif(trim(${bundle.poNumber}), ''))`;

/** The items `getDispatch` lists (newest first); totals and the off-band counts cover all of them. */
const ITEMS_READ = 500;

/**
 * arch 52: the approval of a late dispatch time. Approved for exactly this time: its id. Otherwise the
 * request is opened (a waiting one for another time is withdrawn, "Withdrawn: asked again with
 * another time.") or left as it is, and the caller refuses. Meta: time and reason only.
 * Review 4: the reason returned is the one the manager approved; a different reason typed on the
 * second press is ignored.
 * Review 7 and check N7: the request pins the load (bundle count, grams and which bundles); an approval
 * covers that load only. Bundles added, taken off or swapped after it ask again for the same time, even
 * past the 72 hours (check N1).
 */
async function askLateEntry(
  ctx: OverdrawCtx,
  d: { id: string; code: string },
  occurredAt: number,
  reason: string,
  load: LateLoad,
): Promise<{ approvedId: string | null; reason: string }> {
  const rows = await ctx.db
    .select({ id: approval.id, status: approval.status, meta: approval.meta, requestNote: approval.requestNote, decidedAt: approval.decidedAt })
    .from(approval)
    .where(and(eq(approval.companyId, ctx.companyId), eq(approval.kind, "dispatch_late_entry"), eq(approval.subjectId, d.id)))
    .orderBy(desc(approval.createdAt));
  const forTime = rows.filter((r) => r.meta?.occurredAt === occurredAt && sameLateLoad(r.meta, load));
  // Check N3: an approval older than 7 days is not used; the time is asked again (allowed past 72 h by N1).
  const approved = forTime.find((r) => r.status === "approved" && lateApprovalFresh(r.decidedAt, clockNow().getTime()));
  if (approved) {
    const saved = typeof approved.meta?.reason === "string" ? approved.meta.reason : (approved.requestNote ?? "");
    return { approvedId: approved.id, reason: saved.trim() };
  }
  // Not approved for this time: the window and the reason are measured now, before anything is asked.
  const gate = lateDispatchGate(occurredAt, reason, clockNow().getTime());
  if (gate.kind === "future") throw new TRPCError({ code: "BAD_REQUEST", message: "The dispatch time can't be in the future." });
  // Check N1: past the 72 hours only a time this dispatch already asked for (approved or waiting; it
  // passed the 72 hours when it opened) may be asked again, so a manager can approve the corrected load.
  const askedBefore = rows.some((r) => (r.status === "approved" || r.status === "pending") && r.meta?.occurredAt === occurredAt);
  if (gate.kind === "tooOld" && !askedBefore) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "A late packing list can go back at most 72 hours." });
  }
  if (gate.kind === "noReason") throw new TRPCError({ code: "BAD_REQUEST", message: "Give the reason the packing list is entered late." });
  if (forTime.some((r) => r.status === "pending")) return { approvedId: null, reason: reason.trim() };
  const stale = rows.find((r) => r.status === "pending");
  const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
  const meta = { dispatchId: d.id, dispatchCode: d.code, occurredAt, reason: reason.trim(), bundles: load.bundles, weightG: load.weightG, bundlesHash: load.bundlesHash };
  const statements: SqliteBatchItem[] = [];
  if (stale) {
    const note = stale.meta?.occurredAt === occurredAt ? "Withdrawn: the bundles on the dispatch changed." : "Withdrawn: asked again with another time.";
    statements.push(
      ctx.db
        .update(approval)
        .set({ status: "rejected", decidedAt: clockNow(), note, serverSeq: seq })
        .where(and(eq(approval.id, stale.id), eq(approval.companyId, ctx.companyId), eq(approval.status, "pending"))),
    );
  }
  statements.push(
    requestApprovalInsert(ctx, { kind: "dispatch_late_entry", subjectId: d.id, serverSeq: seq, requestNote: reason.trim(), meta }).statement,
    auditInsert(ctx, { action: "dispatch.late_entry.request", subjectType: "dispatch", subjectId: d.id, meta: { ...meta, ...(stale ? { replaces: stale.id } : {}) } }),
  );
  try {
    await atomicBatch(ctx.db, statements);
  } catch (e) {
    // A concurrent Complete opened its request first: that one stands.
    if (!/UNIQUE constraint failed: approval\./.test(errorChain(e))) throw e;
  }
  return { approvedId: null, reason: reason.trim() };
}

/**
 * Q36 decided: every off-band row must be approved for the line it is on now. Rows nobody asked
 * for yet (a relink or a customer change made them off band) and rows whose pending request named
 * another line get a request now (the stale one withdrawn), then the call refuses.
 */
async function refuseOffBand(ctx: OverdrawCtx, d: { id: string; code: string }, states: readonly OffBandState[]): Promise<void> {
  const open = states.filter((s) => s.status !== "approved");
  // Check N4: an approved row can still have a waiting request asked for other figures (the line was
  // put back); it is moot and would hold the completing UPDATE (noPendingOffBandSql), so it goes now.
  const moot = states.filter((s) => s.status === "approved" && s.stalePendingId);
  if (open.length === 0 && moot.length === 0) return;
  const ask = open.filter((s) => s.status === "none");
  if (ask.length > 0 || moot.length > 0) {
    const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
    const staleOf = (rows: readonly OffBandState[], figures: boolean) =>
      rows.flatMap((s) => (s.stalePendingId && !s.guess && s.staleFigures === figures ? [s.stalePendingId] : []));
    const guessStale = moot.flatMap((s) => (s.guess && s.stalePendingId ? [s.stalePendingId] : []));
    const withdrawRows = [...ask, ...moot];
    await atomicBatch(ctx.db, [
      ...offBandRequestStatements(ctx, d, ask, seq, staleOf(withdrawRows, false), staleOf(withdrawRows, true), guessStale),
      ...(ask.length > 0
        ? [
            auditInsert(ctx, {
              action: "dispatch.off_band.request",
              subjectType: "dispatch",
              subjectId: d.id,
              meta: { serials: ask.map((s) => s.serial), lines: ask.map((s) => ({ serial: s.serial, lineId: s.lineId, bundleMilli: s.bundleMilli, lineMilli: s.lineMilli })) },
            }),
          ]
        : []),
    ]);
  }
  // Only moot requests withdrawn: every row is approved, Complete goes on.
  if (open.length === 0) return;
  throw new TRPCError({ code: "PRECONDITION_FAILED", message: offBandMessage(open) });
}

/** A bundle linked to an order line when it was scanned on (spec P13 "order line suggested per bundle"). */
export type LinkedBundle = { serial: string; salesOrderLineId: string; orderNumber: string; lineNo: number };

export type AddBundlesReport = {
  added: string[];
  alreadyInDispatch: string[];
  /** Codes no bundle has, plus ambiguous codes (PL-8 shape; `refused` names them `ambiguous`). */
  notFound: string[];
  /**
   * Refused bundles, every one with a `code` (D12: the same order and sentences as `dispatch.scan`):
   * void / dispatched / held, and held_for_order, reallocation_pending, unassigned, wrong_customer,
   * owned_die (status `available`).
   */
  unavailable: {
    serial: string;
    reason: string;
    code: BundleBlock["code"] | "unassigned" | "wrong_customer" | "outside_order" | "owned_die";
    status: BundleBlock["status"];
    heldBy: string | null;
    /** `held_for_order` (FP-OP-17): the order it is held for and that order's customer. */
    orderNumber?: string;
    customerName?: string;
  }[];
  /** Added bundles that were linked to an open order line of this customer (the rest are unlinked). */
  linked: LinkedBundle[];
  /** BACKLOG 50: true when this was a repeat of a call already applied (its first answer). */
  replayed?: boolean;
  /** Q36: added bundles more than 0.1 kg/12ft off the weight of the order line they were linked to. */
  warnings?: OffBandWarning[];
  /** pl-flow 61: lines this add took past ordered + tolerance (a dispatch_overdraw request is open for them). */
  overTolerance?: OverToleranceLine[];
};

/** `dispatch.scan`: the add report plus one result per code and the vehicle capacity after it. */
export type ScanReport = AddBundlesReport & {
  /** Every refused code, `{serial, code, reason, …}`, in scan order (ambiguous included). */
  refused: ScanRefusal[];
  /** One result per scanned code, in scan order, outcome per the §E6 order (FP-PK-11/15). */
  results: ScanResult[];
  /** Vehicle capacity after the add (FP-PK-12, warn only). */
  capacity: ReturnType<typeof dispatchCapacity>;
};

/** Vehicle capacity in grams (FP-PK-12): up to 100 t; null = no warning. */
const capacityG = z.number().int().positive().max(100_000_000).nullable().optional();

/** Vehicle number; spaces and dashes are dropped and letters upper-cased (" gj 05 ab 1234" → "GJ05AB1234"). */
const vehicleNoSchema = z
  .string()
  .max(30)
  .nullable()
  .optional()
  .transform((v) => (v == null ? v : v.replace(/[\s-]+/g, "").toUpperCase() || null))
  .refine((v) => v == null || /^[A-Z0-9]{2,15}$/.test(v), "Vehicle number: letters and digits only");

const createInput = z.object({
  /** Required unless `salesOrderId` is given: the order's party is the dispatch's party. */
  customerId: z.string().min(1, "Customer is required").optional(),
  /** FP-PK-17: open the dispatch from this sales order (it fixes the party). */
  salesOrderId: z.string().min(1).max(64).optional(),
  /**
   * Q37 `per_truck`: put this dispatch (another customer's, with its own packing list) on the same
   * truck as this one. The vehicle, driver, transporter and capacity are the truck's.
   */
  truckOf: z.string().min(1).max(64).optional(),
  shipDate: z.number().int().nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  /** Transporter master (FP-PK-11); its name is snapshotted on the dispatch. */
  transporterId: z.string().min(1).max(64).nullable().optional(),
  vehicleCapacityG: capacityG,
  /**
   * BACKLOG 70: the vehicle number, when it is known at the start (`dispatch.complete` refuses
   * without one). Ignored with `truckOf`: the truck's vehicle is the dispatch's.
   */
  vehicleNo: vehicleNoSchema,
  /**
   * BACKLOG 47: one key per call. Sent again after a lost reply, the create answers the first
   * dispatch with `replayed: true`; the same key with other content is a CONFLICT.
   */
  clientRequestId: clientRequestIdSchema.optional(),
});

/** Text field that clears with null or "" and is trimmed otherwise. */
const optText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v === undefined ? undefined : v === null || v === "" ? null : v));

const ymdDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((v) => {
    const [y, m, d] = v.split("-").map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d!));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
  }, "Not a real date");

const updateInput = z.object({
  id: z.string(),
  customerId: z.string().optional(),
  shipDate: z.number().int().nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  // Header (spec P12). Editable until the dispatch is cancelled; after completion only by
  // dispatch.complete holders, and the stored PL header follows.
  /** Vehicle number; spaces and dashes are dropped and letters upper-cased (" gj 05 ab 1234" → "GJ05AB1234"). */
  vehicleNo: vehicleNoSchema,
  driverName: optText(100),
  driverPhone: optText(20).refine((v) => v == null || /^[+0-9 ()-]{6,20}$/.test(v), "Phone: digits, spaces, + ( ) -"),
  transporter: optText(120),
  /** The Tally invoice number (needs invoice.link). */
  invoiceNumber: optText(50),
  /** The Tally invoice date, company calendar date (needs invoice.link). */
  invoiceDate: ymdDate.nullable().optional(),
  /** Transporter master (FP-PK-11); null clears it. Its name is snapshotted on the dispatch. */
  transporterId: z.string().min(1).max(64).nullable().optional(),
  /** Vehicle capacity in grams (FP-PK-12); null = no warning. */
  vehicleCapacityG: capacityG,
  /** "Setting up", a new customer: the person was asked about dies whose owner is not named yet (`meta.confirmFor`) and said yes. */
  confirmUnknownOwner: z.boolean().optional(),
});

/** The transporter row for a dispatch (active, this company), or null to clear. */
async function transporterFor(db: OrrnDb, companyId: string, id: string | null | undefined) {
  if (id === undefined) return undefined;
  if (id === null) return null;
  const [row] = await db
    .select({ id: transporter.id, name: transporter.name, active: transporter.active })
    .from(transporter)
    .where(and(eq(transporter.id, id), eq(transporter.companyId, companyId)))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Transporter not found" });
  if (!row.active) throw new TRPCError({ code: "BAD_REQUEST", message: `Transporter ${row.name} is retired` });
  return row;
}

/** BACKLOG 70: `dispatch.complete` refuses a dispatch with no vehicle number. */
export const NO_VEHICLE = "No vehicle number: add it before this dispatch can complete.";

const HEADER_FIELDS = ["vehicleNo", "driverName", "driverPhone", "transporter"] as const;
const INVOICE_FIELDS = ["invoiceNumber", "invoiceDate"] as const;
type HeaderField = (typeof HEADER_FIELDS)[number] | (typeof INVOICE_FIELDS)[number];

/** The kg tolerance that applies to a dispatch's customer (customer value, else company default, else 5 %). */
async function dispatchTolerance(db: OrrnDb, companyId: string, customerId: string): Promise<number> {
  const [[cust], [co]] = await Promise.all([
    db
      .select({ bp: customer.kgToleranceBp })
      .from(customer)
      .where(and(eq(customer.id, customerId), eq(customer.companyId, companyId)))
      .limit(1),
    db.select({ settings: company.settings }).from(company).where(eq(company.id, companyId)).limit(1),
  ]);
  return effectiveToleranceBp(cust?.bp ?? null, co?.settings ?? null);
}

function overdrawMessage(lines: OverdrawLine[]): string {
  const parts = lines
    .filter((l) => !l.covered)
    .map((l) => `${l.orderNumber} line ${l.lineNo} by ${kgText(l.overG)} kg (limit ${kgText(l.limitG)} kg)`);
  return `Over the order balance: ${parts.join("; ")}. A manager has to approve before this dispatch can complete.`;
}

type OverdrawCtx = {
  db: OrrnDb;
  companyId: string;
  session: NonNullable<Context["session"]>;
  impersonation?: Context["impersonation"];
};

/** The figures an overdraw request asks for, in a fixed key order (to tell "same ask" from "new ask"). */
function overdrawFigures(meta: unknown): string {
  const m = (meta ?? {}) as { toleranceBp?: unknown; lines?: unknown };
  const lines = Array.isArray(m.lines) ? (m.lines as Record<string, unknown>[]) : [];
  return JSON.stringify([
    m.toleranceBp ?? null,
    lines.map((l) => [l.lineId, l.orderedG, l.limitG, l.totalG, l.overG]),
  ]);
}

/**
 * Review Focus 5: make sure a dispatch_overdraw request names exactly the lines that are over now,
 * then refuse with PRECONDITION_FAILED. Nothing else is written: no stock moves and no PL number is
 * taken. The approval's meta carries kg only (no money), so approval.list may show it.
 *
 * A pending request is NEVER rewritten (an approver may be reading it, and approval.decide approves
 * what the row says): when it already names these figures it is left as it is; when the figures
 * changed, it is withdrawn (rejected, "Withdrawn: …", ruling PL8-R6) and a new request is opened in
 * the same batch, requested by whoever pressed Complete this time (so that person cannot approve it).
 */
async function refuseOverdraw(
  ctx: OverdrawCtx,
  d: { id: string; code: string },
  lines: OverdrawLine[],
  toleranceBp: number,
  note: string | undefined,
): Promise<never> {
  await askOverdraw(ctx, d, lines, toleranceBp, note, { repeatAudit: true });
  throw new TRPCError({ code: "PRECONDITION_FAILED", message: overdrawMessage(lines) });
}

/**
 * The request half of `refuseOverdraw`, also run right after an add that takes a line past ordered +
 * tolerance (tolerance at scan, pl-flow 61), so the manager sees it before anyone presses Complete.
 * Same figures leave the pending request as it is; the one change allowed is a note filling an
 * EMPTY request note (the scan asks without one, the Complete sheet sends the reason), never a
 * rewrite of a note or a figure. `repeatAudit: false` (the scan) writes no "asked again" row.
 */
async function askOverdraw(
  ctx: OverdrawCtx,
  d: { id: string; code: string },
  lines: OverdrawLine[],
  toleranceBp: number,
  note: string | undefined,
  opts: { repeatAudit: boolean },
): Promise<void> {
  const over = lines.filter((l) => !l.covered);
  const meta = {
    dispatchId: d.id,
    dispatchCode: d.code,
    toleranceBp,
    lines: over.map((l) => ({
      lineId: l.lineId,
      orderNumber: l.orderNumber,
      orderPeriod: l.orderPeriod,
      lineNo: l.lineNo,
      sectionCode: l.sectionCode,
      orderedG: l.orderedG,
      limitG: l.limitG,
      totalG: l.totalG,
      overG: l.overG,
    })),
  };
  const [pending] = await ctx.db
    .select({ id: approval.id, meta: approval.meta, requestNote: approval.requestNote })
    .from(approval)
    .where(
      and(
        eq(approval.companyId, ctx.companyId),
        eq(approval.kind, "dispatch_overdraw"),
        eq(approval.subjectId, d.id),
        eq(approval.status, "pending"),
      ),
    )
    .limit(1);
  if (!pending || overdrawFigures(pending.meta) !== overdrawFigures(meta)) {
    const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
    const statements: SqliteBatchItem[] = [];
    if (pending) {
      // Withdraw exactly the request we read, and only while it is still undecided. If it was
      // decided meanwhile this lands nothing and the new request below still opens.
      statements.push(
        ctx.db
          .update(approval)
          .set({ status: "rejected", decidedAt: clockNow(), note: "Withdrawn: asked again with new figures.", serverSeq: seq })
          .where(and(eq(approval.id, pending.id), eq(approval.companyId, ctx.companyId), eq(approval.status, "pending"))),
      );
    }
    const { statement } = requestApprovalInsert(ctx, {
      kind: "dispatch_overdraw",
      subjectId: d.id,
      serverSeq: seq,
      requestNote: note ?? null,
      // Review finding 3: who wrote the note travels with it (here the requester).
      meta: note ? { ...meta, noteById: ctx.session.user.id } : meta,
    });
    statements.push(
      statement,
      auditInsert(ctx, {
        action: "dispatch.overdraw.request",
        subjectType: "dispatch",
        subjectId: d.id,
        meta: { ...meta, note: note ?? null, ...(pending ? { replaces: pending.id } : {}) },
      }),
    );
    try {
      await atomicBatch(ctx.db, statements);
    } catch (e) {
      // A concurrent refusal opened its request first (one pending request per subject): that one
      // stands, and the next Complete compares against it.
      if (!/UNIQUE constraint failed: approval\./.test(errorChain(e))) throw e;
    }
  } else {
    // Same figures: the pending request's figures stay exactly as the approver sees them, but the
    // history still shows who asked again and why (correctness m-2). A note fills the request's note
    // only while it has none (asked at the scan without one); a note already there is never replaced.
    const statements: SqliteBatchItem[] = [];
    if (note && !pending.requestNote) {
      statements.push(
        ctx.db
          .update(approval)
          // Review finding 3: the note from the Complete sheet is the completer's, not the scanner's who
          // asked; its author is kept with it so the approvals sheet names the right person.
          .set({ requestNote: note, meta: sql`json_set(${approval.meta}, '$.noteById', ${ctx.session.user.id})` })
          .where(and(eq(approval.id, pending.id), eq(approval.companyId, ctx.companyId), eq(approval.status, "pending"), isNull(approval.requestNote))),
      );
    }
    if (opts.repeatAudit) {
      statements.push(
        auditInsert(ctx, {
          action: "dispatch.overdraw.request",
          subjectType: "dispatch",
          subjectId: d.id,
          meta: { repeat: true, requestId: pending.id, note: note ?? null },
        }),
      );
    }
    if (statements.length > 0) await atomicBatch(ctx.db, statements);
  }
}

/** A line an add took past ordered + tolerance (pl-flow 61): the scan says "Over +5% on line n". */
export type OverToleranceLine = {
  lineId: string;
  orderNumber: string;
  lineNo: number;
  toleranceBp: number;
  limitG: number;
  totalG: number;
  overG: number;
};

/**
 * Tolerance at scan (pl-flow 61): after an add, the lines it linked to that are now past ordered +
 * tolerance without an approval. With `ask` (a fresh add, not a replay) the dispatch_overdraw request
 * is opened now, naming every line over (the same figures Complete would ask for).
 */
async function overToleranceAfterAdd(
  ctx: OverdrawCtx,
  d: { id: string; code: string; customerId: string },
  touched: ReadonlySet<string>,
  opts: { ask: boolean },
): Promise<OverToleranceLine[]> {
  if (touched.size === 0) return [];
  const toleranceBp = await dispatchTolerance(ctx.db, ctx.companyId, d.customerId);
  const lines = await dispatchOverdraw(ctx.db, ctx.companyId, d.id, toleranceBp);
  const over = lines.filter((l) => !l.covered && touched.has(l.lineId));
  if (over.length === 0) return [];
  if (opts.ask) await askOverdraw(ctx, d, lines, toleranceBp, undefined, { repeatAudit: false });
  return over.map((l) => ({ lineId: l.lineId, orderNumber: l.orderNumber, lineNo: l.lineNo, toleranceBp, limitG: l.limitG, totalG: l.totalG, overG: l.overG }));
}

/**
 * Close the dispatch's open dispatch_overdraw request once it is moot (the dispatch completed within
 * what was allowed, was cancelled or deleted). Approval statuses have no "withdrawn", so it becomes
 * `rejected` with no decider and a note saying why (ruling PL8-R6). Lands only if `guard` holds.
 * The dispatch's open `dispatch_off_band` requests (Q36, subject = an item) close the same way.
 */
function withdrawOverdrawRequests(db: OrrnDb, companyId: string, dispatchId: string, seq: number, at: Date, why: string, guard: SQL) {
  return db
    .update(approval)
    .set({ status: "rejected", decidedAt: at, note: `Withdrawn: ${why}`, serverSeq: seq })
    .where(
      and(
        eq(approval.companyId, companyId),
        or(
          and(eq(approval.kind, "dispatch_overdraw"), eq(approval.subjectId, dispatchId)),
          and(eq(approval.kind, "dispatch_off_band"), sql`json_extract(${approval.meta}, '$.dispatchId') = ${dispatchId}`),
          and(eq(approval.kind, "dispatch_late_entry"), eq(approval.subjectId, dispatchId)),
        ),
        eq(approval.status, "pending"),
        guard,
      ),
    );
}

/** EXISTS: this request's write left the dispatch in `status` (it carries this request's seq). */
function dispatchLandedAs(db: OrrnDb, companyId: string, id: string, seq: number, status: DispatchStatus) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(dispatch)
      .where(and(eq(dispatch.companyId, companyId), eq(dispatch.id, id), eq(dispatch.status, status), eq(dispatch.serverSeq, seq))),
  );
}

function errorChain(e: unknown): string {
  let text = "";
  for (let cur: unknown = e, depth = 0; cur && depth < 6; depth += 1) {
    text += ` ${cur instanceof Error ? cur.message : String(cur)}`;
    cur = (cur as { cause?: unknown }).cause;
  }
  return text;
}

function linkedReport(serialOf: Map<string, string>, picks: Map<string, LineBalance>): LinkedBundle[] {
  return [...picks.entries()].map(([bundleId, l]) => ({
    serial: serialOf.get(bundleId) ?? "",
    salesOrderLineId: l.lineId,
    orderNumber: l.orderNumber,
    lineNo: l.lineNo,
  }));
}

/**
 * Write-time half of the scan suggestion: right after the just-added items are inserted, drop a
 * suggested link whose line stopped being an open line of this dispatch's customer and the bundle's
 * section after `suggestLines` read it (order closed or cancelled, line removed, customer changed).
 * The item stays on the dispatch, unlinked; the scan never fails over a suggestion.
 */
function dropStaleSuggestions(db: OrrnDb, companyId: string, dispatchId: string, bundleIds: readonly string[]) {
  return chunk([...bundleIds], GUARDED_IN_CHUNK).map((ids) =>
    db
      .update(dispatchItem)
      .set({ salesOrderLineId: null })
      .where(
        and(
          eq(dispatchItem.companyId, companyId),
          eq(dispatchItem.dispatchId, dispatchId),
          inArray(dispatchItem.bundleId, ids),
          sql`${dispatchItem.salesOrderLineId} is not null`,
          sql`not exists (select 1 from sales_order_line l join sales_order o on o.id = l.sales_order_id and o.company_id = ${companyId} join dispatch dd on dd.id = ${dispatchId} and dd.company_id = ${companyId} join bundle bb on bb.id = ${dispatchItem.bundleId} and bb.company_id = ${companyId} where l.id = ${dispatchItem.salesOrderLineId} and l.company_id = ${companyId} and l.die_id = bb.die_id and o.customer_id = dd.customer_id and o.status in ('booking', 'confirmed', 'dispatching'))`,
        ),
      ),
  );
}

/** The links that actually landed for just-added bundles (a stale suggestion was dropped at write time). */
async function landedLinks(
  db: OrrnDb,
  companyId: string,
  dispatchId: string,
  serialOf: Map<string, string>,
  picks: Map<string, LineBalance>,
): Promise<LinkedBundle[]> {
  if (picks.size === 0) return [];
  const rows = await mapInChunks([...picks.keys()], (ids) =>
    db
      .select({ bundleId: dispatchItem.bundleId, lineId: dispatchItem.salesOrderLineId })
      .from(dispatchItem)
      .where(and(eq(dispatchItem.companyId, companyId), eq(dispatchItem.dispatchId, dispatchId), inArray(dispatchItem.bundleId, ids))),
  );
  const landed = new Map(rows.map((r) => [r.bundleId, r.lineId]));
  const kept = new Map([...picks].filter(([bundleId, l]) => landed.get(bundleId) === l.lineId));
  return linkedReport(serialOf, kept);
}

/**
 * EXISTS-free guard for the completing UPDATE (spec S-2): no item on the dispatch is unlinked by
 * nobody while the dispatch's customer (as it is now) has an open order line for that bundle's
 * section. `relinkOpen` links those items right before completion; this keeps an order created (or
 * reopened) after that read from letting kg leave past the order unseen.
 */
function noUnlinkedWithOpenLine(companyId: string, dispatchId: string): SQL {
  return sql`not exists (select 1 from dispatch_item y join bundle bb on bb.id = y.bundle_id and bb.company_id = ${companyId} join dispatch dd on dd.id = y.dispatch_id and dd.company_id = ${companyId} where y.company_id = ${companyId} and y.dispatch_id = ${dispatchId} and y.sales_order_line_id is null and y.unlinked_by is null and exists (select 1 from sales_order_line l join sales_order o on o.id = l.sales_order_id and o.company_id = ${companyId} where l.company_id = ${companyId} and l.die_id = bb.die_id and o.customer_id = dd.customer_id and o.status in ('booking', 'confirmed', 'dispatching')))`;
}

/**
 * m-2: write-time capacity guard on the completing UPDATE. Without a stored override reason the
 * dispatch completes only while Σ bundle kg is within the vehicle (a capacity lowered between the
 * read and the batch is caught here, not let through with no reason).
 */
function withinCapacityOrReason(companyId: string, dispatchId: string, reason: string | null): SQL {
  if (reason) return sql`1 = 1`;
  return sql`((select dc.vehicle_capacity_g from dispatch dc where dc.id = ${dispatchId} and dc.company_id = ${companyId}) is null
    or (select coalesce(sum(bc.weight_g), 0) from dispatch_item ic join bundle bc on bc.id = ic.bundle_id and bc.company_id = ${companyId}
        where ic.company_id = ${companyId} and ic.dispatch_id in ${truckDispatchIds(companyId, dispatchId)})
      <= (select dc.vehicle_capacity_g from dispatch dc where dc.id = ${dispatchId} and dc.company_id = ${companyId}))`;
}

type RelinkPlan = {
  statements: SqliteBatchItem[];
  /** The read-time picks (bundle id → line) and serials, for `relinkLanded` after the batch. */
  picks: Map<string, LineBalance>;
  serialOf: Map<string, string>;
};

/**
 * The relink links that actually landed, read after the batch (review round 3 m-3): a pick dropped
 * by `dropStaleSuggestions`, or a relink UPDATE that lost to a completion or cancel, is not listed.
 */
async function relinkLanded(db: OrrnDb, companyId: string, dispatchId: string, plan: RelinkPlan) {
  const landed = await landedLinks(db, companyId, dispatchId, plan.serialOf, plan.picks);
  return landed.map((l) => ({ serial: l.serial, salesOrderLineId: l.salesOrderLineId }));
}

/**
 * Decide the order link again where its premise can change after the scan (spec S-2, correctness
 * I-1): the dispatch's customer was corrected, or an order was entered or reopened while the truck
 * was loading. Every item that is unlinked, and was not unlinked on purpose (`unlinked_by`), gets the
 * scan's suggestion (`suggestLines`, ruling PL8-R10) for `customerId`. The statements only link items
 * still unlinked by nobody, only while the dispatch is draft or reserved, and the write-time half of
 * the suggestion (`dropStaleSuggestions`) drops a link whose line stopped being open meanwhile.
 * `ignoreMarkers` (customer change): an unlink was a decision about the old customer's orders.
 */
async function relinkOpen(
  db: OrrnDb,
  companyId: string,
  d: { id: string; customerId: string; salesOrderId?: string | null },
  /** `keepNoOrder` ("Setting up"): the marks of bundles on no order line stay, so no order takes them by itself. */
  opts: { ignoreMarkers?: boolean; keepNoOrder?: boolean } = {},
): Promise<RelinkPlan> {
  const rows = await db
    .select({
      bundleId: dispatchItem.bundleId,
      serial: bundle.serial,
      dieId: bundle.dieId,
      lengthMm: bundle.lengthMm,
      weightG: bundle.weightG,
      packedFor: bundle.salesOrderLineId,
    })
    .from(dispatchItem)
    .innerJoin(bundle, and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, companyId)))
    .where(
      and(
        eq(dispatchItem.companyId, companyId),
        eq(dispatchItem.dispatchId, d.id),
        isNull(dispatchItem.salesOrderLineId),
        opts.ignoreMarkers ? (opts.keepNoOrder ? or(isNull(dispatchItem.unlinkedBy), isNotNull(bundle.salesOrderLineId)) : undefined) : isNull(dispatchItem.unlinkedBy),
      ),
    )
    .orderBy(bundle.serial);
  if (rows.length === 0) return { statements: [], picks: new Map(), serialOf: new Map() };
  // Q37 one_so: never another order of the party (review r1 I-3); the overdraw rule sees the rest.
  const oneSo = d.salesOrderId ? (await companyFloor(db, companyId)).floor.packingList.scope === "one_so" : false;
  const picks = await suggestLines(db, companyId, {
    customerId: d.customerId,
    dispatchId: d.id,
    preferOrderId: d.salesOrderId ?? null,
    onlyOrderId: oneSo ? d.salesOrderId : null,
    bundles: rows.map((r) => ({ id: r.bundleId, dieId: r.dieId, lengthMm: r.lengthMm, weightG: r.weightG, salesOrderLineId: r.packedFor })),
  });
  const serialOf = new Map(rows.map((r) => [r.bundleId, r.serial]));
  if (picks.size === 0) return { statements: [], picks, serialOf };
  const byLine = new Map<string, string[]>();
  for (const [bundleId, l] of picks) byLine.set(l.lineId, [...(byLine.get(l.lineId) ?? []), bundleId]);
  const statements: SqliteBatchItem[] = [];
  for (const [lineId, ids] of byLine) {
    for (const part of chunk(ids, GUARDED_IN_CHUNK)) {
      statements.push(
        db
          .update(dispatchItem)
          .set({ salesOrderLineId: lineId, unlinkedBy: null })
          .where(
            and(
              eq(dispatchItem.companyId, companyId),
              eq(dispatchItem.dispatchId, d.id),
              inArray(dispatchItem.bundleId, part),
              isNull(dispatchItem.salesOrderLineId),
              opts.ignoreMarkers ? undefined : isNull(dispatchItem.unlinkedBy),
              exists(db.select({ one: sql`1` }).from(dispatch).where(dispatchInStatus(companyId, d.id, EDITABLE_DISPATCH))),
            ),
          ),
      );
    }
  }
  statements.push(...dropStaleSuggestions(db, companyId, d.id, [...picks.keys()]));
  return { statements, picks, serialOf };
}

/** One `dispatch.relink` audit row for the links that landed (none landed: no row). */
async function auditRelink(
  ctx: Pick<Context, "db" | "companyId" | "session" | "impersonation"> & { companyId: string },
  dispatchId: string,
  reason: "complete" | "customer",
  links: { serial: string; salesOrderLineId: string }[],
) {
  if (links.length === 0) return;
  await atomicBatch(ctx.db, [
    auditInsert(
      { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
      { action: "dispatch.relink", subjectType: "dispatch", subjectId: dispatchId, meta: { reason, links } },
    ),
  ]);
}

const scanInput = z.object({
  id: z.string(),
  serials: z.array(z.string().min(1)).min(1).max(100),
  /** An approved `die_owner_override` the screen just got (purpose dispatch). */
  approvalId: z.string().min(1).max(64).optional(),
  /** "Setting up": the person was asked about a die whose owner is not named yet (`confirmFor`) and said yes. */
  confirmUnknownOwner: z.boolean().optional(),
  /**
   * BACKLOG 50: one key per call. Sent again after a lost reply, the add answers its first report with
   * `replayed: true`; the same key with other serials or another dispatch is a CONFLICT.
   */
  clientRequestId: clientRequestIdSchema.optional(),
});

/**
 * The office add paths (D12): `allowUnassigned` lifts only the unassigned block, for `order.manage`.
 * `preferLineIds` (review r1 I-2): the lines the suggest sheet showed; a bundle goes to one of them
 * only when its die AND cut length match and the line has baki left.
 */
const addInput = scanInput.extend({
  allowUnassigned: z.boolean().optional(),
  preferLineIds: z.array(z.string().min(1).max(64)).max(100).optional(),
});

type ScanCtx = Pick<Context, "db" | "session" | "impersonation"> & {
  companyId: string;
  role: NonNullable<Context["role"]>;
  session: NonNullable<Context["session"]>;
};

/** D12: only `order.manage` holders (the office) may add bundles with no sales order line. */
function assertMayAddUnassigned(ctx: Pick<ScanCtx, "role">, allowUnassigned: boolean | undefined) {
  if (!allowUnassigned) return;
  if (!can({ company: { role: ctx.role }, isPlatformAdmin: false, platformRole: null }, "order.manage")) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Only the office can add bundles that are not on a sales order" });
  }
}

/** One `dispatch.add_unassigned` audit row per bundle the office let on without an order line. */
function addUnassignedAudits(ctx: ScanCtx, dispatchId: string, bundles: readonly { id: string; serial: string }[]) {
  return bundles.map((b) =>
    auditInsert(
      { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
      { action: "dispatch.add_unassigned", subjectType: "dispatch", subjectId: dispatchId, meta: { bundleId: b.id, serial: b.serial } },
    ),
  );
}

/** The scanned bundles a person said yes to although the die's owner has no name yet. */
const ownerUnknownAdds = (results: readonly ScanResult[]): OwnerUnknownSend[] =>
  results.flatMap((r) => (r.outcome === "added" && r.ownerUnknown ? [{ bundleId: r.bundleId!, serial: r.serial!, setupSkipped: r.ownerUnknown }] : []));

/** One audit row per bundle whose die's owner is not named yet: who sent it, to whom, what was missing and where it was asked. */
function ownerUnknownAudits(ctx: ScanCtx, d: { id: string; customerId: string }, sends: readonly OwnerUnknownSend[], askedAt: "add" | "customer" | "complete") {
  return sends.map((s) =>
    auditInsert(
      { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
      { action: OWNER_UNKNOWN_ACTION, subjectType: "dispatch", subjectId: d.id, meta: { ...s, customerId: d.customerId, askedAt } },
    ),
  );
}

/** Fill the PL-8 lists of a report from the per-code results. */
function reportLists(results: readonly ScanResult[]) {
  const out = { notFound: [] as string[], alreadyInDispatch: [] as string[], unavailable: [] as AddBundlesReport["unavailable"], refused: [] as ScanRefusal[] };
  for (const r of results) {
    if (r.outcome === "not_found") out.notFound.push(r.code);
    else if (r.outcome === "already_on_dispatch") out.alreadyInDispatch.push(r.serial ?? r.code);
    const refusal = refusalOf(r);
    if (!refusal) continue;
    out.refused.push(refusal);
    if (refusal.code === "ambiguous") {
      out.notFound.push(r.code);
      continue;
    }
    out.unavailable.push({
      serial: refusal.serial,
      reason: refusal.reason,
      code: refusal.code,
      status: refusal.code === "held" ? "reserved" : refusal.code === "void" || refusal.code === "dispatched" ? refusal.code : "available",
      heldBy: refusal.heldBy,
      // FP-OP-17: the order a `held_for_order` bundle is held for, and that order's customer.
      ...(refusal.code === "held_for_order" || refusal.code === "outside_order" ? { orderNumber: refusal.orderNumber ?? undefined, customerName: refusal.customerName ?? undefined } : {}),
    });
  }
  return out;
}

/** Capacity state of a dispatch (FP-PK-12): loaded kg against the vehicle, warn only. */
export function dispatchCapacity(loadedG: number, capacityG: number | null) {
  return { loadedG, capacityG, ...capacityCheck({ loadedG, capacityG }) };
}

/**
 * BACKLOG 50: the first report of an add sent again, from its record. Nothing is written; the vehicle
 * capacity is read now (the load may have changed since).
 */
async function addReplay(ctx: ScanCtx, dispatchId: string, prior: Record<string, unknown>): Promise<ScanReport> {
  const first = prior.replay as { results: ScanResult[]; added: string[]; linked: LinkedBundle[]; warnings?: OffBandWarning[] };
  const [d] = await ctx.db
    .select({ capacityG: dispatch.vehicleCapacityG, code: dispatch.code, customerId: dispatch.customerId })
    .from(dispatch)
    .where(and(eq(dispatch.id, dispatchId), eq(dispatch.companyId, ctx.companyId)))
    .limit(1);
  return {
    ...reportLists(first.results),
    results: first.results,
    added: first.added,
    linked: first.linked,
    warnings: first.warnings ?? [],
    // Read again, never asked again: a repeat writes nothing.
    overTolerance: d
      ? await overToleranceAfterAdd(ctx, { id: dispatchId, code: d.code, customerId: d.customerId }, new Set(first.linked.map((l) => l.salesOrderLineId)), { ask: false })
      : [],
    capacity: dispatchCapacity(await dispatchLoadG(ctx.db, ctx.companyId, dispatchId), d?.capacityG ?? null),
    replayed: true,
  };
}

/**
 * Shared by `addBundlesBySerial` (office build) and `dispatch.scan` (floor): one outcome per code in
 * the §E6 order with every block on (D12); the office alone may lift `unassigned` with
 * `allowUnassigned` (`order.manage`, audited `dispatch.add_unassigned`). The `added` ones go on in
 * one batch (reserved at once when the dispatch is held), each linked to its suggested order line.
 * Reports capacity after the add.
 */
async function addByCodes(
  ctx: ScanCtx,
  input: z.infer<typeof addInput>,
  opts: { path: "scan" | "office" },
): Promise<ScanReport> {
  const allowUnassigned = opts.path === "office" && input.allowUnassigned === true;
  assertMayAddUnassigned(ctx, allowUnassigned);
  assertOwnerAnswerByPerson(ctx, input.confirmUnknownOwner);
  const serials = Array.from(new Set(input.serials.map(normalizeSerial).filter(Boolean)));
  if (serials.length === 0) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "No serials provided" });
  }

  // BACKLOG 50: the record of this call (the add's audit row, keyed by the request id).
  const replayContent = { path: opts.path, id: input.id, serials, approvalId: input.approvalId ?? null, allowUnassigned, ...(input.confirmUnknownOwner ? { confirmUnknownOwner: true } : {}) };
  let replay: Replay | null = input.clientRequestId
    ? await openReplay(ctx.db, ctx.companyId, "dispatch.add", input.clientRequestId, replayContent)
    : null;

  const run = async (): Promise<ScanReport> => {
    if (replay?.prior) return addReplay(ctx, input.id, replay.prior);
    const d = await ctx.db.query.dispatch.findFirst({
      where: and(eq(dispatch.id, input.id), eq(dispatch.companyId, ctx.companyId), isNull(dispatch.deletedAt)),
    });
    if (!d) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Dispatch not found" });
    }
    if (d.status !== "draft" && d.status !== "reserved") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Bundles can only be added in draft or reserved status",
      });
    }

    const classified = await classifyScan({ db: ctx.db, companyId: ctx.companyId }, d, serials, {
      approvalId: input.approvalId ?? null,
      allowUnassigned,
      adding: true,
      confirmUnknownOwner: input.confirmUnknownOwner,
    });
    const { results, holds } = classified;
    // Order line suggested per bundle (spec P13): packed-for line, else a line of the same die AND
    // cut length with baki (the suggest sheet's named lines, then the dispatch's own order, then the
    // oldest). FP-OP-17: a bundle held for this customer's open line counts as packed for that line.
    // Q37 one_so: the order's lines only; a bundle with no room left there is refused (review r1 I-3).
    const picks =
      classified.toAdd.length === 0
        ? new Map<string, LineBalance>()
        : await suggestLines(ctx.db, ctx.companyId, {
            customerId: d.customerId,
            dispatchId: d.id,
            preferOrderId: d.salesOrderId,
            preferLineIds: input.preferLineIds,
            onlyOrderId: classified.oneSo?.orderId ?? null,
            strict: true,
            bundles: classified.toAdd.filter((b) => !classified.noOrder.has(b.id)).map((b) => ({ id: b.id, dieId: b.dieId, lengthMm: b.lengthMm, weightG: b.weightG, salesOrderLineId: linkLineFor(b, holds, d.customerId) })),
          });
    const toAdd = refuseOutsideOrder(classified, new Set(picks.keys()));
    // W3-AG-S: a bundle in the oven or held in ageing (or never aged, under requireAgeing) does not load.
    await assertDispatchAgeing(ctx.db, ctx.companyId, toAdd.map((b) => b.id));
    // XE QA (row 29): a bundle on quality hold does not load (scan and the office's add by serial).
    await assertNoQaHold(ctx.db, ctx.companyId, toAdd.map((b) => b.id));
    const report: ScanReport = {
      added: [],
      linked: [],
      warnings: [],
      ...reportLists(results),
      results,
      capacity: dispatchCapacity(0, d.vehicleCapacityG),
    };
    if (toAdd.length === 0) {
      report.capacity = dispatchCapacity(await dispatchLoadG(ctx.db, ctx.companyId, d.id), d.vehicleCapacityG);
      return report;
    }
    const weighed = await measuredPicks(ctx.db, ctx.companyId, picks);
    const unassignedIds = new Set(results.filter((r) => r.outcome === "added" && r.note === "unassigned").map((r) => r.bundleId));
    const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
    // Write time (FP-OP-17): a hold for another customer landing after the read fails the add whole.
    const statements: SqliteBatchItem[] = chunk(
      toAdd.map((b) => b.id),
      GUARDED_IN_CHUNK,
    ).map((ids) => batchAbortUnless(ctx.db, "sales_order_line", sql`not ${heldForOtherCustomerSql(ctx.companyId, d.customerId, ids)}`));
    const itemIdOf = new Map(toAdd.map((b) => [b.id, crypto.randomUUID()]));
    pushChunkedInserts(
      statements,
      (rows) => ctx.db.insert(dispatchItem).values(rows),
      toAdd.map((b) => ({
        id: itemIdOf.get(b.id)!,
        companyId: ctx.companyId,
        dispatchId: d.id,
        bundleId: b.id,
        salesOrderLineId: picks.get(b.id)?.lineId ?? null,
        // Let on with no order ("Setting up"): marked, so no order is linked to it later by itself.
        unlinkedBy: classified.noOrder.has(b.id) ? ctx.session.user.id : null,
      })),
    );
    if (picks.size > 0) statements.push(...dropStaleSuggestions(ctx.db, ctx.companyId, d.id, [...picks.keys()]));
    // Q36 decided: an off-band row goes on in a needs-approval state (one dispatch_off_band request each).
    statements.push(...offBandRequestStatements(ctx, d, offBandRowsOf(toAdd, weighed, itemIdOf), seq));

    if (d.status === "reserved") {
      const addIds = toAdd.map((b) => b.id);
      for (const ids of chunk(addIds, GUARDED_IN_CHUNK)) {
        statements.push(
          ctx.db
            .update(bundle)
            .set({ status: "reserved", currentDispatchId: d.id, serverSeq: seq })
            .where(
              and(
                eq(bundle.companyId, ctx.companyId),
                inArray(bundle.id, ids),
                eq(bundle.status, "available"),
                dispatchIsHeld(ctx.db, ctx.companyId, d.id),
              ),
            ),
        );
      }
      pushChunkedInserts(
        statements,
        (rows) => ctx.db.insert(bundleStatusEvent).values(rows),
        addIds.map((bundleId) => ({
          id: crypto.randomUUID(),
          companyId: ctx.companyId,
          bundleId,
          fromStatus: "available" as const,
          toStatus: "reserved" as const,
          reason: "dispatch.addBundle",
          actorId: ctx.session.user.id,
          dispatchId: d.id,
        })),
      );
    }

    statements.push(
      auditInsert(
        { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
        {
          ...(replay ? { id: replay.id } : {}),
          action: "dispatch.addBundle",
          subjectType: "dispatch",
          subjectId: d.id,
          meta: {
            count: toAdd.length,
            serials: toAdd.map((b) => b.serial),
            dispatchStatus: d.status,
            ...(opts.path === "scan" ? { scan: true } : {}),
            // The first answer, for a repeat (links as suggested; capacity is read again then).
            ...replayMeta(replay, input.clientRequestId, {
              results,
              added: toAdd.map((b) => b.serial),
              linked: linkedReport(new Map(toAdd.map((b) => [b.id, b.serial])), picks),
              warnings: offBandWarnings(toAdd, weighed),
            }),
          },
        },
      ),
      ...addUnassignedAudits(ctx, d.id, toAdd.filter((b) => unassignedIds.has(b.id))),
      ...ownerUnknownAudits(ctx, d, ownerUnknownAdds(results), "add"),
      // Review m6: none went onto a trolley since the read (else re-read: refused by name).
      ...dispatchAgeingGuardStatements(ctx.db, ctx.companyId, toAdd.map((b) => b.id)),
      // XE QA (review B1): no quality hold landed since the read (else re-read: refused by name).
      ...(await qaHoldGuardStatements(ctx.db, ctx.companyId, toAdd.map((b) => b.id))),
    );

    await atomicBatch(ctx.db, statements);
    report.added = toAdd.map((b) => b.serial);
    report.linked = await landedLinks(ctx.db, ctx.companyId, d.id, new Map(toAdd.map((b) => [b.id, b.serial])), picks);
    report.warnings = offBandWarnings(toAdd, weighed);
    report.overTolerance = await overToleranceAfterAdd(ctx, d, new Set(report.linked.map((l) => l.salesOrderLineId)), { ask: true });
    report.capacity = dispatchCapacity(await dispatchLoadG(ctx.db, ctx.companyId, d.id), d.vehicleCapacityG);
    return report;
  };

  try {
    return await run();
  } catch (e) {
    // An identical call landed first (on the record's primary key, or on an item it inserted first):
    // answer its report.
    if (replay && (lostReplayRace(e, replay) || isDuplicateItemError(e))) {
      replay = await readReplay(ctx.db, ctx.companyId, replay!);
      if (replay.prior) return run();
    }
    // A concurrent scan inserted one of these first and the whole batch
    // rolled back; re-read once so it lands in alreadyInDispatch.
    // A hold that landed meanwhile (FP-OP-17): re-read once, it is refused by name.
    if (isDuplicateItemError(e) || isBatchAbort(e, "sales_order_line") || isAgeingAbort(e) || isQaAbort(e)) return run();
    throw e;
  }
}

export const dispatchRouter = router({
  /** Bundles that came back after the dispatch completed, and undoing a wrong return (`routers/dispatchReturn.ts`). */
  returns: dispatchReturnRouter,

  create: actionProcedure("dispatch.create")
    .input(createInput)
    .mutation(async ({ ctx, input: raw }) => {
      const { clientRequestId, ...input } = raw;
      // BACKLOG 47: a create that landed before answers its first dispatch, ahead of every check
      // (the order may have closed or the truck left since).
      let replay: Replay | null = clientRequestId ? await openReplay(ctx.db, ctx.companyId, "dispatch.create", clientRequestId, input) : null;
      const replayed = (r: Replay) => ({ success: true as const, id: r.priorSubjectId!, code: String(r.prior?.code ?? ""), replayed: true as const });
      if (replay?.prior) return replayed(replay);
      // FP-PK-17: from a sales order the party is the order's; a different customerId is refused.
      let order: { id: string; number: string; customerId: string } | null = null;
      if (input.salesOrderId) {
        const [row] = await ctx.db
          .select({ id: salesOrder.id, number: salesOrder.number, customerId: salesOrder.customerId, status: salesOrder.status })
          .from(salesOrder)
          .where(and(eq(salesOrder.id, input.salesOrderId), eq(salesOrder.companyId, ctx.companyId)))
          .limit(1);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Order not found" });
        if (!(openSalesOrderStatuses as readonly string[]).includes(row.status)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `${row.number} is ${row.status}; open orders only` });
        }
        if (input.customerId && input.customerId !== row.customerId) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `${row.number} belongs to another customer` });
        }
        order = row;
      }
      const customerId = order?.customerId ?? input.customerId;
      if (!customerId) throw new TRPCError({ code: "BAD_REQUEST", message: "Customer is required" });
      // Q37: what one packing list may carry is the plant's setting.
      const scope = (await companyFloor(ctx.db, ctx.companyId)).floor.packingList.scope;
      if (scope === "one_so" && !order) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This plant sends one sales order per packing list. Start the dispatch from the sales order.",
        });
      }
      let truck: typeof dispatch.$inferSelect | null = null;
      if (input.truckOf) {
        if (scope !== "per_truck") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This plant does not send several customers on one truck. Start a dispatch of its own.",
          });
        }
        truck =
          (await ctx.db.query.dispatch.findFirst({
            where: and(eq(dispatch.id, input.truckOf), eq(dispatch.companyId, ctx.companyId), isNull(dispatch.deletedAt)),
          })) ?? null;
        if (!truck) throw new TRPCError({ code: "NOT_FOUND", message: "Dispatch not found" });
        if (truck.status === "cancelled" || truck.status === "completed") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "That truck has already left or was cancelled" });
        }
        const onTruck = await ctx.db
          .select({ customerId: dispatch.customerId })
          .from(dispatch)
          .where(
            and(
              eq(dispatch.companyId, ctx.companyId),
              isNull(dispatch.deletedAt),
              sql`${dispatch.status} <> 'cancelled'`,
              or(eq(dispatch.id, truck.id), truck.truckId ? eq(dispatch.truckId, truck.truckId) : undefined),
            ),
          );
        if (onTruck.some((r) => r.customerId === customerId)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "This customer already has a packing list on that truck" });
        }
      }
      const customerRow = await ctx.db.query.customer.findFirst({
        where: and(
          eq(customer.id, customerId),
          eq(customer.companyId, ctx.companyId),
          isNull(customer.deletedAt),
        ),
      });
      if (!customerRow) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Customer not found" });
      }

      const transporterRow = await transporterFor(ctx.db, ctx.companyId, input.transporterId);
      const id = crypto.randomUUID();
      const userId = ctx.session.user.id;

      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      const code = formatDispatchCode(seq);

      const truckRoot = truck ? (truck.truckId ?? truck.id) : null;
      const statements: SqliteBatchItem[] = [];
      if (truckRoot) {
        // Write time (review m-4): the truck has not left, and this customer is not on it yet.
        statements.push(
          batchAbortUnless(
            ctx.db,
            "sales_order_line",
            sql`exists (select 1 from dispatch t where t.company_id = ${ctx.companyId} and t.id = ${truck!.id} and t.deleted_at is null and t.status in ('draft', 'reserved')) and not exists (select 1 from dispatch t where t.company_id = ${ctx.companyId} and t.deleted_at is null and t.status <> 'cancelled' and t.customer_id = ${customerId} and (t.id = ${truckRoot} or t.truck_id = ${truckRoot}))`,
          ),
        );
      }
      statements.push(
        ctx.db.insert(dispatch).values({
          id,
          companyId: ctx.companyId,
          serverSeq: seq,
          code,
          customerId,
          salesOrderId: order?.id ?? null,
          status: "draft",
          shipDate: input.shipDate ? new Date(input.shipDate) : null,
          notes: input.notes ?? null,
          // A truck's other customers share its vehicle, driver, transporter and capacity.
          ...(truck
            ? {
                truckId: truck.truckId ?? truck.id,
                vehicleNo: truck.vehicleNo,
                driverName: truck.driverName,
                driverPhone: truck.driverPhone,
                transporter: truck.transporter,
                transporterId: truck.transporterId,
                transporterName: truck.transporterName,
                vehicleCapacityG: truck.vehicleCapacityG,
              }
            : {
                transporterId: transporterRow?.id ?? null,
                transporterName: transporterRow?.name ?? null,
                vehicleCapacityG: input.vehicleCapacityG ?? null,
                vehicleNo: input.vehicleNo ?? null,
              }),
          createdBy: userId,
        }),
        // The first dispatch of a truck names it (its own id) the moment a second one joins.
        ...(truck && !truck.truckId
          ? [ctx.db.update(dispatch).set({ truckId: truck.id }).where(and(eq(dispatch.id, truck.id), eq(dispatch.companyId, ctx.companyId), isNull(dispatch.truckId)))]
          : []),
        auditInsert(
          { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
          {
            ...(replay ? { id: replay.id } : {}),
            action: "dispatch.create",
            subjectType: "dispatch",
            subjectId: id,
            meta: {
              code,
              customerId,
              ...(order ? { salesOrderId: order.id, orderNumber: order.number } : {}),
              ...(truck ? { truckId: truck.truckId ?? truck.id, truckOf: truck.code } : {}),
              ...replayMeta(replay, clientRequestId),
            },
          },
        ),
      );
      try {
        await atomicBatch(ctx.db, statements);
      } catch (e) {
        // An identical call landed first (on the record's primary key): answer its dispatch.
        if (replay && lostReplayRace(e, replay)) {
          replay = await readReplay(ctx.db, ctx.companyId, replay);
          if (replay.prior) return replayed(replay);
        }
        if (truckRoot && isBatchAbort(e, "sales_order_line")) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "This customer already has a packing list on that truck, or the truck has left" });
        }
        throw e;
      }

      return { success: true as const, id, code, replayed: false as const };
    }),

  listDispatches: companyProcedure
    .input(
      z.object({
        search: z.string().optional(),
        status: z.enum(dispatchStatuses).optional(),
        /** Several statuses at once (BACKLOG 16: the list opens on Building + Held, Building first). */
        statuses: z.array(z.enum(dispatchStatuses)).min(1).max(dispatchStatuses.length).optional(),
        customerId: z.string().optional(),
        limit: z.number().min(1).max(100).default(50),
        offset: z.number().default(0),
      }),
    )
    .query(async ({ ctx, input }) => {
      const conditions = [eq(dispatch.companyId, ctx.companyId), isNull(dispatch.deletedAt)];
      if (input.status) conditions.push(eq(dispatch.status, input.status));
      if (input.statuses) conditions.push(inArray(dispatch.status, input.statuses));
      if (input.customerId) conditions.push(eq(dispatch.customerId, input.customerId));
      if (input.search) {
        const pattern = `%${input.search}%`;
        conditions.push(
          // The plant finds a load by its PL number, vehicle or Tally invoice too (spec P7, PL-8 m-1).
          or(
            like(dispatch.code, pattern),
            like(dispatch.notes, pattern),
            like(dispatch.plNumber, pattern),
            like(dispatch.vehicleNo, pattern),
            like(dispatch.invoiceNumber, pattern),
          )!,
        );
      }

      const items = await ctx.db
        .select({
          id: dispatch.id,
          code: dispatch.code,
          status: dispatch.status,
          shipDate: dispatch.shipDate,
          notes: dispatch.notes,
          createdAt: dispatch.createdAt,
          completedAt: dispatch.completedAt,
          plNumber: dispatch.plNumber,
          vehicleNo: dispatch.vehicleNo,
          invoiceNumber: dispatch.invoiceNumber,
          customerId: dispatch.customerId,
          customerName: customer.name,
          salesOrderId: dispatch.salesOrderId,
          salesOrderNumber: salesOrder.number,
          itemCount: sql<number>`count(${dispatchItem.id})`.as("item_count"),
          totalQuantity: sql<number>`coalesce(sum(${bundle.quantity}), 0)`.as("total_quantity"),
          totalWeightG: sql<number>`coalesce(sum(${bundle.weightG}), 0)`.as("total_weight_g"),
        })
        .from(dispatch)
        .innerJoin(
          customer,
          and(eq(customer.id, dispatch.customerId), eq(customer.companyId, dispatch.companyId)),
        )
        .leftJoin(salesOrder, and(eq(salesOrder.id, dispatch.salesOrderId), eq(salesOrder.companyId, dispatch.companyId)))
        .leftJoin(
          dispatchItem,
          and(
            eq(dispatchItem.dispatchId, dispatch.id),
            eq(dispatchItem.companyId, dispatch.companyId),
            // A bundle that came back is not on the load any more: count, pieces and kg are what stayed out.
            isNull(dispatchItem.returnId),
          ),
        )
        .leftJoin(
          bundle,
          and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, dispatchItem.companyId)),
        )
        .where(and(...conditions))
        .groupBy(dispatch.id, customer.name, salesOrder.number)
        // In the order the statuses were asked for (Building before Held), newest first within each.
        .orderBy(
          ...(input.statuses && input.statuses.length > 1
            ? [sql`case ${dispatch.status} ${sql.join(input.statuses.map((st, i) => sql`when ${st} then ${i}`), sql` `)} else ${input.statuses.length} end`]
            : []),
          desc(dispatch.createdAt),
        )
        .limit(input.limit)
        .offset(input.offset);

      const totalRow = await ctx.db
        .select({ count: sql<number>`count(*)` })
        .from(dispatch)
        .where(and(...conditions));

      // BACKLOG 80: the ship day comes from ONE rule (lib/dispatchFigures), in the company's calendar.
      const { timezone } = await companyFloor(ctx.db, ctx.companyId);
      return {
        items: items.map((it) => ({ ...it, shipDay: dispatchShipDay({ status: it.status, completedAt: it.completedAt, shipDate: it.shipDate }, timezone) })),
        total: totalRow[0]?.count ?? 0,
      };
    }),

  getDispatch: companyProcedure
    .input(z.object({ id: z.string() }))
    .query(async ({ ctx, input }) => {
      const row = await ctx.db.query.dispatch.findFirst({
        where: and(
          eq(dispatch.id, input.id),
          eq(dispatch.companyId, ctx.companyId),
          isNull(dispatch.deletedAt),
        ),
      });
      if (!row) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Dispatch not found" });
      }

      const customerRow = await ctx.db.query.customer.findFirst({
        where: and(eq(customer.id, row.customerId), eq(customer.companyId, ctx.companyId)),
      });

      const itemRows = await ctx.db
        .select({
          itemId: dispatchItem.id,
          bundleId: bundle.id,
          serial: bundle.serial,
          status: bundle.status,
          quantity: bundle.quantity,
          weightG: bundle.weightG,
          lengthMm: bundle.lengthMm,
          groupId: bundle.groupId,
          groupLabel: dispatchItem.groupLabel,
          dieId: bundle.dieId,
          dieSeries: die.series,
          dieSectionCode: die.sectionCode,
          dieName: die.name,
          addedAt: dispatchItem.addedAt,
          salesOrderLineId: dispatchItem.salesOrderLineId,
          /** The return this bundle came back on; null while it is out. */
          returnId: dispatchItem.returnId,
          bundleMilli: bundle.kgPer12ftMilli,
          lineMilli: salesOrderLine.kgPer12ftMilli,
          // FP-OP-14: read here, returned only through `value` (never per item) and only to order.price.
          lineRatePaise: salesOrderLine.ratePaise,
          orderId: salesOrder.id,
          orderNumber: salesOrder.number,
          lineNo: salesOrderLine.lineNo,
          // The PO the packing list prints: the linked order's, else the bundle's own.
          poNumber: poOnPackingList(),
        })
        .from(dispatchItem)
        .innerJoin(
          bundle,
          and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, dispatchItem.companyId)),
        )
        .innerJoin(die, and(eq(die.id, bundle.dieId), eq(die.companyId, bundle.companyId)))
        .leftJoin(
          salesOrderLine,
          and(eq(salesOrderLine.id, dispatchItem.salesOrderLineId), eq(salesOrderLine.companyId, ctx.companyId)),
        )
        .leftJoin(salesOrder, and(eq(salesOrder.id, salesOrderLine.salesOrderId), eq(salesOrder.companyId, ctx.companyId)))
        .where(
          and(
            eq(dispatchItem.dispatchId, row.id),
            eq(dispatchItem.companyId, ctx.companyId),
          ),
        )
        .orderBy(desc(dispatchItem.addedAt))
        .limit(ITEMS_READ);
      // While the dispatch can still change, name any other dispatch holding one of its bundles
      // (both drafts listed it; the other was held first), so Build can mark the row.
      const holders =
        row.status === "draft" || row.status === "reserved"
          ? await heldElsewhere(
              ctx.db,
              ctx.companyId,
              row.id,
              itemRows.filter((it) => it.status === "reserved").map((it) => it.bundleId),
            )
          : new Map<string, string>();
      // Q36: each item's kg/12ft against its order line's (0.1 either way); the draft shows the off ones.
      const items = itemRows.map(({ bundleMilli, lineMilli, lineRatePaise: _rate, ...it }) => {
        const own = bundleMilli ?? bundleKgPer12ftMilli({ weightG: Number(it.weightG), pieces: Number(it.quantity), lengthMm: Number(it.lengthMm) });
        const band = offLineBand(own, lineMilli);
        return { ...it, heldBy: holders.get(it.bundleId) ?? null, kgPer12ftMilli: own, lineKgPer12ftMilli: lineMilli, offBand: band?.off === true, offBandDiffMilli: band?.diffMilli ?? null };
      });
      // Q36 decided: where each off-band row stands for the line it is on now (asked, approved,
      // rejected, or not asked yet), and the counts that hold the Dispatch button.
      const offStates = await offBandStates(
        ctx.db,
        ctx.companyId,
        items.flatMap((it) => {
          if (!it.offBand || !it.salesOrderLineId || it.kgPer12ftMilli === null || it.lineKgPer12ftMilli === null) return [];
          return [
            {
              itemId: it.itemId,
              bundleId: it.bundleId,
              serial: it.serial,
              lineId: it.salesOrderLineId,
              orderNumber: it.orderNumber ?? "",
              lineNo: it.lineNo ?? 0,
              bundleMilli: it.kgPer12ftMilli,
              lineMilli: it.lineKgPer12ftMilli,
              diffMilli: it.offBandDiffMilli ?? 0,
            },
          ];
        }),
      );
      const offStateOf = new Map(offStates.map((st) => [st.itemId, st]));
      const itemsWithApproval = items.map((it) => {
        const st = offStateOf.get(it.itemId);
        return { ...it, offBandStatus: st && !st.guess ? st.status : null, offBandApprovalId: st?.approvalId ?? null };
      });
      // Review 9: the counts that hold the Dispatch button cover every item, as Complete does; past the
      // 500 rows read above they are read again from all of them.
      const offBand = offBandSummary(
        itemRows.length < ITEMS_READ ? offStates : await offBandStates(ctx.db, ctx.companyId, await offBandRows(ctx.db, ctx.companyId, row.id)),
      );

      const events = await ctx.db
        .select()
        .from(auditLog)
        .where(
          and(
            eq(auditLog.companyId, ctx.companyId),
            eq(auditLog.subjectType, "dispatch"),
            eq(auditLog.subjectId, row.id),
          ),
        )
        .orderBy(desc(auditLog.at))
        .limit(20);

      // Order-line overdraw state while the dispatch can still change (Review Focus 5).
      let overdraw: {
        toleranceBp: number;
        lines: OverdrawLine[];
        approval: { id: string; status: "pending" | "approved" | "rejected"; note: string | null } | null;
      } | null = null;
      if (row.status === "draft" || row.status === "reserved") {
        const toleranceBp = await dispatchTolerance(ctx.db, ctx.companyId, row.customerId);
        const [lines, [latest]] = await Promise.all([
          dispatchOverdraw(ctx.db, ctx.companyId, row.id, toleranceBp),
          ctx.db
            .select({ id: approval.id, status: approval.status, note: approval.note })
            .from(approval)
            .where(
              and(
                eq(approval.companyId, ctx.companyId),
                eq(approval.kind, "dispatch_overdraw"),
                eq(approval.subjectId, row.id),
              ),
            )
            .orderBy(desc(approval.createdAt), desc(approval.serverSeq))
            .limit(1),
        ]);
        overdraw = { toleranceBp, lines, approval: latest ?? null };
      }

      // Review 5: the late time asked for (waiting) or approved, so both Complete sheets pre-fill and
      // lock it. Pressing Dispatch with any other minute would ask again. Review 7: "changed" when the
      // bundles on the dispatch are not the ones it was asked for (set below, against the totals).
      type LateAsk = { id: string; status: "pending" | "approved"; occurredAt: number; reason: string; meta: Record<string, unknown>; decidedAt: Date | null };
      let lateAsks: LateAsk[] = [];
      if (row.status === "draft" || row.status === "reserved") {
        const asks = await ctx.db
          .select({ id: approval.id, status: approval.status, meta: approval.meta, requestNote: approval.requestNote, decidedAt: approval.decidedAt })
          .from(approval)
          .where(
            and(
              eq(approval.companyId, ctx.companyId),
              eq(approval.kind, "dispatch_late_entry"),
              eq(approval.subjectId, row.id),
              inArray(approval.status, ["pending", "approved"]),
            ),
          )
          .orderBy(desc(approval.createdAt), desc(approval.serverSeq));
        lateAsks = asks.flatMap((ask) => {
          const at = ask.meta?.occurredAt;
          if (typeof at !== "number" || (ask.status !== "pending" && ask.status !== "approved")) return [];
          const saved = typeof ask.meta?.reason === "string" ? ask.meta.reason : (ask.requestNote ?? "");
          return [{ id: ask.id, status: ask.status, occurredAt: at, reason: saved.trim(), meta: ask.meta, decidedAt: ask.decidedAt }];
        });
      }

      // FP-PK-12: loaded kg against the vehicle (warn only; complete over it needs a reason).
      const capacity = dispatchCapacity(
        row.truckId ? await dispatchLoadG(ctx.db, ctx.companyId, row.id) : items.reduce((sum, it) => sum + Number(it.weightG), 0),
        row.vehicleCapacityG,
      );

      // FP-PK-17: a dispatch opened from a sales order shows that order's live baki.
      let salesOrderInfo: {
        id: string;
        number: string;
        period: string;
        poNumber: string | null;
        status: string;
        expectedDate: string | null;
        progress: ReturnType<typeof orderProgress>;
      } | null = null;
      if (row.salesOrderId) {
        const [so] = await ctx.db
          .select({
            id: salesOrder.id,
            number: salesOrder.number,
            period: salesOrder.period,
            poNumber: salesOrder.poNumber,
            status: salesOrder.status,
            expectedDate: salesOrder.expectedDate,
          })
          .from(salesOrder)
          .where(and(eq(salesOrder.id, row.salesOrderId), eq(salesOrder.companyId, ctx.companyId)))
          .limit(1);
        if (so) {
          const lines = await lineBalances(ctx.db, ctx.companyId, { orderId: so.id });
          // A completed dispatch's own kg are already in the order's dispatched figure: nothing on it.
          const onThis = row.status === "draft" || row.status === "reserved" ? items : [];
          salesOrderInfo = {
            ...so,
            progress: orderProgress(
              lines,
              onThis.map((it) => ({ salesOrderLineId: it.salesOrderLineId, weightG: Number(it.weightG), quantity: Number(it.quantity) })),
            ),
          };
        }
      }

      // Q37 per_truck: the other packing lists on this truck.
      const truck = row.truckId
        ? await ctx.db
            .select({
              id: dispatch.id,
              code: dispatch.code,
              status: dispatch.status,
              plNumber: dispatch.plNumber,
              customerId: dispatch.customerId,
              customerName: customer.name,
              bundles: sql<number>`(select count(*) from dispatch_item ti where ti.company_id = ${dispatch.companyId} and ti.dispatch_id = ${dispatch.id} and ti.return_id is null)`,
              weightG: sql<number>`(select coalesce(sum(tb.weight_g), 0) from dispatch_item ti join bundle tb on tb.id = ti.bundle_id and tb.company_id = ti.company_id where ti.company_id = ${dispatch.companyId} and ti.dispatch_id = ${dispatch.id} and ti.return_id is null)`,
            })
            .from(dispatch)
            .innerJoin(customer, and(eq(customer.id, dispatch.customerId), eq(customer.companyId, dispatch.companyId)))
            .where(and(eq(dispatch.companyId, ctx.companyId), eq(dispatch.truckId, row.truckId), isNull(dispatch.deletedAt), sql`${dispatch.status} <> 'cancelled'`))
            .orderBy(dispatch.createdAt)
        : [];

      // FP-OP-14: the dispatch's value from its order lines' rates, only with priceOnSalesOrder on and
      // order.price held (C23); null for everyone else. Weighed grams; missing rates are counted, not zeroed.
      let value: (ReturnType<typeof dispatchValue> & { complete: boolean }) | null = null;
      if (can({ company: { role: ctx.role }, isPlatformAdmin: false, platformRole: null }, "order.price")) {
        const floor = await companyFloor(ctx.db, ctx.companyId);
        if (floor.floor.priceOnSalesOrder) {
          const v = dispatchValue(itemRows.filter((it) => it.returnId === null).map((it) => ({ weightG: Number(it.weightG), ratePaise: it.lineRatePaise })));
          value = { ...v, complete: v.rateMissing === 0 };
        }
      }

      // BACKLOG 80: the same two figures the list shows (ship day rule, whole-load kg: not capped at the 500 rows read above).
      const { timezone } = await companyFloor(ctx.db, ctx.companyId);
      // Every PO on the load with its bundles and kg (whole load), bundles without a PO last. A client can
      // follow one PO with another and both go on the same truck; the packing list keeps them apart.
      // Like `totals`, a bundle that came back is left out, so the POs add up to it. Both are read in ONE
      // batch, so a return recorded meanwhile cannot make the PO totals and the load total disagree.
      const po = poOnPackingList();
      const sumsQuery = ctx.db
        .select({
          bundles: sql<number>`count(${dispatchItem.id})`,
          weightG: sql<number>`coalesce(sum(${bundle.weightG}), 0)`,
          pcs: sql<number>`coalesce(sum(${bundle.quantity}), 0)`,
          outBundles: sql<number>`coalesce(sum(case when ${dispatchItem.returnId} is null then 1 else 0 end), 0)`,
          outG: sql<number>`coalesce(sum(case when ${dispatchItem.returnId} is null then ${bundle.weightG} else 0 end), 0)`,
          outPcs: sql<number>`coalesce(sum(case when ${dispatchItem.returnId} is null then ${bundle.quantity} else 0 end), 0)`,
        })
        .from(dispatchItem)
        .innerJoin(bundle, and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, dispatchItem.companyId)))
        .where(and(eq(dispatchItem.dispatchId, row.id), eq(dispatchItem.companyId, ctx.companyId)));
      const posQuery = ctx.db
        .select({ po, bundles: sql<number>`count(*)`, weightG: sql<number>`sum(${bundle.weightG})` })
        .from(dispatchItem)
        .innerJoin(bundle, and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, dispatchItem.companyId)))
        .leftJoin(salesOrderLine, and(eq(salesOrderLine.id, dispatchItem.salesOrderLineId), eq(salesOrderLine.companyId, ctx.companyId)))
        .leftJoin(salesOrder, and(eq(salesOrder.id, salesOrderLine.salesOrderId), eq(salesOrder.companyId, ctx.companyId)))
        .where(and(eq(dispatchItem.dispatchId, row.id), eq(dispatchItem.companyId, ctx.companyId), isNull(dispatchItem.returnId)))
        .groupBy(po);
      const [[sums], poRows] = await ctx.db.batch([sumsQuery, posQuery]);
      // `totals` is what stayed out (the list's figure), `sent` what left on the day (the packing list's),
      // `returned` the difference, all read here so no screen works one out from the others.
      const sent = { bundles: Number(sums?.bundles ?? 0), weightG: Number(sums?.weightG ?? 0), pcs: Number(sums?.pcs ?? 0) };
      const totals = { bundles: Number(sums?.outBundles ?? 0), weightG: Number(sums?.outG ?? 0), pcs: Number(sums?.outPcs ?? 0) };
      const returned = { bundles: sent.bundles - totals.bundles, weightG: sent.weightG - totals.weightG, pcs: sent.pcs - totals.pcs };
      const returns = row.status === "completed" ? await returnsOfDispatch(ctx.db, ctx.companyId, row.id) : [];
      const pos = poRows
        .map((p) => ({ po: p.po, bundles: Number(p.bundles), weightG: Number(p.weightG) }))
        .sort((a, b) => Number(a.po === null) - Number(b.po === null) || natural.compare(a.po ?? "", b.po ?? ""));
      // Check N7: compared with the bundles on the dispatch now (ids and grams), not only the totals.
      const loadNow = lateAsks.length > 0
        ? await lateLoadOf(
            (
              await ctx.db
                .select({ id: dispatchItem.bundleId, weightG: bundle.weightG })
                .from(dispatchItem)
                .innerJoin(bundle, and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, dispatchItem.companyId)))
                .where(and(eq(dispatchItem.dispatchId, row.id), eq(dispatchItem.companyId, ctx.companyId)))
            ).map((b) => ({ id: b.id, weightG: Number(b.weightG) })),
          )
        : null;
      // Check N2: for the newest time asked, an approval that fits the bundles on the dispatch now (and is
      // within its 7 days) is shown first; otherwise the newest request.
      const newestAsk = lateAsks[0] ?? null;
      const lateAsk =
        lateAsks.find(
          (a) =>
            a.status === "approved" &&
            a.occurredAt === newestAsk?.occurredAt &&
            loadNow !== null &&
            sameLateLoad(a.meta, loadNow) &&
            lateApprovalFresh(a.decidedAt, clockNow().getTime()),
        ) ?? newestAsk;
      const lateEntry: { status: "pending" | "approved" | "changed" | "expired"; occurredAt: number; reason: string; approvalId: string } | null = lateAsk
        ? {
            status: !loadNow || !sameLateLoad(lateAsk.meta, loadNow)
              ? "changed"
              : lateAsk.status === "approved" && !lateApprovalFresh(lateAsk.decidedAt, clockNow().getTime())
                ? "expired"
                : lateAsk.status,
            occurredAt: lateAsk.occurredAt,
            reason: lateAsk.reason,
            approvalId: lateAsk.id,
          }
        : null;
      const shipDay = dispatchShipDay({ status: row.status, completedAt: row.completedAt, shipDate: row.shipDate }, timezone);

      return { dispatch: row, shipDay, totals, sent, returned, returns, pos, customer: customerRow ?? null, items: itemsWithApproval, offBand, events, overdraw, lateEntry, capacity, salesOrder: salesOrderInfo, truck: truck.length > 0 ? { id: row.truckId!, dispatches: truck } : null, value };
    }),

  /**
   * Bundles worth adding to a dispatch opened from a sales order (FP-PK-17): the order's own in the
   * yard first (on its lines, or held for them), then plant stock of the same die and cut length.
   * Anything a scan would refuse (held, owned die, another customer's, pending reallocation) or that
   * is held for another order's line is left out. `fits` marks what stays within the order's baki,
   * in the order listed. Add them with `addBundlesBySerial`. Legacy stock on no order line is never suggested.
   */
  suggestBundles: actionProcedure("dispatch.addBundle")
    .input(z.object({ id: z.string().min(1).max(64), limit: z.number().int().min(1).max(SUGGEST_MAX).default(200) }))
    .query(async ({ ctx, input }) => {
      const d = await ctx.db.query.dispatch.findFirst({
        where: and(eq(dispatch.id, input.id), eq(dispatch.companyId, ctx.companyId), isNull(dispatch.deletedAt)),
      });
      if (!d) throw new TRPCError({ code: "NOT_FOUND", message: "Dispatch not found" });
      if (!d.salesOrderId) throw new TRPCError({ code: "BAD_REQUEST", message: "This dispatch was not opened from a sales order" });
      if (d.status !== "draft" && d.status !== "reserved") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Bundles can only be added in draft or reserved status" });
      }
      return suggestBundlesFor(
        ctx.db,
        ctx.companyId,
        { id: d.id, customerId: d.customerId, salesOrderId: d.salesOrderId },
        { limit: input.limit },
      );
    }),

  update: actionProcedure("dispatch.update")
    .input(updateInput)
    .mutation(async ({ ctx, input }) => {
      assertOwnerAnswerByPerson(ctx, input.confirmUnknownOwner);
      const existing = await ctx.db.query.dispatch.findFirst({
        where: and(
          eq(dispatch.id, input.id),
          eq(dispatch.companyId, ctx.companyId),
          isNull(dispatch.deletedAt),
        ),
      });
      if (!existing) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Dispatch not found" });
      }
      const me = { company: { role: ctx.role }, isPlatformAdmin: false, platformRole: null };

      const baseChange = input.customerId !== undefined || input.shipDate !== undefined || input.notes !== undefined;
      const header: Partial<Record<HeaderField, string | null>> = {};
      for (const f of [...HEADER_FIELDS, ...INVOICE_FIELDS]) {
        if (input[f] !== undefined) header[f] = input[f] ?? null;
      }
      const headerKeys = Object.keys(header) as HeaderField[];
      // FP-PK-11/12: transporter master and vehicle capacity follow the header rules.
      const transporterRow = await transporterFor(ctx.db, ctx.companyId, input.transporterId);
      const transport: { transporterId?: string | null; transporterName?: string | null; vehicleCapacityG?: number | null } = {};
      if (transporterRow !== undefined) {
        transport.transporterId = transporterRow?.id ?? null;
        transport.transporterName = transporterRow?.name ?? null;
      }
      if (input.vehicleCapacityG !== undefined) transport.vehicleCapacityG = input.vehicleCapacityG;
      const transportChange = Object.keys(transport).length > 0;

      if (baseChange && existing.status !== "draft") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Only draft dispatches can be edited" });
      }
      if ((headerKeys.length > 0 || transportChange) && existing.status === "cancelled") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "A cancelled dispatch can't be changed" });
      }
      if (headerKeys.some((k) => (INVOICE_FIELDS as readonly string[]).includes(k)) && !can(me, "invoice.link")) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You don't have permission to do that" });
      }
      // XE-BILL: once orrn's own tax invoice covers this dispatch, its number is that invoice's; the Tally
      // link stays for every dispatch that is not on a live orrn invoice (plants not on billing included).
      if (headerKeys.some((k) => (INVOICE_FIELDS as readonly string[]).includes(k))) {
        const [billed] = await ctx.db
          .select({ id: invoiceSource.id })
          .from(invoiceSource)
          .where(and(eq(invoiceSource.companyId, ctx.companyId), eq(invoiceSource.dispatchId, existing.id), eq(invoiceSource.active, true)))
          .limit(1);
        if (billed) throw new TRPCError({ code: "BAD_REQUEST", message: "This dispatch is on an orrn invoice: its number comes from that invoice" });
      }
      if (
        existing.status === "completed" &&
        (transportChange || headerKeys.some((k) => (HEADER_FIELDS as readonly string[]).includes(k))) &&
        !can(me, "dispatch.complete")
      ) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You don't have permission to do that" });
      }
      // m-2: the capacity the dispatch completed against (and its override reason) stays as it was.
      if (existing.status === "completed" && input.vehicleCapacityG !== undefined && input.vehicleCapacityG !== existing.vehicleCapacityG) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "The vehicle capacity can't change after the dispatch is completed" });
      }

      if (input.customerId && input.customerId !== existing.customerId && existing.salesOrderId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This dispatch was opened from a sales order, so its customer is fixed. Start a new dispatch for another customer.",
        });
      }
      let owners: Awaited<ReturnType<typeof refuseOtherOwnersDies>> | null = null;
      if (input.customerId && input.customerId !== existing.customerId) {
        const newCustomer = await ctx.db.query.customer.findFirst({
          where: and(
            eq(customer.id, input.customerId),
            eq(customer.companyId, ctx.companyId),
            isNull(customer.deletedAt),
          ),
        });
        if (!newCustomer) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Customer not found" });
        }
        // Q37 per_truck (review m-4): one packing list per customer on a truck.
        if (existing.truckId) {
          const [twin] = await ctx.db
            .select({ id: dispatch.id })
            .from(dispatch)
            .where(
              and(
                eq(dispatch.companyId, ctx.companyId),
                eq(dispatch.truckId, existing.truckId),
                eq(dispatch.customerId, input.customerId),
                isNull(dispatch.deletedAt),
                sql`${dispatch.status} <> 'cancelled'`,
                sql`${dispatch.id} <> ${existing.id}`,
              ),
            )
            .limit(1);
          if (twin) throw new TRPCError({ code: "BAD_REQUEST", message: "This customer already has a packing list on that truck" });
        }
        const [linked] = await ctx.db
          .select({ id: dispatchItem.id })
          .from(dispatchItem)
          .where(
            and(
              eq(dispatchItem.companyId, ctx.companyId),
              eq(dispatchItem.dispatchId, existing.id),
              sql`${dispatchItem.salesOrderLineId} is not null`,
            ),
          )
          .limit(1);
        if (linked) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Bundles here are linked to this customer's orders. Unlink them before changing the customer.",
          });
        }
        owners = await refuseOtherOwnersDies(ctx.db, ctx.companyId, { dispatchId: existing.id, customerId: input.customerId, confirmUnknownOwner: input.confirmUnknownOwner });
      }

      // A corrected customer gets the scan's suggestion for every bundle already on the dispatch
      // (spec S-2): kg that leave for a customer with an open line for the section meet the order.
      const customerChange = Boolean(input.customerId && input.customerId !== existing.customerId);
      const settingUp = customerChange && (await isSettingUp(ctx.db, ctx.companyId));
      const relink = customerChange
        ? await relinkOpen(ctx.db, ctx.companyId, { id: existing.id, customerId: input.customerId! }, { ignoreMarkers: true, keepNoOrder: settingUp })
        : { statements: [], picks: new Map<string, LineBalance>(), serialOf: new Map<string, string>() };

      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      // Write-time: the edit lands only in the state it was checked for. A header edit read on a
      // draft/reserved dispatch must not land on one that completed meanwhile (R7: after completion
      // only dispatch.complete holders edit the header, and the stored PL header must follow).
      const allowed: DispatchStatus[] = baseChange
        ? ["draft"]
        : existing.status === "completed"
          ? ["completed"]
          : EDITABLE_DISPATCH;
      const statements: SqliteBatchItem[] = [
        ctx.db
          .update(dispatch)
          .set({
            ...(baseChange
              ? {
                  customerId: input.customerId ?? existing.customerId,
                  shipDate:
                    input.shipDate === undefined
                      ? existing.shipDate
                      : input.shipDate === null
                        ? null
                        : new Date(input.shipDate),
                  // undefined = leave as is; null clears (audit S18).
                  notes: input.notes === undefined ? existing.notes : input.notes,
                }
              : {}),
            ...header,
            ...transport,
            // What to print was chosen for the first client: the new one starts from its own default.
            ...(customerChange ? { plHide: null } : {}),
            serverSeq: seq,
          })
          .where(
            and(
              dispatchInStatus(ctx.companyId, existing.id, allowed),
              // Write-time: a customer change never strands items linked to the old customer's orders.
              input.customerId && input.customerId !== existing.customerId
                ? sql`not exists (select 1 from dispatch_item di where di.company_id = ${ctx.companyId} and di.dispatch_id = ${existing.id} and di.sales_order_line_id is not null)`
                : undefined,
              // Nor lands when a bundle, a die's owner or an exception changed after the owner check.
              owners === null ? undefined : sql`${dieOwnersStampSql(ctx.companyId, existing.id)} = ${owners.stamp}`,
            ),
          ),
        // Nothing below lands (PL header, audit) unless that exact write did: an edit that lost a
        // race (reserved, completed or cancelled meanwhile, or a bundle linked) fails as CONFLICT
        // instead of answering success for a change that never happened.
        batchAbortUnless(
          ctx.db,
          "packing_list_line",
          exists(
            ctx.db
              .select({ one: sql`1` })
              .from(dispatch)
              .where(and(eq(dispatch.id, existing.id), eq(dispatch.companyId, ctx.companyId), eq(dispatch.serverSeq, seq))),
          ),
        ),
      ];
      if (customerChange) {
        // An unlink on purpose was a decision about the old customer's orders: it does not carry over.
        statements.push(
          ctx.db
            .update(dispatchItem)
            .set({ unlinkedBy: null })
            .where(
              and(
                eq(dispatchItem.companyId, ctx.companyId),
                eq(dispatchItem.dispatchId, existing.id),
                settingUp ? sql`exists (select 1 from bundle mb where mb.id = ${sql.identifier("dispatch_item")}.${sql.identifier("bundle_id")} and mb.company_id = ${ctx.companyId} and mb.sales_order_line_id is not null)` : undefined,
              ),
            ),
          ...relink.statements,
          ...ownerUnknownAudits(ctx, { id: existing.id, customerId: input.customerId! }, owners?.confirmed ?? [], "customer"),
        );
      }
      if (existing.status === "completed" && (headerKeys.length > 0 || transport.transporterName !== undefined)) {
        // The stored PL follows a header correction (same PL number, same rows). The printed
        // transporter is the master's name, else the free text.
        const printed: Partial<Record<string, string | null>> = { ...header };
        if (transport.transporterName !== undefined || header.transporter !== undefined) {
          printed.transporter =
            (transport.transporterName !== undefined ? transport.transporterName : existing.transporterName) ??
            (header.transporter !== undefined ? header.transporter : existing.transporter) ??
            null;
        }
        const paths = Object.keys(printed).flatMap((k) => [sql.raw(`'$.header.${k}'`), sql`${printed[k] ?? null}`]);
        statements.push(
          ctx.db
            .update(packingList)
            .set({ snapshot: sql`json_set(${packingList.snapshot}, ${sql.join(paths, sql`, `)})` })
            .where(
              and(
                eq(packingList.companyId, ctx.companyId),
                eq(packingList.dispatchId, existing.id),
                sql`json_extract(${packingList.snapshot}, '$.version') = 2`,
                // Only the current revision: a sent (superseded) copy is never rewritten (C24).
                sql`not exists (select 1 from ${packingList} p2 where p2.company_id = ${ctx.companyId} and p2.supersedes_id = ${packingList.id})`,
                exists(
                  ctx.db
                    .select({ one: sql`1` })
                    .from(dispatch)
                    .where(and(eq(dispatch.id, existing.id), eq(dispatch.companyId, ctx.companyId), eq(dispatch.serverSeq, seq))),
                ),
              ),
            ),
        );
      }
      // Q37 per_truck: the vehicle, driver and transporter are the truck's; the other customers'
      // packing lists still being built follow (a left or cancelled one keeps what it had).
      if (existing.truckId) {
        const shared = {
          ...(header.vehicleNo !== undefined ? { vehicleNo: header.vehicleNo } : {}),
          ...(header.driverName !== undefined ? { driverName: header.driverName } : {}),
          ...(header.driverPhone !== undefined ? { driverPhone: header.driverPhone } : {}),
          ...(header.transporter !== undefined ? { transporter: header.transporter } : {}),
          ...transport,
        };
        if (Object.keys(shared).length > 0) {
          statements.push(
            ctx.db
              .update(dispatch)
              .set({ ...shared, serverSeq: seq })
              .where(
                and(
                  eq(dispatch.companyId, ctx.companyId),
                  eq(dispatch.truckId, existing.truckId),
                  sql`${dispatch.id} <> ${existing.id}`,
                  inArray(dispatch.status, ["draft", "reserved"]),
                  isNull(dispatch.deletedAt),
                ),
              ),
          );
        }
      }
      statements.push(
        auditInsert(
          { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
          {
            action: "dispatch.update",
            subjectType: "dispatch",
            subjectId: existing.id,
            meta: {
              ...(baseChange
                ? { customerId: input.customerId ?? existing.customerId, shipDate: input.shipDate ?? null }
                : {}),
              ...(headerKeys.length
                ? {
                    header: Object.fromEntries(headerKeys.map((k) => [k, { from: existing[k] ?? null, to: header[k] ?? null }])),
                  }
                : {}),
              ...(transportChange
                ? {
                    transport: Object.fromEntries(
                      (Object.keys(transport) as (keyof typeof transport)[]).map((k) => [k, { from: existing[k] ?? null, to: transport[k] ?? null }]),
                    ),
                  }
                : {}),
            },
          },
        ),
      );
      try {
        await atomicBatch(ctx.db, statements);
      } catch (e) {
        if (!isBatchAbort(e, "packing_list_line")) throw e;
        if (owners !== null) await refuseOtherOwnersDies(ctx.db, ctx.companyId, { dispatchId: existing.id, customerId: input.customerId!, confirmUnknownOwner: input.confirmUnknownOwner });
        throw new TRPCError({ code: "CONFLICT", message: "This dispatch changed meanwhile. Reload and try again." });
      }
      if (relink.picks.size > 0) {
        await auditRelink(ctx, existing.id, "customer", await relinkLanded(ctx.db, ctx.companyId, existing.id, relink));
      }
      return { success: true };
    }),

  /**
   * Link a dispatch item to a sales order line, or unlink it with null (spec P13). The line must be
   * an open order of this dispatch's customer, for the bundle's section; the dispatch must still
   * be draft or reserved. Overdraw is checked when the dispatch completes.
   *
   * Unlinking a bundle while the customer has an open line for its section takes it out of the
   * Review Focus 5 check, so it needs order.manage (office, manager, owner): the floor cannot send
   * kg beyond the order without the override by unlinking it (fix round 1, correctness I-2).
   */
  linkItem: actionProcedure("dispatch.scan")
    .input(z.object({ itemId: z.string().min(1).max(64), salesOrderLineId: z.string().min(1).max(64).nullable() }))
    .mutation(async ({ ctx, input }) => {
      const [item] = await ctx.db
        .select({
          id: dispatchItem.id,
          dispatchId: dispatchItem.dispatchId,
          bundleId: dispatchItem.bundleId,
          dieId: bundle.dieId,
          serial: bundle.serial,
          bundleMilli: bundle.kgPer12ftMilli,
          weightG: bundle.weightG,
          quantity: bundle.quantity,
          lengthMm: bundle.lengthMm,
          status: dispatch.status,
          code: dispatch.code,
          customerId: dispatch.customerId,
          from: dispatchItem.salesOrderLineId,
        })
        .from(dispatchItem)
        .innerJoin(
          dispatch,
          and(eq(dispatch.id, dispatchItem.dispatchId), eq(dispatch.companyId, ctx.companyId), isNull(dispatch.deletedAt)),
        )
        .innerJoin(bundle, and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, ctx.companyId)))
        .where(and(eq(dispatchItem.id, input.itemId), eq(dispatchItem.companyId, ctx.companyId)))
        .limit(1);
      if (!item) throw new TRPCError({ code: "NOT_FOUND", message: "Not found" });
      if (!EDITABLE_DISPATCH.includes(item.status)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Order lines can only be changed before the dispatch completes" });
      }
      const me = { company: { role: ctx.role }, isPlatformAdmin: false, platformRole: null };
      // An unlink by someone without order.manage (the floor) is checked here and in the UPDATE itself.
      const guardedUnlink = input.salesOrderLineId === null && !can(me, "order.manage");
      /** EXISTS: the dispatch's customer (as it is now) has an open order line for the bundle's section. */
      const openLineForBundle = sql`exists (select 1 from sales_order_line l join sales_order o on o.id = l.sales_order_id and o.company_id = ${ctx.companyId} join dispatch dd on dd.id = ${item.dispatchId} and dd.company_id = ${ctx.companyId} where l.company_id = ${ctx.companyId} and l.die_id = ${item.dieId} and o.customer_id = dd.customer_id and o.status in ('booking', 'confirmed', 'dispatching'))`;
      if (guardedUnlink && item.from !== null) {
        const [{ open } = { open: 0 }] = await ctx.db.select({ open: sql<number>`${openLineForBundle}` }).from(company).where(eq(company.id, ctx.companyId));
        if (Number(open)) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "This customer has an open order for this section. Only the office can take the bundle off the order.",
          });
        }
      }
      let newLine: { lineId: string; orderNumber: string; lineNo: number; kgPer12ftMilli: number | null } | null = null;
      if (input.salesOrderLineId) {
        const [line] = await ctx.db
          .select({
            dieId: salesOrderLine.dieId,
            customerId: salesOrder.customerId,
            status: salesOrder.status,
            number: salesOrder.number,
            lineNo: salesOrderLine.lineNo,
            kgPer12ftMilli: salesOrderLine.kgPer12ftMilli,
          })
          .from(salesOrderLine)
          .innerJoin(salesOrder, and(eq(salesOrder.id, salesOrderLine.salesOrderId), eq(salesOrder.companyId, ctx.companyId)))
          .where(and(eq(salesOrderLine.id, input.salesOrderLineId), eq(salesOrderLine.companyId, ctx.companyId)))
          .limit(1);
        if (!line) throw new TRPCError({ code: "NOT_FOUND", message: "Order line not found" });
        if (line.customerId !== item.customerId) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "That order is for another customer" });
        }
        if (!(openSalesOrderStatuses as readonly string[]).includes(line.status)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `Order ${line.number} is ${line.status}` });
        }
        if (line.dieId !== item.dieId) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "That order line is for another section" });
        }
        newLine = { lineId: input.salesOrderLineId, orderNumber: line.number, lineNo: line.lineNo, kgPer12ftMilli: line.kgPer12ftMilli };
      }
      // Q36 decided: linked to a line it is off of, the row needs approval for that line; any request
      // still waiting for another line (or for none now) is withdrawn.
      const offRow = offBandRowOf({
        itemId: item.id,
        bundleId: item.bundleId,
        serial: item.serial,
        bundleMilli: item.bundleMilli,
        weightG: Number(item.weightG),
        quantity: Number(item.quantity),
        lengthMm: Number(item.lengthMm),
        line: newLine,
      });
      // Review 10: back on a line it was already approved for, with the same figures: that approval
      // stands and nothing is asked again (moved to B by mistake, then back to A).
      const approvedHere = offRow ? (await offBandStates(ctx.db, ctx.companyId, [offRow]))[0]?.status === "approved" : false;

      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      await atomicBatch(ctx.db, [
        ctx.db
          .update(dispatchItem)
          // A link clears the mark. An unlink marks the item "unlinked on purpose" (completion and a
          // customer change do not re-suggest it) only when it is a deliberate office decision: the
          // caller holds order.manage AND the item was linked at write time (SQLite evaluates SET on
          // the old row). A no-op unlink of a never-linked item, or any floor unlink, leaves the mark
          // as it was, so completion's relink and `noUnlinkedWithOpenLine` still cover the bundle
          // (review round 3 I-1, ruling PL8-R15).
          .set({
            salesOrderLineId: input.salesOrderLineId,
            unlinkedBy: input.salesOrderLineId
              ? null
              : guardedUnlink
                ? sql`${sql.identifier("unlinked_by")}`
                : sql`case when ${sql.identifier("sales_order_line_id")} is not null then ${ctx.session.user.id} else ${sql.identifier("unlinked_by")} end`,
          })
          .where(
            and(
              eq(dispatchItem.id, item.id),
              eq(dispatchItem.companyId, ctx.companyId),
              // Write-time: only while the dispatch can still change, and (when linking) only to an
              // open order of the dispatch's customer as it is now.
              exists(
                ctx.db
                  .select({ one: sql`1` })
                  .from(dispatch)
                  .where(dispatchInStatus(ctx.companyId, item.dispatchId, EDITABLE_DISPATCH)),
              ),
              input.salesOrderLineId
                ? sql`exists (select 1 from sales_order_line l join sales_order o on o.id = l.sales_order_id and o.company_id = ${ctx.companyId} join dispatch dd on dd.id = ${item.dispatchId} and dd.company_id = ${ctx.companyId} join bundle bb on bb.id = ${item.bundleId} and bb.company_id = ${ctx.companyId} where l.id = ${input.salesOrderLineId} and l.company_id = ${ctx.companyId} and l.die_id = bb.die_id and o.customer_id = dd.customer_id and o.status in ('booking', 'confirmed', 'dispatching'))`
                : undefined,
              // Write-time half of the unlink rule: an open line for the section appearing after the
              // read (order created or reopened, customer changed) refuses the floor's unlink.
              guardedUnlink ? sql`not ${openLineForBundle}` : undefined,
            ),
          ),
        ctx.db
          .update(dispatch)
          .set({ serverSeq: seq })
          .where(dispatchInStatus(ctx.companyId, item.dispatchId, EDITABLE_DISPATCH)),
        withdrawOffBandStatement(
          ctx.db,
          ctx.companyId,
          { itemId: item.id },
          seq,
          clockNow(),
          "the bundle is on another order line now.",
          sql`json_extract(${approval.meta}, '$.lineId') is not ${input.salesOrderLineId} and exists (select 1 from dispatch_item wi where wi.id = ${item.id} and wi.company_id = ${ctx.companyId} and wi.sales_order_line_id is ${input.salesOrderLineId})`,
        ),
        ...(offRow && !approvedHere ? offBandRequestStatements(ctx, { id: item.dispatchId, code: item.code }, [offRow], seq) : []),
        auditInsertGuarded(
          { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
          {
            action: "dispatch.linkItem",
            subjectType: "dispatch",
            subjectId: item.dispatchId,
            meta: { itemId: item.id, serial: item.serial, from: item.from, to: input.salesOrderLineId },
          },
          {
            from: dispatchItem,
            where: and(
              eq(dispatchItem.id, item.id),
              eq(dispatchItem.companyId, ctx.companyId),
              sql`${dispatchItem.salesOrderLineId} is ${input.salesOrderLineId}`,
            ),
          },
        ),
      ]);
      const [after] = await ctx.db
        .select({ line: dispatchItem.salesOrderLineId })
        .from(dispatchItem)
        .where(and(eq(dispatchItem.id, item.id), eq(dispatchItem.companyId, ctx.companyId)))
        .limit(1);
      if (!after || after.line !== input.salesOrderLineId) {
        throw new TRPCError({ code: "CONFLICT", message: "This dispatch changed meanwhile. Reload and try again." });
      }
      return { success: true };
    }),

  /**
   * One bundle by id. Refuses exactly like `dispatch.scan` (D12, §E6 order and sentences): the
   * TRPCError's `cause` is a ScanRefusalError, sent to clients as `error.data.refusal` `{code, reason}`.
   * `allowUnassigned` (office, `order.manage`) lifts only the unassigned block, audited.
   */
  addBundle: actionProcedure("dispatch.addBundle")
    .input(
      z.object({
        id: z.string(),
        bundleId: z.string(),
        approvalId: z.string().min(1).max(64).optional(),
        allowUnassigned: z.boolean().optional(),
        confirmUnknownOwner: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertMayAddUnassigned(ctx, input.allowUnassigned);
      assertOwnerAnswerByPerson(ctx, input.confirmUnknownOwner);
      const run = async () => {
        const d = await ctx.db.query.dispatch.findFirst({
          where: and(
            eq(dispatch.id, input.id),
            eq(dispatch.companyId, ctx.companyId),
            isNull(dispatch.deletedAt),
          ),
        });
        if (!d) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Dispatch not found" });
        }
        if (d.status !== "draft" && d.status !== "reserved") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Bundles can only be added in draft or reserved status",
          });
        }

        const b = await ctx.db.query.bundle.findFirst({
          where: and(eq(bundle.id, input.bundleId), eq(bundle.companyId, ctx.companyId)),
        });
        if (!b) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Bundle not found" });
        }

        // Already-added first (audit S13): a rescan on a held dispatch finds the
        // bundle reserved by this very dispatch, which is fine, not an error.
        const existingItem = await ctx.db.query.dispatchItem.findFirst({
          where: and(
            eq(dispatchItem.companyId, ctx.companyId),
            eq(dispatchItem.dispatchId, d.id),
            eq(dispatchItem.bundleId, b.id),
          ),
        });
        if (existingItem) {
          return { success: true, added: [] as string[], alreadyInDispatch: [b.serial], linked: [] as LinkedBundle[] };
        }
        await assertDispatchAgeing(ctx.db, ctx.companyId, [b.id]);
        // XE QA (review B1): a bundle on quality hold does not load from the office either.
        await assertNoQaHold(ctx.db, ctx.companyId, [b.id]);

        // The §E6 order, same as a scan: void, dispatched, held, held for an order, unassigned, wrong customer, owned die.
        const classified = await classifyBundles(
          { db: ctx.db, companyId: ctx.companyId },
          d,
          [b.serial],
          new Map([[b.serial, b]]),
          new Map(),
          { approvalId: input.approvalId ?? null, allowUnassigned: input.allowUnassigned === true, adding: true, confirmUnknownOwner: input.confirmUnknownOwner },
        );
        const { results, holds } = classified;
        // FP-OP-17: held for this customer, it is linked to the held line (the line the office put it on).
        // Q37 one_so: the order's own lines only; no room left there refuses the bundle (review r1 I-3).
        const picks =
          classified.toAdd.length === 0
            ? new Map<string, LineBalance>()
            : await suggestLines(ctx.db, ctx.companyId, {
                customerId: d.customerId,
                dispatchId: d.id,
                preferOrderId: d.salesOrderId,
                onlyOrderId: classified.oneSo?.orderId ?? null,
                strict: true,
                bundles: classified.noOrder.has(b.id) ? [] : [{ id: b.id, dieId: b.dieId, lengthMm: b.lengthMm, weightG: b.weightG, salesOrderLineId: linkLineFor(b, holds, d.customerId) }],
              });
        refuseOutsideOrder(classified, new Set(picks.keys()));
        const verdict = results[0]!;
        const refusal = refusalOf(verdict);
        if (refusal) {
          throw new TRPCError({
            code: refusal.code === "owned_die" ? "FORBIDDEN" : "BAD_REQUEST",
            message: refusal.reason,
            cause: new ScanRefusalError(refusal),
          });
        }
        if (verdict.outcome === "already_on_dispatch") {
          return { success: true, added: [] as string[], alreadyInDispatch: [b.serial], linked: [] as LinkedBundle[] };
        }

        const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
        const itemId = crypto.randomUUID();
        const weighed = await measuredPicks(ctx.db, ctx.companyId, picks);
        const statements: SqliteBatchItem[] = [
          ctx.db.insert(dispatchItem).values({
            id: itemId,
            companyId: ctx.companyId,
            dispatchId: d.id,
            bundleId: b.id,
            salesOrderLineId: picks.get(b.id)?.lineId ?? null,
            unlinkedBy: classified.noOrder.has(b.id) ? ctx.session.user.id : null,
          }),
          ...(picks.size > 0 ? dropStaleSuggestions(ctx.db, ctx.companyId, d.id, [b.id]) : []),
          // Q36 decided: an off-band row goes on in a needs-approval state.
          ...offBandRequestStatements(ctx, d, offBandRowsOf([b], weighed, new Map([[b.id, itemId]])), seq),
          // Write time: a hold for another customer landing after the read fails the add whole.
          batchAbortUnless(ctx.db, "sales_order_line", sql`not ${heldForOtherCustomerSql(ctx.companyId, d.customerId, [b.id])}`),
        ];

        if (d.status === "reserved") {
          statements.push(
            ctx.db
              .update(bundle)
              .set({ status: "reserved", currentDispatchId: d.id, serverSeq: seq })
              .where(
                and(
                  eq(bundle.companyId, ctx.companyId),
                  eq(bundle.id, b.id),
                  eq(bundle.status, "available"),
                  dispatchIsHeld(ctx.db, ctx.companyId, d.id),
                ),
              ),
            ctx.db.insert(bundleStatusEvent).values({
              id: crypto.randomUUID(),
              companyId: ctx.companyId,
              bundleId: b.id,
              fromStatus: "available",
              toStatus: "reserved",
              reason: "dispatch.addBundle",
              actorId: ctx.session.user.id,
              dispatchId: d.id,
            }),
          );
        }

        statements.push(
          auditInsert(
            { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
            {
              action: "dispatch.addBundle",
              subjectType: "dispatch",
              subjectId: d.id,
              meta: { bundleId: b.id, serial: b.serial, dispatchStatus: d.status },
            },
          ),
          ...addUnassignedAudits(ctx, d.id, verdict.note === "unassigned" ? [b] : []),
          ...ownerUnknownAudits(ctx, d, ownerUnknownAdds(results), "add"),
          // Review m6: not put on a trolley since the read (else re-read: refused by name).
          ...dispatchAgeingGuardStatements(ctx.db, ctx.companyId, [b.id]),
          ...(await qaHoldGuardStatements(ctx.db, ctx.companyId, [b.id])),
        );

        await atomicBatch(ctx.db, statements);
        return {
          success: true,
          added: [b.serial],
          alreadyInDispatch: [] as string[],
          linked: await landedLinks(ctx.db, ctx.companyId, d.id, new Map([[b.id, b.serial]]), picks),
          ...(offBandWarnings([b], weighed).length > 0 ? { warnings: offBandWarnings([b], weighed) } : {}),
          overTolerance: await overToleranceAfterAdd(ctx, d, new Set([...picks.values()].map((l) => l.lineId)), { ask: true }),
        };
      };

      try {
        return await run();
      } catch (e) {
        // A concurrent scan of the same bundle inserted first; the batch rolled
        // back, so re-read: this time it reports "already in this dispatch".
        // A hold that landed meanwhile (FP-OP-17): re-read, this time it is refused by name.
        if (isDuplicateItemError(e) || isBatchAbort(e, "sales_order_line") || isAgeingAbort(e) || isQaAbort(e)) return run();
        throw e;
      }
    }),

  /**
   * Adds bundles by serial and reports per serial instead of all-or-nothing: the valid serials
   * still go in. Same §E6 order and blocks as `dispatch.scan` (D12); every refusal is in
   * `unavailable` with a `code` (an ambiguous code stays in `notFound`, PL-8 shape). Answers the whole
   * scan report: a caller may send a bundle's id, so only `results` says what became of each code, and
   * only `refused` says that two bundles share a number. The office (`order.manage`) may pass `allowUnassigned`
   * for legacy stock with no order line (audited `dispatch.add_unassigned`); other customers'
   * bundles stay refused (move them with `orders.reallocate`).
   */
  addBundlesBySerial: actionProcedure("dispatch.addBundle")
    .input(addInput)
    .mutation(({ ctx, input }) => addByCodes(ctx, input, { path: "office" })),

  /**
   * FP-PK-11/15: the floor scan. Same as `addBundlesBySerial`, and `allowUnassigned` is never
   * honoured here (D12): a bundle with no sales order line (not moved to plant stock) or packed
   * for another customer is refused; moving it is `orders.reallocate`.
   */
  scan: actionProcedure("dispatch.scan")
    .input(scanInput)
    .mutation(({ ctx, input }) => addByCodes(ctx, input, { path: "scan" })),

  setItemGroupLabel: actionProcedure("dispatch.addBundle")
    .input(z.object({ id: z.string(), bundleId: z.string(), groupLabel: z.string().max(32).nullable() }))
    .mutation(async ({ ctx, input }) => {
      const d = await ctx.db.query.dispatch.findFirst({
        where: and(
          eq(dispatch.id, input.id),
          eq(dispatch.companyId, ctx.companyId),
          isNull(dispatch.deletedAt),
        ),
      });
      if (!d) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Dispatch not found" });
      }
      if (d.status !== "draft" && d.status !== "reserved") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Packing groups can only be edited before completion" });
      }

      // Audit S18: an UPDATE on a missing item used to no-op silently.
      const existingItem = await ctx.db.query.dispatchItem.findFirst({
        where: and(
          eq(dispatchItem.companyId, ctx.companyId),
          eq(dispatchItem.dispatchId, d.id),
          eq(dispatchItem.bundleId, input.bundleId),
        ),
      });
      if (!existingItem) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Bundle not in this dispatch" });
      }

      const label = input.groupLabel?.trim().toUpperCase() || null;
      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      await atomicBatch(ctx.db, [
        ctx.db
          .update(dispatchItem)
          .set({ groupLabel: label })
          .where(
            and(
              eq(dispatchItem.companyId, ctx.companyId),
              eq(dispatchItem.dispatchId, d.id),
              eq(dispatchItem.bundleId, input.bundleId),
            ),
          ),
        ctx.db
          .update(dispatch)
          .set({ serverSeq: seq })
          .where(dispatchInStatus(ctx.companyId, d.id, EDITABLE_DISPATCH)),
        auditInsert(
          { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
          {
            action: "dispatch.setPackingGroup",
            subjectType: "dispatch",
            subjectId: d.id,
            meta: { bundleId: input.bundleId, groupLabel: label },
          },
        ),
      ]);
      return { success: true };
    }),

  removeBundle: actionProcedure("dispatch.addBundle")
    .input(z.object({ id: z.string(), bundleId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const d = await ctx.db.query.dispatch.findFirst({
        where: and(
          eq(dispatch.id, input.id),
          eq(dispatch.companyId, ctx.companyId),
          isNull(dispatch.deletedAt),
        ),
      });
      if (!d) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Dispatch not found" });
      }
      if (d.status !== "draft" && d.status !== "reserved") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Bundles can only be removed in draft or reserved status",
        });
      }

      const existingItem = await ctx.db.query.dispatchItem.findFirst({
        where: and(
          eq(dispatchItem.companyId, ctx.companyId),
          eq(dispatchItem.dispatchId, d.id),
          eq(dispatchItem.bundleId, input.bundleId),
        ),
      });
      if (!existingItem) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Bundle not in this dispatch" });
      }

      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      const statements: SqliteBatchItem[] = [
        // Q36: a request still waiting for this row is moot once it is off the dispatch.
        withdrawOffBandStatement(ctx.db, ctx.companyId, { itemId: existingItem.id }, seq, clockNow(), "the bundle came off the dispatch."),
        ctx.db
          .delete(dispatchItem)
          .where(
            and(
              eq(dispatchItem.companyId, ctx.companyId),
              eq(dispatchItem.dispatchId, d.id),
              eq(dispatchItem.bundleId, input.bundleId),
            ),
          ),
      ];

      if (d.status === "reserved") {
        const b = await ctx.db.query.bundle.findFirst({
          where: and(eq(bundle.id, input.bundleId), eq(bundle.companyId, ctx.companyId)),
        });
        // Only release a hold that belongs to this dispatch (audit S6): the
        // bundle may be held by another dispatch that also lists it.
        if (b && b.status === "reserved" && b.currentDispatchId === d.id) {
          statements.push(
            ctx.db
              .update(bundle)
              .set({ status: "available", currentDispatchId: null, serverSeq: seq })
              .where(
                and(
                  eq(bundle.companyId, ctx.companyId),
                  eq(bundle.id, b.id),
                  eq(bundle.status, "reserved"),
                  eq(bundle.currentDispatchId, d.id),
                ),
              ),
            ctx.db.insert(bundleStatusEvent).values({
              id: crypto.randomUUID(),
              companyId: ctx.companyId,
              bundleId: b.id,
              fromStatus: "reserved",
              toStatus: "available",
              reason: "dispatch.removeBundle",
              actorId: ctx.session.user.id,
              dispatchId: d.id,
            }),
          );
        }
      }

      statements.push(
        auditInsert(
          { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
          {
            action: "dispatch.removeBundle",
            subjectType: "dispatch",
            subjectId: d.id,
            meta: { bundleId: input.bundleId, dispatchStatus: d.status },
          },
        ),
      );

      await atomicBatch(ctx.db, statements);
      return { success: true };
    }),

  reserve: actionProcedure("dispatch.reserve")
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const d = await ctx.db.query.dispatch.findFirst({
        where: and(
          eq(dispatch.id, input.id),
          eq(dispatch.companyId, ctx.companyId),
          isNull(dispatch.deletedAt),
        ),
      });
      if (!d) throw new TRPCError({ code: "NOT_FOUND", message: "Dispatch not found" });
      assertDispatchTransition(d.status, "reserved");

      const items = await ctx.db
        .select({ bundleId: dispatchItem.bundleId })
        .from(dispatchItem)
        .where(
          and(eq(dispatchItem.companyId, ctx.companyId), eq(dispatchItem.dispatchId, d.id)),
        );

      if (items.length === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Cannot reserve an empty dispatch",
        });
      }

      const bundleIds = items.map((i) => i.bundleId);
      const bundles = await mapInChunks(bundleIds, (ids) =>
        ctx.db
          .select()
          .from(bundle)
          .where(and(eq(bundle.companyId, ctx.companyId), inArray(bundle.id, ids))),
      );

      await assertDispatchAgeing(ctx.db, ctx.companyId, bundleIds);
      // XE QA (review B1): a bundle put on quality hold while on the draft does not reserve.
      await assertNoQaHold(ctx.db, ctx.companyId, bundleIds);
      // FCMS sold history (`historical`) is never reserved, whatever its status reads.
      const notAvailable = bundles.filter((b) => b.status !== "available" || b.historical);
      if (notAvailable.length > 0) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `Cannot reserve: ${notAvailable.length} bundle(s) no longer available (${notAvailable
            .slice(0, 3)
            .map((b) => `${b.serial}=${b.historical ? "sold history" : b.status}`)
            .join(", ")}${notAvailable.length > 3 ? "…" : ""})`,
        });
      }

      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);

      // Dispatch first; the bundle holds only apply if that exact write landed
      // (a softDelete or cancel that won the race leaves server_seq != seq).
      const statements: SqliteBatchItem[] = [
        ctx.db
          .update(dispatch)
          .set({ status: "reserved", serverSeq: seq })
          .where(dispatchInStatus(ctx.companyId, d.id, dispatchStatusesInto("reserved"))),
      ];
      for (const ids of chunk(bundleIds, GUARDED_IN_CHUNK)) {
        statements.push(
          ctx.db
            .update(bundle)
            .set({ status: "reserved", currentDispatchId: d.id, serverSeq: seq })
            .where(
              and(
                eq(bundle.companyId, ctx.companyId),
                inArray(bundle.id, ids),
                eq(bundle.status, "available"),
                dispatchIsHeld(ctx.db, ctx.companyId, d.id, seq),
              ),
            ),
        );
      }
      pushChunkedInserts(
        statements,
        (rows) => ctx.db.insert(bundleStatusEvent).values(rows),
        bundleIds.map((bid) => ({
          id: crypto.randomUUID(),
          companyId: ctx.companyId,
          bundleId: bid,
          fromStatus: "available" as const,
          toStatus: "reserved" as const,
          reason: "dispatch.reserve",
          actorId: ctx.session.user.id,
          dispatchId: d.id,
        })),
      );
      statements.push(
        auditInsert(
          { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
          {
            action: "dispatch.reserve",
            subjectType: "dispatch",
            subjectId: d.id,
            meta: { itemCount: items.length },
          },
        ),
        // Review m6: none went onto a trolley since the read.
        ...dispatchAgeingGuardStatements(ctx.db, ctx.companyId, bundleIds),
        // XE QA (review B1): and no quality hold landed since the read.
        ...(await qaHoldGuardStatements(ctx.db, ctx.companyId, bundleIds)),
      );
      try {
        await atomicBatch(ctx.db, statements);
      } catch (e) {
        if (isAgeingAbort(e)) await assertDispatchAgeing(ctx.db, ctx.companyId, bundleIds);
        if (isQaAbort(e)) {
          await assertNoQaHold(ctx.db, ctx.companyId, bundleIds);
          throw new TRPCError({ code: "CONFLICT", message: "This dispatch changed meanwhile. Reload and try again." });
        }
        throw e;
      }
      return { success: true };
    }),

  unreserve: actionProcedure("dispatch.reserve")
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const d = await ctx.db.query.dispatch.findFirst({
        where: and(
          eq(dispatch.id, input.id),
          eq(dispatch.companyId, ctx.companyId),
          isNull(dispatch.deletedAt),
        ),
      });
      if (!d) throw new TRPCError({ code: "NOT_FOUND", message: "Dispatch not found" });
      assertDispatchTransition(d.status, "draft");

      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      const { statements, releasedCount } = await releaseStatements(ctx, d.id, seq, "dispatch.unreserve");
      statements.push(
        ctx.db
          .update(dispatch)
          .set({ status: "draft", serverSeq: seq })
          .where(dispatchInStatus(ctx.companyId, d.id, dispatchStatusesInto("draft"))),
        auditInsert(
          { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
          {
            action: "dispatch.unreserve",
            subjectType: "dispatch",
            subjectId: d.id,
            meta: { itemCount: releasedCount },
          },
        ),
      );

      await atomicBatch(ctx.db, statements);
      return { success: true };
    }),

  /**
   * Complete = the delivery note (ADR-004): stock out, timestamp, PL number from the plant's book
   * (once), the v2 packing list snapshot, and order lines' dispatched kg. If a linked order line
   * would go past ordered + the customer's tolerance without an approved `dispatch_overdraw`
   * request, nothing is written except that request, and the call fails PRECONDITION_FAILED
   * (Review Focus 5). The same rule sits in the completing UPDATE's WHERE (`overdrawGuard`), and a
   * trailing abort statement makes the batch all-or-nothing, so a race cannot slip past it.
   */
  complete: actionProcedure("dispatch.complete")
    .input(
      z.object({
        id: z.string(),
        overdrawNote: z.string().trim().max(500).optional(),
        /** FP-PK-12: required to complete a dispatch loaded over its vehicle capacity. */
        capacityOverrideReason: z.string().trim().min(1).max(500).optional(),
        /**
         * arch 52: the time the truck really left (epoch ms), for a packing list entered late because
         * the line or the internet was down. At most 72 h back, never in the future; needs `lateReason`
         * and a second person's approval (`dispatch_late_entry`) of exactly this time.
         */
        occurredAt: z.number().int().positive().optional(),
        lateReason: z.string().trim().max(LATE_REASON_MAX).optional(),
        /** "Setting up": the person was asked about dies whose owner is not named yet (`meta.confirmFor`) and said yes. */
        confirmUnknownOwner: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      assertOwnerAnswerByPerson(ctx, input.confirmUnknownOwner);
      // arch 52: never in the future, checked first. The 72 hours and the reason are checked when a
      // request opens (`askLateEntry`): an approval for exactly this time stands after the 72 hours
      // run out (review finding 1).
      if (input.occurredAt !== undefined) {
        const gate = lateDispatchGate(input.occurredAt, input.lateReason ?? "", clockNow().getTime());
        if (gate.kind === "future") throw new TRPCError({ code: "BAD_REQUEST", message: "The dispatch time can't be in the future." });
      } else if (input.lateReason) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "A late reason needs the time the truck left." });
      }
      const d = await ctx.db.query.dispatch.findFirst({
        where: and(
          eq(dispatch.id, input.id),
          eq(dispatch.companyId, ctx.companyId),
          isNull(dispatch.deletedAt),
        ),
      });
      if (!d) throw new TRPCError({ code: "NOT_FOUND", message: "Dispatch not found" });
      assertDispatchTransition(d.status, "completed");

      const items = await ctx.db
        .select({ bundleId: dispatchItem.bundleId })
        .from(dispatchItem)
        .where(
          and(eq(dispatchItem.companyId, ctx.companyId), eq(dispatchItem.dispatchId, d.id)),
        );

      if (items.length === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Cannot complete an empty dispatch",
        });
      }
      // BACKLOG 70: the packing list and the e-way bill name the truck. No vehicle, no dispatch
      // (read here, and in the completing UPDATE below for a header cleared meanwhile).
      if (!d.vehicleNo?.trim()) throw new TRPCError({ code: "PRECONDITION_FAILED", message: NO_VEHICLE });

      const bundleIds = items.map((i) => i.bundleId);
      const bundles = await mapInChunks(bundleIds, (ids) =>
        ctx.db
          .select()
          .from(bundle)
          .where(
            and(
              eq(bundle.companyId, ctx.companyId),
              inArray(bundle.id, ids),
              eq(bundle.currentDispatchId, d.id),
            ),
          ),
      );
      const notReservedHere = bundles.filter((b) => b.status !== "reserved");
      if (bundles.length !== bundleIds.length || notReservedHere.length > 0) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Cannot complete: one or more bundles are no longer reserved for this dispatch",
        });
      }
      await assertDispatchAgeing(ctx.db, ctx.companyId, bundleIds);
      // XE QA (review B1): a bundle on quality hold never leaves (late entry and the phone come here too).
      await assertNoQaHold(ctx.db, ctx.companyId, bundleIds);
      // A bundle that went into a reallocation request after it was scanned can't leave until the
      // request is decided (read here, and in the completing UPDATE below).
      const pendingHere = await bundlesPendingReallocation(ctx.db, ctx.companyId, bundleIds);
      if (pendingHere.size > 0) {
        const serials = bundles.filter((b) => pendingHere.has(b.id)).map((b) => b.serial);
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${serials.join(", ")} ${serials.length === 1 ? "is" : "are"} waiting on a reallocation approval. Decide it or take ${serials.length === 1 ? "it" : "them"} off the dispatch.`,
        });
      }

      // FP-PK-12: over the vehicle's capacity completes only with a reason (audited).
      const loadedG = d.truckId ? await dispatchLoadG(ctx.db, ctx.companyId, d.id) : bundles.reduce((sum, b) => sum + b.weightG, 0);
      const capacity = dispatchCapacity(loadedG, d.vehicleCapacityG);
      if (capacity.state === "over" && !input.capacityOverrideReason) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Loaded ${kgText(loadedG)} kg is ${kgText(capacity.overG)} kg over the vehicle's ${kgText(capacity.capacityG ?? 0)} kg. Give a reason to complete.`,
        });
      }
      const capacityOverrideReason = capacity.state === "over" ? input.capacityOverrideReason! : null;

      // FP-OP-17: a bundle held for another customer's open line can't leave on this dispatch (the
      // dispatch's customer changed after the scan, or a hold slipped in). Read here and in the UPDATE.
      const holdsHere = await holdsOf(ctx.db, ctx.companyId, bundleIds);
      const foreign = [...holdsHere.values()].filter((h) => heldForOrderBlock(h, d.customerId));
      if (foreign.length > 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: foreign.map((h) => `${h.serial}: ${heldForOrderBlock(h, d.customerId)!.reason}`).join("; "),
        });
      }
      // The die's owner may have been filled in, or an exception closed, after the bundle was let on.
      const owners = await refuseOtherOwnersDies(ctx.db, ctx.companyId, { dispatchId: d.id, customerId: d.customerId, load: bundles, confirmUnknownOwner: input.confirmUnknownOwner });

      // Spec S-2: the link is decided again now, so kg that leave for a customer with an open line
      // for the section meet the order (an order entered after the scan, a reopened order).
      const relink = await relinkOpen(ctx.db, ctx.companyId, d);
      if (relink.statements.length > 0) {
        const relinkSeq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
        await atomicBatch(ctx.db, [
          ...relink.statements,
          ctx.db
            .update(dispatch)
            .set({ serverSeq: relinkSeq })
            .where(dispatchInStatus(ctx.companyId, d.id, EDITABLE_DISPATCH)),
        ]);
        await auditRelink(ctx, d.id, "complete", await relinkLanded(ctx.db, ctx.companyId, d.id, relink));
      }

      // arch 52: a late entry's time is asked of a second person now (so it goes out with any other
      // request this Complete opens), and refused at the end until approved.
      const late =
        input.occurredAt !== undefined
          ? await askLateEntry(ctx, d, input.occurredAt, input.lateReason ?? "", await lateLoadOf(bundles))
          : null;

      // Q36 decided: every off-band row approved for the line it is on now (asked here when nobody had).
      // Review 6: the linked lines' newest server_seq is read first; an order-line edit after it (a new
      // kg/12ft) fails the write below, and the abort reads the rows again and asks.
      const linesSeqAtRead = await linkedLinesSeq(ctx.db, ctx.companyId, d.id);
      await refuseOffBand(ctx, d, await offBandStates(ctx.db, ctx.companyId, await offBandRows(ctx.db, ctx.companyId, d.id)));

      // Review Focus 5: order lines past ordered + tolerance need an approved override.
      const toleranceBp = await dispatchTolerance(ctx.db, ctx.companyId, d.customerId);
      const overdraw = await dispatchOverdraw(ctx.db, ctx.companyId, d.id, toleranceBp);
      if (overdraw.some((l) => !l.covered)) {
        await refuseOverdraw(ctx, d, overdraw, toleranceBp, input.overdrawNote);
      }

      if (late && !late.approvedId) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Entered late: a second person has to approve the dispatch time before this dispatch can complete.",
        });
      }

      const userId = ctx.session.user.id;
      // arch 52: a late entry completes at the time the truck left (the ledger posts then too).
      const completedAt = late ? new Date(input.occurredAt!) : clockNow();
      // The PL number is assigned here, once (spec P7 PL book); never client-side.
      const plNumber = d.plNumber ?? (await nextDocNumber(ctx.db, ctx.companyId, "pl", completedAt, userId)).number;
      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);

      const { plId, statements: packingListStatements } = await packingListWriteBatch(ctx.db, {
        companyId: ctx.companyId,
        dispatchRow: { ...d, status: "completed", completedAt },
        plNumber,
        session: ctx.session,
        impersonation: ctx.impersonation,
      });

      // The dispatch UPDATE runs first; the abort right after it fails the whole batch unless that
      // exact write landed (completedBySeq), so a completion that lost a race or met an unapproved
      // overdraw at write time changes nothing at all.
      const landed = completedBySeq(ctx.db, ctx.companyId, d.id, seq);
      const statements: SqliteBatchItem[] = [
        ctx.db
          .update(dispatch)
          .set({
            status: "completed",
            completedBy: userId,
            completedAt,
            plNumber,
            capacityOverrideReason,
            ...(late ? { lateEntry: true, lateEntryReason: late.reason, lateEntryApprovalId: late.approvedId } : {}),
            serverSeq: seq,
          })
          .where(
            and(
              dispatchInStatus(ctx.companyId, d.id, dispatchStatusesInto("completed")),
              sql`trim(coalesce(${dispatch.vehicleNo}, '')) <> ''`,
              overdrawGuard(ctx.companyId, d.id, toleranceBp),
              // Q36: a row that became off band after the read (a link) opened a request: not now.
              noPendingOffBandSql(ctx.companyId, d.id),
              // Review 6: and no linked order line was edited since the off-band read.
              sql`${linkedLinesSeqSql(ctx.companyId, d.id)} <= ${linesSeqAtRead}`,
              noUnlinkedWithOpenLine(ctx.companyId, d.id),
              sql`not exists (select 1 from dispatch_item pdi where pdi.company_id = ${ctx.companyId} and pdi.dispatch_id = ${d.id} and ${pendingReallocationOf(ctx.companyId, sql`pdi.bundle_id`)})`,
              withinCapacityOrReason(ctx.companyId, d.id, capacityOverrideReason),
              late?.approvedId
                ? sql`exists (select 1 from approval la where la.id = ${late.approvedId} and la.company_id = ${ctx.companyId} and la.status = 'approved' and la.decided_at >= ${clockNow().getTime() - LATE_APPROVAL_LIFE_MS})`
                : undefined,
              sql`not ${dispatchHasForeignHoldSql(ctx.companyId, d.id, d.customerId)}`,
              // And no die's owner or exception changed since the owner check.
              sql`${dieOwnersStampSql(ctx.companyId, d.id, bundles)} = ${owners.stamp}`,
            ),
          ),
        batchAbortUnless(ctx.db, "packing_list_line", landed),
        // FP-OP-17: the holds of the bundles leaving now end here (audited `order.release`, reason dispatched).
        ...(await releaseOnDispatchStatements(ctx, { id: d.id, code: d.code }, bundleIds, seq)),
      ];
      for (const ids of chunk(bundleIds, GUARDED_IN_CHUNK)) {
        statements.push(
          ctx.db
            .update(bundle)
            .set({
              status: "dispatched",
              serverSeq: seq,
              // The bundle now counts as produced for the line it was dispatched against, and for no
              // line when it left unlinked (it went to someone else, not to the line it was packed for).
              salesOrderLineId: sql`(select di.sales_order_line_id from dispatch_item di where di.company_id = ${ctx.companyId} and di.dispatch_id = ${d.id} and di.bundle_id = ${bundle.id})`,
            })
            .where(
              and(
                eq(bundle.companyId, ctx.companyId),
                inArray(bundle.id, ids),
                eq(bundle.status, "reserved"),
                eq(bundle.currentDispatchId, d.id),
                landed,
              ),
            ),
        );
      }
      pushChunkedInserts(
        statements,
        (rows) => ctx.db.insert(bundleStatusEvent).values(rows),
        bundleIds.map((bid) => ({
          id: crypto.randomUUID(),
          companyId: ctx.companyId,
          bundleId: bid,
          fromStatus: "reserved" as const,
          toStatus: "dispatched" as const,
          reason: "dispatch.complete",
          actorId: userId,
          dispatchId: d.id,
        })),
      );
      statements.push(
        // Bundles added (and reserved) after our read are not on the packing
        // list: unlist and release them, but only if our completion landed.
        ctx.db
          .delete(dispatchItem)
          .where(
            and(
              eq(dispatchItem.companyId, ctx.companyId),
              eq(dispatchItem.dispatchId, d.id),
              inArray(
                dispatchItem.bundleId,
                ctx.db
                  .select({ id: bundle.id })
                  .from(bundle)
                  .where(
                    and(
                      eq(bundle.companyId, ctx.companyId),
                      eq(bundle.currentDispatchId, d.id),
                      eq(bundle.status, "reserved"),
                    ),
                  ),
              ),
              landed,
            ),
          ),
        ctx.db
          .update(bundle)
          .set({ status: "available", currentDispatchId: null, serverSeq: seq })
          .where(
            and(
              eq(bundle.companyId, ctx.companyId),
              eq(bundle.currentDispatchId, d.id),
              eq(bundle.status, "reserved"),
              landed,
            ),
          ),
        // DN = the stock-out (ADR-004): − bundle kg at each dispatched bundle's location.
        dispatchRows(
          { db: ctx.db, companyId: ctx.companyId, userId, seq, postedAt: completedAt },
          { dispatchId: d.id, guard: landed },
        ),
        // Orders with a line on this dispatch are now dispatching.
        ctx.db
          .update(salesOrder)
          .set({ status: "dispatching", statusChangedAt: completedAt, statusChangedBy: userId, serverSeq: seq })
          .where(
            and(
              eq(salesOrder.companyId, ctx.companyId),
              inArray(salesOrder.status, ["booking", "confirmed"]),
              sql`${salesOrder.id} in (select l.sales_order_id from sales_order_line l join dispatch_item di on di.sales_order_line_id = l.id and di.company_id = ${ctx.companyId} where l.company_id = ${ctx.companyId} and di.dispatch_id = ${d.id})`,
              landed,
            ),
          ),
        // An override request left open is moot once the dispatch completed within what was allowed.
        withdrawOverdrawRequests(ctx.db, ctx.companyId, d.id, seq, completedAt, "the dispatch completed without needing this override.", landed),
        ...packingListStatements,
        ...(capacityOverrideReason
          ? [
              auditInsert(
                { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
                {
                  action: "dispatch.capacity_override",
                  subjectType: "dispatch",
                  subjectId: d.id,
                  meta: { loadedG, capacityG: capacity.capacityG, overG: capacity.overG, reason: capacityOverrideReason },
                },
              ),
            ]
          : []),
        ...ownerUnknownAudits(ctx, d, owners.confirmed, "complete"),
        auditInsert(
          { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
          {
            action: "dispatch.complete",
            subjectType: "dispatch",
            subjectId: d.id,
            meta: {
              itemCount: items.length,
              plNumber,
              ...(late ? { lateEntry: { occurredAt: input.occurredAt, reason: late.reason, approvalId: late.approvedId } } : {}),
            },
          },
        ),
      );
      // XE QA (review B1): a quality hold placed after the read fails the completion whole.
      statements.push(...(await qaHoldGuardStatements(ctx.db, ctx.companyId, bundleIds)));

      try {
        await atomicBatch(ctx.db, statements);
      } catch (e) {
        if (isQaAbort(e)) {
          await assertNoQaHold(ctx.db, ctx.companyId, bundleIds);
          throw new TRPCError({ code: "CONFLICT", message: "Bundles on this dispatch changed. Reload and try again." });
        }
        if (!isBatchAbort(e, "packing_list_line")) throw e;
        // Our completion did not land. Say why: the dispatch moved on, an overdraw appeared
        // (another dispatch completed against the same line, or a link was added), or bundles changed.
        const now = await ctx.db.query.dispatch.findFirst({
          where: and(eq(dispatch.id, d.id), eq(dispatch.companyId, ctx.companyId), isNull(dispatch.deletedAt)),
        });
        if (!now || now.status !== "reserved") {
          throw new TRPCError({
            code: "CONFLICT",
            message: `This dispatch changed while completing${now ? ` (now ${now.status})` : ""}. Reload and check it.`,
          });
        }
        if (!now.vehicleNo?.trim()) throw new TRPCError({ code: "PRECONDITION_FAILED", message: NO_VEHICLE });
        // A die's owner filled in, or an exception closed, while completing.
        await refuseOtherOwnersDies(ctx.db, ctx.companyId, { dispatchId: d.id, customerId: d.customerId, load: bundles, confirmUnknownOwner: input.confirmUnknownOwner });
        await refuseOffBand(ctx, d, await offBandStates(ctx.db, ctx.companyId, await offBandRows(ctx.db, ctx.companyId, d.id)));
        const again = await dispatchOverdraw(ctx.db, ctx.companyId, d.id, toleranceBp);
        if (again.some((l) => !l.covered)) {
          await refuseOverdraw(ctx, d, again, toleranceBp, input.overdrawNote);
        }
        // Review round 3 m-4: an order saved for this customer while completing (the write-time
        // `noUnlinkedWithOpenLine` guard) is said as such; Complete again links the bundles to it.
        const [{ clear } = { clear: 1 }] = await ctx.db
          .select({ clear: sql<number>`${noUnlinkedWithOpenLine(ctx.companyId, d.id)}` })
          .from(company)
          .where(eq(company.id, ctx.companyId));
        if (!Number(clear)) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "An order for this customer was saved while completing. Open the dispatch again and press Complete to link the bundles to it.",
          });
        }
        // m-2: the vehicle capacity was lowered while completing; now it is over and needs a reason.
        const nowCapacity = dispatchCapacity(await dispatchLoadG(ctx.db, ctx.companyId, d.id), now.vehicleCapacityG);
        if (!capacityOverrideReason && nowCapacity.state === "over") {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `Loaded ${kgText(nowCapacity.loadedG)} kg is ${kgText(nowCapacity.overG)} kg over the vehicle's ${kgText(nowCapacity.capacityG ?? 0)} kg. Give a reason to complete.`,
          });
        }
        // Check N6: an order line saved while completing (review 6's guard) that put no row off band.
        if ((await linkedLinesSeq(ctx.db, ctx.companyId, d.id)) > linesSeqAtRead) {
          throw new TRPCError({ code: "CONFLICT", message: ORDER_EDITED });
        }
        throw new TRPCError({ code: "CONFLICT", message: "Bundles on this dispatch changed. Reload and try again." });
      }
      return { success: true as const, plNumber, packingListId: plId };
    }),

  cancel: actionProcedure("dispatch.cancel")
    .input(z.object({ id: z.string(), reason: z.string().nullable().optional() }))
    .mutation(async ({ ctx, input }) => {
      const d = await ctx.db.query.dispatch.findFirst({
        where: and(
          eq(dispatch.id, input.id),
          eq(dispatch.companyId, ctx.companyId),
          isNull(dispatch.deletedAt),
        ),
      });
      if (!d) throw new TRPCError({ code: "NOT_FOUND", message: "Dispatch not found" });
      assertDispatchTransition(d.status, "cancelled");

      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      // Always release, even from draft: a reserve may land between our read
      // and this batch.
      const { statements, releasedCount } = await releaseStatements(
        ctx,
        d.id,
        seq,
        input.reason ?? "dispatch.cancel",
      );
      statements.push(
        ctx.db
          .update(dispatch)
          .set({ status: "cancelled", serverSeq: seq })
          .where(dispatchInStatus(ctx.companyId, d.id, dispatchStatusesInto("cancelled"))),
        withdrawOverdrawRequests(
          ctx.db,
          ctx.companyId,
          d.id,
          seq,
          clockNow(),
          "the dispatch was cancelled.",
          dispatchLandedAs(ctx.db, ctx.companyId, d.id, seq, "cancelled"),
        ),
        auditInsert(
          { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
          {
            action: "dispatch.cancel",
            subjectType: "dispatch",
            subjectId: d.id,
            meta: { fromStatus: d.status, releasedCount, reason: input.reason ?? null },
          },
        ),
      );

      await atomicBatch(ctx.db, statements);
      return { success: true };
    }),

  softDelete: actionProcedure("dispatch.delete")
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const d = await ctx.db.query.dispatch.findFirst({
        where: and(
          eq(dispatch.id, input.id),
          eq(dispatch.companyId, ctx.companyId),
          isNull(dispatch.deletedAt),
        ),
      });
      if (!d) throw new TRPCError({ code: "NOT_FOUND", message: "Dispatch not found" });
      if (d.status === "reserved") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Release the held stock first" });
      }
      if (d.status !== "draft" && d.status !== "cancelled") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Only draft or cancelled dispatches can be deleted",
        });
      }

      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      await atomicBatch(ctx.db, [
        ctx.db
          .update(dispatch)
          .set({ deletedAt: new Date(), serverSeq: seq })
          // A concurrent reserve must not leave held stock on a deleted dispatch.
          .where(dispatchInStatus(ctx.companyId, d.id, ["draft", "cancelled"])),
        // An override request left open (completion refused, then released) is moot once deleted.
        withdrawOverdrawRequests(
          ctx.db,
          ctx.companyId,
          d.id,
          seq,
          clockNow(),
          "the dispatch was deleted.",
          exists(
            ctx.db
              .select({ one: sql`1` })
              .from(dispatch)
              .where(
                and(
                  eq(dispatch.companyId, ctx.companyId),
                  eq(dispatch.id, d.id),
                  eq(dispatch.serverSeq, seq),
                  sql`${dispatch.deletedAt} is not null`,
                ),
              ),
          ),
        ),
        auditInsert(
          { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
          {
            action: "dispatch.delete",
            subjectType: "dispatch",
            subjectId: d.id,
            meta: { fromStatus: d.status },
          },
        ),
      ]);
      return { success: true };
    }),
});
