/**
 * Hand one die to one queued press run (FP-DR-16, D13, D29): the checks and the batch behind
 * `dieInstance.issues.issue` and behind a die added from the press (`routers/dieFloor.ts`), so the two can
 * never drift apart. Nothing here checks who may do it; the procedures do.
 */
import { die } from "@orrn/db/schema/catalog";
import { dieCopyExtra } from "@orrn/db/schema/admin";
import { dieInstance, type dieInstanceStatuses } from "@orrn/db/schema/dies";
import { dieIssue, pressLine, pressPlanLine, pressRun } from "@orrn/db/schema/press";
import { salesOrder, salesOrderLine } from "@orrn/db/schema/sales";
import { canIssueDie } from "@orrn/domain";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, ne, sql } from "drizzle-orm";

import { atomicBatch, type OrrnDb, type SqliteBatchItem } from "./atomic";
import { auditInsertGuarded } from "./audit";
import { now as clockNow } from "./clock";
import { assertDieAllowed } from "./dieOwner";
import { auditCtx, dieRoomAbortUnless, errorText, isDieRoomAbort } from "./dieRoom";
import { runPurpose } from "./dieTrial";
import { nextCompanySeq } from "./sequence";

const STATUS_WORDS: Record<string, string> = {
  in_use: "is already issued to a press",
  at_nitriding: "is out at nitriding",
  at_maker: "is at the die maker",
  retired: "is retired",
  on_trial: "is on trial",
  returned_to_party: "was returned to its party",
};

async function loadCopy(db: OrrnDb, companyId: string, id: string) {
  const [row] = await db
    .select({
      id: dieInstance.id,
      code: dieInstance.code,
      status: dieInstance.status,
      sectionId: dieInstance.sectionId,
      lifeG: dieInstance.lifeG,
      sectionDeletedAt: die.deletedAt,
    })
    .from(dieInstance)
    .innerJoin(die, and(eq(die.id, dieInstance.sectionId), eq(die.companyId, dieInstance.companyId)))
    .where(and(eq(dieInstance.id, id), eq(dieInstance.companyId, companyId)))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Die not found" });
  return row;
}

/** The customers whose order lines a run presses (its plan die's lines). */
async function runCustomers(db: OrrnDb, companyId: string, pressPlanDieId: string | null): Promise<string[]> {
  if (!pressPlanDieId) return [];
  const rows = await db
    .selectDistinct({ customerId: salesOrder.customerId })
    .from(pressPlanLine)
    .innerJoin(salesOrderLine, and(eq(salesOrderLine.id, pressPlanLine.salesOrderLineId), eq(salesOrderLine.companyId, pressPlanLine.companyId)))
    .innerJoin(salesOrder, and(eq(salesOrder.id, salesOrderLine.salesOrderId), eq(salesOrder.companyId, salesOrderLine.companyId)))
    .where(and(eq(pressPlanLine.companyId, companyId), eq(pressPlanLine.pressPlanDieId, pressPlanDieId)));
  return rows.map((r) => r.customerId);
}

/** D29: the running run's copy plus one preheating for a later run; a third is refused. */
const LINE_COPY_CAP = 2;

type LineHolder = { code: string; runNumber: string | null; inPress: boolean };

/**
 * Copies other than `exceptCopyId` that hold `pressLineId` (BACKLOG 36 / D29): an open issue whose
 * run is gone, or whose run has no die out and is not logged or voided. At most LINE_COPY_CAP rows,
 * oldest issue first.
 */
async function lineHolders(db: OrrnDb, companyId: string, pressLineId: string, exceptCopyId: string): Promise<LineHolder[]> {
  const rows = await db
    .select({ code: dieInstance.code, runNumber: pressRun.number, dieInAt: pressRun.dieInAt })
    .from(dieIssue)
    .innerJoin(dieInstance, and(eq(dieInstance.id, dieIssue.dieInstanceId), eq(dieInstance.companyId, dieIssue.companyId)))
    .leftJoin(pressRun, and(eq(pressRun.id, dieIssue.pressRunId), eq(pressRun.companyId, dieIssue.companyId)))
    .where(
      and(
        eq(dieIssue.companyId, companyId),
        eq(dieIssue.pressLineId, pressLineId),
        eq(dieIssue.status, "issued"),
        ne(dieIssue.dieInstanceId, exceptCopyId),
        sql`(${pressRun.id} is null or (${pressRun.dieOutAt} is null and ${pressRun.status} not in ('logged', 'voided')))`,
      ),
    )
    .orderBy(asc(dieIssue.issuedAt), asc(dieIssue.id))
    .limit(LINE_COPY_CAP);
  return rows.map((r) => ({ code: r.code, runNumber: r.runNumber, inPress: r.dieInAt != null }));
}

