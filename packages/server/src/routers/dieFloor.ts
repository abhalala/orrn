/**
 * Dies added from the press (migration 0077), mounted as `dieInstance.floor`. The die in somebody's
 * hands is not in orrn and a released run waits for it: one confirm gives it a record AND issues it to
 * that run, in the issue's own batch (`lib/issueDie.ts`). So a tap sent twice, two phones on one run or a
 * lost answer can never leave two dies: a batch whose run already has a die lands nothing.
 *
 * - Only while the plant has `settings.dieRoom.floorOnboarding` on (default off), and only for
 *   `die.onboard` (press, supervisor, die room). The issue's own rules all hold: queued run, two dies a
 *   line, whose die it is, receive inspection.
 * - The first die takes over the section's imported entry nobody has checked (`pending`, lowest number), but
 *   only while nothing was ever recorded on it (`importedUnusedSql`): a bundle, run or reading on it belongs to
 *   some other physical die. Such an entry stays as it is. Otherwise the section's next number
 *   (`lib/dieNaming.ts`). No other die changes.
 * - The plant asked for a die it can use now, so it goes out as a rack die. On a die trial run it goes out on
 *   trial while the plant's trial rule is on. Dies made any other way keep the trial rule as it is.
 * - `die_floor_add` marks it "added on the floor, to check" until `check` (die room or a manager).
 */
import { user } from "@orrn/db/schema/auth";
import { die } from "@orrn/db/schema/catalog";
import { dieFloorAdd } from "@orrn/db/schema/dieFloor";
import { dieInstance, dieWeightReading } from "@orrn/db/schema/dies";
import { pressLine, pressRun } from "@orrn/db/schema/press";
import { newCopyStatus, type DieNamingScheme } from "@orrn/domain";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, isNull, notInArray, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { actionProcedure, anyActionProcedure, companyProcedure, router } from "../index";
import { atomicBatch, type OrrnDb, type SqliteBatchItem } from "../lib/atomic";
import { auditInsert, auditInsertGuarded } from "../lib/audit";
import { now as clockNow } from "../lib/clock";
import { dieCodeFreeSql, newDieCode, nextDieNoSql, nextObliqueCode } from "../lib/dieNaming";
import { auditCtx, dieRoomAbortUnless, loadFloorSettings } from "../lib/dieRoom";
import { runPurpose } from "../lib/dieTrial";
import { clientRequestIdSchema } from "../lib/importReplay";
import { issueDieToRun, type IssueContext, type IssueMaking } from "../lib/issueDie";
import { openReplay, readReplay, replayMeta, type Replay } from "../lib/requestReplay";
import { nextCompanySeq } from "../lib/sequence";
import { activeBands, sectionTiers } from "../lib/weightTiers";

const markedNo = z
  .string()
  .trim()
  .max(40)
  .optional()
  .transform((v) => v || undefined);

async function loadRun(db: OrrnDb, companyId: string, id: string) {
  const [row] = await db
    .select({
      id: pressRun.id,
      number: pressRun.number,
      status: pressRun.status,
      pressLineId: pressRun.pressLineId,
      dieInstanceId: pressRun.dieInstanceId,
      dieCode: dieInstance.code,
      section: {
        id: die.id,
        sectionCode: die.sectionCode,
        series: die.series,
        name: die.name,
        cavityCount: die.cavityCount,
        drawingKey: die.drawingKey,
        wallTenthMm: die.wallTenthMm,
        wallHundredthMm: die.wallHundredthMm,
        thicknessMm: die.thicknessMm,
        weightMinG: die.weightMinG,
        weightMaxG: die.weightMaxG,
        rangeDeclared: die.rangeDeclared,
        deletedAt: die.deletedAt,
      },
    })
    .from(pressRun)
    .innerJoin(die, and(eq(die.id, pressRun.sectionId), eq(die.companyId, pressRun.companyId)))
    .leftJoin(dieInstance, and(eq(dieInstance.id, pressRun.dieInstanceId), eq(dieInstance.companyId, pressRun.companyId)))
    .where(and(eq(pressRun.id, id), eq(pressRun.companyId, companyId)))
    .limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Press run not found" });
  return row;
}
type Run = Awaited<ReturnType<typeof loadRun>>;

