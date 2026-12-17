/**
 * Bundles that come back after a completed dispatch (`dispatch.returns`, migration 0071).
 *
 * A return puts the named bundles back into available stock (+ kg on the ledger at the yard they are put
 * in) and marks their rows on the dispatch with the return's id. Every figure of dispatched weight (the
 * order's dispatched kg and baki, dispatch totals, Today, analytics, the sales register, the party's
 * portal) leaves marked rows out. What is NOT touched: the packing list (it says what left that day), the
 * PL number, the invoice, GST and any credit note; those are done by hand where the plant does them.
 *
 * The figures change on the day the bundles LEFT, because a return corrects that dispatch. The stock
 * ledger moves on the day they came back, because that is when the yard held them again.
 *
 * A returned bundle keeps its order line, so it shows as in stock for that order and the line's baki is
 * open again by its weight. The order's status is left alone: a closed order is not opened again.
 *
 * A wrong return is undone (whole, or some of its bundles) and recorded again; a return is never edited.
 * Undo is refused once a bundle has moved on (held, on another load, void, moved to another order ...),
 * because putting it back on the dispatch would then take it from someone else.
 */
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import { user } from "@orrn/db/schema/auth";
import { dispatch, dispatchItem, dispatchReturn } from "@orrn/db/schema/dispatch";
import { bundle, bundleStatusEvent } from "@orrn/db/schema/inventory";
import { salesOrder, salesOrderLine } from "@orrn/db/schema/sales";
import { location } from "@orrn/db/schema/stock";
import { normalizeSerial } from "@orrn/domain";

import { actionProcedure, router } from "../index";
import { openBundleRows } from "../lib/ageing";
import { atomicBatch, chunk, mapInChunks, pushChunkedInserts, type OrrnDb, type SqliteBatchItem } from "../lib/atomic";
import { auditInsert } from "../lib/audit";
import { now as clockNow } from "../lib/clock";
import { zonedWallMs } from "../lib/dayWindow";
import { ymdOfInstant } from "../lib/dispatchFigures";
import { clientRequestIdSchema } from "../lib/importReplay";
import { activeYard, dispatchReturnRows, dispatchReturnUndoRows } from "../lib/ledger";
import { companyFloor } from "../lib/orderLines";
import { batchAbortUnless, isBatchAbort } from "../lib/orders";
import { openHolds } from "../lib/qa";
import { bundlesPendingReallocation, pendingReallocationOf } from "../lib/reallocate";
import { lostReplayRace, openReplay, readReplay, replayMeta, type Replay } from "../lib/requestReplay";
import { lookupCodes } from "../lib/scan";
import { nextCompanySeq } from "../lib/sequence";

/** Bundles per call: what the dispatch page lists (`ITEMS_READ`). */
const MAX_RETURN_BUNDLES = 500;
/** Ids per guarded bundle UPDATE: its other bound values stay well under D1's 100. */
const BUNDLE_CHUNK = 60;

const id = z.string().min(1).max(64);
const reason = z.string().trim().min(3, "Say why, in a few words").max(500);
const bundleIds = z.array(id).min(1, "Pick at least one bundle").max(MAX_RETURN_BUNDLES);

const bad = (message: string) => new TRPCError({ code: "BAD_REQUEST", message });
const CHANGED = "These bundles changed meanwhile. Reload the dispatch and try again.";

const placeholders = (ids: readonly string[]) => sql.join(ids.map((i) => sql`${i}`), sql`, `);
const list = (serials: readonly string[]) => `${serials.slice(0, 5).join(", ")}${serials.length > 5 ? ` and ${serials.length - 5} more` : ""}`;

