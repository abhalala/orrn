/**
 * Bundles that were sold in the plant's old system before orrn (`legacy_bundle_map`).
 *
 * Two things live here:
 * - `markSoldBefore`: a bundle orrn took on as stock, or that the catch-up had to void, had in fact
 *   already left. It becomes sold history (`historical`, status `dispatched`, no yard) and its opening
 *   kg is reversed (`sold_before`). Nothing is applied without the counts of a check sent beside it.
 * - `importSales`: what the old book says about the sale (`legacy_sale`), for bundles that already are
 *   sold history. It never moves a bundle.
 *
 * Reading a sale for the bundle page and the scan is `lib/bundleSale.ts`.
 */
import { TRPCError } from "@trpc/server";
import { and, asc, eq, exists, gt, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import { normalizeSerial } from "@orrn/domain";
import { customer, customerAlias } from "@orrn/db/schema/customers";
import { dispatch, dispatchItem } from "@orrn/db/schema/dispatch";
import { bundle, bundleStatusEvent } from "@orrn/db/schema/inventory";
import { legacyBundleMap, legacySale } from "@orrn/db/schema/legacy";
import { company } from "@orrn/db/schema/tenant";

import type { Context } from "../context";
import { openBundleRows } from "./ageing";
import { atomicBatch, chunk, mapInChunks, pushChunkedInserts, type OrrnDb, type SqliteBatchItem } from "./atomic";
import { auditInsert } from "./audit";
import { now as clockNow } from "./clock";
import { companyTimezone } from "./dayWindow";
import { ymdOfInstant } from "./dispatchFigures";
import { clientRequestIdSchema } from "./importReplay";
import { sourceMeta } from "./ingest/merge/provenance";
import { soldBeforeRows, type PostingCtx } from "./ledger";
import { batchAbortUnlessOn, isBatchAbortOn } from "./orders";
import { nameKey } from "./purchase";
import { openHolds } from "./qa";
import { bundlesPendingReallocation, pendingReallocationOf } from "./reallocate";
import { lostReplayRace, openReplay, readReplay, replayMeta } from "./requestReplay";
import { nextCompanySeq } from "./sequence";

/**
 * The reason the FCMS catch-up gives when it takes a bundle sold after the import out of stock. Such a
 * bundle reads as void only because there was no way to say "sold" then; any other void stays a void.
 */
export const CATCH_UP_VOID_REASON = "Sold in FCMS before the switch to orrn";

/** Bundles per check or request: one `IN` list. */
export const SOLD_BEFORE_MAX = 90;
/** Sheet rows per call. */
export const SALES_MAX = 200;

type Ctx = Pick<Context, "db" | "session" | "impersonation" | "ingestSource"> & { companyId: string };

// ---------------------------------------------------------------------------
// Sold before orrn
// ---------------------------------------------------------------------------

export const SOLD_BEFORE_BLOCKS = [
  "not_from_old_system",
  "already_sold",
  "dispatched",
  "voided_by_hand",
  "on_dispatch",
  "on_order",
  "held_for_order",
  "reallocation_pending",
  "in_ageing",
  "quality_hold",
] as const;
export type SoldBeforeBlock = (typeof SOLD_BEFORE_BLOCKS)[number];

/** Why a bundle cannot be marked, in the words the check and the refusal use. */
const BLOCK_TEXT: Record<SoldBeforeBlock, string> = {
  not_from_old_system: "did not come from the old system",
  already_sold: "is already sold",
  dispatched: "left on a dispatch from orrn",
  voided_by_hand: "was voided for another reason",
  on_dispatch: "is on a dispatch. Take it off first",
  on_order: "is on a sales order. Move it to plant stock first",
  held_for_order: "is held for a sales order. Release it first",
  reallocation_pending: "is waiting on a reallocation approval",
  in_ageing: "is on an ageing trolley",
  quality_hold: "is on quality hold",
};

export type SoldBeforeRow = {
  bundleId: string;
  legacyId: string | null;
  serial: string;
  weightG: number;
  /** What it reads as now; null when it can never be marked. */
  from: "stock" | "catch_up_void" | null;
  blocked: SoldBeforeBlock | null;
};

export const soldBeforeCheckInput = z
  .object({
    bundleIds: z.array(z.string().min(1).max(100)).min(1).max(SOLD_BEFORE_MAX).optional(),
    legacyIds: z.array(z.string().trim().min(1).max(100)).min(1).max(SOLD_BEFORE_MAX).optional(),
  })
  .refine((v) => Boolean(v.bundleIds) !== Boolean(v.legacyIds), "Give bundle ids or old ids");

const ymd = z.string().refine((s) => {
  const t = Date.parse(`${s}T00:00:00.000Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(t) && new Date(t).toISOString().startsWith(s);
}, "Give the day as YYYY-MM-DD");
const fact = (max: number) =>
  z
    .string()
    .max(max)
    .transform((s) => s.replace(/\s+/g, " ").trim() || null)
    .nullish()
    .transform((s) => s ?? null);

export const markSoldBeforeInput = z.object({
  clientRequestId: clientRequestIdSchema,
  reason: z.string().trim().min(3, "Say why").max(500),
  rows: z
    .array(z.object({ bundleId: z.string().min(1).max(100), soldOn: ymd.nullish(), customer: fact(200), invoice: fact(100) }))
    .min(1)
    .max(SOLD_BEFORE_MAX),
  /** What the check counted for exactly these bundles. Anything else now and nothing is written. */
  expect: z.object({
    count: z.number().int().positive(),
    weightG: z.number().int().positive(),
    fromStock: z.number().int().min(0),
    fromVoid: z.number().int().min(0),
  }),
});

type CheckedBundle = typeof bundle.$inferSelect & { legacyId: string | null; lastVoidReason: string | null };

/** The reason on the outer bundle's latest status event (a void by hand reads another one). */
const lastEventReason = sql<string | null>`(
  select e.reason from ${bundleStatusEvent} e
  where e.company_id = "bundle"."company_id" and e.bundle_id = "bundle"."id"
  order by e.at desc, e.rowid desc limit 1
)`;
const bundleColumns = {
  id: bundle.id,
  serial: bundle.serial,
  weightG: bundle.weightG,
  status: bundle.status,
  historical: bundle.historical,
  currentDispatchId: bundle.currentDispatchId,
  salesOrderLineId: bundle.salesOrderLineId,
  heldForLineId: bundle.heldForLineId,
  createdAt: bundle.createdAt,
  legacyId: legacyBundleMap.legacyId,
  lastVoidReason: lastEventReason.as("last_void_reason"),
};
type Candidate = Pick<CheckedBundle, keyof typeof bundleColumns>;

async function judge(db: OrrnDb, companyId: string, found: readonly Candidate[]): Promise<SoldBeforeRow[]> {
  const ids = found.map((b) => b.id);
  if (ids.length === 0) return [];
  const [loads, pending, ageing, quality] = await Promise.all([
    mapInChunks(ids, (part) =>
      db
        .select({ bundleId: dispatchItem.bundleId })
        .from(dispatchItem)
        .innerJoin(dispatch, and(eq(dispatch.id, dispatchItem.dispatchId), eq(dispatch.companyId, companyId)))
        .where(and(eq(dispatchItem.companyId, companyId), inArray(dispatchItem.bundleId, part), inArray(dispatch.status, ["draft", "reserved"]), isNull(dispatch.deletedAt))),
    ),
    bundlesPendingReallocation(db, companyId, ids),
    openBundleRows(db, companyId, ids),
    openHolds(db, companyId, ids),
  ]);
  const loaded = new Set(loads.map((r) => r.bundleId));
  return found.map((b) => {
    const from = b.status === "available" ? ("stock" as const) : b.status === "void" && b.lastVoidReason === CATCH_UP_VOID_REASON ? ("catch_up_void" as const) : null;
    const blocked: SoldBeforeBlock | null = !b.legacyId
      ? "not_from_old_system"
      : b.historical
        ? "already_sold"
        : b.status === "dispatched"
          ? "dispatched"
          : b.status === "reserved" || loaded.has(b.id)
            ? "on_dispatch"
            : !from
              ? "voided_by_hand"
              : b.salesOrderLineId
                ? "on_order"
                : b.heldForLineId
                  ? "held_for_order"
                  : pending.has(b.id)
                    ? "reallocation_pending"
                    : ageing.has(b.id)
                      ? "in_ageing"
                      : quality.has(b.id)
                        ? "quality_hold"
                        : null;
    return { bundleId: b.id, legacyId: b.legacyId, serial: b.serial, weightG: b.weightG, from: blocked === "not_from_old_system" ? null : from, blocked };
  });
}

function totalsOf(rows: readonly SoldBeforeRow[]) {
  const free = rows.filter((r) => !r.blocked);
  return {
    count: free.length,
    weightG: free.reduce((s, r) => s + r.weightG, 0),
    fromStock: free.filter((r) => r.from === "stock").length,
    fromVoid: free.filter((r) => r.from === "catch_up_void").length,
    blocked: rows.length - free.length,
  };
}

const mapOfBundle = (companyId: string) => and(eq(legacyBundleMap.bundleId, bundle.id), eq(legacyBundleMap.companyId, companyId));

/** The dry run of `markSoldBefore`: each bundle, whether it can go, and the counts to send with it. */
export async function checkSoldBefore(db: OrrnDb, companyId: string, input: z.infer<typeof soldBeforeCheckInput>) {
  const ids = [...new Set(input.bundleIds ?? input.legacyIds!.map((id) => id.toLowerCase()))];
  const found = await db
    .select(bundleColumns)
    .from(bundle)
    .leftJoin(legacyBundleMap, mapOfBundle(companyId))
    .where(and(eq(bundle.companyId, companyId), inArray(input.bundleIds ? bundle.id : legacyBundleMap.legacyId, ids)));
  const byKey = new Map(found.map((b) => [input.bundleIds ? b.id : b.legacyId!, b]));
  if (byKey.size !== ids.length) throw new TRPCError({ code: "NOT_FOUND", message: "Bundle not found" });
  const rows = await judge(db, companyId, ids.map((id) => byKey.get(id)!));
  return { rows, total: totalsOf(rows) };
}

/** Every bundle the catch-up voided, page by page, and how many there are in all. */
export async function listCatchUpVoids(db: OrrnDb, companyId: string, input: { cursor?: string | null; limit: number }) {
  const where = and(eq(bundle.companyId, companyId), eq(bundle.status, "void"), eq(bundle.historical, false), sql`${lastEventReason} = ${CATCH_UP_VOID_REASON}`);
  const [[total], found] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)`, weightG: sql<number>`coalesce(sum(${bundle.weightG}), 0)` })
      .from(bundle)
      .innerJoin(legacyBundleMap, mapOfBundle(companyId))
      .where(where),
    db
      .select(bundleColumns)
      .from(bundle)
      .innerJoin(legacyBundleMap, mapOfBundle(companyId))
      .where(and(where, input.cursor ? gt(bundle.serial, input.cursor) : undefined))
      .orderBy(asc(bundle.serial))
      .limit(input.limit + 1),
  ]);
  const page = found.slice(0, input.limit);
  return {
    rows: await judge(db, companyId, page),
    total: { count: Number(total?.count ?? 0), weightG: Number(total?.weightG ?? 0) },
    nextCursor: found.length > input.limit ? page.at(-1)!.serial : null,
  };
}

