import { TRPCError } from "@trpc/server";
import { and, count, desc, eq, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import { user } from "@orrn/db/schema/auth";
import { approval, approvalKinds, approvalStatuses } from "@orrn/db/schema/approval";

import { loadApprovalFacts } from "../lib/approvalFacts";
import { APPROVAL_APPLIERS, APPROVAL_PREPARERS, explainApplyAbort } from "../lib/approvalApply";
import { APPROVAL_KIND_MODULE, assertModule } from "../lib/moduleGate";
import { atomicBatch } from "../lib/atomic";
import { now as clockNow } from "../lib/clock";
import { auditInsertGuarded } from "../lib/audit";
import { canAny, PURCHASE_READ_ACTIONS } from "../lib/permissions";
import { holdsOrderPrice } from "../lib/pricingKit";
import { kindsRoleMayDecide, loadApprovalRules, mayDecide } from "../lib/approverRules";
import { nextCompanySeq } from "../lib/sequence";
import { companyProcedure, router } from "../index";

const requester = alias(user, "approval_requester");
/** Review finding 3: who wrote the request's note when it is not the requester (meta.noteById). */
const noteAuthor = alias(user, "approval_note_author");

/** dc_note meta keys anyone may see (no weights or money: rate = amount ÷ kg). */
const DC_NOTE_PUBLIC_META = ["number", "lotId", "lotNumber", "type", "reason"] as const;
const decider = alias(user, "approval_decider");

/**
 * Second-person sign-off for plant submits (spec P9 "approve"). Requests are
 * opened by the plant modules (lib/approval.ts) inside their own batch; this
 * router lists them and records the decision.
 */
export const approvalRouter = router({
  /**
   * Tenant-scoped list, newest first, paginated by limit/offset with `total`
   * and `nextOffset` (null on the last page). Reads are open to every role.
   */
  list: companyProcedure
    .input(
      z.object({
        status: z.enum(approvalStatuses).optional(),
        kind: z.enum(approvalKinds).optional(),
        /** Only the requests about one record (a melt's correction requests, a cast's close). */
        subjectId: z.string().min(1).max(64).optional(),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
      }),
    )
    .query(async ({ ctx, input }) => {
      const conditions: (SQL | undefined)[] = [eq(approval.companyId, ctx.companyId)];
      if (input.status) conditions.push(eq(approval.status, input.status));
      if (input.kind) conditions.push(eq(approval.kind, input.kind));
      if (input.subjectId) conditions.push(eq(approval.subjectId, input.subjectId));
      const where = and(...conditions);
      const items = await ctx.db
        .select({
          id: approval.id,
          kind: approval.kind,
          subjectId: approval.subjectId,
          status: approval.status,
          requestNote: approval.requestNote,
          meta: approval.meta,
          requestedBy: approval.requestedBy,
          requestedByName: requester.name,
          noteByName: noteAuthor.name,
          decidedBy: approval.decidedBy,
          decidedByName: decider.name,
          decidedAt: approval.decidedAt,
          note: approval.note,
          createdAt: approval.createdAt,
        })
        .from(approval)
        .leftJoin(requester, eq(requester.id, approval.requestedBy))
        .leftJoin(noteAuthor, sql`${noteAuthor.id} = json_extract(${approval.meta}, '$.noteById')`)
        .leftJoin(decider, eq(decider.id, approval.decidedBy))
        .where(where)
        .orderBy(desc(approval.createdAt), desc(approval.id))
        .limit(input.limit)
        .offset(input.offset);
      // Defence in depth: whatever a dc_note request carries, callers who cannot read purchase
      // figures see only its number, lot and type (and not the free-text note).
      // XE ADM #78: whether the caller may decide each row under the plant's approver rules (the
      // threshold reads the request's own meta), so the screens offer Approve only where it would land.
      const rules = await loadApprovalRules(ctx.db, ctx.companyId);
      // XE-PRICE B2: a line override (an order-line rate) is decided only by a holder of order.price.
      const priceOk = holdsOrderPrice(ctx.role);
      const withDecide = items.map((item) => ({
        ...item,
        canDecide:
          item.status === "pending" &&
          mayDecide(ctx.role, item.kind, item.meta, rules) &&
          (priceOk || !(item.kind === "price_change" && (item.meta as { rateKind?: unknown } | null)?.rateKind === "line")),
      }));
      const purchaseReader = canAny({ company: { role: ctx.role }, isPlatformAdmin: false, platformRole: null }, PURCHASE_READ_ACTIONS);
      const visible = purchaseReader
        ? withDecide
        : withDecide.map((item) =>
            item.kind === "dc_note"
              ? {
                  ...item,
                  requestNote: null,
                  meta: Object.fromEntries(DC_NOTE_PUBLIC_META.filter((k) => k in (item.meta ?? {})).map((k) => [k, item.meta[k]])),
                }
              : item,
          );
      const [totalRow] = await ctx.db.select({ n: count() }).from(approval).where(where);
      const total = totalRow?.n ?? 0;
      const next = input.offset + items.length;
      return { items: visible, total, limit: input.limit, offset: input.offset, nextOffset: next < total ? next : null };
    }),

  /**
   * The live facts behind one request (owner tour, BACKLOG 89): for a bundle move, where each bundle is
   * now and whether the decision would move it; for a die tier change, the copy's tier, band and last
   * reading now. Open to every role like `list` (ids, names, kg and numbers; never money). Null for
   * kinds whose meta already says everything.
   */
  facts: companyProcedure.input(z.object({ id: z.string().min(1).max(64) })).query(async ({ ctx, input }) => {
    const [row] = await ctx.db
      .select({ kind: approval.kind, subjectId: approval.subjectId, meta: approval.meta })
      .from(approval)
      .where(and(eq(approval.id, input.id), eq(approval.companyId, ctx.companyId)))
      .limit(1);
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Not found" });
    return loadApprovalFacts(ctx.db, ctx.companyId, row);
  }),

  /**
   * Approve or reject a pending request. Only the approver roles for its kind
   * may decide, never the requester; a decided request is BAD_REQUEST. The
   * UPDATE is conditional on `pending`, and the audit row is written only if
   * this request's write landed, so two racing approvers produce one decision.
   * Kinds with an apply hook (lib/approvalApply.ts) write their effect in the same
   * batch, guarded the same way.
   */
  decide: companyProcedure
    // Final explore L13: a role that approves no kind at all is refused before its input is read
    // (403, not 400 for a malformed body); the per-kind check below still runs.
    .use(async ({ ctx, next }) => {
      // XE ADM #78: under the plant's approver rules (a role a rule names counts; none = built-in).
      if (kindsRoleMayDecide(ctx.role, await loadApprovalRules(ctx.db, ctx.companyId)).length === 0) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You don't have permission to do that" });
      }
      return next({ ctx });
    })
    .input(
      z.object({
        id: z.string().min(1).max(64),
        decision: z.enum(["approved", "rejected"]),
        note: z.string().trim().max(500).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .select()
        .from(approval)
        .where(and(eq(approval.id, input.id), eq(approval.companyId, ctx.companyId)))
        .limit(1);
      if (!row) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Not found" });
      }
      // FP-PF-07: deciding writes the kind's module rows (a cast close, a D/C note), so that module
      // must be on, as for the module's own mutations.
      await assertModule(ctx, APPROVAL_KIND_MODULE[row.kind]);
      if (!mayDecide(ctx.role, row.kind, row.meta ?? null, await loadApprovalRules(ctx.db, ctx.companyId))) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You don't have permission to do that" });
      }
      // XE-PRICE review B2: a line override is an order-line rate, decided only by an approver who
      // also holds order.price (owner, manager). A master-rate change keeps its approvers.
      if (row.kind === "price_change" && (row.meta as { rateKind?: unknown } | null)?.rateKind === "line" && !holdsOrderPrice(ctx.role)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You don't have permission to do that" });
      }
      const userId = ctx.session.user.id;
      if (row.requestedBy === userId) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Someone else has to approve your request" });
      }
      if (row.status !== "pending") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This request was already decided" });
      }

      const serverSeq = await nextCompanySeq(ctx, ctx.companyId);
      // The plant clock (real time in production): check N3 measures a late approval's age from it.
      const decidedAt = clockNow();
      const note = input.note ? input.note : null;
      const mine = and(
        eq(approval.id, row.id),
        eq(approval.companyId, ctx.companyId),
        eq(approval.serverSeq, serverSeq),
        eq(approval.status, input.decision),
      );

      // Kind-specific effect (e.g. die re-rank writes the tier), guarded to land only if this
      // decision did, in the same batch as the decision.
      const applyCtx = { db: ctx.db, companyId: ctx.companyId, userId, seq: serverSeq, decidedAt, session: ctx.session, impersonation: ctx.impersonation };
      const prepared = await APPROVAL_PREPARERS[row.kind]?.(applyCtx, { id: row.id, subjectId: row.subjectId, meta: row.meta ?? null }, input.decision);
      const apply = APPROVAL_APPLIERS[row.kind]?.(applyCtx, { id: row.id, subjectId: row.subjectId }, input.decision, prepared) ?? [];

      try {
        await atomicBatch(ctx.db, [
          ctx.db
            .update(approval)
            .set({ status: input.decision, decidedBy: userId, decidedAt, note, serverSeq })
            .where(
              and(eq(approval.id, row.id), eq(approval.companyId, ctx.companyId), eq(approval.status, "pending")),
            ),
          ...apply,
          auditInsertGuarded(
            ctx,
            {
              action: `approval.${input.decision}`,
              subjectType: "approval",
              subjectId: row.id,
              meta: { kind: row.kind, subjectId: row.subjectId, decision: input.decision, note },
            },
            { from: approval, where: mine },
          ),
        ]);
      } catch (e) {
        // An apply hook refused the effect at write time (e.g. a bori the foundry already melted).
        await explainApplyAbort(ctx.db, ctx.companyId, row, e);
        throw e;
      }

      const [landed] = await ctx.db
        .select({ id: approval.id })
        .from(approval)
        .where(mine)
        .limit(1);
      if (!landed) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This request was already decided" });
      }
      // XE-BILL (review S1): an approved invoice cancel that waits for the IRP is tried at once; the cron retries.
      if (row.kind === "invoice_cancel" && input.decision === "approved") {
        const [{ settleCancelNow }, { currentIrpAdapter }] = await Promise.all([import("../lib/billing/einvoiceFlow"), import("../lib/billing/irp")]);
        await settleCancelNow(ctx.db, ctx.companyId, row.subjectId, currentIrpAdapter(), decidedAt.getTime());
      }

      if (row.kind === "phantom_void" && input.decision === "approved") {
        const { cancelVoidedLabels } = await import("../lib/edge-v1");
        await cancelVoidedLabels(
          ctx.db,
          ctx.companyId,
          sql`select cl.bundle_id from count_line cl where cl.company_id = ${ctx.companyId} and cl.approval_id = ${row.id} and cl.resolution = 'voided'`,
        );
      }

      return { id: row.id, status: input.decision, decidedAt };
    }),
});