/** Each order's own share of a return, for its timeline: one load can carry several orders. */
function byOrder(rows: readonly { orderId: string | null; orderNumber: string | null; weightG: number }[]) {
  const orders = new Map<string, { id: string; number: string | null; bundles: number; weightG: number }>();
  for (const r of rows) {
    if (!r.orderId) continue;
    const o = orders.get(r.orderId) ?? { id: r.orderId, number: r.orderNumber, bundles: 0, weightG: 0 };
    orders.set(r.orderId, { ...o, bundles: o.bundles + 1, weightG: o.weightG + r.weightG });
  }
  return [...orders.values()];
}

async function completedDispatch(db: OrrnDb, companyId: string, dispatchId: string) {
  const row = await db.query.dispatch.findFirst({
    where: and(eq(dispatch.id, dispatchId), eq(dispatch.companyId, companyId), isNull(dispatch.deletedAt)),
  });
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Dispatch not found" });
  if (row.status !== "completed" || !row.completedAt) throw bad("Only bundles of a completed dispatch can be returned");
  return { ...row, completedAt: row.completedAt };
}

/** Everything recorded against one dispatch, newest first, with the bundles of each return that are still back. */
export async function returnsOfDispatch(db: OrrnDb, companyId: string, dispatchId: string) {
  const by = alias(user, "return_by");
  const undoer = alias(user, "return_undone_by");
  const [rows, items] = await Promise.all([
    db
      .select({
        id: dispatchReturn.id,
        returnedOn: dispatchReturn.returnedOn,
        reason: dispatchReturn.reason,
        /** As recorded; the bundles still back are in `items`. */
        bundles: dispatchReturn.bundles,
        weightG: dispatchReturn.weightG,
        createdAt: dispatchReturn.createdAt,
        createdByName: by.name,
        undoneAt: dispatchReturn.undoneAt,
        undoneByName: undoer.name,
        undoReason: dispatchReturn.undoReason,
      })
      .from(dispatchReturn)
      .leftJoin(by, eq(by.id, dispatchReturn.createdBy))
      .leftJoin(undoer, eq(undoer.id, dispatchReturn.undoneBy))
      .where(and(eq(dispatchReturn.companyId, companyId), eq(dispatchReturn.dispatchId, dispatchId)))
      .orderBy(desc(dispatchReturn.createdAt), desc(dispatchReturn.serverSeq)),
    db
      .select({ returnId: dispatchItem.returnId, bundleId: bundle.id, serial: bundle.serial, weightG: bundle.weightG, status: bundle.status })
      .from(dispatchItem)
      .innerJoin(bundle, and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, dispatchItem.companyId)))
      .where(and(eq(dispatchItem.companyId, companyId), eq(dispatchItem.dispatchId, dispatchId), sql`${dispatchItem.returnId} is not null`))
      .orderBy(asc(bundle.serial)),
  ]);
  return rows.map((r) => ({ ...r, items: items.filter((i) => i.returnId === r.id).map(({ returnId: _r, ...i }) => i) }));
}

/** Where the ledger puts the return: now for today, else the middle of the day named (never ahead of the bundle's own last row). */
function postedAtOf(timezone: string, returnedOn: string, today: string, at: Date): Date {
  if (returnedOn === today) return at;
  const [year, month, day] = returnedOn.split("-").map(Number) as [number, number, number];
  return new Date(Math.min(zonedWallMs(timezone, { year, month, day }, 12 * 60), at.getTime()));
}

function isCalendarDay(ymd: string): boolean {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === ymd;
}

type CreateAnswer = { returnId: string; bundles: number; weightG: number };

