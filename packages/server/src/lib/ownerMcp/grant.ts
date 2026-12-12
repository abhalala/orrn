/**
 * Owner MCP grants (spike, SPEC §5): a bearer token for one member in one plant.
 *
 * The token is `orrnm_` + 32 random bytes (base64url); only its SHA-256 is stored (`mcp_grant.token_hash`).
 * The context is built by hand, never through `createContext`: no cookie, no inbound header, no platform role,
 * no impersonation. Every request re-reads the grant, the membership, the role and the plant, so a member who
 * was removed, moved to another role or whose plant was suspended is refused on the next call.
 *
 * The synthetic session carries the sign-in method of the browser session that minted the grant, so the
 * secure sign-in gate in `companyProcedure` judges the token exactly like that session.
 */
import type { createDb } from "@orrn/db";
import { company, mcpGrant, membership, user, type McpGrantRevokeReason } from "@orrn/db/schema";
import type { CompanyRole } from "@orrn/db/schema/tenant";
import { and, eq, isNull, sql } from "drizzle-orm";

import type { Context } from "../../context";
import { writeAudit } from "../audit";
import { hashBuddyToken } from "../buddy/token";
import { now } from "../clock";
import { createId } from "../id";

type Db = ReturnType<typeof createDb>;

export const OWNER_MCP_TOKEN_PREFIX = "orrnm_";
/** The roles that may hold an owner MCP grant (SPEC §4.1). */
export const OWNER_MCP_ROLES: readonly CompanyRole[] = ["owner", "admin"];
/** A grant lives 30 days (SPEC §5.4, owner question Q6). */
export const OWNER_MCP_GRANT_MS = 30 * 24 * 60 * 60 * 1000;

export type OwnerMcpContext = Context & { via: "mcp"; mcpGrantId: string; mcpCallId?: string };

function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function newOwnerMcpToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `${OWNER_MCP_TOKEN_PREFIX}${base64url(bytes)}`;
}

export function looksLikeOwnerMcpToken(token: string): boolean {
  return token.startsWith(OWNER_MCP_TOKEN_PREFIX) && /^[A-Za-z0-9_-]{43}$/.test(token.slice(OWNER_MCP_TOKEN_PREFIX.length));
}

export const hashOwnerMcpToken = hashBuddyToken;

export class OwnerMcpMintError extends Error {}

/**
 * Mint a grant for a member. The product calls this from a browser-session procedure after a fresh sign-in
 * (SPEC §5.2); the spike calls it from `/dev/mcp-token` and from tests. Refuses a role outside
 * `OWNER_MCP_ROLES` and a plant that is not active.
 */
export async function mintOwnerMcpGrant(
  db: Db,
  input: { companyId: string; userId: string; label?: string; signInMethod?: string | null; ttlMs?: number },
): Promise<{ token: string; grantId: string; expiresAt: Date }> {
  const row = await db
    .select({ role: membership.role, status: company.status })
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
    tokenHash: await hashOwnerMcpToken(token),
    label: (input.label ?? "").slice(0, 80),
    signInMethod: input.signInMethod ?? null,
    createdBy: input.userId,
    createdAt: at,
    expiresAt,
  });
  await writeAudit(
    { db, companyId: input.companyId, session: { user: { id: input.userId } } as unknown as Context["session"] },
    { action: "mcp.grant.create", subjectType: "mcp_grant", subjectId: grantId, meta: { label: input.label ?? "", expiresAt: expiresAt.toISOString() } },
  );
  return { token, grantId, expiresAt };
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

export async function contextFromOwnerMcpGrant(db: Db, token: string | null | undefined): Promise<OwnerMcpAuth> {
  if (!token || !looksLikeOwnerMcpToken(token)) return { ok: false };
  const at = now();
  const row = await db
    .select({
      id: mcpGrant.id,
      companyId: mcpGrant.companyId,
      userId: mcpGrant.userId,
      revokedAt: mcpGrant.revokedAt,
      expiresAt: mcpGrant.expiresAt,
      lastUsedAt: mcpGrant.lastUsedAt,
      signInMethod: mcpGrant.signInMethod,
      userName: user.name,
      userEmail: user.email,
      membershipId: membership.id,
      role: membership.role,
      companyStatus: company.status,
      strict: sql<number | null>`json_extract(${company.settings}, '$.requireStrongSignIn')`,
    })
    .from(mcpGrant)
    .innerJoin(user, eq(user.id, mcpGrant.userId))
    .innerJoin(company, eq(company.id, mcpGrant.companyId))
    .innerJoin(membership, and(eq(membership.userId, mcpGrant.userId), eq(membership.companyId, mcpGrant.companyId)))
    .where(eq(mcpGrant.tokenHash, await hashOwnerMcpToken(token)))
    .get();
  if (!row || row.revokedAt) return { ok: false };
  if (row.expiresAt.getTime() <= at.getTime()) return { ok: false };
  if (row.companyStatus !== "active") return { ok: false };
  if (!OWNER_MCP_ROLES.includes(row.role)) return { ok: false };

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
  } as OwnerMcpContext;
  return { ok: true, ctx, grant: { id: row.id, userId: row.userId, companyId: row.companyId, role: row.role } };
}