/**
 * The bundle, ledger and history writes, all or nothing. The conditions of `judge` that another screen
 * can change are repeated in the UPDATE, so a bundle loaded, held or restored after the check fails the
 * whole batch (`isBatchAbortOn(e, "legacy_sale")`).
 */
export function soldBeforeStatements(
  posting: PostingCtx,
  input: { voucherId: string; fromStock: readonly string[]; fromVoid: readonly string[]; reason: string; at: Date },
): SqliteBatchItem[] {
  const { db, companyId, seq } = posting;
  const out: SqliteBatchItem[] = [];
  const id = sql`"bundle"."id"`;
  const free = (ids: readonly string[], status: "available" | "void"): SQL =>
    and(
      eq(bundle.companyId, companyId),
      inArray(bundle.id, [...ids]),
      eq(bundle.status, status),
      eq(bundle.historical, false),
      isNull(bundle.salesOrderLineId),
      isNull(bundle.heldForLineId),
      exists(db.select({ one: sql`1` }).from(legacyBundleMap).where(and(eq(legacyBundleMap.companyId, companyId), sql`${legacyBundleMap.bundleId} = ${id}`))),
      sql`not exists (select 1 from dispatch_item i join dispatch d on d.id = i.dispatch_id and d.company_id = i.company_id
        where i.company_id = ${companyId} and i.bundle_id = ${id} and d.status in ('draft', 'reserved') and d.deleted_at is null)`,
      sql`not exists (select 1 from qa_hold h where h.company_id = ${companyId} and h.bundle_id = ${id} and h.released_at is null)`,
      sql`not exists (select 1 from ageing_row r where r.company_id = ${companyId} and r.bundle_id = ${id} and r.status in ('pending', 'held'))`,
      sql`not ${pendingReallocationOf(companyId, id)}`,
      // Restored and voided again by a person since the check: still void, but no longer the catch-up's void.
      status === "void" ? sql`${lastEventReason} = ${CATCH_UP_VOID_REASON}` : undefined,
    )!;
  for (const [ids, status] of [
    [input.fromStock, "available"],
    [input.fromVoid, "void"],
  ] as const) {
    for (const part of chunk([...ids], 60)) {
      out.push(
        db.update(bundle).set({ status: "dispatched", historical: true, currentDispatchId: null, serverSeq: seq }).where(free(part, status)),
        ...soldBeforeRows(posting, { voucherId: input.voucherId, bundleIds: part, undoVoid: status === "void", reason: input.reason }),
        // Sold history sits in no yard. After the ledger rows, which read the yard it left.
        db
          .update(bundle)
          .set({ locationId: null })
          .where(and(eq(bundle.companyId, companyId), inArray(bundle.id, part), eq(bundle.serverSeq, seq), eq(bundle.historical, true))),
        batchAbortUnlessOn(
          db,
          legacySale,
          sql`(select count(*) from bundle b where b.company_id = ${companyId} and b.server_seq = ${seq} and b.historical = 1 and b.id in (${sql.join(
            part.map((v) => sql`${v}`),
            sql`, `,
          )})) = ${part.length}`,
        ),
      );
    }
  }
  pushChunkedInserts(
    out,
    (rows) => db.insert(bundleStatusEvent).values(rows),
    [...input.fromStock.map((b) => [b, "available"] as const), ...input.fromVoid.map((b) => [b, "void"] as const)].map(([bundleId, fromStatus]) => ({
      id: crypto.randomUUID(),
      companyId,
      bundleId,
      fromStatus,
      toStatus: "dispatched" as const,
      reason: input.reason,
      actorId: posting.userId,
      at: input.at,
    })),
  );
  return out;
}

