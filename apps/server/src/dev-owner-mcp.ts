import type { createDb } from "@orrn/db";
import { user } from "@orrn/db/schema/auth";
import { company, membership } from "@orrn/db/schema/tenant";
import { mintOwnerMcpGrant, OwnerMcpMintError } from "@orrn/server/lib/ownerMcp/grant";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

/**
 * Owner MCP spike (SPEC .unslop-build/orrn-mcp): mint a grant for a seeded login, so a local MCP client can call
 * `/mcp/owner`. Local only, behind the /dev/seed gate. The product mints from Settings after a fresh sign-in.
 */
type Db = ReturnType<typeof createDb>;

export const devOwnerMcpInput = z.object({
  email: z.string().trim().max(320).email(),
  /** The plant's slug; default: the member's only (or newest) plant. */
  companySlug: z.string().trim().min(1).max(120).optional(),
  label: z.string().trim().max(80).optional(),
});

export async function mintDevOwnerMcpToken(db: Db, input: z.infer<typeof devOwnerMcpInput>) {
  const who = await db.select({ id: user.id }).from(user).where(eq(user.email, input.email.toLowerCase())).get();
  if (!who) return { ok: false as const, status: 404 as const, message: "No such login" };
  const rows = await db
    .select({ companyId: membership.companyId, slug: company.slug, createdAt: membership.createdAt })
    .from(membership)
    .innerJoin(company, eq(company.id, membership.companyId))
    .where(and(eq(membership.userId, who.id), ...(input.companySlug ? [eq(company.slug, input.companySlug)] : [])))
    .all();
  const pick = rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  if (!pick) return { ok: false as const, status: 404 as const, message: "No membership" };
  try {
    const grant = await mintOwnerMcpGrant(db, { companyId: pick.companyId, userId: who.id, label: input.label ?? "dev", signInMethod: "password" });
    return { ok: true as const, status: 200 as const, token: grant.token, grantId: grant.grantId, companySlug: pick.slug, expiresAt: grant.expiresAt.toISOString() };
  } catch (error) {
    if (error instanceof OwnerMcpMintError) return { ok: false as const, status: 403 as const, message: error.message };
    throw error;
  }
}