const activeLines = (db: OrrnDb, companyId: string) =>
  db
    .select({ id: pressLine.id, code: pressLine.code, name: pressLine.name })
    .from(pressLine)
    .where(and(eq(pressLine.companyId, companyId), eq(pressLine.status, "active")))
    .orderBy(asc(pressLine.sortOrder), asc(pressLine.code));

/** The run's press, else the one picked, else the plant's only one. */
async function lineFor(ctx: IssueContext, run: Run, picked: string | undefined): Promise<string> {
  if (run.pressLineId) return run.pressLineId;
  if (picked) return picked;
  const lines = await activeLines(ctx.db, ctx.companyId);
  if (lines.length !== 1) throw new TRPCError({ code: "BAD_REQUEST", message: "Pick the press line this run goes to" });
  return lines[0]!.id;
}

/**
 * True in SQL while nothing was ever recorded on a die: no bundle (void ones count too), run, issue, reading,
 * nitriding, die work or maker job. Read to pick the entry and again in the write, so a bundle saved meanwhile
 * keeps its die.
 */
const importedUnusedSql = (companyId: string, id: SQL) =>
  sql.join(
    ["bundle", "press_run", "die_issue", "die_weight_reading", "nitriding_log", "die_work", "die_maker_job"].map(
      (table) => sql`not exists (select 1 from ${sql.identifier(table)} u where u.company_id = ${companyId} and u.die_instance_id = ${id})`,
    ),
    sql` and `,
  );

/** The section's imported entry nobody has checked or used, lowest number first. It is not proof of a real die. */
async function placeholderOf(db: OrrnDb, companyId: string, sectionId: string) {
  const [row] = await db
    .select({ id: dieInstance.id, code: dieInstance.code, lifeG: dieInstance.lifeG })
    .from(dieInstance)
    .where(and(eq(dieInstance.companyId, companyId), eq(dieInstance.sectionId, sectionId), eq(dieInstance.status, "pending"), importedUnusedSql(companyId, sql`"die_instance"."id"`)))
    .orderBy(asc(dieInstance.seqNo))
    .limit(1);
  return row ?? null;
}

type Section = Run["section"];

/** The number a new die of the section gets now: the section's next free one, or the one read off the die in a plant that types its numbers. */
const numberFor = async (ctx: IssueContext, section: Section, naming: DieNamingScheme, marked: string | undefined): Promise<string> =>
  (await newDieCode(ctx, { section, naming, typed: naming === "typed" ? marked : undefined })) ?? (await nextObliqueCode(ctx, section));

const norm = (v: SQL) => sql`upper(trim(${v}))`;

/** The die of this section that already carries a marked number: the floor's note or the maker's number on its card. */
const markTakenSql = (companyId: string, sectionId: string, marked: string) => sql`from die_instance m
  left join die_floor_add f on f.die_instance_id = m.id and f.company_id = m.company_id
  where m.company_id = ${companyId} and m.section_id = ${sectionId} and m.status <> 'pending'
    and (${norm(sql`f.marked_no`)} = ${norm(sql`${marked}`)} or ${norm(sql`m.maker_die_no`)} = ${norm(sql`${marked}`)} or ${norm(sql`m.code`)} = ${norm(sql`${marked}`)})`;

async function refuseTakenMark(ctx: IssueContext, sectionId: string, marked: string | undefined): Promise<void> {
  if (!marked) return;
  const [row] = await ctx.db.all<{ code: string }>(sql`select m.code as code ${markTakenSql(ctx.companyId, sectionId, marked)} order by m.seq_no limit 1`);
  if (row) throw new TRPCError({ code: "CONFLICT", message: `${row.code} already has the number ${marked}; use that die` });
}

type Added = { dieInstanceId: string; code: string; runNumber: string; tookPlaceholder: boolean; already: boolean; replayed: boolean };