const changedSinceCheck = () =>
  new TRPCError({ code: "CONFLICT", message: "The bundles changed since they were checked. Check them again; nothing was written" });

export async function markSoldBefore(ctx: Ctx, input: z.infer<typeof markSoldBeforeInput>) {
  const { clientRequestId, ...content } = input;
  let replay = await openReplay(ctx.db, ctx.companyId, "legacy.soldBefore", clientRequestId, content);
  const answer = (prior: Record<string, unknown>) => ({
    success: true,
    replayed: true,
    ...(prior.replay as { count: number; weightG: number; fromStock: number; fromVoid: number }),
  });
  if (replay.prior) return answer(replay.prior);

  const ids = input.rows.map((r) => r.bundleId);
  if (new Set(ids).size !== ids.length) throw new TRPCError({ code: "BAD_REQUEST", message: "A bundle is listed twice" });
  const { rows, total } = await checkSoldBefore(ctx.db, ctx.companyId, { bundleIds: ids });
  const stopped = rows.find((r) => r.blocked);
  if (stopped) throw new TRPCError({ code: "BAD_REQUEST", message: `Bundle ${stopped.serial} ${BLOCK_TEXT[stopped.blocked!]}` });
  const { count, weightG, fromStock, fromVoid } = total;
  if (count !== input.expect.count || weightG !== input.expect.weightG || fromStock !== input.expect.fromStock || fromVoid !== input.expect.fromVoid) {
    throw changedSinceCheck();
  }

  const now = clockNow();
  const facts = input.rows.filter((r) => r.soldOn || r.customer || r.invoice);
  const days = await packedDays(ctx.db, ctx.companyId, facts.map((r) => r.bundleId));
  for (const r of facts) {
    if (!r.soldOn) continue;
    if (r.soldOn > days.today) throw new TRPCError({ code: "BAD_REQUEST", message: "The sold date is in the future" });
    if (r.soldOn < (days.packed.get(r.bundleId) ?? "")) throw new TRPCError({ code: "BAD_REQUEST", message: "The sold date is before the bundle was packed" });
  }
  const certain = await certainCustomers(ctx.db, ctx.companyId, facts.flatMap((r) => r.customer ?? []));

  const seq = await nextCompanySeq({ db: ctx.db }, ctx.companyId);
  const userId = ctx.session!.user.id;
  const statements = soldBeforeStatements(
    { db: ctx.db, companyId: ctx.companyId, userId, seq, postedAt: now },
    {
      voucherId: replay.id,
      fromStock: rows.filter((r) => r.from === "stock").map((r) => r.bundleId),
      fromVoid: rows.filter((r) => r.from === "catch_up_void").map((r) => r.bundleId),
      reason: input.reason,
      at: now,
    },
  );
  pushChunkedInserts(
    statements,
    (part) => ctx.db.insert(legacySale).values(part),
    facts.map((r) => ({
      id: crypto.randomUUID(),
      companyId: ctx.companyId,
      serverSeq: seq,
      bundleId: r.bundleId,
      soldOn: r.soldOn ?? null,
      customerText: r.customer,
      invoiceText: r.invoice,
      customerId: r.customer ? (certain.get(nameKey(r.customer)) ?? null) : null,
      source: "manual" as const,
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
    })),
  );
  const one = rows.length === 1 ? rows[0]! : null;
  const result = { count, weightG, fromStock, fromVoid };
  statements.push(
    auditInsert(ctx, {
      id: replay.id,
      action: "legacy.markSoldBefore",
      subjectType: one ? "bundle" : "legacy_import",
      subjectId: one ? one.bundleId : clientRequestId,
      meta: { ...result, reason: input.reason, serials: rows.map((r) => r.serial), ...replayMeta(replay, clientRequestId, result), ...sourceMeta(ctx) },
    }),
  );
  try {
    await atomicBatch(ctx.db, statements);
  } catch (e) {
    if (lostReplayRace(e, replay) || isBatchAbortOn(e, "legacy_sale")) {
      replay = await readReplay(ctx.db, ctx.companyId, replay);
      if (replay.prior) return answer(replay.prior);
      throw changedSinceCheck();
    }
    throw e;
  }
  return { success: true, replayed: false, ...result };
}

