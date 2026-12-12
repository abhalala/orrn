import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { user } from "./auth";
import { company, type CompanyRole } from "./tenant";

const nowMs = sql`(cast(unixepoch('subsecond') * 1000 as integer))`;

/**
 * Owner MCP (spike, branch feat/owner-mcp; spec in .unslop-build/orrn-mcp/SPEC.md). An owner or plant admin
 * connects an MCP client (Claude, ChatGPT, an IDE) to one plant. The client acts as that member.
 *
 * - `mcp_grant`: one bearer token for one member in one plant, stored as its SHA-256 only.
 * - `mcp_call`: one row per tool call (append-only, no bodies). It is the call log and the rate limit counter.
 *
 * Kept apart from `buddy_grant` on purpose: `buddyAccess` counts every live `buddy_grant` row as a buddy
 * connection, and the buddy is owner only while this MCP also serves the plant admin.
 */

export const MCP_GRANT_REVOKE_REASONS = [
  "owner",
  "password_reset",
  "password_changed",
  "signed_out_everywhere",
  "membership_removed",
  "role_changed",
  "plant_suspended",
  "secure_sign_in_off",
  "google_linked_unverified",
] as const;
export type McpGrantRevokeReason = (typeof MCP_GRANT_REVOKE_REASONS)[number];

export const mcpGrant = sqliteTable(
  "mcp_grant",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    /**
     * Set to null when the person is deleted (security review M4): the grant row stays as history, so the call log
     * keeps its grant id. A grant with no user never works (the context joins the user).
     */
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    /**
     * The membership the grant was made for, and its role then (security review H1). A token works only while the
     * person holds this same membership with this same role. A re-invite makes a new membership id, and a promotion
     * changes the role, so neither brings an old token back. No foreign key: the grant row stays as history after the
     * membership is deleted.
     */
    membershipId: text("membership_id").notNull(),
    roleAtMint: text("role_at_mint").$type<CompanyRole>().notNull(),
    /** SHA-256 (hex) of the token. The token is shown once and never stored. */
    tokenHash: text("token_hash").notNull(),
    /** What the person called it ("Claude on my laptop"), or the OAuth client name. */
    label: text("label").notNull().default(""),
    /** How the minting session signed in, so the secure sign-in gate judges the token like that session. */
    signInMethod: text("sign_in_method"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    revokedReason: text("revoked_reason", { enum: MCP_GRANT_REVOKE_REASONS }),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    uniqueIndex("mcp_grant_token_hash_unique").on(table.tokenHash),
    index("mcp_grant_company_user_idx").on(table.companyId, table.userId),
  ],
);

export const MCP_CALL_OUTCOMES = [
  /** Reserved by the rate limit; set to the real outcome when the call ends. */
  "pending",
  "ok",
  "forbidden",
  "not_found",
  "invalid",
  "needs_confirm",
  /** A `needs_confirm` row whose second call has run (each confirm is used once). */
  "confirmed",
  "rate_limited",
  /** The grant's daily result budget is spent (security review M3). */
  "over_budget",
  /** A tool name this grant does not have: denied, hidden from the role, or made up (security review M4). */
  "unknown_tool",
  "error",
] as const;
export type McpCallOutcome = (typeof MCP_CALL_OUTCOMES)[number];

export const mcpCall = sqliteTable(
  "mcp_call",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    /** Kept when the person is deleted (security review M4): the call log outlives the login. */
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    grantId: text("grant_id").references(() => mcpGrant.id, { onDelete: "set null" }),
    /** The MCP tool name the client called. */
    tool: text("tool").notNull(),
    /** The tRPC path it resolved to, when it resolved to one. */
    path: text("path"),
    kind: text("kind", { enum: ["query", "mutation"] }),
    /** SHA-256 of the input of every change; for one that needs a confirm, the second call must send the same input. */
    inputHash: text("input_hash"),
    /** Where the call came from (security review M4): `cf-connecting-ip` and the client's User-Agent, cut short. */
    ip: text("ip"),
    userAgent: text("user_agent"),
    outcome: text("outcome", { enum: MCP_CALL_OUTCOMES }).notNull(),
    ms: integer("ms").notNull().default(0),
    resultBytes: integer("result_bytes").notNull().default(0),
    at: integer("at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
  },
  (table) => [
    index("mcp_call_company_at_idx").on(table.companyId, table.at),
    index("mcp_call_company_user_at_idx").on(table.companyId, table.userId, table.at),
    index("mcp_call_grant_at_idx").on(table.grantId, table.at),
  ],
);
