/**
 * A party's die handed back to it, and the day it comes in again. Mounted as `dieInstance.party`.
 *
 * - `giveBack`: the copy goes to `returned_to_party` and one open `die_party_return` row keeps the
 *   date, the party and where the copy was. Only a customer's die goes back (`dieOwnership`): to its owner,
 *   or, when it is marked as a customer's with the name still to fill in, to the party the person picks.
 *   The owner on the card is left as it is: naming it is a manager's.
 * - `cameBack`: closes the open row with its date and puts the copy back where it was.
 *
 * Not from a press, nitriding or the maker: the copy has to be in the die room first. A returned copy is
 * never issued (`canIssueDie`), suggested or offered. Each write is one batch that lands whole or not at
 * all; the open row is unique per copy. Audit `die_party.return` / `die_party.back`.
 */
import { TRPCError } from "@trpc/server";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";

import { die } from "@orrn/db/schema/catalog";
import { dieInstance, diePartyReturn } from "@orrn/db/schema/dies";
import { canReturnToParty, dieOwnership, partyReturnBackStatus } from "@orrn/domain";

import { anyActionProcedure, router } from "../index";
import { atomicBatch, type OrrnDb } from "../lib/atomic";
import { auditInsertGuarded } from "../lib/audit";
import { now as clockNow } from "../lib/clock";
import { auditCtx, dieRoomAbortUnless, errorText, isDieRoomAbort, requireLiveCustomer } from "../lib/dieRoom";
import { nextCompanySeq } from "../lib/sequence";

/** Paper is often filled in later, never ahead (a day of clock slack, as nitriding). */
const FUTURE_SLACK_MS = 86_400_000;

const bad = (message: string) => new TRPCError({ code: "BAD_REQUEST", message });

/** Where a copy is when it cannot be handed back; the same words as the issue screen. */
const WHERE: Record<string, string> = {
  in_use: "is issued to a press",
  at_nitriding: "is out at nitriding",
  at_maker: "is at the die maker",
  returned_to_party: "was returned to its party",
};

async function loadCopy(db: OrrnDb, companyId: string, id: string) {
  const [row] = await db
    .select({
      id: dieInstance.id,
      code: dieInstance.code,
      status: dieInstance.status,
      ownerCustomerId: dieInstance.ownerCustomerId,
      ownerUnknown: dieInstance.ownerUnknown,
      sectionOwnerId: die.ownerCustomerId,
      sectionOwnerUnknown: die.ownerUnknown,
    })
    .from(dieInstance)
    .innerJoin(die, and(eq(die.id, dieInstance.sectionId), eq(die.companyId, dieInstance.companyId)))
    .where(and(eq(dieInstance.id, id), eq(dieInstance.companyId, companyId)))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Die not found" });
  return row;
}

const dieCardEditor = anyActionProcedure("die.card", "masters.publish");
const note = z.string().trim().max(500).optional();