/** The plant's today and the plant day each bundle was packed. */
async function packedDays(db: OrrnDb, companyId: string, bundleIds: readonly string[]) {
  const [co] = await db.select({ settings: company.settings }).from(company).where(eq(company.id, companyId)).limit(1);
  const tz = companyTimezone(co?.settings);
  const rows = await mapInChunks([...bundleIds], (ids) =>
    db.select({ id: bundle.id, at: bundle.createdAt }).from(bundle).where(and(eq(bundle.companyId, companyId), inArray(bundle.id, ids))),
  );
  return { today: ymdOfInstant(tz, clockNow()), packed: new Map(rows.map((r) => [r.id, ymdOfInstant(tz, r.at)])) };
}

/**
 * The live customer a name stands for, by `nameKey`, only where that is certain: exactly one live
 * customer reads the same (case, spaces and punctuation aside) as its name or one of its other names.
 */
async function certainCustomers(db: OrrnDb, companyId: string, names: readonly string[]): Promise<Map<string, string>> {
  const keys = [...new Set(names.map(nameKey).filter(Boolean))];
  if (keys.length === 0) return new Map();
  const live = and(eq(customer.companyId, companyId), isNull(customer.deletedAt));
  const [named, unkeyed, aliases] = await Promise.all([
    mapInChunks(keys, (part) => db.select({ id: customer.id, key: customer.nameKey }).from(customer).where(and(live, inArray(customer.nameKey, part)))),
    // Customers made before `name_key` existed and not looked up since.
    db.select({ id: customer.id, name: customer.name }).from(customer).where(and(live, isNull(customer.nameKey))),
    mapInChunks(keys, (part) =>
      db
        .select({ id: customer.id, key: customerAlias.aliasKey })
        .from(customerAlias)
        .innerJoin(customer, and(eq(customer.id, customerAlias.customerId), live))
        .where(and(eq(customerAlias.companyId, companyId), inArray(customerAlias.aliasKey, part))),
    ),
  ]);
  const ids = new Map<string, Set<string>>();
  for (const c of [...named, ...aliases, ...unkeyed.map((c) => ({ id: c.id, key: nameKey(c.name) }))]) {
    if (!c.key) continue;
    ids.set(c.key, (ids.get(c.key) ?? new Set()).add(c.id));
  }
  return new Map(keys.flatMap((k) => (ids.get(k)?.size === 1 ? [[k, [...ids.get(k)!][0]!] as const] : [])));
}