const holderList = (holders: LineHolder[]) => holders.map((h) => (h.runNumber ? `${h.code} (${h.runNumber})` : h.code)).join(" and ");

/** "P1 already has A (PR-1) and B (PR-2). Take one back[, or record the die out of A,] before issuing C." */
function lineFullMessage(lineCode: string, holders: LineHolder[], copyCode: string) {
  const inPress = holders.find((h) => h.inPress);
  const dieOut = inPress ? `, or record the die out of ${inPress.code},` : "";
  return `${lineCode} already has ${holderList(holders)}. Take one back${dieOut} before issuing ${copyCode}.`;
}

export type IssueContext = Parameters<typeof auditCtx>[0];

/** The die as the issue needs it; for a die this same batch makes, what it will be once the head has run. */
export type IssueCopy = {
  id: string;
  code: string;
  status: (typeof dieInstanceStatuses)[number];
  sectionId: string;
  lifeG: number | null;
  sectionDeletedAt: Date | null;
};

/**
 * A die that is made (or confirmed) in the issue's own batch. `head` runs first and must leave the
 * `die_instance` row as `copy` says; `tail` runs last. All of it lands with the issue or none of it does.
 */
export type IssueMaking = {
  copy: IssueCopy;
  /** True when the row does not exist yet: the owner is then the section's. */
  isNew: boolean;
  head: (seq: number, at: Date) => SqliteBatchItem[];
  tail: (seq: number, at: Date) => SqliteBatchItem[];
};