export const diePartyReturnRouter = router({
  giveBack: dieCardEditor
    .input(
      z.object({
        dieInstanceId: z.string().min(1).max(64),
        /** The day it went (epoch ms); defaults to now. */
        returnedAt: z.number().int().positive().optional(),
        /** Only when the owner's name is still to fill in. */
        customerId: z.string().min(1).max(64).optional(),
        note,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const copy = await loadCopy(ctx.db, ctx.companyId, input.dieInstanceId);
      if (!canReturnToParty(copy.status)) throw bad(`${copy.code} ${WHERE[copy.status] ?? `is ${copy.status}`}`);
      const { customerOwned, ownerId } = dieOwnership({
        copyOwnerId: copy.ownerCustomerId,
        copyOwnerUnknown: copy.ownerUnknown,
        sectionOwnerId: copy.sectionOwnerId,
        sectionOwnerUnknown: copy.sectionOwnerUnknown,
      });
      if (!customerOwned) throw bad(`${copy.code} is the plant's own die; mark it as a customer's die first`);
      if (ownerId && input.customerId && input.customerId !== ownerId) {
        throw bad("This die belongs to another party; it goes back to its owner");
      }
      const customerId = ownerId ?? input.customerId;
      if (!customerId) throw bad("Pick the party the die goes back to");
      if (!ownerId) await requireLiveCustomer(ctx.db, ctx.companyId, customerId);
      const at = clockNow().getTime();
      const returnedAt = input.returnedAt ?? at;
      if (returnedAt > at + FUTURE_SLACK_MS) throw bad("The date is in the future");

      const id = crypto.randomUUID();
      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      const changed = new TRPCError({ code: "CONFLICT", message: `${copy.code} changed meanwhile; nothing was changed` });
      try {
        await atomicBatch(ctx.db, [
          ctx.db.insert(diePartyReturn).values({
            id,
            companyId: ctx.companyId,
            serverSeq: seq,
            dieInstanceId: copy.id,
            customerId,
            returnedAt: new Date(returnedAt),
            fromStatus: copy.status,
            note: input.note || null,
            backAt: null,
            backNote: null,
            createdBy: ctx.session.user.id,
            backBy: null,
            createdAt: new Date(at),
          }),
          ctx.db
            .update(dieInstance)
            .set({ status: "returned_to_party", serverSeq: seq })
            .where(and(eq(dieInstance.id, copy.id), eq(dieInstance.companyId, ctx.companyId), eq(dieInstance.status, copy.status))),
          // The trip and the status land together, or not at all.
          dieRoomAbortUnless(ctx.db, sql`exists (select 1 from die_instance i where i.id = ${copy.id} and i.status = 'returned_to_party' and i.server_seq = ${seq})`),
          auditInsertGuarded(
            auditCtx(ctx),
            { action: "die_party.return", subjectType: "die_instance", subjectId: copy.id, meta: { code: copy.code, returnId: id, customerId, returnedAt, from: copy.status } },
            { from: diePartyReturn, where: eq(diePartyReturn.id, id) },
          ),
        ]);
      } catch (e) {
        if (isDieRoomAbort(e) || errorText(e).includes("die_party_return.die_instance_id")) throw changed;
        throw e;
      }
      return { id, status: "returned_to_party" as const };
    }),

  cameBack: dieCardEditor
    .input(
      z.object({
        dieInstanceId: z.string().min(1).max(64),
        /** The day it came in again (epoch ms); defaults to now. */
        backAt: z.number().int().positive().optional(),
        note,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const copy = await loadCopy(ctx.db, ctx.companyId, input.dieInstanceId);
      const [open] = await ctx.db
        .select()
        .from(diePartyReturn)
        .where(and(eq(diePartyReturn.companyId, ctx.companyId), eq(diePartyReturn.dieInstanceId, copy.id), isNull(diePartyReturn.backAt)))
        .limit(1);
      if (copy.status !== "returned_to_party" || !open) throw bad(`${copy.code} is not with its party`);
      const at = clockNow().getTime();
      const backAt = input.backAt ?? at;
      if (backAt > at + FUTURE_SLACK_MS) throw bad("The date is in the future");
      if (backAt < open.returnedAt.getTime()) throw bad("It cannot come back before it was returned");
      const to = partyReturnBackStatus(open.fromStatus);
      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      const closed = sql`exists (select 1 from die_party_return r where r.id = ${open.id} and r.server_seq = ${seq})`;
      try {
        await atomicBatch(ctx.db, [
          ctx.db
            .update(diePartyReturn)
            .set({ backAt: new Date(backAt), backNote: input.note || null, backBy: ctx.session.user.id, serverSeq: seq })
            .where(and(eq(diePartyReturn.id, open.id), eq(diePartyReturn.companyId, ctx.companyId), isNull(diePartyReturn.backAt))),
          ctx.db
            .update(dieInstance)
            .set({ status: to, serverSeq: seq })
            .where(and(eq(dieInstance.id, copy.id), eq(dieInstance.companyId, ctx.companyId), eq(dieInstance.status, "returned_to_party"), closed)),
          dieRoomAbortUnless(ctx.db, sql`${closed} and exists (select 1 from die_instance i where i.id = ${copy.id} and i.status = ${to} and i.server_seq = ${seq})`),
          auditInsertGuarded(
            auditCtx(ctx),
            { action: "die_party.back", subjectType: "die_instance", subjectId: copy.id, meta: { code: copy.code, returnId: open.id, customerId: open.customerId, backAt, to } },
            { from: diePartyReturn, where: and(eq(diePartyReturn.id, open.id), eq(diePartyReturn.serverSeq, seq)) },
          ),
        ]);
      } catch (e) {
        if (isDieRoomAbort(e)) throw new TRPCError({ code: "CONFLICT", message: `${copy.code} changed meanwhile; nothing was changed` });
        throw e;
      }
      return { status: to };
    }),
});
