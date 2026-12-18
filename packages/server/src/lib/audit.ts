import { sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";

import { auditLog } from "@orrn/db/schema";

import { createId } from "./id";
import type { Context } from "../context";
import type { OrrnDb } from "./atomic";

export type AuditInput = {
  /** A fixed id (BACKLOG 50: the replay record of a floor write, `lib/requestReplay.ts`); else a new one. */
  id?: string;
  action: string;
  subjectType: string;
  subjectId?: string | null;
  meta?: Record<string, unknown>;
};

/**
 * Insert one audit_log row.
 *
 * When the request is running under a platform-admin impersonation session
 * (ctx.impersonation != null), the *impersonated company member* would be
 * the natural actor, but we don't have one. Instead we keep:
 *   - actorId          = the platform admin user (ctx.session.user.id)
 *   - impersonatorId   = the same platform admin user, marking the row as
 *                        having been written under impersonation
 *
 * Once M9 lands real grants we can split these apart further.
 */
/**
 * `meta.buddyDraftId` when the write runs from a confirmed buddy draft (design 2026-11-18, §7). The confirm
 * passes the draft id on the context it hands `createCaller`; procedures that copy the whole context into
 * these helpers carry it through. A procedure that hands over a narrowed copy loses it, and the draft's own
 * `buddy.draft.confirm` audit row still names the result.
 */
function withBuddyMeta(ctx: object, meta: Record<string, unknown> | undefined): Record<string, unknown> {
  const c = ctx as { buddyDraftId?: unknown; via?: unknown; mcpGrantId?: unknown; mcpCallId?: unknown };
  let out = meta ?? {};
  if (typeof c.buddyDraftId === "string" && c.buddyDraftId !== "") out = { ...out, buddyDraftId: c.buddyDraftId };
  // Owner MCP (spike): the write came from an MCP client acting as the member. Same caveat as above: a procedure
  // that hands a narrowed copy of the context loses it, and the call's own `mcp.call` row still names the path.
  if (c.via === "mcp" && typeof c.mcpGrantId === "string") {
    // Its own key: `meta.via` is taken (die trial "close", onboarding, late entry).
    out = { ...out, mcp: { grantId: c.mcpGrantId, ...(typeof c.mcpCallId === "string" ? { callId: c.mcpCallId } : {}) } };
  }
  return out;
}

export function auditInsert(
  ctx: Pick<Context, "db" | "session" | "companyId"> & {
    impersonation?: Context["impersonation"];
    db: OrrnDb;
  },
  input: AuditInput,
): BatchItem<"sqlite"> {
  const actorId = ctx.session?.user.id ?? null;
  const impersonatorId = ctx.impersonation ? ctx.impersonation.actorUserId : null;

  return ctx.db.insert(auditLog).values({
    id: input.id ?? createId(),
    companyId: ctx.companyId,
    actorId,
    impersonatorId,
    action: input.action,
    subjectType: input.subjectType,
    subjectId: input.subjectId ?? null,
    meta: withBuddyMeta(ctx, input.meta),
  });
}

/**
 * Like auditInsert, but the row is written only when `where` matches a row of
 * `from` at write time (INSERT … SELECT). Use it after a conditional UPDATE in
 * the same batch so a write that lost a race leaves no audit row behind.
 */
export function auditInsertGuarded(
  ctx: Pick<Context, "db" | "session" | "companyId"> & {
    impersonation?: Context["impersonation"];
    db: OrrnDb;
  },
  input: AuditInput,
  guard: { from: SQLiteTable; where: SQL | undefined },
): BatchItem<"sqlite"> {
  const actorId = ctx.session?.user.id ?? null;
  const impersonatorId = ctx.impersonation ? ctx.impersonation.actorUserId : null;
  // Keys must match audit_log's columns, in table order (drizzle insert-select rule).
  return ctx.db.insert(auditLog).select(
    ctx.db
      .select({
        id: sql<string>`${input.id ?? createId()}`.as("id"),
        companyId: sql<string | null>`${ctx.companyId}`.as("company_id"),
        actorId: sql<string | null>`${actorId}`.as("actor_id"),
        impersonatorId: sql<string | null>`${impersonatorId}`.as("impersonator_id"),
        action: sql<string>`${input.action}`.as("action"),
        subjectType: sql<string>`${input.subjectType}`.as("subject_type"),
        subjectId: sql<string | null>`${input.subjectId ?? null}`.as("subject_id"),
        meta: sql<string>`${JSON.stringify(withBuddyMeta(ctx, input.meta))}`.as("meta"),
        at: sql<number>`${Date.now()}`.as("at"),
      })
      .from(guard.from)
      .where(guard.where)
      .limit(1),
  );
}

export async function writeAudit(
  ctx: Pick<Context, "db" | "session" | "companyId"> & {
    impersonation?: Context["impersonation"];
  },
  input: AuditInput,
) {
  await ctx.db.insert(auditLog).values({
    id: input.id ?? createId(),
    companyId: ctx.companyId,
    actorId: ctx.session?.user.id ?? null,
    impersonatorId: ctx.impersonation ? ctx.impersonation.actorUserId : null,
    action: input.action,
    subjectType: input.subjectType,
    subjectId: input.subjectId ?? null,
    meta: withBuddyMeta(ctx, input.meta),
  });
}