/** The run has a die now. The one added for it (by the other phone) is the answer; any other die is a refusal. */
async function joinOrRefuse(ctx: IssueContext, run: Run, marked: string | undefined): Promise<Added> {
  const [floor] = await ctx.db
    .select({ markedNo: dieFloorAdd.markedNo, tookPlaceholder: dieFloorAdd.tookPlaceholder })
    .from(dieFloorAdd)
    .where(and(eq(dieFloorAdd.dieInstanceId, run.dieInstanceId!), eq(dieFloorAdd.companyId, ctx.companyId), eq(dieFloorAdd.pressRunId, run.id)))
    .limit(1);
  const sameMark = !marked || !floor?.markedNo || floor.markedNo.toUpperCase() === marked.toUpperCase();
  if (!floor || !sameMark) throw hasDie(run);
  return { dieInstanceId: run.dieInstanceId!, code: run.dieCode ?? "", runNumber: run.number, tookPlaceholder: floor.tookPlaceholder, already: true, replayed: false };
}

const hasDie = (run: Run) => new TRPCError({ code: "CONFLICT", message: `${run.number} already has the die ${run.dieCode ?? ""}` });

async function requireOn(ctx: IssueContext) {
  const floor = await loadFloorSettings(ctx.db, ctx.companyId);
  if (!floor.dieRoom.floorOnboarding) throw new TRPCError({ code: "BAD_REQUEST", message: "Adding dies from the press is switched off for this plant" });
  return floor;
}

