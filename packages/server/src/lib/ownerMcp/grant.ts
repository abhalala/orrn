/**
 * Owner MCP grants (spike, SPEC §5): a bearer token for one member in one plant.
 *
 * The token is `orrnm_` + 32 random bytes (base64url) + a CRC-32 checksum (base64url, 6 characters), so a secret
 * scanner can tell a real token from a look-alike and a typo is refused before any database read. Only its SHA-256 is
 * stored (`mcp_grant.token_hash`).
 *
 * A grant is tied to the membership id and the role it was made for (security review 2026-12-11, H1). The events that
 * end buddy grants end these too (`@orrn/auth/buddy-revoke`, `MCP_EVENT_REASONS`). When a call finds the membership,
 * the role or the plant changed anyway, the grant is revoked, not only refused, so nothing brings it back.
 *
 * The context is built by hand, never through `createContext`: no cookie, no inbound header, no platform role,
 * no impersonation. The synthetic session carries the sign-in method of the browser session that minted the grant, so
 * the secure sign-in gate in `companyProcedure` judges the token exactly like that session.
 */
import type { createDb } from "@orrn/db";
import { company, mcpGrant, membership, user, type McpChannel, type McpGrantRevokeReason } from "@orrn/db/schema";
import { companyRoles, type CompanyRole } from "@orrn/db/schema/tenant";
import { and, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";

import type { Context } from "../../context";
import { writeAudit } from "../audit";
import { hashBuddyToken } from "../buddy/token";
import { now } from "../clock";
import { createId } from "../id";
import { can } from "../permissions";
import { whatsappOn } from "../whatsapp/config";

type Db = ReturnType<typeof createDb>;

export const OWNER_MCP_TOKEN_PREFIX = "orrnm_";
/** The roles that may hold an owner MCP grant (SPEC §4.1). */
export const OWNER_MCP_ROLES: readonly CompanyRole[] = ["owner", "admin"];
/** A grant lives 30 days (SPEC §5.4, owner question Q6). */
export const OWNER_MCP_GRANT_MS = 30 * 24 * 60 * 60 * 1000;

/** Who may hold a grant, by channel. WhatsApp serves every member, each with their own role's rights. */
export const MCP_CHANNEL_ROLES: Record<McpChannel, readonly CompanyRole[]> = { client: OWNER_MCP_ROLES, whatsapp: companyRoles };
/** A WhatsApp link nobody used for this long stops working: phone numbers get given to other people. */
export const WHATSAPP_IDLE_MS = 60 * 24 * 60 * 60 * 1000;

export type OwnerMcpContext = Context & { via: "mcp"; mcpGrantId: string; mcpCallId?: string };

function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(text: string): number {
  let c = 0xffffffff;
  for (let i = 0; i < text.length; i++) c = CRC_TABLE[(c ^ text.charCodeAt(i)) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** CRC-32 of the random part, as 6 base64url characters (security review L4). */
function checksum(body: string): string {
  const v = crc32(body);
  return base64url(new Uint8Array([v >>> 24, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]));
}

export function newOwnerMcpToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const body = base64url(bytes);
  return `${OWNER_MCP_TOKEN_PREFIX}${body}${checksum(body)}`;
}

/** The shape (`orrnm_`, 43 + 6 base64url characters) and the checksum. A failed check never reaches the database. */
export function looksLikeOwnerMcpToken(token: string): boolean {
  if (!token.startsWith(OWNER_MCP_TOKEN_PREFIX)) return false;
  const rest = token.slice(OWNER_MCP_TOKEN_PREFIX.length);
  if (!/^[A-Za-z0-9_-]{49}$/.test(rest)) return false;
  return checksum(rest.slice(0, 43)) === rest.slice(43);
}

export const hashOwnerMcpToken = hashBuddyToken;

export class OwnerMcpMintError extends Error {}

/**
 * Mint a grant for a member. The product calls this from a browser-session procedure after a fresh sign-in
 * (SPEC §5.5, `mintOwnerMcpGrantForSession`); the spike calls it from `/dev/mcp-token` and from tests. Refuses a role outside
 * `OWNER_MCP_ROLES` and a plant that is not active.
 */
export async function mintOwnerMcpGrant(
  db: Db,
  input: { companyId: string; userId: string; label?: string; signInMethod?: string | null; ttlMs?: number },
): Promise<{ token: string; grantId: string; expiresAt: Date }> {
  const row = await db
    .select({ membershipId: membership.id, role: membership.role, status: company.status })
    .from(membership)
    .innerJoin(company, eq(company.id, membership.companyId))
    .where(and(eq(membership.userId, input.userId), eq(membership.companyId, input.companyId)))
    .get();
  if (!row || !OWNER_MCP_ROLES.includes(row.role)) throw new OwnerMcpMintError("Only an owner or a plant admin can connect an MCP client.");
  if (row.status !== "active") throw new OwnerMcpMintError("The plant is not active.");
  const token = newOwnerMcpToken();
  const grantId = createId();
  const at = now();
  const expiresAt = new Date(at.getTime() + (input.ttlMs ?? OWNER_MCP_GRANT_MS));
  await db.insert(mcpGrant).values({
    id: grantId,
    companyId: input.companyId,
    userId: input.userId,
    membershipId: row.membershipId,
    roleAtMint: row.role,
    tokenHash: await hashOwnerMcpToken(token),
    label: (input.label ?? "").slice(0, 80),
    signInMethod: input.signInMethod ?? null,
    createdBy: input.userId,
    createdAt: at,
    expiresAt,
  });
  await writeAudit(
    { db, companyId: input.companyId, session: { user: { id: input.userId } } as unknown as Context["session"] },
    { action: "mcp.grant.create", subjectType: "mcp_grant", subjectId: grantId, meta: { label: input.label ?? "", role: row.role, expiresAt: expiresAt.toISOString() } },
  );
  return { token, grantId, expiresAt };
}

/** A grant is made only within 10 minutes of a sign-in, like a buddy key (`BUDDY_FRESH_SIGN_IN_MS`). */
export const OWNER_MCP_FRESH_SIGN_IN_MS = 10 * 60 * 1000;

type MintCtx = Pick<Context, "db" | "companyId" | "role" | "impersonation" | "session"> & { via?: unknown };

/**
 * The rules for the Settings procedure that mints a token (security review M5). Not wired to a router yet; the
 * procedure must call this and nothing else.
 * - The person and the plant come from the session, never from input.
 * - Refused for an MCP or buddy context (`via` set: a token never makes tokens) and for an impersonating platform
 *   admin (staff impersonation must not leave a 30-day token behind).
 * - Refused unless the session signed in within the last 10 minutes, and while the person must change their password.
 * - The role rule and the plant status are `mintOwnerMcpGrant`'s.
 */
export async function mintOwnerMcpGrantForSession(ctx: MintCtx, input: { label: string }): Promise<{ token: string; grantId: string; expiresAt: Date }> {
  if (ctx.via !== undefined && ctx.via !== null) throw new OwnerMcpMintError("An AI client cannot make an MCP token.");
  if (ctx.impersonation) throw new OwnerMcpMintError("Platform staff cannot make an MCP token while viewing a plant.");
  const userId = ctx.session?.user.id;
  if (!userId || !ctx.companyId) throw new OwnerMcpMintError("Sign in to a plant first.");
  if (!ctx.role || !OWNER_MCP_ROLES.includes(ctx.role)) throw new OwnerMcpMintError("Only an owner or a plant admin can connect an MCP client.");
  const s = ctx.session?.session as { signInMethod?: unknown; createdAt?: unknown } | undefined;
  // A session made with a WhatsApp code gives no lasting access (docs/WHATSAPP_OTP.md).
  if (s?.signInMethod === "whatsapp") throw new OwnerMcpMintError("Sign in another way to make an MCP token.");
  const raw = s?.createdAt;
  const since = raw instanceof Date ? raw.getTime() : typeof raw === "string" || typeof raw === "number" ? new Date(raw).getTime() : NaN;
  const at = now().getTime();
  if (!Number.isFinite(since) || at - since > OWNER_MCP_FRESH_SIGN_IN_MS || since > at + 60_000) {
    throw new OwnerMcpMintError("Sign in again to make an MCP token.");
  }
  const u = await ctx.db.select({ mustChangePassword: user.mustChangePassword }).from(user).where(eq(user.id, userId)).get();
  if (!u || u.mustChangePassword) throw new OwnerMcpMintError("Set a new password first.");
  return mintOwnerMcpGrant(ctx.db, {
    companyId: ctx.companyId,
    userId,
    label: input.label,
    signInMethod: typeof s?.signInMethod === "string" ? s.signInMethod : null,
  });
}

/** Revoke one grant (Settings) or every live grant of a person (the sign-in events of SPEC §5.4). */
export async function revokeOwnerMcpGrants(
  db: Db,
  scope: { grantId?: string; userId?: string; companyId?: string },
  reason: McpGrantRevokeReason,
  at: Date = now(),
): Promise<number> {
  const conds = [isNull(mcpGrant.revokedAt)];
  if (scope.grantId) conds.push(eq(mcpGrant.id, scope.grantId));
  if (scope.userId) conds.push(eq(mcpGrant.userId, scope.userId));
  if (scope.companyId) conds.push(eq(mcpGrant.companyId, scope.companyId));
  if (conds.length === 1) throw new Error("revokeOwnerMcpGrants needs a scope");
  const rows = await db.update(mcpGrant).set({ revokedAt: at, revokedReason: reason }).where(and(...conds)).returning({ id: mcpGrant.id });
  return rows.length;
}

const LAST_USED_STEP_MS = 60_000;

export type OwnerMcpAuth =
  | { ok: true; ctx: OwnerMcpContext; grant: { id: string; userId: string; companyId: string; role: CompanyRole } }
  | { ok: false };

/** An MCP client: its bearer token is its grant. */
export async function contextFromOwnerMcpGrant(db: Db, token: string | null | undefined): Promise<OwnerMcpAuth> {
  if (!token || !looksLikeOwnerMcpToken(token)) return { ok: false };
  return contextFrom(db, "client", eq(mcpGrant.tokenHash, await hashOwnerMcpToken(token)));
}

/** A sender as WhatsApp names them: digits of the number, and the account behind it. */
export type WhatsappSender = { phone: string; account: string };

/**
 * The WhatsApp bot, which has proved itself with its key: the sender's number finds the live link, and the link says who
 * it is. The first message ties the link to the WhatsApp account that sent it; the same number with another account is a
 * reused SIM, and ends the link. `expect` is whom the bot asked for: a number linked again since then is refused.
 */
export async function contextFromWhatsapp(db: Db, sender: WhatsappSender, expect?: { userId: string; linkId: string }): Promise<OwnerMcpAuth> {
  const auth = await contextFrom(db, "whatsapp", and(eq(mcpGrant.phone, sender.phone), isNull(mcpGrant.revokedAt))!);
  if (!auth.ok || (expect && (auth.grant.userId !== expect.userId || auth.grant.id !== expect.linkId))) return { ok: false };
  const mine = eq(mcpGrant.id, auth.grant.id);
  const tied = async () => (await db.select({ account: mcpGrant.waAccount }).from(mcpGrant).where(mine).get())?.account;
  let account = await tied();
  if (!account) {
    await db.update(mcpGrant).set({ waAccount: sender.account }).where(and(mine, isNull(mcpGrant.waAccount)));
    account = await tied();
  }
  return account === sender.account ? auth : revokeAndRefuse(db, auth.grant.id, "replaced", now());
}

/** A link nobody used for `WHATSAPP_IDLE_MS` is dead, though nothing ended it. */
export const whatsappAwake = (g: { lastUsedAt: Date | null; createdAt: Date }): boolean => now().getTime() - (g.lastUsedAt ?? g.createdAt).getTime() <= WHATSAPP_IDLE_MS;

const maker = alias(membership, "maker");

async function contextFrom(db: Db, channel: McpChannel, which: SQL): Promise<OwnerMcpAuth> {
  const at = now();
  const row = await db
    .select({
      id: mcpGrant.id,
      companyId: mcpGrant.companyId,
      userId: user.id,
      createdBy: mcpGrant.createdBy,
      makerRole: maker.role,
      revokedAt: mcpGrant.revokedAt,
      expiresAt: mcpGrant.expiresAt,
      lastUsedAt: mcpGrant.lastUsedAt,
      createdAt: mcpGrant.createdAt,
      signInMethod: mcpGrant.signInMethod,
      grantMembershipId: mcpGrant.membershipId,
      roleAtMint: mcpGrant.roleAtMint,
      userName: user.name,
      userEmail: user.email,
      membershipId: membership.id,
      role: membership.role,
      companyStatus: company.status,
      companySlug: company.slug,
      strict: sql<number | null>`json_extract(${company.settings}, '$.requireStrongSignIn')`,
    })
    .from(mcpGrant)
    .innerJoin(user, eq(user.id, mcpGrant.userId))
    .innerJoin(company, eq(company.id, mcpGrant.companyId))
    .leftJoin(membership, and(eq(membership.userId, mcpGrant.userId), eq(membership.companyId, mcpGrant.companyId)))
    // A grant works on its own channel only: a WhatsApp link is not an MCP client grant, nor the other way round.
    .leftJoin(maker, and(eq(maker.userId, mcpGrant.createdBy), eq(maker.companyId, mcpGrant.companyId)))
    .where(and(which, eq(mcpGrant.channel, channel)))
    .orderBy(desc(mcpGrant.createdAt))
    .get();
  if (!row || row.revokedAt) return { ok: false };
  if (channel === "whatsapp" && !whatsappAwake(row)) return { ok: false };
  // Only a WhatsApp link has no end date; a client grant without one is refused.
  if (row.expiresAt ? row.expiresAt.getTime() <= at.getTime() : channel !== "whatsapp") return { ok: false };
  // Revoke, not only refuse (H1): lifting a suspension, a re-invite or a promotion back never revives the token.
  if (row.companyStatus === "suspended") return revokeAndRefuse(db, row.id, "plant_suspended", at);
  if (!row.membershipId || row.membershipId !== row.grantMembershipId) return revokeAndRefuse(db, row.id, "membership_removed", at);
  if (row.role !== row.roleAtMint) return revokeAndRefuse(db, row.id, "role_changed", at);
  // A link an admin made lasts while that admin may still make one. Else an admin who left keeps their own phone linked
  // as somebody else.
  if (channel === "whatsapp" && row.createdBy !== row.userId && !(row.makerRole && can({ company: { role: row.makerRole }, isPlatformAdmin: false, platformRole: null }, "users.manage"))) {
    return revokeAndRefuse(db, row.id, "membership_removed", at);
  }
  if (row.companyStatus !== "active") return { ok: false };
  if (channel === "whatsapp" && !whatsappOn(row.companySlug)) return { ok: false };
  if (!row.role || !MCP_CHANNEL_ROLES[channel].includes(row.role)) return { ok: false };

  if (!row.lastUsedAt || at.getTime() - row.lastUsedAt.getTime() >= LAST_USED_STEP_MS) {
    await db.update(mcpGrant).set({ lastUsedAt: at }).where(eq(mcpGrant.id, row.id));
  }

  const ctx = {
    auth: null,
    db,
    request: new Request("https://mcp.invalid/mcp", { method: "POST" }),
    session: {
      user: { id: row.userId, name: row.userName, email: row.userEmail, image: null },
      session: { id: `mcp:${row.id}`, userId: row.userId, signInMethod: row.signInMethod },
    } as unknown as Context["session"],
    membership: {
      id: row.membershipId,
      companyId: row.companyId,
      role: row.role,
      companyStatus: row.companyStatus,
      requireStrongSignIn: Number(row.strict) === 1,
    },
    companyId: row.companyId,
    role: row.role,
    isPlatformAdmin: false,
    platformRole: null,
    impersonation: null,
    impersonationHeaderRejected: false,
    companyHeaderRejected: false,
    via: "mcp",
    mcpGrantId: row.id,
  } as unknown as OwnerMcpContext;
  return { ok: true, ctx, grant: { id: row.id, userId: row.userId, companyId: row.companyId, role: row.role } };
}

async function revokeAndRefuse(db: Db, grantId: string, reason: McpGrantRevokeReason, at: Date): Promise<{ ok: false }> {
  try {
    await revokeOwnerMcpGrants(db, { grantId }, reason, at);
  } catch {
    // refused anyway; the next call tries the revoke again
  }
  return { ok: false };
}
