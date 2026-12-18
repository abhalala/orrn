/**
 * Linking a WhatsApp number to a membership (design 2026-12-17).
 *
 * The signed-in person types their number in Settings and gets a code. The code works once, for 10 minutes, and only
 * when the bot says it came from that number. So a code read over somebody's shoulder, or in a group, links nobody
 * else. Redeeming it makes an `mcp_grant` of channel `whatsapp` for the membership and role the code was made for.
 * A floor member can also be linked by an admin (`linkForMember`). The link has no token: the bot names the number.
 */
import type { createDb } from "@orrn/db";
import { company, mcpGrant, membership, whatsappLinkCode } from "@orrn/db/schema";
import type { CompanyRole } from "@orrn/db/schema/tenant";
import { and, eq, gt, isNull, lt, or, sql } from "drizzle-orm";

import type { Context } from "../../context";
import { abortBatchUnlessChanged, atomicBatch, isBatchAbort } from "../atomic";
import { batchAbortUnlessOn, isBatchAbortOn } from "../orders";
import { auditInsert } from "../audit";
import { hashBuddyToken } from "../buddy/token";
import { now } from "../clock";
import { createId } from "../id";
import { WHATSAPP_IDLE_MS, whatsappAwake } from "../ownerMcp/grant";
import { whatsappOn } from "./config";

type Db = ReturnType<typeof createDb>;

export const LINK_CODE_MS = 10 * 60 * 1000;
export const LINK_CODES_PER_HOUR = 10;
export const LINK_CODE_FAILURES = 5;
const DAY = 24 * 60 * 60 * 1000;

/**
 * The roles an admin may link for somebody else, by typing their number. Nobody proves here that the number is theirs, so a
 * wrong digit gives a stranger these rights: never a role that runs the plant or sees its money. Those link with a code.
 */
export const ADMIN_LINK_ROLES: readonly CompanyRole[] = ["supervisor", "packer", "foundry", "press", "storekeeper", "die_room", "operator", "viewer"];

// 32 letters and digits with no 0/O or 1/I, so a code survives being read out. 8 of them are 40 bits.
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function newCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => ALPHABET[b & 31]).join("");
}

export const normalCode = (raw: string): string => raw.toUpperCase().replace(/[\s-]/g, "");
const hashCode = (code: string) => hashBuddyToken(`whatsapp-link:${code}`);

export async function createLinkCode(
  ctx: { db: Db; companyId: string; role: CompanyRole; membership: { id: string } } & Pick<Context, "session">,
  input: { phone: string; signInMethod: string | null },
): Promise<{ code: string; expiresAt: Date } | null> {
  const at = now();
  const userId = ctx.session!.user.id;
  const mine = and(eq(whatsappLinkCode.companyId, ctx.companyId), eq(whatsappLinkCode.userId, userId));
  const recent = await ctx.db
    .select({ n: sql<number>`count(*)` })
    .from(whatsappLinkCode)
    .where(and(mine, gt(whatsappLinkCode.createdAt, new Date(at.getTime() - 60 * 60 * 1000))))
    .get();
  if (Number(recent?.n ?? 0) >= LINK_CODES_PER_HOUR) return null;
  const code = newCode();
  const id = createId();
  const expiresAt = new Date(at.getTime() + LINK_CODE_MS);
  await atomicBatch(ctx.db, [
    ctx.db.delete(whatsappLinkCode).where(and(mine, lt(whatsappLinkCode.createdAt, new Date(at.getTime() - DAY)))),
    // One live code per person: a new one ends the last.
    ctx.db.update(whatsappLinkCode).set({ usedAt: at }).where(and(mine, isNull(whatsappLinkCode.usedAt))),
    ctx.db.insert(whatsappLinkCode).values({
      id,
      companyId: ctx.companyId,
      userId,
      membershipId: ctx.membership.id,
      roleAtMint: ctx.role,
      phone: input.phone,
      codeHash: await hashCode(code),
      signInMethod: input.signInMethod,
      createdAt: at,
      expiresAt,
    }),
    auditInsert(ctx as never, { action: "whatsapp.code", subjectType: "whatsapp_link", subjectId: id, meta: { phone: input.phone } }),
  ] as never);
  return { code, expiresAt };
}