export const dieFloorRouter = router({
  /**
   * What the sheet shows for a run: the section, its ideal (tier 1; null when nobody has stated a weight
   * range, never a guess), the dies of the section that are here, and what a new one would be called.
   */
  sheet: companyProcedure.input(z.object({ pressRunId: z.string().min(1) })).query(async ({ ctx, input }) => {
    const [run, floor] = await Promise.all([loadRun(ctx.db, ctx.companyId, input.pressRunId), loadFloorSettings(ctx.db, ctx.companyId)]);
    const { section } = run;
    const [bands, placeholder, purpose, rows, lines] = await Promise.all([
      activeBands(ctx.db, ctx.companyId, [section.id]),
      placeholderOf(ctx.db, ctx.companyId, section.id),
      runPurpose(ctx.db, ctx.companyId, run.id),
      ctx.db
        .select({
          id: dieInstance.id,
          code: dieInstance.code,
          status: dieInstance.status,
          markedNo: dieFloorAdd.markedNo,
          latestMilli: sql<number | null>`(select r.kg_per_12ft_milli from die_weight_reading r where r.company_id = ${dieInstance.companyId} and r.die_instance_id = ${dieInstance.id} order by r.read_at desc limit 1)`,
        })
        .from(dieInstance)
        .leftJoin(dieFloorAdd, and(eq(dieFloorAdd.dieInstanceId, dieInstance.id), eq(dieFloorAdd.companyId, dieInstance.companyId)))
        .where(and(eq(dieInstance.companyId, ctx.companyId), eq(dieInstance.sectionId, section.id), notInArray(dieInstance.status, ["pending", "retired", "returned_to_party"])))
        .orderBy(sql`${dieInstance.status} <> 'available'`, asc(dieInstance.seqNo))
        .limit(50),
      run.pressLineId ? [] : activeLines(ctx.db, ctx.companyId),
    ]);
    const tiers = sectionTiers(section, bands.get(section.id) ?? []);
    const typed = !placeholder && floor.dieRoom.naming === "typed";
    const ideal = tiers[0] ?? null;
    return {
      enabled: floor.dieRoom.floorOnboarding,
      run: { id: run.id, number: run.number, waiting: run.status === "queued" && !run.dieInstanceId, dieCode: run.dieCode },
      section: { id: section.id, code: section.sectionCode, series: section.series, name: section.name, hasDrawing: Boolean(section.drawingKey) },
      ideal: ideal ? { tier: ideal.tier, wallHundredthMm: ideal.wallHundredthMm, weightMinG: ideal.weightMinG, weightMaxG: ideal.weightMaxG } : null,
      tierCount: tiers.length,
      /** `code` null: this plant types its numbers, so `add` needs the one on the die. */
      next: { code: typed ? null : (placeholder?.code ?? (await nextObliqueCode(ctx, section))), takesPlaceholder: Boolean(placeholder) },
      dies: rows.map((r) => ({ ...r, usable: r.status === "available" || (r.status === "on_trial" && purpose === "die_trial") })),
      /** Only when the run has no press line yet: the lines to pick from. */
      lines,
    };
  }),

  /** One confirm: the die gets its record and goes to the run. Everything but the run is optional. */
  add: actionProcedure("die.onboard")
    .input(
      z.object({
        pressRunId: z.string().min(1),
        /** Only for a run with no press line, in a plant with more than one. */
        pressLineId: z.string().min(1).optional(),
        markedNo,
        kgPer12ftMilli: z.number().int().min(1).max(500_000).optional(),
        clientRequestId: clientRequestIdSchema,
      }),
    )
    .mutation(async ({ ctx, input: { clientRequestId, ...input } }): Promise<Added> => {
      const floor = await requireOn(ctx);
      let replay: Replay = await openReplay(ctx.db, ctx.companyId, "die_floor.add", clientRequestId, input);
      const replayed = (r: Replay): Added => ({ ...(r.prior!.replay as Omit<Added, "already" | "replayed">), already: false, replayed: true });
      if (replay.prior) return replayed(replay);

      for (let attempt = 1; ; attempt += 1) {
        const run = await loadRun(ctx.db, ctx.companyId, input.pressRunId);
        if (run.dieInstanceId) return await joinOrRefuse(ctx, run, input.markedNo);
        const pressLineId = await lineFor(ctx, run, input.pressLineId);
        await refuseTakenMark(ctx, run.section.id, input.markedNo);
        const [making, answer] = await makeDie(ctx, run, { ...input, naming: floor.dieRoom.naming, newStatus: newCopyStatus(floor), replay, clientRequestId });
        try {
          await issueDieToRun(ctx, { dieInstanceId: making.copy.id, pressLineId, pressRunId: run.id }, making);
          return { ...answer, already: false, replayed: false };
        } catch (e) {
          // Somebody was first: this very request, the other phone on this run, or another run of the section.
          replay = await readReplay(ctx.db, ctx.companyId, replay);
          if (replay.prior) return replayed(replay);
          const lost = e instanceof TRPCError && e.code !== "CONFLICT" ? false : await raceLost(ctx, run, making, floor.dieRoom.naming, input.markedNo);
          if (!lost || attempt === 3) throw e;
        }
      }
    }),

  /** A die of the section that is already here goes to the run (what the die room's issue does). */
  use: actionProcedure("die.onboard")
    .input(z.object({ pressRunId: z.string().min(1), pressLineId: z.string().min(1).optional(), dieInstanceId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      await requireOn(ctx);
      const same = (run: Run) => ({ dieInstanceId: input.dieInstanceId, code: run.dieCode ?? "", runNumber: run.number, already: true });
      const run = await loadRun(ctx.db, ctx.companyId, input.pressRunId);
      if (run.dieInstanceId === input.dieInstanceId) return same(run);
      if (run.dieInstanceId) throw hasDie(run);
      const pressLineId = await lineFor(ctx, run, input.pressLineId);
      try {
        await issueDieToRun(ctx, { dieInstanceId: input.dieInstanceId, pressLineId, pressRunId: run.id });
      } catch (e) {
        const now = await loadRun(ctx.db, ctx.companyId, run.id);
        if (now.dieInstanceId === input.dieInstanceId) return same(now);
        throw e;
      }
      return { ...same(await loadRun(ctx.db, ctx.companyId, run.id)), already: false };
    }),

  /** Dies added on the floor that nobody has checked, newest first; `dieInstanceId` asks about one die. */
  toCheck: companyProcedure
    .input(z.object({ dieInstanceId: z.string().min(1).optional(), limit: z.number().int().min(1).max(100).default(50) }).default({ limit: 50 }))
    .query(async ({ ctx, input }) => {
      const where = and(eq(dieFloorAdd.companyId, ctx.companyId), isNull(dieFloorAdd.checkedAt), input.dieInstanceId ? eq(dieFloorAdd.dieInstanceId, input.dieInstanceId) : undefined);
      const [items, [count]] = await Promise.all([
        ctx.db
          .select({
            dieInstanceId: dieFloorAdd.dieInstanceId,
            code: dieInstance.code,
            status: dieInstance.status,
            sectionId: die.id,
            sectionCode: die.sectionCode,
            sectionSeries: die.series,
            markedNo: dieFloorAdd.markedNo,
            tookPlaceholder: dieFloorAdd.tookPlaceholder,
            runId: dieFloorAdd.pressRunId,
            runNumber: pressRun.number,
            addedByName: user.name,
            addedAt: dieFloorAdd.addedAt,
            latestMilli: sql<number | null>`(select r.kg_per_12ft_milli from die_weight_reading r where r.company_id = ${dieFloorAdd.companyId} and r.die_instance_id = ${dieFloorAdd.dieInstanceId} order by r.read_at desc limit 1)`,
          })
          .from(dieFloorAdd)
          .innerJoin(dieInstance, and(eq(dieInstance.id, dieFloorAdd.dieInstanceId), eq(dieInstance.companyId, dieFloorAdd.companyId)))
          .innerJoin(die, and(eq(die.id, dieInstance.sectionId), eq(die.companyId, dieInstance.companyId)))
          .leftJoin(pressRun, and(eq(pressRun.id, dieFloorAdd.pressRunId), eq(pressRun.companyId, dieFloorAdd.companyId)))
          .leftJoin(user, eq(user.id, dieFloorAdd.addedBy))
          .where(where)
          .orderBy(desc(dieFloorAdd.addedAt), asc(dieFloorAdd.dieInstanceId))
          .limit(input.limit),
        ctx.db.select({ n: sql<number>`count(*)` }).from(dieFloorAdd).where(where),
      ]);
      return { items, total: Number(count?.n ?? 0) };
    }),

  /** The die room (or a manager) has looked at it. Checking it again changes nothing. */
  check: anyActionProcedure("die.card", "masters.publish")
    .input(z.object({ dieInstanceId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      const [row] = await ctx.db
        .select({ code: dieInstance.code, checkedAt: dieFloorAdd.checkedAt })
        .from(dieFloorAdd)
        .innerJoin(dieInstance, and(eq(dieInstance.id, dieFloorAdd.dieInstanceId), eq(dieInstance.companyId, dieFloorAdd.companyId)))
        .where(and(eq(dieFloorAdd.dieInstanceId, input.dieInstanceId), eq(dieFloorAdd.companyId, ctx.companyId)))
        .limit(1);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Die not found" });
      if (row.checkedAt) return { success: true };
      const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
      const mine = and(eq(dieFloorAdd.dieInstanceId, input.dieInstanceId), eq(dieFloorAdd.companyId, ctx.companyId));
      await atomicBatch(ctx.db, [
        ctx.db
          .update(dieFloorAdd)
          .set({ checkedBy: ctx.session.user.id, checkedAt: clockNow(), serverSeq: seq })
          .where(and(mine, isNull(dieFloorAdd.checkedAt))),
        auditInsertGuarded(
          auditCtx(ctx),
          { action: "die_floor.check", subjectType: "die_instance", subjectId: input.dieInstanceId, meta: { code: row.code } },
          { from: dieFloorAdd, where: and(mine, eq(dieFloorAdd.serverSeq, seq)) },
        ),
      ]);
      return { success: true };
    }),
});

/** Did the batch fail because the run, the imported entry, the number or the mark went to somebody else meanwhile? */
async function raceLost(ctx: IssueContext, run: Run, making: IssueMaking, naming: DieNamingScheme, marked: string | undefined): Promise<boolean> {
  if ((await loadRun(ctx.db, ctx.companyId, run.id)).dieInstanceId) return true;
  await refuseTakenMark(ctx, run.section.id, marked);
  const placeholder = await placeholderOf(ctx.db, ctx.companyId, run.section.id);
  if (!making.isNew) return placeholder?.id !== making.copy.id;
  return (await numberFor(ctx, run.section, naming, marked)) !== making.copy.code;
}

/** The statements that make the die: the imported entry confirmed, or a new row with the section's next number. */
async function makeDie(
  ctx: IssueContext,
  run: Run,
  input: { markedNo?: string; kgPer12ftMilli?: number; naming: DieNamingScheme; newStatus: "on_trial" | "available"; replay: Replay; clientRequestId: string },
): Promise<[IssueMaking, Omit<Added, "already" | "replayed">]> {
  const { db, companyId } = ctx;
  const { section } = run;
  const userId = ctx.session!.user.id;
  const status = (await runPurpose(db, companyId, run.id)) === "die_trial" ? input.newStatus : "available";
  const placeholder = await placeholderOf(db, companyId, section.id);
  const code = placeholder?.code ?? (await numberFor(ctx, section, input.naming, input.markedNo));
  const nextNo = nextDieNoSql(sql`${companyId}`, sql`${section.id}`, sql`${section.sectionCode}`);
  const id = placeholder?.id ?? crypto.randomUUID();
  const answer = { dieInstanceId: id, code, runNumber: run.number, tookPlaceholder: Boolean(placeholder) };
  const dieRow = and(eq(dieInstance.id, id), eq(dieInstance.companyId, companyId));
  const markFree = input.markedNo ? sql`not exists (select 1 ${markTakenSql(companyId, section.id, input.markedNo)})` : sql`1`;

  const head = (seq: number, at: Date): SqliteBatchItem[] =>
    placeholder
      ? [
          dieRoomAbortUnless(db, sql`${markFree} and exists (select 1 from die_instance p where p.id = ${id} and p.company_id = ${companyId} and p.status = 'pending' and ${importedUnusedSql(companyId, sql`p.id`)})`),
          db.update(dieInstance).set({ status, serverSeq: seq, updatedAt: at }).where(and(dieRow, eq(dieInstance.status, "pending"))),
        ]
      : [
          // Still the number the screen will name: free, and under orrn's own numbering still the section's next.
          dieRoomAbortUnless(
            db,
            input.naming === "typed"
              ? sql`${markFree} and ${dieCodeFreeSql(companyId, sql`${code}`)}`
              : sql`${markFree} and ${code} = ${section.sectionCode} || '-' || ${nextNo}`,
          ),
          db.insert(dieInstance).values({
            id,
            companyId,
            serverSeq: seq,
            sectionId: section.id,
            seqNo: nextNo,
            code,
            status,
            cavityCount: section.cavityCount,
            createdBy: userId,
            createdAt: at,
            updatedAt: at,
          }),
        ];

  const tail = (seq: number, at: Date): SqliteBatchItem[] => [
    db.insert(dieFloorAdd).values({ dieInstanceId: id, companyId, serverSeq: seq, pressRunId: run.id, markedNo: input.markedNo ?? null, tookPlaceholder: Boolean(placeholder), addedBy: userId, addedAt: at }),
    ...(input.kgPer12ftMilli
      ? [
          db.insert(dieWeightReading).values({
            id: crypto.randomUUID(),
            companyId,
            serverSeq: seq,
            dieInstanceId: id,
            pressRunId: run.id,
            kgPer12ftMilli: input.kgPer12ftMilli,
            lastKgPer12ftMilli: sql`(select r.kg_per_12ft_milli from die_weight_reading r where r.company_id = ${companyId} and r.die_instance_id = ${id} order by r.read_at desc limit 1)`,
            readAt: at,
            createdBy: userId,
            createdAt: at,
          }),
        ]
      : []),
    auditInsert(auditCtx(ctx), {
      id: input.replay.id,
      action: "die_floor.add",
      subjectType: "die_instance",
      subjectId: id,
      meta: {
        code,
        pressRunId: run.id,
        pressRunNumber: run.number,
        markedNo: input.markedNo ?? null,
        kgPer12ftMilli: input.kgPer12ftMilli ?? null,
        tookPlaceholder: Boolean(placeholder),
        ...replayMeta(input.replay, input.clientRequestId, answer),
      },
    }),
  ];
  return [{ copy: { id, code, status, sectionId: section.id, lifeG: placeholder?.lifeG ?? null, sectionDeletedAt: section.deletedAt }, isNew: !placeholder, head, tail }, answer];
}