export async function issueDieToRun(
  ctx: IssueContext,
  input: { dieInstanceId: string; pressLineId: string; pressRunId: string; note?: string },
  making?: IssueMaking,
) {
  const copy = making?.copy ?? await loadCopy(ctx.db, ctx.companyId, input.dieInstanceId);
  if (copy.sectionDeletedAt) {
    throw new TRPCError({ code: "BAD_REQUEST", message: `${copy.code}'s section is deleted; it cannot be issued` });
  }
  const [line] = await ctx.db
    .select({ id: pressLine.id, code: pressLine.code, status: pressLine.status })
    .from(pressLine)
    .where(and(eq(pressLine.id, input.pressLineId), eq(pressLine.companyId, ctx.companyId)))
    .limit(1);
  if (!line) throw new TRPCError({ code: "NOT_FOUND", message: "Press line not found" });
  if (line.status !== "active") throw new TRPCError({ code: "BAD_REQUEST", message: `${line.code} is retired` });

  const [run] = await ctx.db
    .select({
      id: pressRun.id,
      number: pressRun.number,
      status: pressRun.status,
      sectionId: pressRun.sectionId,
      pressLineId: pressRun.pressLineId,
      dieInstanceId: pressRun.dieInstanceId,
      pressPlanDieId: pressRun.pressPlanDieId,
    })
    .from(pressRun)
    .where(and(eq(pressRun.id, input.pressRunId), eq(pressRun.companyId, ctx.companyId)))
    .limit(1);
  if (!run) throw new TRPCError({ code: "NOT_FOUND", message: "Press run not found" });

  const [open] = await ctx.db
    .select({ id: dieIssue.id, lineCode: pressLine.code })
    .from(dieIssue)
    .innerJoin(pressLine, and(eq(pressLine.id, dieIssue.pressLineId), eq(pressLine.companyId, dieIssue.companyId)))
    .where(and(eq(dieIssue.companyId, ctx.companyId), eq(dieIssue.dieInstanceId, copy.id), eq(dieIssue.status, "issued")))
    .limit(1);
  // FP-DR-17: an on_trial copy goes only to a die trial run (plan purpose `die_trial`).
  const purpose = await runPurpose(ctx.db, ctx.companyId, run.id);
  // XE ADM #59: the latest receive inspection (re-checked inside the issue's own INSERT below).
  const [extra] = await ctx.db
    .select({ inspection: dieCopyExtra.inspection })
    .from(dieCopyExtra)
    .where(and(eq(dieCopyExtra.dieInstanceId, copy.id), eq(dieCopyExtra.companyId, ctx.companyId)))
    .limit(1);
  const verdict = canIssueDie({
    inspection: extra?.inspection ?? null,
    copy: { status: copy.status, sectionId: copy.sectionId },
    openIssueForCopy: Boolean(open),
    pressLineId: line.id,
    run: { status: run.dieInstanceId ? "die_issued" : run.status, sectionId: run.sectionId, pressLineId: run.pressLineId },
    purpose,
  });
  if (!verdict.ok) {
    switch (verdict.refusal) {
      case "open_issue_exists":
        throw new TRPCError({ code: "CONFLICT", message: `${copy.code} is already issued to ${open?.lineCode ?? "a press"}` });
      case "copy_not_available":
        throw new TRPCError({ code: "BAD_REQUEST", message: `${copy.code} ${STATUS_WORDS[copy.status] ?? `is ${copy.status}`}` });
      case "copy_failed_inspection":
        throw new TRPCError({ code: "BAD_REQUEST", message: `${copy.code} failed its receive inspection; it cannot be issued until it passes` });
      case "copy_on_trial":
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `${copy.code} is on trial; it goes only to a die trial run until the trial passes or a manager releases it`,
        });
      case "run_not_queued":
        throw new TRPCError({ code: "BAD_REQUEST", message: `${run.number} already has a die or has started; only a queued run takes a die` });
      case "section_mismatch":
        throw new TRPCError({ code: "BAD_REQUEST", message: `${copy.code} is not a copy of the die ${run.number} needs` });
      case "line_mismatch":
        throw new TRPCError({ code: "BAD_REQUEST", message: `${run.number} is planned on another press line` });
    }
  }
  // BACKLOG 36 / D29: a press line holds at most two issued copies, the running run's and one
  // preheating in the die oven for a later run; a third is refused. A copy whose run has its die
  // out no longer counts (C43: the run's log returns it, or carries it to the next run of that copy).
  const holders = await lineHolders(ctx.db, ctx.companyId, line.id, copy.id);
  if (holders.length >= LINE_COPY_CAP) {
    throw new TRPCError({ code: "CONFLICT", message: lineFullMessage(line.code, holders, copy.code) });
  }
  // Customer-owned die (FP-DR-12): every party this run presses for must be allowed on this copy.
  for (const customerId of await runCustomers(ctx.db, ctx.companyId, run.pressPlanDieId)) {
    await assertDieAllowed(ctx.db, ctx.companyId, making?.isNew
      ? { dieId: copy.sectionId, newDie: true, customerId, purpose: "press" }
      : { dieInstanceId: copy.id, customerId, purpose: "press" });
  }

  // Life (FP-DR-07): a warning only; issue is never blocked by it.
  const [produced] = await ctx.db
    .select({ g: sql<number>`coalesce(sum(${pressRun.goodG}), 0)` })
    .from(pressRun)
    .where(and(eq(pressRun.companyId, ctx.companyId), eq(pressRun.dieInstanceId, copy.id), eq(pressRun.status, "logged")));
  const producedG = Number(produced?.g ?? 0);
  const warnings: { code: "life_reached"; lifeG: number; producedG: number }[] =
    copy.lifeG != null && producedG >= copy.lifeG ? [{ code: "life_reached", lifeG: copy.lifeG, producedG }] : [];

  const id = crypto.randomUUID();
  const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
  const at = clockNow();
  const userId = ctx.session.user.id;
  const I = (c: string) => sql`${sql.identifier("die_instance")}.${sql.identifier(c)}`;
  const statements: SqliteBatchItem[] = [
    ...(making?.head(seq, at) ?? []),
    // Keys follow die_issue's column order (insert-select rule).
    ctx.db.insert(dieIssue).select(
      ctx.db
        .select({
          id: sql<string>`${id}`.as("id"),
          companyId: sql<string>`${I("company_id")}`.as("company_id"),
          serverSeq: sql<number>`${seq}`.as("server_seq"),
          dieInstanceId: sql<string>`${I("id")}`.as("die_instance_id"),
          pressLineId: sql<string>`${line.id}`.as("press_line_id"),
          pressRunId: sql<string>`${run.id}`.as("press_run_id"),
          status: sql<string>`'issued'`.as("status"),
          issuedAt: sql<number>`${at.getTime()}`.as("issued_at"),
          issuedBy: sql<string>`${userId}`.as("issued_by"),
          returnedAt: sql<number | null>`null`.as("returned_at"),
          returnedBy: sql<string | null>`null`.as("returned_by"),
          note: sql<string | null>`${input.note ?? null}`.as("note"),
          createdAt: sql<number>`${at.getTime()}`.as("created_at"),
          updatedAt: sql<number>`${at.getTime()}`.as("updated_at"),
          // 0029: the copy row itself says whether it goes out on trial (dieTrial.ts).
          trial: sql<number>`case when ${I("status")} = 'on_trial' then 1 else 0 end`.as("trial"),
        })
        .from(dieInstance)
        .where(
          and(
            eq(dieInstance.id, copy.id),
            eq(dieInstance.companyId, ctx.companyId),
            eq(dieInstance.status, copy.status),
            // XE ADM #59: an inspection failed meanwhile stops the issue in the statement itself.
            sql`coalesce((select x.inspection from die_copy_extra x where x.die_instance_id = ${I("id")} and x.company_id = ${I("company_id")}), '') <> 'fail'`,
          ),
        ),
    ),
    ctx.db
      .update(dieInstance)
      .set({ status: "in_use", serverSeq: seq })
      .where(
        and(
          eq(dieInstance.id, copy.id),
          eq(dieInstance.companyId, ctx.companyId),
          eq(dieInstance.status, copy.status),
          sql`exists (select 1 from die_issue x where x.id = ${id} and x.server_seq = ${seq})`,
        ),
      ),
  ];
  statements.push(
    ctx.db
      .update(pressRun)
      // A run released without a line takes the issue's line (§E1 "press_line_id = run line").
      .set({ dieInstanceId: copy.id, status: "die_issued", pressLineId: sql`coalesce(${pressRun.pressLineId}, ${line.id})`, serverSeq: seq })
      .where(
        and(
          eq(pressRun.id, run.id),
          eq(pressRun.companyId, ctx.companyId),
          eq(pressRun.status, "queued"),
          sql`${pressRun.dieInstanceId} is null`,
          sql`exists (select 1 from die_issue x where x.id = ${id} and x.server_seq = ${seq})`,
        ),
      ),
  );
  const landed = sql`exists (select 1 from die_instance i where i.id = ${copy.id} and i.status = 'in_use' and i.server_seq = ${seq})
    and exists (select 1 from press_run r where r.id = ${run.id} and r.status = 'die_issued' and r.die_instance_id = ${copy.id} and r.press_line_id = ${line.id} and r.server_seq = ${seq})
    and (select count(*) from die_issue x left join press_run xr on xr.id = x.press_run_id and xr.company_id = x.company_id where x.company_id = ${ctx.companyId} and x.press_line_id = ${line.id} and x.status = 'issued' and x.die_instance_id <> ${copy.id} and (xr.id is null or (xr.die_out_at is null and xr.status not in ('logged', 'voided')))) < ${LINE_COPY_CAP}`;
  statements.push(
    dieRoomAbortUnless(ctx.db, landed),
    auditInsertGuarded(
      auditCtx(ctx),
      {
        action: "die_issue.issue",
        subjectType: "die_instance",
        subjectId: copy.id,
        meta: {
          issueId: id,
          code: copy.code,
          pressLineId: line.id,
          pressRunId: run.id,
          pressRunNumber: run.number,
          warnings,
          // A log of what die_issue.trial holds; return and cancel read the column, never this row.
          trial: copy.status === "on_trial" ? 1 : 0,
          purpose,
        },
      },
      { from: dieIssue, where: and(eq(dieIssue.id, id), eq(dieIssue.serverSeq, seq)) },
    ),
  );
  statements.push(...(making?.tail(seq, at) ?? []));
  try {
    await atomicBatch(ctx.db, statements);
  } catch (e) {
    if (isDieRoomAbort(e) || errorText(e).includes("die_issue.die_instance_id")) {
      // Name the line when it is the line that filled up between the read and the write.
      const now = await lineHolders(ctx.db, ctx.companyId, line.id, copy.id);
      if (now.length >= LINE_COPY_CAP) {
        throw new TRPCError({
          code: "CONFLICT",
          message: `${line.code} took another copy meanwhile and now has ${holderList(now)}; nothing was issued`,
        });
      }
      const [failed] = await ctx.db
        .select({ inspection: dieCopyExtra.inspection })
        .from(dieCopyExtra)
        .where(and(eq(dieCopyExtra.dieInstanceId, copy.id), eq(dieCopyExtra.companyId, ctx.companyId)))
        .limit(1);
      if (failed?.inspection === "fail") {
        throw new TRPCError({ code: "BAD_REQUEST", message: `${copy.code} failed its receive inspection; it cannot be issued until it passes` });
      }
      throw new TRPCError({ code: "CONFLICT", message: `${copy.code} or ${run.number} changed meanwhile; nothing was issued` });
    }
    throw e;
  }
  return { id, warnings };
}