type LinkFor = { companyId: string; userId: string; membershipId: string; role: CompanyRole; phone: string; account: string | null; signInMethod: string | null; createdBy: string };

/** The statements that make a link: one per person in a plant, one person per number. */
function linkStatements(db: Db, who: LinkFor, grantId: string, at: Date) {
  const actor = { db, companyId: who.companyId, session: { user: { id: who.createdBy } } as unknown as Context["session"], impersonation: null };
  return [
    db
      .update(mcpGrant)
      .set({ revokedAt: at, revokedReason: "replaced" })
      .where(and(eq(mcpGrant.channel, "whatsapp"), isNull(mcpGrant.revokedAt), or(eq(mcpGrant.phone, who.phone), and(eq(mcpGrant.userId, who.userId), eq(mcpGrant.companyId, who.companyId))))),
    db.insert(mcpGrant).values({
      id: grantId,
      companyId: who.companyId,
      userId: who.userId,
      membershipId: who.membershipId,
      roleAtMint: who.role,
      label: "WhatsApp",
      signInMethod: who.signInMethod,
      createdBy: who.createdBy,
      createdAt: at,
      channel: "whatsapp",
      phone: who.phone,
      waAccount: who.account,
    }),
    auditInsert(actor as never, { action: "whatsapp.link", subjectType: "whatsapp_link", subjectId: grantId, meta: { phone: who.phone, role: who.role, forUserId: who.userId } }),
  ];
}

/** The bot's side. One answer for every refusal, so a wrong number never learns that a code is right. */
export async function redeemLinkCode(db: Db, input: { code: string; phone: string; account: string }): Promise<boolean> {
  const at = now();
  const live = and(isNull(whatsappLinkCode.usedAt), gt(whatsappLinkCode.expiresAt, at), lt(whatsappLinkCode.failures, LINK_CODE_FAILURES));
  const row = await db
    .select({ code: whatsappLinkCode, role: membership.role, status: company.status, slug: company.slug })
    .from(whatsappLinkCode)
    .innerJoin(membership, and(eq(membership.id, whatsappLinkCode.membershipId), eq(membership.userId, whatsappLinkCode.userId), eq(membership.companyId, whatsappLinkCode.companyId)))
    .innerJoin(company, eq(company.id, whatsappLinkCode.companyId))
    .where(and(eq(whatsappLinkCode.codeHash, await hashCode(input.code)), live))
    .get();
  if (!row) return false;
  const c = row.code;
  if (c.phone !== input.phone) {
    await db.update(whatsappLinkCode).set({ failures: sql`${whatsappLinkCode.failures} + 1` }).where(eq(whatsappLinkCode.id, c.id));
    return false;
  }
  if (row.role !== c.roleAtMint || row.status !== "active" || !whatsappOn(row.slug)) return false;
  try {
    await atomicBatch(db, [
      // The code is spent in the same batch as the link: two redeems at once make one link, and a failed one spends nothing.
      db.update(whatsappLinkCode).set({ usedAt: at }).where(and(eq(whatsappLinkCode.id, c.id), live)),
      abortBatchUnlessChanged(db),
      ...linkStatements(db, { companyId: c.companyId, userId: c.userId, membershipId: c.membershipId, role: row.role, phone: c.phone, account: input.account, signInMethod: c.signInMethod, createdBy: c.userId }, createId(), at),
    ] as never);
  } catch (error) {
    if (isBatchAbort(error)) return false;
    throw error;
  }
  return true;
}

/**
 * An admin links a floor member's number for them. No sign-in method is kept: the member did not sign in, so in a plant
 * that asks for a secure sign-in they use a code.
 *
 * The caller has checked `users.manage` and the fresh sign-in.
 */