// ---------------------------------------------------------------------------
// The old sales book
// ---------------------------------------------------------------------------

export const importSalesInput = z.object({
  /** True: say what would happen and write nothing. */
  dryRun: z.boolean(),
  /** Also overwrite sheet facts that read differently now. What a person typed is never overwritten. */
  replaceExisting: z.boolean().default(false),
  rows: z
    .array(
      z.object({
        legacyId: z.string().trim().min(1).max(100).transform((s) => s.toLowerCase()),
        serial: z.string().trim().min(1).max(100).transform(normalizeSerial),
        soldOn: ymd.nullish(),
        customer: fact(200),
        /** The name a person confirmed this spelling stands for; used to find the customer, never shown. */
        matchAs: fact(200),
        invoice: fact(100),
      }),
    )
    .min(1)
    .max(SALES_MAX),
});

export const SALE_OUTCOMES = [
  "add",
  "same",
  "change",
  "kept_manual",
  "unknown_id",
  "number_differs",
  "in_stock",
  "catch_up_void",
  "void",
  "dispatched_here",
] as const;
export type SaleOutcome = (typeof SALE_OUTCOMES)[number];

export async function importSales(ctx: Ctx, input: z.infer<typeof importSalesInput>) {
  const { db, companyId } = ctx;
  const legacyIds = input.rows.map((r) => r.legacyId);
  if (new Set(legacyIds).size !== legacyIds.length) throw new TRPCError({ code: "BAD_REQUEST", message: "An old bundle id is on two rows" });
  const found = await mapInChunks(legacyIds, (ids) =>
    db
      .select({ ...bundleColumns, sale: legacySale })
      .from(legacyBundleMap)
      .innerJoin(bundle, and(eq(bundle.id, legacyBundleMap.bundleId), eq(bundle.companyId, companyId)))
      .leftJoin(legacySale, and(eq(legacySale.bundleId, bundle.id), eq(legacySale.companyId, companyId)))
      .where(and(eq(legacyBundleMap.companyId, companyId), inArray(legacyBundleMap.legacyId, ids))),
  );
  const byLegacyId = new Map(found.map((b) => [b.legacyId, b]));
  const certain = await certainCustomers(db, companyId, input.rows.flatMap((r) => r.matchAs ?? r.customer ?? []));
  const days = await packedDays(db, companyId, found.map((b) => b.id));

  const judged = input.rows.map((r) => {
    const b = byLegacyId.get(r.legacyId);
    const packed = b ? days.packed.get(b.id)! : "";
    const soldOn = r.soldOn && r.soldOn >= packed && r.soldOn <= days.today ? r.soldOn : null;
    const name = r.matchAs ?? r.customer;
    const want = { soldOn, customerText: r.customer, invoiceText: r.invoice, customerId: name ? (certain.get(nameKey(name)) ?? null) : null };
    const outcome: SaleOutcome = !b
      ? "unknown_id"
      : b.serial !== r.serial
        ? "number_differs"
        : !b.historical
          ? b.status === "dispatched"
            ? "dispatched_here"
            : b.status !== "void"
              ? "in_stock"
              : b.lastVoidReason === CATCH_UP_VOID_REASON
                ? "catch_up_void"
                : "void"
          : !b.sale
            ? "add"
            : b.sale.source === "manual"
              ? "kept_manual"
              : (Object.keys(want) as (keyof typeof want)[]).every((k) => b.sale![k] === want[k])
                ? "same"
                : "change";
    return { legacyId: r.legacyId, serial: r.serial, orrnSerial: b?.serial ?? null, bundleId: b?.id ?? null, outcome, dateDropped: Boolean(b && r.soldOn && !soldOn), ...want };
  });
  const writes = judged.filter((j) => j.outcome === "add" || (j.outcome === "change" && input.replaceExisting));
  const counts = {
    ...(Object.fromEntries(SALE_OUTCOMES.map((o) => [o, judged.filter((j) => j.outcome === o).length])) as Record<SaleOutcome, number>),
    written: input.dryRun ? 0 : writes.length,
  };
  const results = judged.map((j) => ({ legacyId: j.legacyId, serial: j.serial, orrnSerial: j.orrnSerial, outcome: j.outcome, dateDropped: j.dateDropped, customerId: j.customerId }));
  if (input.dryRun || writes.length === 0) return { dryRun: input.dryRun, counts, results };

  const seq = await nextCompanySeq({ db }, companyId);
  const now = clockNow();
  const userId = ctx.session!.user.id;
  const statements: SqliteBatchItem[] = [];
  pushChunkedInserts(
    statements,
    (part) =>
      db
        .insert(legacySale)
        .values(part)
        .onConflictDoUpdate({
          target: [legacySale.companyId, legacySale.bundleId],
          set: {
            soldOn: sql`excluded.sold_on`,
            customerText: sql`excluded.customer_text`,
            invoiceText: sql`excluded.invoice_text`,
            customerId: sql`excluded.customer_id`,
            serverSeq: seq,
            updatedAt: now,
          },
          // A person's own words that landed after the read stay.
          setWhere: eq(legacySale.source, "sheet"),
        }),
    writes.map((j) => ({
      id: crypto.randomUUID(),
      companyId,
      serverSeq: seq,
      bundleId: j.bundleId!,
      soldOn: j.soldOn,
      customerText: j.customerText,
      invoiceText: j.invoiceText,
      customerId: j.customerId,
      source: "sheet" as const,
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
    })),
  );
  statements.push(
    auditInsert(ctx, {
      action: "legacy.importSales",
      subjectType: "legacy_import",
      subjectId: null,
      meta: { added: counts.add, changed: input.replaceExisting ? counts.change : 0, linked: writes.filter((j) => j.customerId).length, ...sourceMeta(ctx) },
    }),
  );
  await atomicBatch(db, statements);
  return { dryRun: false, counts, results };
}
