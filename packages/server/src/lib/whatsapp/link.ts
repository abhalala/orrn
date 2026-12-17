/**
 * Linking a WhatsApp number to a membership (design 2026-12-17).
 *
 * The signed-in person types their number in Settings and gets a code. The code works once, for 10 minutes, and only
 * when the bot says it came from that number. So a code read over somebody's shoulder, or in a group, links nobody
 * else. Redeeming it makes an `mcp_grant` of channel `whatsapp` for the membership and role the code was made for.
 */
import type { createDb } from "@orrn/db";
import { company, mcpGrant, membership, whatsappLinkCode } from "@orrn/db/schema";
import type { CompanyRole } from "@orrn/db/schema/tenant";
import { and, eq, gt, isNull, lt, or, sql } from "drizzle-orm";

import type { Context } from "../../context";
import { abortBatchUnlessChanged, atomicBatch, isBatchAbort } from "../atomic";
import { auditInsert } from "../audit";
import { hashBuddyToken } from "../buddy/token";
import { now } from "../clock";
import { createId } from "../id";
import { newOwnerMcpToken } from "../ownerMcp/grant";
import { whatsappOn } from "./config";

type Db = ReturnType<typeof createDb>;

export const LINK_CODE_MS = 10 * 60 * 1000;
export const LINK_CODES_PER_HOUR = 10;
export const LINK_CODE_FAILURES = 5;
const DAY = 24 * 60 * 60 * 1000;
/** People who run the plant or its money link again each month; floor roles each quarter. */
const SHORT: ReadonlySet<CompanyRole> = new Set<CompanyRole>(["owner", "admin", "manager", "office", "accountant"]);
export const linkLifeMs = (role: CompanyRole): number => (SHORT.has(role) ? 30 : 90) * DAY;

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

export type Redeemed = { ok: true; token: string; grantId: string; expiresAt: Date } | { ok: false };

/** The bot's side. One answer for every refusal, so a wrong number never learns that a code is right. */
export async function redeemLinkCode(db: Db, input: { code: string; phone: string }): Promise<Redeemed> {
  const at = now();
  const live = and(isNull(whatsappLinkCode.usedAt), gt(whatsappLinkCode.expiresAt, at), lt(whatsappLinkCode.failures, LINK_CODE_FAILURES));
  const row = await db
    .select({ code: whatsappLinkCode, role: membership.role, status: company.status, slug: company.slug })
    .from(whatsappLinkCode)
    .innerJoin(membership, and(eq(membership.id, whatsappLinkCode.membershipId), eq(membership.userId, whatsappLinkCode.userId), eq(membership.companyId, whatsappLinkCode.companyId)))
    .innerJoin(company, eq(company.id, whatsappLinkCode.companyId))
    .where(and(eq(whatsappLinkCode.codeHash, await hashCode(input.code)), live))
    .get();
  if (!row) return { ok: false };
  const c = row.code;
  if (c.phone !== input.phone) {
    await db.update(whatsappLinkCode).set({ failures: sql`${whatsappLinkCode.failures} + 1` }).where(eq(whatsappLinkCode.id, c.id));
    return { ok: false };
  }
  if (row.role !== c.roleAtMint || row.status !== "active" || !whatsappOn(row.slug)) return { ok: false };

  const token = newOwnerMcpToken();
  const grantId = createId();
  const expiresAt = new Date(at.getTime() + linkLifeMs(row.role));
  const who = { db, companyId: c.companyId, session: { user: { id: c.userId } } as unknown as Context["session"], impersonation: null };
  try {
    await atomicBatch(db, [
      // The code is spent in the same batch as the grant: two redeems at once make one link, and a failed one spends nothing.
      db.update(whatsappLinkCode).set({ usedAt: at }).where(and(eq(whatsappLinkCode.id, c.id), live)),
      abortBatchUnlessChanged(db),
      // One link per person in a plant, and one person per number.
      db
        .update(mcpGrant)
        .set({ revokedAt: at, revokedReason: "replaced" })
        .where(and(eq(mcpGrant.channel, "whatsapp"), isNull(mcpGrant.revokedAt), or(eq(mcpGrant.phone, c.phone), and(eq(mcpGrant.userId, c.userId), eq(mcpGrant.companyId, c.companyId))))),
      db.insert(mcpGrant).values({
        id: grantId,
        companyId: c.companyId,
        userId: c.userId,
        membershipId: c.membershipId,
        roleAtMint: row.role,
        tokenHash: await hashBuddyToken(token),
        label: "WhatsApp",
        signInMethod: c.signInMethod,
        createdBy: c.userId,
        createdAt: at,
        expiresAt,
        channel: "whatsapp",
        phone: c.phone,
      }),
      auditInsert(who as never, { action: "whatsapp.link", subjectType: "whatsapp_link", subjectId: grantId, meta: { phone: c.phone, role: row.role } }),
    ] as never);
  } catch (error) {
    if (isBatchAbort(error)) return { ok: false };
    throw error;
  }
  return { ok: true, token, grantId, expiresAt };
}

/** A code not yet sent dies with the link, so nobody links again with it. */
export async function endLinkCodes(db: Db, companyId: string, userId: string): Promise<void> {
  await db.update(whatsappLinkCode).set({ usedAt: now() }).where(and(eq(whatsappLinkCode.companyId, companyId), eq(whatsappLinkCode.userId, userId), isNull(whatsappLinkCode.usedAt)));
}

/** Ends one link. `actor` is the person themself or a member with `users.manage`. */
export async function endLink(ctx: { db: Db; companyId: string } & Pick<Context, "session">, grantId: string): Promise<boolean> {
  const at = now();
  const rows = await ctx.db
    .update(mcpGrant)
    .set({ revokedAt: at, revokedReason: "unlinked" })
    .where(and(eq(mcpGrant.id, grantId), eq(mcpGrant.companyId, ctx.companyId), eq(mcpGrant.channel, "whatsapp"), isNull(mcpGrant.revokedAt)))
    .returning({ userId: mcpGrant.userId });
  if (rows.length === 0) return false;
  if (rows[0]!.userId) await endLinkCodes(ctx.db, ctx.companyId, rows[0]!.userId);
  await auditInsert(ctx as never, { action: "whatsapp.unlink", subjectType: "whatsapp_link", subjectId: grantId });
  return true;
}