export const dispatchReturnRouter = router({
  /**
   * What scanned or typed codes are on this dispatch: serial, party number, an old number or the QR of a
   * bundle taken on from FCMS, as every scan reads them. Reads only.
   */
  match: actionProcedure("dispatch.return")
    .input(z.object({ dispatchId: id, codes: z.array(z.string().max(300)).min(1).max(200) }))
    .query(async ({ ctx, input }) => {
      const d = await completedDispatch(ctx.db, ctx.companyId, input.dispatchId);
      const codes = [...new Set(input.codes.map(normalizeSerial).filter(Boolean))];
      const { found, ambiguous } = await lookupCodes(ctx, codes);
      const onLoad = new Map(
        (
          await ctx.db
            .select({ bundleId: dispatchItem.bundleId, returnId: dispatchItem.returnId, serial: bundle.serial, weightG: bundle.weightG })
            .from(dispatchItem)
            .innerJoin(bundle, and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, dispatchItem.companyId)))
            .where(and(eq(dispatchItem.companyId, ctx.companyId), eq(dispatchItem.dispatchId, d.id)))
        ).map((r) => [r.bundleId, r]),
      );
      return codes.map((code) => {
        // A number two bundles share is no puzzle here when only one of them is on this load.
        const candidates = (ambiguous.get(code) ?? []).flatMap((c) => onLoad.get(c.bundleId) ?? []);
        const hit = found.get(code);
        const row = hit ? onLoad.get(hit.id) : candidates.length === 1 ? candidates[0] : undefined;
        if (row) return { code, outcome: row.returnId ? ("already_returned" as const) : ("on_dispatch" as const), bundleId: row.bundleId, serial: row.serial, weightG: row.weightG };
        if (candidates.length > 1) return { code, outcome: "ambiguous" as const, bundleId: null, serial: null, weightG: null };
        if (hit || ambiguous.has(code)) return { code, outcome: "not_on_dispatch" as const, bundleId: null, serial: hit?.serial ?? null, weightG: null };
        return { code, outcome: "not_found" as const, bundleId: null, serial: null, weightG: null };
      });
    }),

  /** Bring bundles back: available stock again, with the day, the reason and (when the old yard is gone) the yard. */
  create: actionProcedure("dispatch.return")
    .input(
      z.object({
        dispatchId: id,
        bundleIds,
        /** The day they came back, company calendar date. */
        returnedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Day as YYYY-MM-DD"),
        reason,
        /** Yard to put them in; left out = the yard each one left from. */
        locationId: id.optional(),
        clientRequestId: clientRequestIdSchema.optional(),
      }),
    )
    .mutation(async ({ ctx, input: raw }): Promise<CreateAnswer & { replayed: boolean }> => {
      const { clientRequestId, ...input } = raw;
      const ids = [...new Set(input.bundleIds)];
      const replay = clientRequestId
        ? await openReplay(ctx.db, ctx.companyId, "dispatch.return", clientRequestId, { ...input, bundleIds: [...ids].sort() })
        : null;
      const answered = (r: Replay | null) => (r?.prior ? { ...(r.prior.replay as CreateAnswer), replayed: true } : null);
      const before = answered(replay);
      if (before) return before;

      const d = await completedDispatch(ctx.db, ctx.companyId, input.dispatchId);
      const { timezone } = await companyFloor(ctx.db, ctx.companyId);
      const at = clockNow();
      const today = ymdOfInstant(timezone, at);
      const leftOn = ymdOfInstant(timezone, d.completedAt);
      if (!isCalendarDay(input.returnedOn)) throw bad("Pick the day the bundles came back");
      if (input.returnedOn > today) throw bad("The return day cannot be in the future");
      if (input.returnedOn < leftOn) throw bad(`This dispatch left on ${leftOn}; a return cannot be before that`);

      const rows = await mapInChunks(ids, (part) =>
        ctx.db
          .select({
            id: bundle.id,
            serial: bundle.serial,
            status: bundle.status,
            weightG: bundle.weightG,
            locationId: bundle.locationId,
            currentDispatchId: bundle.currentDispatchId,
            returnId: dispatchItem.returnId,
            orderId: salesOrder.id,
            orderNumber: salesOrder.number,
          })
          .from(dispatchItem)
          .innerJoin(bundle, and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, dispatchItem.companyId)))
          .leftJoin(salesOrderLine, and(eq(salesOrderLine.id, dispatchItem.salesOrderLineId), eq(salesOrderLine.companyId, dispatchItem.companyId)))
          .leftJoin(salesOrder, and(eq(salesOrder.id, salesOrderLine.salesOrderId), eq(salesOrder.companyId, dispatchItem.companyId)))
          .where(and(eq(dispatchItem.companyId, ctx.companyId), eq(dispatchItem.dispatchId, d.id), inArray(dispatchItem.bundleId, part))),
      );
      if (rows.length !== ids.length) throw bad("Some of these bundles are not on this dispatch");
      const gone = rows.filter((r) => r.returnId || r.status !== "dispatched" || r.currentDispatchId !== d.id);
      if (gone.length > 0) {
        // The same request may have landed since the replay was read: its bundles are back because of it.
        const first = replay ? answered(await readReplay(ctx.db, ctx.companyId, replay)) : null;
        if (first) return first;
      }
      if (gone.length > 0) throw new TRPCError({ code: "CONFLICT", message: `Already returned: ${list(gone.map((r) => r.serial))}` });

      const yards = await ctx.db
        .select({ id: location.id })
        .from(location)
        .where(and(eq(location.companyId, ctx.companyId), eq(location.active, true), eq(location.kind, "yard")));
      const yardIds = new Set(yards.map((y) => y.id));
      if (input.locationId && !yardIds.has(input.locationId)) throw bad("Pick a yard that is in use");
      // A plant with no yard in use keeps its stock without a place (never in a retired one); a yard retired since the load left needs a pick.
      if (!input.locationId && yardIds.size > 0 && rows.some((r) => !r.locationId || !yardIds.has(r.locationId))) {
        throw bad("Pick the yard: some of these bundles left from a yard that is not in use now");
      }

      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      const returnId = crypto.randomUUID();
      const userId = ctx.session.user.id;
      const weightG = rows.reduce((sum, r) => sum + r.weightG, 0);
      const answer: CreateAnswer = { returnId, bundles: rows.length, weightG };
      const live = sql`exists (select 1 from dispatch rd where rd.id = ${d.id} and rd.company_id = ${ctx.companyId} and rd.status = 'completed' and rd.deleted_at is null)`;

      const statements: SqliteBatchItem[] = [
        ctx.db.insert(dispatchReturn).values({
          id: returnId,
          companyId: ctx.companyId,
          serverSeq: seq,
          dispatchId: d.id,
          returnedOn: input.returnedOn,
          reason: input.reason,
          bundles: rows.length,
          weightG,
          createdBy: userId,
          createdAt: at,
        }),
      ];
      for (const part of chunk(ids, BUNDLE_CHUNK)) {
        statements.push(
          ctx.db
            .update(dispatchItem)
            .set({ returnId })
            .where(and(eq(dispatchItem.companyId, ctx.companyId), eq(dispatchItem.dispatchId, d.id), inArray(dispatchItem.bundleId, part), isNull(dispatchItem.returnId), live)),
          ctx.db
            .update(bundle)
            .set({
              status: "available",
              currentDispatchId: null,
              serverSeq: seq,
              ...(input.locationId ? { locationId: input.locationId } : yardIds.size === 0 ? { locationId: null } : {}),
            })
            .where(
              and(
                eq(bundle.companyId, ctx.companyId),
                inArray(bundle.id, part),
                eq(bundle.status, "dispatched"),
                eq(bundle.currentDispatchId, d.id),
                live,
                // The yard is judged at write time: one retired, or first opened, since the read takes nothing.
                input.locationId
                  ? activeYard(ctx.db, ctx.companyId, input.locationId)
                  : yardIds.size > 0
                    ? sql`exists (select 1 from location ry where ry.id = ${bundle.locationId} and ry.company_id = ${ctx.companyId} and ry.active = 1 and ry.kind = 'yard')`
                    : sql`not exists (select 1 from location ry where ry.company_id = ${ctx.companyId} and ry.active = 1 and ry.kind = 'yard')`,
              ),
            ),
        );
      }
      statements.push(
        // Every bundle and its row landed, or nothing does (a second return of one of them won the race).
        batchAbortUnless(
          ctx.db,
          "packing_list_line",
          sql`(select count(*) from dispatch_item ai join bundle ab on ab.id = ai.bundle_id and ab.company_id = ai.company_id where ai.company_id = ${ctx.companyId} and ai.dispatch_id = ${d.id} and ai.return_id = ${returnId} and ab.status = 'available' and ab.server_seq = ${seq}) = ${rows.length}`,
        ),
        dispatchReturnRows(
          { db: ctx.db, companyId: ctx.companyId, userId, seq, postedAt: postedAtOf(timezone, input.returnedOn, today, at) },
          { returnId, reason: input.reason },
        ),
        ctx.db.update(dispatch).set({ serverSeq: seq }).where(and(eq(dispatch.id, d.id), eq(dispatch.companyId, ctx.companyId))),
      );
      pushChunkedInserts(
        statements,
        (values) => ctx.db.insert(bundleStatusEvent).values(values),
        rows.map((r) => ({
          id: crypto.randomUUID(),
          companyId: ctx.companyId,
          bundleId: r.id,
          fromStatus: "dispatched" as const,
          toStatus: "available" as const,
          reason: input.reason,
          actorId: userId,
          dispatchId: d.id,
        })),
      );
      statements.push(
        auditInsert(
          { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
          {
            ...(replay ? { id: replay.id } : {}),
            action: "dispatch.return",
            subjectType: "dispatch",
            subjectId: d.id,
            meta: {
              returnId,
              dispatchCode: d.code,
              returnedOn: input.returnedOn,
              reason: input.reason,
              bundles: rows.length,
              weightG,
              byOrder: byOrder(rows),
              ...replayMeta(replay, clientRequestId, answer),
            },
          },
        ),
      );

      try {
        await atomicBatch(ctx.db, statements);
      } catch (e) {
        if (replay && lostReplayRace(e, replay)) {
          const first = answered(await readReplay(ctx.db, ctx.companyId, replay));
          if (first) return first;
        }
        if (isBatchAbort(e, "packing_list_line")) {
          // A repeat of the same request may have landed first and taken the bundles.
          const first = replay ? answered(await readReplay(ctx.db, ctx.companyId, replay)) : null;
          if (first) return first;
          throw new TRPCError({ code: "CONFLICT", message: CHANGED });
        }
        throw e;
      }
      return { ...answer, replayed: false };
    }),

  /** A return recorded by mistake: the bundles (all that are still back, or the ones named) go back on the dispatch. */
  undo: actionProcedure("dispatch.return")
    .input(z.object({ returnId: id, bundleIds: bundleIds.optional(), reason }))
    .mutation(async ({ ctx, input }) => {
      const r = await ctx.db.query.dispatchReturn.findFirst({
        where: and(eq(dispatchReturn.id, input.returnId), eq(dispatchReturn.companyId, ctx.companyId)),
      });
      if (!r) throw new TRPCError({ code: "NOT_FOUND", message: "Return not found" });
      const d = await completedDispatch(ctx.db, ctx.companyId, r.dispatchId);

      const all = await ctx.db
        .select({
          id: bundle.id,
          serial: bundle.serial,
          status: bundle.status,
          weightG: bundle.weightG,
          heldForLineId: bundle.heldForLineId,
          bundleLineId: bundle.salesOrderLineId,
          itemLineId: dispatchItem.salesOrderLineId,
          orderId: salesOrder.id,
          orderNumber: salesOrder.number,
        })
        .from(dispatchItem)
        .innerJoin(bundle, and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, dispatchItem.companyId)))
        .leftJoin(salesOrderLine, and(eq(salesOrderLine.id, dispatchItem.salesOrderLineId), eq(salesOrderLine.companyId, dispatchItem.companyId)))
        .leftJoin(salesOrder, and(eq(salesOrder.id, salesOrderLine.salesOrderId), eq(salesOrder.companyId, dispatchItem.companyId)))
        .where(and(eq(dispatchItem.companyId, ctx.companyId), eq(dispatchItem.dispatchId, d.id), eq(dispatchItem.returnId, r.id)));
      if (all.length === 0) throw new TRPCError({ code: "CONFLICT", message: "This return was already undone" });
      const wanted = input.bundleIds ? new Set(input.bundleIds) : null;
      const rows = wanted ? all.filter((b) => wanted.has(b.id)) : all;
      if (wanted && rows.length !== wanted.size) throw new TRPCError({ code: "CONFLICT", message: CHANGED });
      const ids = rows.map((b) => b.id);

      // Read time: name what stands in the way. The same conditions are in the bundle UPDATE below.
      const serialOf = new Map(rows.map((b) => [b.id, b.serial]));
      const refuse = (hit: readonly string[], why: string) => {
        if (hit.length > 0) throw bad(`Cannot undo. ${why}: ${list(hit.map((b) => serialOf.get(b) ?? ""))}`);
      };
      refuse(rows.filter((b) => b.status === "void").map((b) => b.id), "Void now, restore first");
      refuse(rows.filter((b) => b.status !== "available").map((b) => b.id), "On another dispatch since");
      refuse(await onAnotherLoad(ctx.db, ctx.companyId, ids, r.id), "On another dispatch since");
      refuse(rows.filter((b) => b.heldForLineId).map((b) => b.id), "Held for an order, release first");
      refuse(rows.filter((b) => b.bundleLineId !== b.itemLineId).map((b) => b.id), "Moved to another order");
      refuse([...(await bundlesPendingReallocation(ctx.db, ctx.companyId, ids))], "Waiting on a request to move to another order");
      refuse([...(await openHolds(ctx.db, ctx.companyId, ids)).keys()], "On quality hold, release first");
      refuse([...(await openBundleRows(ctx.db, ctx.companyId, ids)).keys()], "On an ageing trolley");

      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      const at = clockNow();
      const userId = ctx.session.user.id;
      const weightG = rows.reduce((sum, b) => sum + b.weightG, 0);
      const B = sql`${sql.identifier("bundle")}.${sql.identifier("id")}`;
      const free = and(
        eq(bundle.status, "available"),
        isNull(bundle.heldForLineId),
        sql`exists (select 1 from dispatch_item ui where ui.company_id = ${ctx.companyId} and ui.dispatch_id = ${d.id} and ui.bundle_id = ${B} and ui.return_id = ${r.id} and ui.sales_order_line_id is ${bundle.salesOrderLineId})`,
        sql`not ${anotherLoadSql(ctx.companyId, B, r.id)}`,
        sql`not ${pendingReallocationOf(ctx.companyId, B)}`,
        sql`not exists (select 1 from qa_hold uh where uh.company_id = ${ctx.companyId} and uh.bundle_id = ${B} and uh.released_at is null)`,
        sql`not exists (select 1 from ageing_row ar join ageing_batch ab on ab.id = ar.batch_id and ab.company_id = ar.company_id where ar.company_id = ${ctx.companyId} and ar.source = 'bundle' and ar.bundle_id = ${B} and ar.status <> 'void' and ab.status not in ('closed', 'void'))`,
      );
      const statements: SqliteBatchItem[] = [];
      for (const part of chunk(ids, BUNDLE_CHUNK)) {
        statements.push(
          ctx.db
            .update(bundle)
            .set({ status: "dispatched", currentDispatchId: d.id, serverSeq: seq })
            .where(and(eq(bundle.companyId, ctx.companyId), inArray(bundle.id, part), free)),
        );
      }
      statements.push(
        batchAbortUnless(
          ctx.db,
          "packing_list_line",
          sql`(select count(*) from bundle ub where ub.company_id = ${ctx.companyId} and ub.current_dispatch_id = ${d.id} and ub.status = 'dispatched' and ub.server_seq = ${seq}) = ${rows.length}`,
        ),
        dispatchReturnUndoRows(
          { db: ctx.db, companyId: ctx.companyId, userId, seq, postedAt: at },
          { returnId: r.id, dispatchId: d.id, reason: input.reason },
        ),
      );
      for (const part of chunk(ids, BUNDLE_CHUNK)) {
        statements.push(
          ctx.db
            .update(dispatchItem)
            .set({ returnId: null })
            .where(and(eq(dispatchItem.companyId, ctx.companyId), eq(dispatchItem.dispatchId, d.id), eq(dispatchItem.returnId, r.id), inArray(dispatchItem.bundleId, part))),
        );
      }
      statements.push(
        // The return itself is over once none of its bundles is back any more.
        ctx.db
          .update(dispatchReturn)
          .set({ undoneAt: at, undoneBy: userId, undoReason: input.reason, serverSeq: seq })
          .where(
            and(
              eq(dispatchReturn.id, r.id),
              eq(dispatchReturn.companyId, ctx.companyId),
              sql`not exists (select 1 from dispatch_item li where li.company_id = ${ctx.companyId} and li.dispatch_id = ${d.id} and li.return_id = ${r.id})`,
            ),
          ),
        ctx.db.update(dispatch).set({ serverSeq: seq }).where(and(eq(dispatch.id, d.id), eq(dispatch.companyId, ctx.companyId))),
      );
      pushChunkedInserts(
        statements,
        (values) => ctx.db.insert(bundleStatusEvent).values(values),
        rows.map((b) => ({
          id: crypto.randomUUID(),
          companyId: ctx.companyId,
          bundleId: b.id,
          fromStatus: "available" as const,
          toStatus: "dispatched" as const,
          reason: input.reason,
          actorId: userId,
          dispatchId: d.id,
        })),
      );
      statements.push(
        auditInsert(
          { db: ctx.db, companyId: ctx.companyId, session: ctx.session, impersonation: ctx.impersonation },
          {
            action: "dispatch.return.undo",
            subjectType: "dispatch",
            subjectId: d.id,
            meta: { returnId: r.id, dispatchCode: d.code, reason: input.reason, bundles: rows.length, weightG, byOrder: byOrder(rows), serials: rows.slice(0, 50).map((b) => b.serial) },
          },
        ),
      );
      try {
        await atomicBatch(ctx.db, statements);
      } catch (e) {
        if (isBatchAbort(e, "packing_list_line")) throw new TRPCError({ code: "CONFLICT", message: CHANGED });
        throw e;
      }
      return { returnId: r.id, bundles: rows.length, weightG, left: all.length - rows.length };
    }),
});

