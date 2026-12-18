/**
 * Owner MCP spike: the fixes from the security review of 2026-12-11 (`.unslop-build/orrn-mcp`).
 * - H1: a refused token never comes back. A role change, a removal or a suspended plant revokes it, and a grant is
 *   tied to the membership id and the role it was made for.
 * - H2: the sign-in events that end buddy grants end owner MCP grants too.
 * - H3, H5, M3, M6, L3: denied paths.
 * - H4: reads, changes and confirms are separate tools; the confirm answer shows the change with names.
 * - M1: a change runs at once only when it is on the reviewed list; every other change needs a confirm.
 * - M2: secret keys are matched by suffix; the path list is pinned by a snapshot in this repo.
 * - M3: a daily result budget per grant.
 * - M4: the audit row is written before the change; unknown tools and tools/list leave a row; the IP, the user agent
 *   and the input hash are kept; the call log outlives the user.
 * - M5: the mint rules for the Settings procedure.
 * - L1: every method counts toward the rate limit, and refusals over it leave one row a minute.
 * - L4: the token carries a checksum.
 * Synthetic data only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { account, auditLog, buddyGrant, company, customer, mcpCall, mcpGrant, membership, plantBankAccount, user } from "@orrn/db/schema";
import { and, eq } from "drizzle-orm";

import { buddyPlant, connect, setHermesEnv } from "./buddy-fixture";
import { createTestEnv, type TestEnv } from "./harness";

let env: TestEnv;

beforeAll(async () => {
  env = await createTestEnv();
}, 60_000);

afterAll(async () => {
  await env.dispose();
});

afterEach(async () => {
  (await import("../src/lib/clock")).setClockForTests(null);
});

type Mode = "flat" | "grouped" | "meta";
type Envelope = { status: string; data?: any; message?: string };

async function post(token: string | null, body: unknown, opts: { mode?: Mode; headers?: Record<string, string>; bytesPerDay?: number } = {}): Promise<Response> {
  const { handleOwnerMcpRequest } = await import("../src/lib/ownerMcp/http");
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", ...(opts.headers ?? {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  const request = new Request("https://api.test/mcp/owner", { method: "POST", headers, body: JSON.stringify(body) });
  return handleOwnerMcpRequest(request, { db: env.db, mode: opts.mode ?? "meta", ...(opts.bytesPerDay ? { bytesPerDay: opts.bytesPerDay } : {}) });
}

let rpcId = 0;
async function rpc(token: string, method: string, params: Record<string, unknown> = {}, mode: Mode = "meta", extra: { headers?: Record<string, string>; bytesPerDay?: number } = {}): Promise<any> {
  rpcId += 1;
  const res = await post(token, { jsonrpc: "2.0", id: rpcId, method, params }, { mode, ...extra });
  expect(res.status).toBe(200);
  return res.json();
}

async function call(token: string, name: string, args: Record<string, unknown>, mode: Mode = "meta", extra: { headers?: Record<string, string>; bytesPerDay?: number } = {}): Promise<Envelope> {
  const body = await rpc(token, "tools/call", { name, arguments: args }, mode, extra);
  if (!body.result) throw new Error(`rpc error ${JSON.stringify(body.error)}`);
  return JSON.parse(body.result.content[0].text) as Envelope;
}

async function works(token: string): Promise<boolean> {
  return (await post(token, { jsonrpc: "2.0", id: 1, method: "ping" })).status === 200;
}

async function mint(companyId: string, userId: string, over: { signInMethod?: string } = {}): Promise<{ token: string; grantId: string }> {
  const { mintOwnerMcpGrant } = await import("../src/lib/ownerMcp/grant");
  return mintOwnerMcpGrant(env.db, { companyId, userId, label: "test", ...over });
}

const grantRow = (id: string) => env.db.select().from(mcpGrant).where(eq(mcpGrant.id, id)).get();

async function membershipOf(companyId: string, userId: string): Promise<string> {
  const m = await env.db.select({ id: membership.id }).from(membership).where(and(eq(membership.companyId, companyId), eq(membership.userId, userId))).get();
  return m!.id;
}

describe("H1: a refused token never comes back", () => {
  test("demoted through membersUpdateRole, then promoted back: revoked (role_changed), still refused", async () => {
    const p = await env.seedCompany();
    const { token, grantId } = await mint(p.companyId, p.users.admin.id);
    const owner = env.callerForUser(p.users.owner.id, { company: p.companyId });
    const membershipId = await membershipOf(p.companyId, p.users.admin.id);
    await owner.company.membersUpdateRole({ membershipId, role: "manager" });
    expect(await grantRow(grantId)).toMatchObject({ revokedReason: "role_changed" });
    await owner.company.membersUpdateRole({ membershipId, role: "admin" });
    expect(await works(token)).toBe(false);
  });

  test("an admin promoted to owner loses the admin token (no silent owner tool set)", async () => {
    const p = await env.seedCompany();
    const { token, grantId } = await mint(p.companyId, p.users.admin.id);
    const owner = env.callerForUser(p.users.owner.id, { company: p.companyId });
    await owner.company.membersUpdateRole({ membershipId: await membershipOf(p.companyId, p.users.admin.id), role: "owner" });
    expect(await grantRow(grantId)).toMatchObject({ revokedReason: "role_changed" });
    expect(await works(token)).toBe(false);
  });

  test("removed, then added back: revoked (membership_removed), still refused", async () => {
    const p = await env.seedCompany();
    const { token, grantId } = await mint(p.companyId, p.users.admin.id);
    const owner = env.callerForUser(p.users.owner.id, { company: p.companyId });
    await owner.company.membersRemove({ membershipId: await membershipOf(p.companyId, p.users.admin.id) });
    expect(await grantRow(grantId)).toMatchObject({ revokedReason: "membership_removed" });
    await env.addMembership(p.users.admin.id, p.companyId, "admin");
    expect(await works(token)).toBe(false);
  });

  test("a role or membership changed behind the events' back: refused and revoked on the next call", async () => {
    const p = await env.seedCompany();
    const a = await mint(p.companyId, p.users.admin.id);
    await env.db.update(membership).set({ role: "owner" }).where(and(eq(membership.userId, p.users.admin.id), eq(membership.companyId, p.companyId)));
    expect(await works(a.token)).toBe(false);
    expect(await grantRow(a.grantId)).toMatchObject({ revokedReason: "role_changed" });

    const o = await mint(p.companyId, p.users.owner.id);
    await env.db.delete(membership).where(and(eq(membership.userId, p.users.owner.id), eq(membership.companyId, p.companyId)));
    await env.addMembership(p.users.owner.id, p.companyId, "owner");
    expect(await works(o.token)).toBe(false);
    expect(await grantRow(o.grantId)).toMatchObject({ revokedReason: "membership_removed" });
  });

  test("the plant suspended by platform staff: revoked (plant_suspended); made active again, still refused", async () => {
    const p = await env.seedCompany();
    const { token, grantId } = await mint(p.companyId, p.users.owner.id);
    await env.caller({ platformRole: "super_admin" }).platform.companiesSuspend({ id: p.companyId });
    expect(await grantRow(grantId)).toMatchObject({ revokedReason: "plant_suspended" });
    await env.db.update(company).set({ status: "active" }).where(eq(company.id, p.companyId));
    expect(await works(token)).toBe(false);
  });

  test("a plant found suspended on a call: the grant is revoked, not only refused", async () => {
    const p = await env.seedCompany();
    const { token, grantId } = await mint(p.companyId, p.users.owner.id);
    await env.db.update(company).set({ status: "suspended" }).where(eq(company.id, p.companyId));
    expect(await works(token)).toBe(false);
    expect(await grantRow(grantId)).toMatchObject({ revokedReason: "plant_suspended" });
    await env.db.update(company).set({ status: "active" }).where(eq(company.id, p.companyId));
    expect(await works(token)).toBe(false);
  });

  test("a role change in another plant leaves this plant's grant alone", async () => {
    const p = await env.seedCompany();
    const q = await env.seedCompany();
    const { token } = await mint(p.companyId, p.users.owner.id);
    const mine = await env.addMembership(p.users.owner.id, q.companyId, "viewer");
    await env.callerForUser(q.users.owner.id, { company: q.companyId }).company.membersUpdateRole({ membershipId: mine, role: "office" });
    expect(await works(token)).toBe(true);
  });
});

describe("H2: the sign-in events end owner MCP grants", () => {
  test("forced password change (auth.changeInitialPassword): revoked (password_changed)", async () => {
    const p = await env.seedCompany();
    const { token, grantId } = await mint(p.companyId, p.users.owner.id);
    const { hashPassword } = await import("@orrn/auth/password");
    await env.db.insert(account).values({ id: crypto.randomUUID(), accountId: p.users.owner.id, providerId: "credential", userId: p.users.owner.id, password: await hashPassword("mcp-test-password-123") } as never);
    await env.db.update(user).set({ mustChangePassword: true }).where(eq(user.id, p.users.owner.id));
    await env.callerForUser(p.users.owner.id).auth.changeInitialPassword({ newPassword: "mcp-test-password-456" });
    expect(await grantRow(grantId)).toMatchObject({ revokedReason: "password_changed" });
    expect(await works(token)).toBe(false);
  });

  test("every person-wide event the auth hooks send (reset, sign out everywhere, Google guard, strong method removed)", async () => {
    const { revokeBuddyGrants } = await import("@orrn/auth/buddy-revoke");
    for (const reason of ["password_reset", "signed_out_everywhere", "google_linked_unverified", "secure_sign_in_off"] as const) {
      const p = await env.seedCompany();
      const { token, grantId } = await mint(p.companyId, p.users.owner.id);
      const other = await mint(p.companyId, p.users.admin.id);
      await revokeBuddyGrants(env.db as never, { userId: p.users.owner.id }, reason);
      expect(await grantRow(grantId)).toMatchObject({ revokedReason: reason });
      expect(await works(token)).toBe(false);
      expect(await works(other.token)).toBe(true);
    }
  });

  test("the ops script set-staff-password ends them too (password_reset)", async () => {
    const p = await env.seedCompany();
    const { grantId } = await mint(p.companyId, p.users.owner.id);
    const { buddyRevokeQueries } = await import("../src/infra/scripts/set-staff-password");
    for (const { sql, params } of buddyRevokeQueries(p.users.owner.id, new Date())) await env.d1.prepare(sql).bind(...params).run();
    expect(await grantRow(grantId)).toMatchObject({ revokedReason: "password_reset" });
  });

  test("the plant drops its secure sign-in rule: password grants end, passkey grants stay", async () => {
    const p = await env.seedCompany({ settings: { requireStrongSignIn: true } });
    const weak = await mint(p.companyId, p.users.admin.id, { signInMethod: "password" });
    const strong = await mint(p.companyId, p.users.owner.id, { signInMethod: "passkey" });
    const { buddyRevokePlantStatements } = await import("@orrn/auth/buddy-revoke");
    const { atomicBatch } = await import("@orrn/db/atomic");
    await atomicBatch(env.db as never, buddyRevokePlantStatements(env.db as never, { companyId: p.companyId, weakOnly: true, link: false }, "secure_sign_in_off", new Date()) as never);
    expect(await grantRow(weak.grantId)).toMatchObject({ revokedReason: "secure_sign_in_off" });
    expect((await grantRow(strong.grantId))!.revokedAt).toBeNull();
  });

  test("a database without mcp_grant (deployed before 0065) still ends the buddy grants", async () => {
    const e2 = await createTestEnv();
    setHermesEnv(true);
    try {
      const b = await buddyPlant(e2);
      const { grantId } = await connect(b);
      await e2.d1.prepare("drop table mcp_call").run();
      await e2.d1.prepare("drop table mcp_grant").run();
      const { revokeBuddyGrants } = await import("@orrn/auth/buddy-revoke");
      await revokeBuddyGrants(e2.db as never, { userId: b.users.owner.id }, "password_reset");
      expect(await e2.db.select().from(buddyGrant).where(eq(buddyGrant.id, grantId)).get()).toMatchObject({ revokedReason: "password_reset" });
    } finally {
      setHermesEnv(false);
      await e2.dispose();
    }
  }, 60_000);

  test("buddy-only revokes leave MCP grants alone: one buddy key (owner, grantId) or a replaced key", async () => {
    const p = await env.seedCompany();
    const { grantId } = await mint(p.companyId, p.users.owner.id);
    const { revokeBuddyGrants } = await import("@orrn/auth/buddy-revoke");
    await revokeBuddyGrants(env.db as never, { userId: p.users.owner.id, companyId: p.companyId, grantId: "some-buddy-grant" }, "owner");
    await revokeBuddyGrants(env.db as never, { userId: p.users.owner.id, companyId: p.companyId, link: false }, "replaced");
    expect((await grantRow(grantId))!.revokedAt).toBeNull();
  });
});

describe("denied paths (H3, H5, M3, M6, L3)", () => {
  const DENIED = [
    "complaints.reply",
    "support.request",
    "masters.bank.create",
    "masters.bank.update",
    "masters.bank.setDefault",
    "masters.approvalRules.set",
    "reports.salesRegisterCsv",
    "foundry.spectro.file",
    "resolve.publicBundle",
  ];
  test("each is denied and absent from the catalogue", async () => {
    const { decideOwnerMcpPath } = await import("../src/lib/ownerMcp/decisions");
    const { ownerCatalogue } = await import("../src/lib/ownerMcp/catalogue");
    const cat = await ownerCatalogue();
    for (const path of DENIED) {
      expect([path, decideOwnerMcpPath(path).kind]).toEqual([path, "deny"]);
      expect(cat.has(path)).toBe(false);
    }
  });
});

describe("M1: changes need a confirm unless reviewed", () => {
  test("only the reviewed list runs at once; reads that write count as changes", async () => {
    const { needsConfirm, OWNER_MCP_DECISIONS } = await import("../src/lib/ownerMcp/decisions");
    for (const path of ["customer.create", "customer.update", "bundle.bulkImport", "customer.importCsv", "orders.repriceWeight", "stock.move", "store.issue", "count.resolve", "press.runs.reopen"]) {
      if (OWNER_MCP_DECISIONS.runsAtOnce.includes(path)) continue;
      expect([path, needsConfirm(path, "mutation")]).not.toEqual([path, null]);
    }
    for (const path of OWNER_MCP_DECISIONS.runsAtOnce) expect([path, needsConfirm(path, "mutation")]).toEqual([path, null]);
    const { ownerCatalogue } = await import("../src/lib/ownerMcp/catalogue");
    const cat = await ownerCatalogue();
    for (const path of ["reasonCodes.list", "press.collector.runSummary"]) {
      expect(cat.get(path)?.kind).toBe("mutation");
      expect(cat.get(path)?.confirm).not.toBeNull();
    }
    // A listed or irreversible change can never be put on the at-once list.
    for (const path of OWNER_MCP_DECISIONS.runsAtOnce) expect(OWNER_MCP_DECISIONS.confirm).not.toContain(path);
  });
});

describe("H4: separate tools for read, change and confirm", () => {
  test("meta mode lists search, describe, read, change and confirm with honest annotations", async () => {
    const p = await env.seedCompany();
    const { token } = await mint(p.companyId, p.users.owner.id);
    const tools = (await rpc(token, "tools/list")).result.tools as { name: string; annotations: any; inputSchema: any }[];
    expect(tools.map((t) => t.name).sort()).toEqual(["orrn_change", "orrn_confirm", "orrn_describe", "orrn_read", "orrn_search"]);
    const by = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(by.orrn_read!.annotations.readOnlyHint).toBe(true);
    expect(by.orrn_change!.annotations.readOnlyHint).toBe(false);
    expect(by.orrn_confirm!.annotations.destructiveHint).toBe(true);
    expect(by.orrn_change!.inputSchema.properties.confirmId).toBeUndefined();
    expect(by.orrn_read!.inputSchema.properties.confirmId).toBeUndefined();
  });

  test("orrn_read refuses a change; orrn_change refuses a confirm id; the confirm goes through orrn_confirm", async () => {
    const p = await env.seedCompany();
    const { token } = await mint(p.companyId, p.users.owner.id);
    expect((await call(token, "orrn_read", { path: "customer.create", input: { name: "X" } })).status).toBe("not_found");
    expect((await call(token, "orrn_read", { path: "customer.list", input: {} })).status).toBe("ok");

    const first = await call(token, "orrn_change", { path: "customer.create", input: { name: "Confirmed Party" } });
    expect(first.status).toBe("needs_confirm");
    expect(first.data.summary).toContainEqual({ label: expect.any(String), value: "Confirmed Party" });
    const confirmId = first.data.confirmId as string;
    const sneaky = await rpc(token, "tools/call", { name: "orrn_change", arguments: { path: "customer.create", input: { name: "Confirmed Party" }, confirmId } });
    expect(JSON.parse(sneaky.result.content[0].text).status).toBe("invalid");
    expect(await env.db.select().from(customer).where(and(eq(customer.companyId, p.companyId), eq(customer.name, "Confirmed Party"))).all()).toHaveLength(0);

    const done = await call(token, "orrn_confirm", { confirmId, path: "customer.create", input: { name: "Confirmed Party" } });
    expect(done.status).toBe("ok");
    expect(await env.db.select().from(customer).where(and(eq(customer.companyId, p.companyId), eq(customer.name, "Confirmed Party"))).all()).toHaveLength(1);
    expect((await call(token, "orrn_confirm", { confirmId, path: "customer.create", input: { name: "Confirmed Party" } })).status).toBe("invalid");
  });

  test("the confirm answer names the row, not only its id", async () => {
    const p = await env.seedCompany();
    const id = (await env.caller({ role: "owner", companyId: p.companyId }).customer.create({ name: "Named Party" })).id;
    const { token } = await mint(p.companyId, p.users.owner.id);
    const first = await call(token, "orrn_change", { path: "customer.delete", input: { id } });
    expect(first.status).toBe("needs_confirm");
    expect(JSON.stringify(first.data.summary)).toContain("Named Party");
  });

  test("a change too big for a summary gets no confirm id", async () => {
    const p = await env.seedCompany();
    const { token } = await mint(p.companyId, p.users.owner.id);
    const rows = Array.from({ length: 250 }, (_, i) => ({ name: `Bulk Party ${i}` }));
    const r = await call(token, "orrn_change", { path: "customer.importCsv", input: { rows } });
    expect(r.status).toBe("invalid");
    expect(r.message).toContain("Too big");
    expect(r.data?.confirmId).toBeUndefined();
  });

  test("flat and grouped tools take no confirm id; orrn_confirm is the only way to confirm", async () => {
    const p = await env.seedCompany();
    const { token } = await mint(p.companyId, p.users.owner.id);
    for (const mode of ["flat", "grouped"] as const) {
      const tools = (await rpc(token, "tools/list", {}, mode)).result.tools as { name: string; inputSchema: any }[];
      expect(tools.map((t) => t.name)).toContain("orrn_confirm");
      for (const t of tools.filter((x) => x.name !== "orrn_confirm")) expect([t.name, t.inputSchema.properties?.confirmId]).toEqual([t.name, undefined]);
    }
    const first = await call(token, "customer_create", { name: "Flat Party" }, "flat");
    expect(first.status).toBe("needs_confirm");
    const done = await call(token, "orrn_confirm", { confirmId: first.data.confirmId, path: "customer.create", input: { name: "Flat Party" } }, "flat");
    expect(done.status).toBe("ok");
  });
});

describe("M2: results and the path list", () => {
  test("secret keys are hidden by suffix, any case; a bank account number keeps its last four digits", async () => {
    const { stripOwnerSecrets } = await import("../src/lib/ownerMcp/secrets");
    const out = stripOwnerSecrets({
      apiKey: "k1",
      accessToken: "t1",
      clientSecret: "s1",
      uploadUrl: "https://x",
      nested: [{ AccountNumber: "001234567890", privateKey: "p", name: "Kept" }],
      nextCursor: "c1",
      tokenCount: 3,
    }) as Record<string, any>;
    expect(out.apiKey).toBe("[hidden]");
    expect(out.accessToken).toBe("[hidden]");
    expect(out.clientSecret).toBe("[hidden]");
    expect(out.uploadUrl).toBe("[hidden]");
    expect(out.nested[0].privateKey).toBe("[hidden]");
    expect(out.nested[0].AccountNumber).toBe("XXXX7890");
    expect(out.nested[0].name).toBe("Kept");
    expect(out.nextCursor).toBe("c1");
    expect(out.tokenCount).toBe(3);
  });

  test("masters.bank.list through the MCP shows only the last four digits of the account number", async () => {
    const p = await env.seedCompany();
    const { createId } = await import("../src/lib/id");
    await env.db.insert(plantBankAccount).values({ id: createId(), companyId: p.companyId, bankName: "Test Bank", accountName: "Plant", accountNo: "501234567890123", ifsc: "TEST0001234", isDefault: true });
    const { token } = await mint(p.companyId, p.users.owner.id);
    const r = await call(token, "orrn_read", { path: "masters.bank.list", input: {} });
    expect(r.status).toBe("ok");
    const text = JSON.stringify(r);
    expect(text).not.toContain("501234567890123");
    expect(text).toContain("XXXX0123");
  });

  test("the allowed paths match the snapshot in this repo (a new path needs a reviewed line)", async () => {
    const { ownerCatalogue } = await import("../src/lib/ownerMcp/catalogue");
    const cat = await ownerCatalogue();
    const lines = [...cat.values()]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((p) => `${p.path}\t${p.kind}\t${p.kind === "query" ? "read" : (p.confirm ?? "at_once")}`);
    const file = join(import.meta.dir, "owner-mcp-procedures.snapshot.tsv");
    const text = `path\tkind\tconfirm\n${lines.join("\n")}\n`;
    if (process.env.UPDATE_OWNER_MCP_SNAPSHOT === "1") writeFileSync(file, text);
    expect(readFileSync(file, "utf8")).toBe(text);
  });
});

describe("M3: a daily result budget per grant", () => {
  test("a grant over its budget is refused reads until the day rolls on", async () => {
    const p = await env.seedCompany();
    const { token, grantId } = await mint(p.companyId, p.users.owner.id);
    expect((await call(token, "orrn_read", { path: "customer.list", input: {} }, "meta", { bytesPerDay: 1000 })).status).toBe("ok");
    const { createId } = await import("../src/lib/id");
    await env.db.insert(mcpCall).values({ id: createId(), companyId: p.companyId, userId: p.users.owner.id, grantId, tool: "orrn_read", outcome: "ok", resultBytes: 5000, at: new Date(Date.now() - 60 * 60_000) });
    const r = await call(token, "orrn_read", { path: "customer.list", input: {} }, "meta", { bytesPerDay: 1000 });
    expect(r.status).toBe("over_budget");
    await env.db.update(mcpCall).set({ at: new Date(Date.now() - 25 * 60 * 60_000) }).where(and(eq(mcpCall.grantId, grantId), eq(mcpCall.resultBytes, 5000)));
    await env.db.delete(mcpCall).where(and(eq(mcpCall.grantId, grantId), eq(mcpCall.outcome, "over_budget")));
    expect((await call(token, "orrn_read", { path: "customer.list", input: {} }, "meta", { bytesPerDay: 1000 })).status).toBe("ok");
  });
});

describe("M4: the audit trail", () => {
  test("a confirmed change has its mcp.call audit row even when the procedure fails, with the input hash", async () => {
    const p = await env.seedCompany();
    const { token } = await mint(p.companyId, p.users.owner.id);
    const input = { id: "no-such-customer", name: "Ghost" };
    const first = await call(token, "orrn_change", { path: "customer.update", input });
    const r = await call(token, "orrn_confirm", { confirmId: first.data.confirmId, path: "customer.update", input });
    expect(r.status).toBe("not_found");
    const rows = await env.db.select().from(auditLog).where(and(eq(auditLog.action, "mcp.call"), eq(auditLog.companyId, p.companyId))).all();
    const meta = rows.map((x) => x.meta as Record<string, unknown>);
    expect(meta).toContainEqual(expect.objectContaining({ path: "customer.update", outcome: "not_found", inputHash: expect.any(String) }));
  });

  test("unknown tools and tools/list leave a row with the IP and the user agent; a change keeps its input hash", async () => {
    const p = await env.seedCompany();
    const { token, grantId } = await mint(p.companyId, p.users.owner.id);
    const headers = { "cf-connecting-ip": "203.0.113.9", "user-agent": "probe/1.0" };
    const unknown = await rpc(token, "tools/call", { name: "auth_setPassword", arguments: {} }, "flat", { headers });
    expect(unknown.error).toMatchObject({ code: -32602 });
    await rpc(token, "tools/list", {}, "meta", { headers });
    await call(token, "orrn_change", { path: "customer.create", input: { name: "Hashed" } }, "meta", { headers });
    const rows = await env.db.select().from(mcpCall).where(eq(mcpCall.grantId, grantId)).all();
    expect(rows.find((r) => r.tool === "auth_setPassword")).toMatchObject({ outcome: "unknown_tool", ip: "203.0.113.9", userAgent: "probe/1.0" });
    expect(rows.find((r) => r.tool === "tools/list")).toMatchObject({ outcome: "ok", ip: "203.0.113.9" });
    expect(rows.find((r) => r.path === "customer.create")?.inputHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("the call log and the grant outlive the person (user id set to null, the rows stay, the token is dead)", async () => {
    const p = await env.seedCompany();
    const uid = await env.seedUser("leaver");
    await env.addMembership(uid, p.companyId, "admin");
    const { token, grantId } = await mint(p.companyId, uid);
    await rpc(token, "tools/list");
    const { createId } = await import("../src/lib/id");
    const callId = createId();
    await env.db.insert(mcpCall).values({ id: callId, companyId: p.companyId, userId: uid, grantId, tool: "orrn_read", outcome: "ok" });
    await env.db.delete(user).where(eq(user.id, uid));
    const row = await env.db.select().from(mcpCall).where(eq(mcpCall.id, callId)).get();
    expect(row).toBeDefined();
    expect(row!.userId).toBeNull();
    expect(row!.grantId).toBe(grantId);
    expect(await grantRow(grantId)).toMatchObject({ userId: null });
    expect(await works(token)).toBe(false);
  });
});

describe("M5: the mint rules", () => {
  test("refuses an MCP or buddy context, an impersonating admin, a stale sign-in and a forced password change", async () => {
    const { mintOwnerMcpGrantForSession, OwnerMcpMintError } = await import("../src/lib/ownerMcp/grant");
    const p = await env.seedCompany();
    const base = {
      db: env.db,
      companyId: p.companyId,
      role: "owner",
      impersonation: null,
      session: { user: { id: p.users.owner.id }, session: { id: "s", signInMethod: "passkey", createdAt: new Date() } },
    } as never as Parameters<typeof mintOwnerMcpGrantForSession>[0];
    const minted = await mintOwnerMcpGrantForSession(base, { label: "laptop" });
    expect(minted.token).toMatch(/^orrnm_/);
    expect((await grantRow(minted.grantId))!.signInMethod).toBe("passkey");

    const refused = async (ctx: object) => expect(mintOwnerMcpGrantForSession({ ...base, ...ctx } as never, { label: "x" })).rejects.toBeInstanceOf(OwnerMcpMintError);
    await refused({ via: "mcp" });
    await refused({ via: "buddy" });
    await refused({ impersonation: { actorUserId: "staff", companyId: p.companyId, grantId: "g", expiresAt: new Date() } });
    await refused({ session: { user: { id: p.users.owner.id }, session: { id: "s", signInMethod: "passkey", createdAt: new Date(Date.now() - 11 * 60_000) } } });
    await refused({ role: "manager" });
    await refused({ session: { user: { id: p.users.owner.id }, session: { id: "s", signInMethod: "whatsapp", createdAt: new Date() } } });
    await env.db.update(user).set({ mustChangePassword: true }).where(eq(user.id, p.users.owner.id));
    await refused({});
  });
});

describe("L1: the rate limit", () => {
  test("tools/list and unknown tools count; refusals over the limit leave one row a minute", async () => {
    const p = await env.seedCompany();
    const { token, grantId } = await mint(p.companyId, p.users.owner.id);
    const { OWNER_MCP_LIMIT } = await import("../src/lib/ownerMcp/callLog");
    const { createId } = await import("../src/lib/id");
    const rows = Array.from({ length: OWNER_MCP_LIMIT.perMinute - 1 }, () => ({ id: createId(), companyId: p.companyId, userId: p.users.owner.id, grantId, tool: "orrn_read", outcome: "ok" as const }));
    for (let i = 0; i < rows.length; i += 10) await env.db.insert(mcpCall).values(rows.slice(i, i + 10));
    const list = await rpc(token, "tools/list");
    expect(list.result.tools.length).toBeGreaterThan(0);
    const limited = await rpc(token, "tools/list");
    expect(limited.error?.message ?? "").toMatch(/Too many/);
    await rpc(token, "tools/call", { name: "nope", arguments: {} });
    await call(token, "orrn_read", { path: "customer.list", input: {} });
    const refused = await env.db.select().from(mcpCall).where(and(eq(mcpCall.grantId, grantId), eq(mcpCall.outcome, "rate_limited"))).all();
    expect(refused).toHaveLength(1);
  });
});

describe("L4: the token checksum", () => {
  test("a token with one changed character fails the checksum before any database read", async () => {
    const { newOwnerMcpToken, looksLikeOwnerMcpToken } = await import("../src/lib/ownerMcp/grant");
    const t = newOwnerMcpToken();
    expect(looksLikeOwnerMcpToken(t)).toBe(true);
    const i = 10;
    const flipped = t.slice(0, i) + (t[i] === "A" ? "B" : "A") + t.slice(i + 1);
    expect(looksLikeOwnerMcpToken(flipped)).toBe(false);
  });
});