export async function linkForMember(
  ctx: { db: Db; companyId: string } & Pick<Context, "session">,
  input: { userId: string; phone: string },
): Promise<"ok" | "not_found" | "role" | "taken" | "secure"> {
  const m = await ctx.db.select({ id: membership.id, role: membership.role, strict: sql<number | null>`json_extract(${company.settings}, '$.requireStrongSignIn')` }).from(membership).innerJoin(company, eq(company.id, membership.companyId)).where(and(eq(membership.userId, input.userId), eq(membership.companyId, ctx.companyId))).get();
  if (!m) return "not_found";
  if (!ADMIN_LINK_ROLES.includes(m.role)) return "role";
  if (Number(m.strict) === 1) return "secure";
  // A typed number must not end a link that somebody proved with a code, nor one of another plant. Dead links do not count.
  const held = await ctx.db
    .select({ userId: mcpGrant.userId, createdBy: mcpGrant.createdBy, companyId: mcpGrant.companyId, lastUsedAt: mcpGrant.lastUsedAt, createdAt: mcpGrant.createdAt })
    .from(mcpGrant)
    .where(and(eq(mcpGrant.channel, "whatsapp"), isNull(mcpGrant.revokedAt), or(eq(mcpGrant.phone, input.phone), and(eq(mcpGrant.userId, input.userId), eq(mcpGrant.companyId, ctx.companyId)))))
    .all();
  if (held.some((g) => whatsappAwake(g) && (g.companyId !== ctx.companyId || g.createdBy === g.userId))) return "taken";
  const at = now();
  // The same rule again inside the batch: a code proved, or another plant's link made, after the read above wins.
  const protectedLive = sql`exists (select 1 from ${mcpGrant} where ${and(
    eq(mcpGrant.channel, "whatsapp"),
    isNull(mcpGrant.revokedAt),
    or(eq(mcpGrant.phone, input.phone), and(eq(mcpGrant.userId, input.userId), eq(mcpGrant.companyId, ctx.companyId))),
    or(sql`${mcpGrant.companyId} <> ${ctx.companyId}`, sql`${mcpGrant.createdBy} = ${mcpGrant.userId}`),
    sql`coalesce(${mcpGrant.lastUsedAt}, ${mcpGrant.createdAt}) > ${at.getTime() - WHATSAPP_IDLE_MS}`,
  )})`;
  try {
    await atomicBatch(ctx.db, [
      batchAbortUnlessOn(ctx.db as never, mcpGrant, sql`not ${protectedLive}`),
      ...(linkStatements(ctx.db, { companyId: ctx.companyId, userId: input.userId, membershipId: m.id, role: m.role, phone: input.phone, account: null, signInMethod: null, createdBy: ctx.session!.user.id }, createId(), at) as never[]),
    ] as never);
  } catch (error) {
    if (isBatchAbortOn(error, "mcp_grant")) return "taken";
    throw error;
  }
  return "ok";
}

/** A code not yet sent dies with the link, so nobody links again with it. */
export async function endLinkCodes(db: Db, companyId: string, userId: string): Promise<void> {
  await db.update(whatsappLinkCode).set({ usedAt: now() }).where(and(eq(whatsappLinkCode.companyId, companyId), eq(whatsappLinkCode.userId, userId), isNull(whatsappLinkCode.usedAt)));
}

/** Ends one link. `actor` is the person themself or a member with `users.manage`. */
export async function endLink(ctx: { db: Db; companyId: string } & Pick<Context, "session">, grantId: string): Promise<boolean> {
  const at = now();
  const live = and(eq(mcpGrant.id, grantId), eq(mcpGrant.companyId, ctx.companyId), eq(mcpGrant.channel, "whatsapp"), isNull(mcpGrant.revokedAt));
  const row = await ctx.db.select({ userId: mcpGrant.userId }).from(mcpGrant).where(live).get();
  if (!row) return false;
  // One batch: the link, the person's unsent codes and the audit row end together or not at all.
  try {
    await atomicBatch(ctx.db, [
      ctx.db.update(mcpGrant).set({ revokedAt: at, revokedReason: "unlinked" }).where(live),
      abortBatchUnlessChanged(ctx.db),
      ...(row.userId
        ? [
            ctx.db
              .update(whatsappLinkCode)
              .set({ usedAt: at })
              .where(and(eq(whatsappLinkCode.companyId, ctx.companyId), eq(whatsappLinkCode.userId, row.userId), isNull(whatsappLinkCode.usedAt))),
          ]
        : []),
      auditInsert(ctx as never, { action: "whatsapp.unlink", subjectType: "whatsapp_link", subjectId: grantId }),
    ] as never);
  } catch (error) {
    if (isBatchAbort(error)) return false;
    throw error;
  }
  return true;
}
