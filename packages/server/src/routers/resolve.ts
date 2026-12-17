import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { classifyCode, dieLabel } from "@orrn/domain";
import { company } from "@orrn/db/schema";
import { die } from "@orrn/db/schema/catalog";
import { bundle } from "@orrn/db/schema/inventory";

import { companyProcedure, publicProcedure, router } from "../index";
import { pinChangeDue, pinSessionRefused } from "../lib/tenantContext";
import { resolveCode } from "../lib/codeResolver";
import { findDiesByCode } from "../lib/dieLookup";

const codeSchema = z.string().min(1).max(500);

/** `fourcubes.orrn.in`, `FOURCUBES.orrn.in:443` or a bare slug to the company slug. */
function slugFromHost(host: string): string {
  const name = host.trim().toLowerCase().replace(/:\d+$/, "");
  return name.split(".")[0] ?? "";
}

export const resolveRouter = router({
  /** Bundle behind a scanned/typed code for the signed-in plant (plant number, old number, legacy cuid, BG serial). */
  byCode: companyProcedure
    .input(z.object({ code: codeSchema }))
    .query(({ ctx, input }) => resolveCode(ctx.db, ctx.companyId, input.code)),

  /**
   * The sections and dies that carry exactly this number, for a scan or a typed number. More than one means
   * the person picks: a section number can equal another section's die number.
   */
  dieCode: companyProcedure
    .input(z.object({ code: codeSchema }))
    .query(({ ctx, input }) => findDiesByCode(ctx.db, ctx.companyId, input.code)),

  /**
   * Page behind the label QR (`https://{host}/b/{number}`). Signed-out callers get only
   * `{ number, section }` (RP5): numbers are sequential and there is no rate limit, so quantity and
   * status must not be enumerable. A caller with a session and a membership in that same company
   * also gets kg, pcs and status. A number two bundles share (a live one and sold FCMS history) gives the
   * same two fields, the section naming both; a member picks one on the page. Unknown host, inactive company,
   * unknown or otherwise ambiguous code all give the same NOT_FOUND so nothing about other tenants can be probed.
   */
  publicBundle: publicProcedure
    .input(z.object({ code: codeSchema, companyHost: z.string().max(255) }))
    .query(async ({ ctx, input }) => {
      const notFound = () => new TRPCError({ code: "NOT_FOUND", message: "Not found" });

      const slug = slugFromHost(input.companyHost);
      if (!slug) throw notFound();
      const [co] = await ctx.db
        .select({ id: company.id })
        .from(company)
        .where(and(eq(company.slug, slug), eq(company.status, "active")))
        .limit(1);
      if (!co) throw notFound();

      const isMember = Boolean(ctx.session && ctx.membership && ctx.companyId === co.id && !pinSessionRefused(ctx) && !pinChangeDue(ctx));
      // Old month-only numbers (`J540`) are a plant-floor convenience; signed-out callers don't get them.
      if (!isMember && classifyCode(input.code).kind === "monthOnly") throw notFound();

      const hit = await resolveCode(ctx.db, co.id, input.code);
      if (hit.kind === "ambiguous" && new Set(hit.candidates.map((c) => c.serial)).size === 1) {
        const code = classifyCode(input.code);
        const number = hit.candidates[0]!.serial;
        // Only when the number itself was asked for: a party number or an old month-only one tells nothing.
        if ("serial" in code && code.serial === number) {
          return { number, section: [...new Set(hit.candidates.map((c) => c.section))].join(" / ") };
        }
      }
      if (hit.kind !== "bundle") throw notFound();

      const [row] = await ctx.db
        .select({
          number: bundle.serial,
          series: die.series,
          sectionCode: die.sectionCode,
          weightG: bundle.weightG,
          quantity: bundle.quantity,
          status: bundle.status,
        })
        .from(bundle)
        .innerJoin(die, and(eq(die.id, bundle.dieId), eq(die.companyId, bundle.companyId)))
        .where(and(eq(bundle.id, hit.bundleId), eq(bundle.companyId, co.id)))
        .limit(1);
      if (!row) throw notFound();

      const base = { number: row.number, section: dieLabel(row.series, row.sectionCode) };
      if (!isMember) return base;
      return { ...base, kg: row.weightG / 1000, pcs: row.quantity, status: row.status };
    }),
});
