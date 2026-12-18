/**
 * Plant reports (spec P19). PL-8 adds the monthly sales register CSV for Tally (spec P12: Tally
 * stays the invoice of record; orrn exports what left the gate with PL and invoice numbers).
 * PL-11 adds the other reports to this router.
 */
import { TRPCError } from "@trpc/server";
import { and, asc, eq, gte, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";

import { customer } from "@orrn/db/schema/customers";
import { dispatch, dispatchItem } from "@orrn/db/schema/dispatch";
import { bundle } from "@orrn/db/schema/inventory";
import { salesOrder, salesOrderLine } from "@orrn/db/schema/sales";
import { company } from "@orrn/db/schema/tenant";

import { readFloorSettings } from "@orrn/domain";

import { actionProcedure, anyActionProcedure, router } from "../index";
import { now } from "../lib/clock";
import {
  PLAN_ACTUAL_GROUPS,
  materialReconciliation,
  morningFigures,
  orderLineWip,
  planActual,
  planBilletNeed,
  recutRegister,
  rejectionRegister,
  unpackedStock,
} from "../lib/regReports";
import { ageingReportInput } from "../lib/ageingContracts";
import { AGEING_REPORT_COLUMNS, ageingReport } from "../lib/ageingServer";
import { companyTimezone, zonedMidnightMs, zonedYmd } from "../lib/dayWindow";

/** Rows per register: a plant ships a few hundred loads a month; the cap keeps one call bounded. */
export const MAX_REGISTER_ROWS = 5_000;

const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * One CSV cell (RFC 4180). Text that a spreadsheet would run as a formula (= + - @, tab, CR) gets a
 * leading apostrophe, so a customer named "=HYPERLINK(…)" stays text when the CA opens the file.
 */
export function csvCell(value: string | number | null | undefined): string {
  if (value == null) return "";
  if (typeof value === "number") return String(value);
  let text = value;
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const SALES_REGISTER_COLUMNS = [
  "Date",
  "PL no",
  "Invoice no",
  "Invoice date",
  "Customer",
  "GSTIN",
  "Vehicle",
  "Transporter",
  "Bundles",
  "Pcs",
  "Kg",
  "PO numbers",
  "Dispatch",
] as const;

/** Added at the end only in a month that has a return, so every other month's file reads as it always did. */
export const SALES_REGISTER_RETURN_COLUMNS = ["Returned bundles", "Returned kg"] as const;

const regDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Day as YYYY-MM-DD");
const regId = z.string().min(1).max(64);
/** A register covers at most a year: the period must end on or after it starts. */
function assertRange(from: string, to: string) {
  if (to < from) throw new TRPCError({ code: "BAD_REQUEST", message: "The period must end after it starts" });
  if (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) > 366 * 86_400_000) throw new TRPCError({ code: "BAD_REQUEST", message: "Pick a period of at most a year" });
}

export const reportsRouter = router({
  /**
   * W3-AG-S `reports.ageing` (spec §5): one row per trolley line whose batch went in between `from` and
   * `to` (company days, both included), paginated; `format: "csv"` is the same query as a file page.
   */
  ageing: anyActionProcedure("reports.read")
    .input(ageingReportInput)
    .query(async ({ ctx, input }) => {
      const [row] = await ctx.db.select({ settings: company.settings }).from(company).where(eq(company.id, ctx.companyId)).limit(1);
      const settings = (row?.settings ?? {}) as Record<string, unknown>;
      const tz = companyTimezone(settings);
      const ymd = (d: string) => {
        const [year, month, day] = d.split("-").map(Number) as [number, number, number];
        return { year, month, day };
      };
      const to = ymd(input.to);
      const { rows, total } = await ageingReport(
        ctx.db,
        ctx.companyId,
        { ...input, fromMs: zonedMidnightMs(tz, ymd(input.from)), toMs: zonedMidnightMs(tz, { ...to, day: to.day + 1 }) },
        readFloorSettings(settings).shifts,
      );
      if (input.format === "json") return { rows, total, csv: null as string | null, filename: null as string | null };
      const lines = [AGEING_REPORT_COLUMNS.map(csvCell).join(",")];
      const at = (v: number | null) => (v == null ? "" : new Date(v).toISOString());
      const c = (v: number | null) => (v == null ? "" : (v / 10).toFixed(1));
      for (const r of rows) {
        lines.push(
          [
            r.batchNumber, r.ovenCode, r.trolleyCode, r.shiftName, at(r.inAt), at(r.outAt), r.soakMin, r.recipeSoakMin, c(r.setTempCX10), c(r.actualMinX10), c(r.actualMaxX10),
            r.pressRunNumber, r.salesOrderNumber, r.customerName, r.customerPo, r.castCode, r.dieInstanceCode, r.sectionLabel, r.lengthMm, r.loadedPcs, r.takenByPackPcs,
            r.onBundlesPcs, r.remainingPcs, r.held ? "held" : "", r.source === "manual" ? "typed" : r.source, r.hardnessMethod, r.sampleCount, c(r.medianX10),
            r.pass == null ? "" : r.pass ? "pass" : "fail",
          ]
            .map((v) => csvCell(v as string | number | null))
            .join(","),
        );
      }
      return { rows, total, csv: `${lines.join("\r\n")}\r\n`, filename: `ageing-${input.from}-${input.to}-${input.offset / input.limit + 1}.csv` };
    }),

  /**
   * Completed dispatches of one company calendar month (by completion time on the company clock),
   * one row each: date, PL no, Tally invoice no/date, customer + GSTIN, vehicle, transporter,
   * bundles, pcs, kg (3 decimals, no grouping) and PO numbers. Reports readers and the accounts
   * export role (office, accountant) may pull it.
   */
  salesRegisterCsv: anyActionProcedure("reports.read", "export.accounts")
    .input(z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use YYYY-MM") }))
    .query(async ({ ctx, input }) => {
      const [year, month] = input.month.split("-").map(Number) as [number, number];
      const [co] = await ctx.db.select({ settings: company.settings }).from(company).where(eq(company.id, ctx.companyId)).limit(1);
      const tz = companyTimezone(co?.settings);
      const startMs = zonedMidnightMs(tz, { year, month, day: 1 });
      const endMs = zonedMidnightMs(tz, { year, month: month + 1, day: 1 });
      if (!(endMs > startMs)) throw new TRPCError({ code: "BAD_REQUEST", message: "Unknown month" });

      const inMonth = and(
        eq(dispatch.companyId, ctx.companyId),
        eq(dispatch.status, "completed"),
        isNull(dispatch.deletedAt),
        gte(dispatch.completedAt, new Date(startMs)),
        lt(dispatch.completedAt, new Date(endMs)),
      );

      const [rows, totals, pos] = await Promise.all([
        ctx.db
          .select({
            id: dispatch.id,
            code: dispatch.code,
            completedAt: dispatch.completedAt,
            // Dispatches completed before PL-8 have no pl_number; their packing list code is the number.
            plNumber: sql<string | null>`coalesce(${dispatch.plNumber}, (select pl.code from packing_list pl where pl.company_id = ${ctx.companyId} and pl.dispatch_id = ${dispatch}.${sql.identifier("id")} order by pl.created_at desc limit 1))`,
            invoiceNumber: dispatch.invoiceNumber,
            invoiceDate: dispatch.invoiceDate,
            vehicleNo: dispatch.vehicleNo,
            transporter: dispatch.transporter,
            customerName: customer.name,
            gstin: customer.taxId,
          })
          .from(dispatch)
          .innerJoin(customer, and(eq(customer.id, dispatch.customerId), eq(customer.companyId, ctx.companyId)))
          .where(inMonth)
          .orderBy(asc(dispatch.completedAt), asc(dispatch.id))
          .limit(MAX_REGISTER_ROWS + 1),
        ctx.db
          .select({
            id: dispatchItem.dispatchId,
            // Bundles, pcs and kg are what stayed with the customer; what came back has its own columns.
            bundles: sql<number>`sum(case when ${dispatchItem.returnId} is null then 1 else 0 end)`,
            pcs: sql<number>`coalesce(sum(case when ${dispatchItem.returnId} is null then ${bundle.quantity} else 0 end), 0)`,
            weightG: sql<number>`coalesce(sum(case when ${dispatchItem.returnId} is null then ${bundle.weightG} else 0 end), 0)`,
            returnedBundles: sql<number>`sum(case when ${dispatchItem.returnId} is null then 0 else 1 end)`,
            returnedG: sql<number>`coalesce(sum(case when ${dispatchItem.returnId} is null then 0 else ${bundle.weightG} end), 0)`,
          })
          .from(dispatchItem)
          .innerJoin(dispatch, and(eq(dispatch.id, dispatchItem.dispatchId), eq(dispatch.companyId, ctx.companyId)))
          .innerJoin(bundle, and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, ctx.companyId)))
          .where(and(eq(dispatchItem.companyId, ctx.companyId), inMonth))
          .groupBy(dispatchItem.dispatchId),
        ctx.db
          .selectDistinct({
            id: dispatchItem.dispatchId,
            po: sql<string | null>`coalesce(nullif(trim(${salesOrder.poNumber}), ''), nullif(trim(${bundle.poNumber}), ''))`,
          })
          .from(dispatchItem)
          .innerJoin(dispatch, and(eq(dispatch.id, dispatchItem.dispatchId), eq(dispatch.companyId, ctx.companyId)))
          .innerJoin(bundle, and(eq(bundle.id, dispatchItem.bundleId), eq(bundle.companyId, ctx.companyId)))
          .leftJoin(
            salesOrderLine,
            and(eq(salesOrderLine.id, dispatchItem.salesOrderLineId), eq(salesOrderLine.companyId, ctx.companyId)),
          )
          .leftJoin(salesOrder, and(eq(salesOrder.id, salesOrderLine.salesOrderId), eq(salesOrder.companyId, ctx.companyId)))
          .where(and(eq(dispatchItem.companyId, ctx.companyId), inMonth)),
      ]);
      if (rows.length > MAX_REGISTER_ROWS) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `More than ${MAX_REGISTER_ROWS} dispatches in one month; ask support for a split export` });
      }

      const byId = new Map(totals.map((t) => [t.id, t]));
      const poById = new Map<string, Set<string>>();
      for (const p of pos) {
        if (!p.po) continue;
        const set = poById.get(p.id) ?? new Set<string>();
        set.add(p.po);
        poById.set(p.id, set);
      }
      const natural = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

      const anyReturn = totals.some((t) => Number(t.returnedBundles) > 0);
      const lines = [[...SALES_REGISTER_COLUMNS, ...(anyReturn ? SALES_REGISTER_RETURN_COLUMNS : [])].join(",")];
      for (const r of rows) {
        const t = byId.get(r.id);
        const at = r.completedAt instanceof Date ? r.completedAt.getTime() : Number(r.completedAt);
        const d = zonedYmd(tz, at);
        const kg = (Number(t?.weightG ?? 0) / 1000).toFixed(3);
        lines.push(
          [
            csvCell(`${d.year}-${pad2(d.month)}-${pad2(d.day)}`),
            csvCell(r.plNumber),
            csvCell(r.invoiceNumber),
            csvCell(r.invoiceDate),
            csvCell(r.customerName),
            csvCell(r.gstin),
            csvCell(r.vehicleNo),
            csvCell(r.transporter),
            csvCell(Number(t?.bundles ?? 0)),
            csvCell(Number(t?.pcs ?? 0)),
            csvCell(kg),
            csvCell([...(poById.get(r.id) ?? [])].sort((a, b) => natural.compare(a, b)).join("; ")),
            csvCell(r.code),
            ...(anyReturn ? [csvCell(Number(t?.returnedBundles ?? 0)), csvCell((Number(t?.returnedG ?? 0) / 1000).toFixed(3))] : []),
          ].join(","),
        );
      }
      return { filename: `sales-register-${input.month}.csv`, csv: `${lines.join("\r\n")}\r\n`, rows: rows.length };
    }),

  // ── XE parity lane REG: registers and views (reports.read unless said) ──────

  /** #30 Rejection register: press QC rejects of logged runs and pack rejects, paged; totals over the filter. */
  rejections: anyActionProcedure("reports.read")
    .input(
      z.object({
        from: regDay,
        to: regDay,
        sectionId: regId.optional(),
        pressLineId: regId.optional(),
        shiftId: regId.optional(),
        reason: z.string().max(200).optional(),
        source: z.enum(["press", "pack"]).optional(),
        limit: z.number().int().min(1).max(500).default(100),
        offset: z.number().int().min(0).default(0),
      }),
    )
    .query(({ ctx, input }) => {
      assertRange(input.from, input.to);
      return rejectionRegister(ctx.db, ctx.companyId, input);
    }),

  /** #31 Recut register: bundles cut shorter than their trolley line, with the reason and the kg lost. */
  recuts: anyActionProcedure("reports.read")
    .input(z.object({ from: regDay, to: regDay, sectionId: regId.optional(), limit: z.number().int().min(1).max(500).default(100), offset: z.number().int().min(0).default(0) }))
    .query(({ ctx, input }) => {
      assertRange(input.from, input.to);
      return recutRegister(ctx.db, ctx.companyId, input);
    }),

  /** #32 Where every kg of each open order line sits. Office staff answer "where is my order" from it. */
  wip: anyActionProcedure("reports.read", "order.manage")
    .input(z.object({ customerId: regId.optional(), orderId: regId.optional(), limit: z.number().int().min(1).max(200).default(50), offset: z.number().int().min(0).default(0) }).default({ limit: 50, offset: 0 }))
    .query(({ ctx, input }) => orderLineWip(ctx.db, ctx.companyId, input)),

  /** #53 Plan against actual: planned kg of released plans against the good kg of their logged runs. */
  planActual: anyActionProcedure("reports.read")
    .input(z.object({ from: regDay, to: regDay, groupBy: z.enum(PLAN_ACTUAL_GROUPS).default("press") }))
    .query(({ ctx, input }) => {
      assertRange(input.from, input.to);
      return planActual(ctx.db, ctx.companyId, input);
    }),

  /** #96 Unpacked stock: released from ageing and not packed yet, per section and copy. */
  unpacked: anyActionProcedure("reports.read", "bundle.pack")
    .input(z.object({ sectionId: regId.optional() }).default({}))
    .query(({ ctx, input }) => unpackedStock(ctx.db, ctx.companyId, input)),

  /** #74 Material reconciliation: opening + in - out + gap = closing per material class, from the ledger. */
  materials: anyActionProcedure("reports.read")
    .input(z.object({ from: regDay, to: regDay }))
    .query(({ ctx, input }) => {
      assertRange(input.from, input.to);
      return materialReconciliation(ctx.db, ctx.companyId, input);
    }),

  /** #49 Billets a press plan needs, by alloy and length, with a readiness dot per line. */
  billetNeed: anyActionProcedure("reports.read", "order.plan")
    .input(z.object({ planId: regId }))
    .query(async ({ ctx, input }) => {
      const [plan] = await ctx.db.all<{ id: string }>(sql`select id from press_plan where company_id = ${ctx.companyId} and id = ${input.planId}`);
      if (!plan) throw new TRPCError({ code: "NOT_FOUND", message: "Plan not found" });
      return planBilletNeed(ctx.db, ctx.companyId, input.planId);
    }),

  /** #81 The owner's page: yesterday's numbers, the same figures as the morning mail (#82). */
  morning: actionProcedure("mis.view")
    .input(z.object({ day: regDay.optional() }).default({}))
    .query(({ ctx, input }) => morningFigures(ctx.db, ctx.companyId, now(), input.day)),
});
