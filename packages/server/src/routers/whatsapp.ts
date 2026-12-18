/**
 * Settings > WhatsApp (design 2026-12-17): a person links their own number, sees the link and ends it; a member with
 * `users.manage` sees and ends every link of the plant, and links floor members. Browser or app session only: a tool token never reaches here.
 */
import { TRPCError } from "@trpc/server";
import { company, mcpGrant, membership, user } from "@orrn/db/schema";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";

import { actionProcedure, companyProcedure, refusePhoneSession, router } from "../index";
import { now } from "../lib/clock";
import { TRPCMetaError } from "../lib/errorMeta";
import { isPinSession } from "../lib/tenantContext";
import { normalPhone, whatsappBotNumber, whatsappOn } from "../lib/whatsapp/config";
import { ADMIN_LINK_ROLES, createLinkCode, endLink, endLinkCodes, linkForMember } from "../lib/whatsapp/link";
import { whatsappAwake } from "../lib/ownerMcp/grant";

const FRESH_MS = 10 * 60 * 1000;
const refuse = () => new TRPCError({ code: "FORBIDDEN", message: "You don't have permission to do that" });

/** A tool token or an impersonating platform admin never makes, sees or ends a link. */
function assertPerson(ctx: { impersonation?: unknown }): void {
  if ((ctx as { via?: unknown }).via !== undefined || ctx.impersonation) throw refuse();
}

const linked = (companyId: string) =>
  and(eq(mcpGrant.companyId, companyId), eq(mcpGrant.channel, "whatsapp"), isNull(mcpGrant.revokedAt));

async function onHere(ctx: { db: any; companyId: string }): Promise<boolean> {
  const row = await ctx.db.select({ slug: company.slug }).from(company).where(eq(company.id, ctx.companyId)).get();
  return whatsappOn(row?.slug);
}

/** The bot serves this plant, the sign-in is at most 10 minutes old and the password is the person's own. */
async function assertMayLink(ctx: { db: any; companyId: string; session: { user: { id: string }; session?: unknown } }): Promise<{ signInMethod: string | null }> {
  // A WhatsApp code reaches whoever holds the phone; a link would outlive the number (docs/WHATSAPP_OTP.md).
  refusePhoneSession(ctx.session);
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
  return { signInMethod: typeof session?.signInMethod === "string" ? session.signInMethod : null };
}

const phoneInput = z.string().trim().min(8).max(24);
function phoneOr400(raw: string): string {
  const phone = normalPhone(raw);
  if (!phone) throw new TRPCError({ code: "BAD_REQUEST", message: "That is not a phone number" });
  return phone;
}

export const whatsappRouter = router({
  status: companyProcedure.query(async ({ ctx }) => {
    assertPerson(ctx);
    const on = await onHere(ctx);
    const g = await ctx.db
      .select({ id: mcpGrant.id, phone: mcpGrant.phone, createdAt: mcpGrant.createdAt, lastUsedAt: mcpGrant.lastUsedAt })
      .from(mcpGrant)
      .where(and(linked(ctx.companyId), eq(mcpGrant.userId, ctx.session.user.id)))
      .orderBy(desc(mcpGrant.createdAt))
      .get();
    return {
      on,
      /** False for a PIN sign-in: an admin links that person. */
      ownCode: !isPinSession(ctx),
      botNumber: on ? whatsappBotNumber() : null,
      link: g && whatsappAwake(g) ? { id: g.id, phone: g.phone ?? "", since: g.createdAt.toISOString() } : null,
    };
  }),

  code: companyProcedure.input(z.strictObject({ phone: phoneInput })).mutation(async ({ ctx, input }) => {
    assertPerson(ctx);
    // Whoever set a PIN knows it and its session ends within a day; a link would outlive both.
    if (isPinSession(ctx)) throw new TRPCError({ code: "FORBIDDEN", message: "Ask an admin to link your number" });
    const { signInMethod } = await assertMayLink(ctx);
    const phone = phoneOr400(input.phone);
    const made = await createLinkCode(ctx, { phone, signInMethod });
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
    /** The members an admin may link by typing their number. */
    people: actionProcedure("users.manage").query(async ({ ctx }) => {
      assertPerson(ctx);
      return ctx.db
        .select({ userId: user.id, name: user.name, role: membership.role })
        .from(membership)
        .innerJoin(user, eq(user.id, membership.userId))
        .where(and(eq(membership.companyId, ctx.companyId), inArray(membership.role, [...ADMIN_LINK_ROLES])))
        .orderBy(asc(user.name))
        .all();
    }),
    add: actionProcedure("users.manage")
      .input(z.strictObject({ userId: z.string().min(1).max(64), phone: phoneInput }))
      .mutation(async ({ ctx, input }) => {
        assertPerson(ctx);
        await assertMayLink(ctx);
        const phone = phoneOr400(input.phone);
        const r = await linkForMember(ctx, { userId: input.userId, phone });
        if (r === "not_found") throw new TRPCError({ code: "NOT_FOUND", message: "Not found" });
        if (r === "secure") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This plant asks for a secure sign-in, so members link with a code" });
        if (r !== "ok") throw new TRPCError({ code: "BAD_REQUEST", message: "That person or number is already linked, or needs a code" });
        return { phone };
      }),
    list: actionProcedure("users.manage").query(async ({ ctx }) => {
      assertPerson(ctx);
      const rows = await ctx.db
        .select({ id: mcpGrant.id, name: user.name, role: mcpGrant.roleAtMint, phone: mcpGrant.phone, createdAt: mcpGrant.createdAt, lastUsedAt: mcpGrant.lastUsedAt })
        .from(mcpGrant)
        .innerJoin(user, eq(user.id, mcpGrant.userId))
        .where(linked(ctx.companyId))
        .orderBy(desc(mcpGrant.createdAt))
        .all();
      return rows.filter(whatsappAwake).map((r) => ({ id: r.id, name: r.name, role: r.role, phone: r.phone ?? "", lastUsedAt: r.lastUsedAt?.toISOString() ?? null }));
    }),
    end: actionProcedure("users.manage").input(z.strictObject({ id: z.string().min(1).max(64) })).mutation(async ({ ctx, input }) => {
      assertPerson(ctx);
      if (!(await endLink(ctx, input.id))) throw new TRPCError({ code: "NOT_FOUND", message: "Not found" });
      return { ended: 1 };
    }),
  }),
});
