/**
 * The owner MCP call log, its rate limit and the confirm of a change (spike, SPEC §6, §7, §8).
 *
 * - One `mcp_call` row per JSON-RPC request with an id: tools/list, initialize, ping and unknown tools too (security
 *   review 2026-12-11, M4 and L1). No bodies; every change stores the SHA-256 of its input. The client's IP and
 *   User-Agent are kept.
 * - Rate limit: `OWNER_MCP_LIMIT.perMinute` requests a minute per member and plant, whatever grant. Reserved in one
 *   conditional INSERT, so parallel calls cannot pass the count (the buddy's pattern). Requests over the limit leave
 *   one `rate_limited` row a minute, not one each, so the table cannot be flooded.
 * - Daily budget: `OWNER_MCP_LIMIT.bytesPerDay` of results per grant in any 24 hours (security review M3).
 * - Confirm: the first call of such a change ends `needs_confirm`; its row id is the confirm id. The second call
 *   claims that row in one conditional UPDATE (same grant, same path, same input, within 5 minutes, not used yet).
 */
import type { createDb } from "@orrn/db";
import { mcpCall, type McpCallOutcome } from "@orrn/db/schema";
import { and, eq, sql } from "drizzle-orm";

import { now } from "../clock";
import { createId } from "../id";

type Db = ReturnType<typeof createDb>;

export const OWNER_MCP_LIMIT = { perMinute: 120, windowMs: 60_000, bytesPerDay: 16 * 1024 * 1024, dayMs: 24 * 60 * 60_000 } as const;
/** The WhatsApp bot asks for one person at a time, so it gets less of both. */
export const WHATSAPP_LIMIT = { perMinute: 40, bytesPerDay: 4 * 1024 * 1024 } as const;
export const CONFIRM_WINDOW_MS = 5 * 60_000;

export type CallWho = {
  companyId: string;
  userId: string;
  grantId: string;
  tool: string;
  path: string | null;
  kind: "query" | "mutation" | null;
  ip: string | null;
  userAgent: string | null;
};

export async function reserveOwnerMcpCall(db: Db, who: CallWho, perMinute: number = OWNER_MCP_LIMIT.perMinute): Promise<{ ok: true; id: string } | { ok: false }> {
  const id = createId();
  const atMs = now().getTime();
  const since = atMs - OWNER_MCP_LIMIT.windowMs;
  const rows = await db.all<{ id: string }>(sql`
    insert into mcp_call (id, company_id, user_id, grant_id, tool, path, kind, ip, user_agent, outcome, ms, result_bytes, at)
    select ${id}, ${who.companyId}, ${who.userId}, ${who.grantId}, ${who.tool.slice(0, 80)}, ${who.path ? who.path.slice(0, 200) : null},
      ${who.kind}, ${who.ip}, ${who.userAgent}, 'pending', 0, 0, ${atMs}
    where (
      select count(*) from mcp_call
      where company_id = ${who.companyId} and user_id = ${who.userId} and outcome <> 'rate_limited' and at > ${since}
    ) < ${perMinute}
    returning id`);
  return rows.length > 0 ? { ok: true, id } : { ok: false };
}

/** One `rate_limited` row per member, plant and minute: the later refusals in that minute write nothing. */
export async function logRateLimited(db: Db, who: CallWho): Promise<void> {
  const atMs = now().getTime();
  const since = atMs - OWNER_MCP_LIMIT.windowMs;
  await db.run(sql`
    insert into mcp_call (id, company_id, user_id, grant_id, tool, path, kind, ip, user_agent, outcome, ms, result_bytes, at)
    select ${createId()}, ${who.companyId}, ${who.userId}, ${who.grantId}, ${who.tool.slice(0, 80)}, ${who.path ? who.path.slice(0, 200) : null},
      ${who.kind}, ${who.ip}, ${who.userAgent}, 'rate_limited', 0, 0, ${atMs}
    where not exists (
      select 1 from mcp_call
      where company_id = ${who.companyId} and user_id = ${who.userId} and outcome = 'rate_limited' and at > ${since}
    )`);
}

/** Result bytes this grant sent in the last 24 hours. */
export async function bytesSentToday(db: Db, grantId: string): Promise<number> {
  const since = now().getTime() - OWNER_MCP_LIMIT.dayMs;
  const row = await db.get<{ total: number | null }>(sql`select sum(result_bytes) as total from mcp_call where grant_id = ${grantId} and at > ${since}`);
  return Number(row?.total ?? 0);
}

export async function finishOwnerMcpCall(
  db: Db,
  id: string,
  result: { outcome: Exclude<McpCallOutcome, "pending" | "confirmed">; ms: number; resultBytes?: number; inputHash?: string | null; path?: string | null; kind?: "query" | "mutation" | null },
): Promise<void> {
  await db
    .update(mcpCall)
    .set({
      outcome: result.outcome,
      ms: Math.max(0, Math.round(result.ms)),
      resultBytes: Math.max(0, result.resultBytes ?? 0),
      ...(result.inputHash !== undefined ? { inputHash: result.inputHash } : {}),
      ...(result.path !== undefined ? { path: result.path } : {}),
      ...(result.kind !== undefined ? { kind: result.kind } : {}),
    })
    .where(and(eq(mcpCall.id, id), eq(mcpCall.outcome, "pending")));
}

/** Claims a confirm id once. False when it is unknown, used, stale, or names another grant, path or input. */
export async function claimConfirm(db: Db, input: { confirmId: string; grantId: string; path: string; inputHash: string }): Promise<boolean> {
  const since = now().getTime() - CONFIRM_WINDOW_MS;
  const rows = await db
    .update(mcpCall)
    .set({ outcome: "confirmed" })
    .where(
      and(
        eq(mcpCall.id, input.confirmId),
        eq(mcpCall.grantId, input.grantId),
        eq(mcpCall.path, input.path),
        eq(mcpCall.inputHash, input.inputHash),
        eq(mcpCall.outcome, "needs_confirm"),
        sql`${mcpCall.at} > ${since}`,
      ),
    )
    .returning({ id: mcpCall.id });
  return rows.length === 1;
}

/** SHA-256 of a canonical JSON of the input (keys sorted), so key order does not change the hash. */
export async function inputHash(input: unknown): Promise<string> {
  const canon = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canon);
    if (v && typeof v === "object" && !(v instanceof Date)) {
      return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]));
    }
    return v;
  };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canon(input ?? null))));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
