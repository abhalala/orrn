/**
 * Settings > WhatsApp (design 2026-12-17): a person links their own number, sees the link and ends it; a member with
 * `users.manage` sees and ends every link of the plant. Browser or app session only: a tool token never reaches here.
 */
import { TRPCError } from "@trpc/server";
import { company, mcpGrant, user } from "@orrn/db/schema";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import { z } from "zod";

import { actionProcedure, companyProcedure, router } from "../index";
import { now } from "../lib/clock";
import { TRPCMetaError } from "../lib/errorMeta";
import { normalPhone, whatsappBotNumber, whatsappOn } from "../lib/whatsapp/config";
import { createLinkCode, endLink, endLinkCodes } from "../lib/whatsapp/link";
import { WHATSAPP_IDLE_MS } from "../lib/ownerMcp/grant";

const FRESH_MS = 10 * 60 * 1000;
const refuse = () => new TRPCError({ code: "FORBIDDEN", message: "You don't have permission to do that" });

/** A tool token or an impersonating platform admin never makes, sees or ends a link. */
function assertPerson(ctx: { impersonation?: unknown }): void {
  if ((ctx as { via?: unknown }).via !== undefined || ctx.impersonation) throw refuse();
}

const linked = (companyId: string) =>
  and(eq(mcpGrant.companyId, companyId), eq(mcpGrant.channel, "whatsapp"), isNull(mcpGrant.revokedAt), gt(mcpGrant.expiresAt, now()));
const awake = (g: { lastUsedAt: Date | null; createdAt: Date }) => now().getTime() - (g.lastUsedAt ?? g.createdAt).getTime() <= WHATSAPP_IDLE_MS;

async function onHere(ctx: { db: any; companyId: string }): Promise<boolean> {
  const row = await ctx.db.select({ slug: company.slug }).from(company).where(eq(company.id, ctx.companyId)).get();
  return whatsappOn(row?.slug);
}

export const whatsappRouter = router({
  status: companyProcedure.query(async ({ ctx }) => {
    assertPerson(ctx);
    const on = await onHere(ctx);
    const g = await ctx.db
      .select({ id: mcpGrant.id, phone: mcpGrant.phone, createdAt: mcpGrant.createdAt, expiresAt: mcpGrant.expiresAt, lastUsedAt: mcpGrant.lastUsedAt })
      .from(mcpGrant)
      .where(and(linked(ctx.companyId), eq(mcpGrant.userId, ctx.session.user.id)))
      .orderBy(desc(mcpGrant.createdAt))
      .get();
    return {
      on,
      botNumber: on ? whatsappBotNumber() : null,
      link: g && awake(g) ? { id: g.id, phone: g.phone ?? "", since: g.createdAt.toISOString(), until: g.expiresAt.toISOString() } : null,
    };
  }),

  code: companyProcedure.input(z.strictObject({ phone: z.string().trim().min(8).max(24) })).mutation(async ({ ctx, input }) => {
    assertPerson(ctx);
    if (!(await onHere(ctx))) throw new TRPCError({ code: "FORBIDDEN", message: "The WhatsApp bot is not on for this plant" });
    const session = ctx.session.session as { signInMethod?: unknown; createdAt?: unknown } | undefined;
    const since = session?.createdAt ? new Date(session.createdAt as string | Date).getTime() : NaN;
    const age = now().getTime() - since;
    // A shared plant computer left signed in must not link the next person's phone to somebody else's login.
    if (!(age <= FRESH_MS && age >= -60_000)) {
      throw new TRPCMetaError({ code: "FORBIDDEN", message: "Sign in again to link WhatsApp.", meta: { reason: "FRESH_SIGN_IN_NEEDED" } });
    }
    const u = await ctx.db.select({ must: user.mustChangePassword }).from(user).where(eq(user.id, ctx.session.user.id)).get();
    if (!u || u.must) throw new TRPCError({ code: "FORBIDDEN", message: "Set a new password first" });
    const phone = normalPhone(input.phone);
    if (!phone) throw new TRPCError({ code: "BAD_REQUEST", message: "That is not a phone number" });
    const made = await createLinkCode(ctx, { phone, signInMethod: typeof session?.signInMethod === "string" ? session.signInMethod : null });
    if (!made) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many codes. Try again in an hour" });
    return { code: made.code, phone, expiresAt: made.expiresAt.toISOString() };
  }),

  unlink: companyProcedure.mutation(async ({ ctx }) => {
    assertPerson(ctx);
    const mine = await ctx.db.select({ id: mcpGrant.id }).from(mcpGrant).where(and(linked(ctx.companyId), eq(mcpGrant.userId, ctx.session.user.id))).all();
    for (const g of mine) await endLink(ctx, g.id);
    await endLinkCodes(ctx.db, ctx.companyId, ctx.session.user.id);
    return { ended: mine.length };
  }),

  links: router({
    list: actionProcedure("users.manage").query(async ({ ctx }) => {
      assertPerson(ctx);
      const rows = await ctx.db
        .select({ id: mcpGrant.id, name: user.name, role: mcpGrant.roleAtMint, phone: mcpGrant.phone, createdAt: mcpGrant.createdAt, lastUsedAt: mcpGrant.lastUsedAt })
        .from(mcpGrant)
        .innerJoin(user, eq(user.id, mcpGrant.userId))
        .where(linked(ctx.companyId))
        .orderBy(desc(mcpGrant.createdAt))
        .all();
      return rows.filter(awake).map((r) => ({ id: r.id, name: r.name, role: r.role, phone: r.phone ?? "", lastUsedAt: r.lastUsedAt?.toISOString() ?? null }));
    }),
    end: actionProcedure("users.manage").input(z.strictObject({ id: z.string().min(1).max(64) })).mutation(async ({ ctx, input }) => {
      assertPerson(ctx);
      if (!(await endLink(ctx, input.id))) throw new TRPCError({ code: "NOT_FOUND", message: "Not found" });
      return { ended: 1 };
    }),
  }),
});