/**
 * EXISTS: the bundle is listed on a load still being built or held, or it went out again and came back on a
 * later return (rows are only ever added, so a later return has a higher rowid).
 */
function anotherLoadSql(companyId: string, bundleIdSql: SQL, returnId: string): SQL {
  return sql`(exists (select 1 from dispatch_item oi join dispatch od on od.id = oi.dispatch_id and od.company_id = oi.company_id where oi.company_id = ${companyId} and oi.bundle_id = ${bundleIdSql} and od.deleted_at is null and od.status in ('draft', 'reserved')) or exists (select 1 from dispatch_item ni join dispatch_return nr on nr.id = ni.return_id and nr.company_id = ni.company_id where ni.company_id = ${companyId} and ni.bundle_id = ${bundleIdSql} and nr.rowid > (select tr.rowid from dispatch_return tr where tr.id = ${returnId})))`;
}

async function onAnotherLoad(db: OrrnDb, companyId: string, ids: readonly string[], returnId: string): Promise<string[]> {
  const rows = await mapInChunks([...ids], (part) =>
    db.all<{ id: string }>(
      sql`select distinct b.id from bundle b where b.company_id = ${companyId} and b.id in (${placeholders(part)}) and ${anotherLoadSql(companyId, sql`b.id`, returnId)}`,
    ),
  );
  return rows.map((r) => r.id);
}
