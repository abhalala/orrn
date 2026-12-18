/**
 * Owner MCP spike (`POST /mcp/owner`, SPEC in .unslop-build/orrn-mcp). Pins the scoping:
 * - only an owner or a plant admin holds a grant; a member moved to another role is refused on the next call;
 * - a token for plant A never reads or changes plant B;
 * - a denied procedure is absent from tools/list in every mode and refused when called by name;
 * - a buddy token is not an owner MCP token, and buddy.* is unreachable;
 * - a change runs only through orrn_confirm, once, with the same input;
 * - every call leaves an `mcp_call` row, and a change leaves an `mcp.call` audit row and `meta.mcp` on its own audit row.
 * Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { auditLog, company, customer, mcpCall, mcpGrant, membership } from "@orrn/db/schema";
import { and, eq } from "drizzle-orm";

import { buddyPlant, connect } from "./buddy-fixture";
import { createTestEnv, type TestEnv } from "./harness";

let env: TestEnv;

beforeAll(async () => {
  env = await createTestEnv();
});

afterAll(async () => {
  await env.dispose();
});

type Mode = "flat" | "grouped" | "meta";
type Envelope = { status: string; data?: any; message?: string };

async function post(token: string | null, body: unknown, opts: { mode?: Mode; headers?: Record<string, string>; method?: string } = {}): Promise<Response> {
  const { handleOwnerMcpRequest } = await import("../src/lib/ownerMcp/http");
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", ...(opts.headers ?? {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  const method = opts.method ?? "POST";
  const request = new Request("https://api.test/mcp/owner", { method, headers, ...(method === "POST" ? { body: JSON.stringify(body) } : {}) });
  return handleOwnerMcpRequest(request, { db: env.db, mode: opts.mode ?? "flat" });
}

let rpcId = 0;
async function rpc(token: string, method: string, params: Record<string, unknown> = {}, mode: Mode = "flat"): Promise<any> {
  rpcId += 1;
  const res = await post(token, { jsonrpc: "2.0", id: rpcId, method, params }, { mode });
  expect(res.status).toBe(200);
  return res.json();
}

async function call(token: string, name: string, args: Record<string, unknown>, mode: Mode = "flat"): Promise<Envelope> {
  const body = await rpc(token, "tools/call", { name, arguments: args }, mode);
  if (!body.result) throw new Error(`rpc error ${JSON.stringify(body.error)}`);
  return JSON.parse(body.result.content[0].text) as Envelope;
}

async function toolNames(token: string, mode: Mode = "flat"): Promise<string[]> {
  const body = await rpc(token, "tools/list", {}, mode);
  return (body.result.tools as { name: string }[]).map((t) => t.name);
}

async function plant() {
  return env.seedCompany();
}

async function mint(companyId: string, userId: string): Promise<{ token: string; grantId: string }> {
  const { mintOwnerMcpGrant } = await import("../src/lib/ownerMcp/grant");
  return mintOwnerMcpGrant(env.db, { companyId, userId, label: "test" });
}

describe("decisions", () => {
  test("every top-level router has an owner MCP decision, and every path decision names a real procedure", async () => {
    const { appRouter, loadAllRouters } = await import("../src/routers/index");
    await loadAllRouters();
    const { OWNER_MCP_DECISIONS } = await import("../src/lib/ownerMcp/decisions");
    const tops = new Set(Object.keys(appRouter._def.procedures as object).map((p) => p.split(".")[0]!));
    const decided = new Set(Object.keys(OWNER_MCP_DECISIONS.routers));
    expect([...tops].filter((t) => !decided.has(t)).sort()).toEqual([]);
    expect([...decided].filter((t) => !tops.has(t)).sort()).toEqual([]);
    const paths = new Set(Object.keys(appRouter._def.procedures as object));
    const named = [...Object.keys(OWNER_MCP_DECISIONS.paths), ...OWNER_MCP_DECISIONS.confirm];
    expect(named.filter((p) => !paths.has(p)).sort()).toEqual([]);
  });

  test("an unknown router is denied (fail closed)", async () => {
    const { decideOwnerMcpPath } = await import("../src/lib/ownerMcp/decisions");
    expect(decideOwnerMcpPath("newRouter.list").kind).toBe("deny");
    expect(decideOwnerMcpPath("customer.list").kind).toBe("allow");
    expect(decideOwnerMcpPath("auth.setPassword").kind).toBe("deny");
  });
});

describe("who may hold a grant", () => {
  test("owner and admin may; a manager is refused at mint", async () => {
    const p = await plant();
    expect((await mint(p.companyId, p.users.owner.id)).token).toMatch(/^orrnm_/);
    expect((await mint(p.companyId, p.users.admin.id)).token).toMatch(/^orrnm_/);
    await expect(mint(p.companyId, p.users.manager.id)).rejects.toThrow(/owner or a plant admin/);
    await expect(mint(p.companyId, p.users.viewer.id)).rejects.toThrow(/owner or a plant admin/);
  });

  test("a grant whose member is moved to manager is refused on the next call (401)", async () => {
    const p = await plant();
    const { token } = await mint(p.companyId, p.users.admin.id);
    expect((await post(token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(200);
    await env.db.update(membership).set({ role: "manager" }).where(and(eq(membership.userId, p.users.admin.id), eq(membership.companyId, p.companyId)));
    expect((await post(token, { jsonrpc: "2.0", id: 2, method: "ping" })).status).toBe(401);
  });

  test("no token, a wrong token, a revoked or an expired grant: 401; a browser Origin: 403; GET: 405", async () => {
    const p = await plant();
    const { token, grantId } = await mint(p.companyId, p.users.owner.id);
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect((await post(null, ping)).status).toBe(401);
    expect((await post(`${token.slice(0, -2)}xx`, ping)).status).toBe(401);
    expect((await post(token, ping, { headers: { origin: "https://app.test" } })).status).toBe(403);
    expect((await post(token, null, { method: "GET" })).status).toBe(405);
    const other = await mint(p.companyId, p.users.owner.id);
    const { revokeOwnerMcpGrants } = await import("../src/lib/ownerMcp/grant");
    await revokeOwnerMcpGrants(env.db, { grantId }, "owner");
    expect((await post(token, ping)).status).toBe(401);
    await env.db.update(mcpGrant).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(mcpGrant.id, other.grantId));
    expect((await post(other.token, ping)).status).toBe(401);
  });

  test("a buddy token is refused here, and an owner MCP token is refused by the buddy's /mcp", async () => {
    const b = await buddyPlant(env);
    const { token: buddyToken } = await connect(b);
    expect((await post(buddyToken, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    const { token } = await mint(b.companyId, b.users.owner.id);
    const { handleMcpRequest } = await import("../src/lib/buddy/mcp");
    const res = await handleMcpRequest(
      new Request("https://api.test/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" }),
      { db: env.db },
    );
    expect(res.status).toBe(401);
  });
});

describe("one plant per token", () => {
  test("a token for plant A cannot read or change plant B", async () => {
    const a = await plant();
    const b = await plant();
    const bCustomer = await env.caller({ role: "owner", companyId: b.companyId }).customer.create({ name: "Plant B Party" });
    await env.caller({ role: "owner", companyId: a.companyId }).customer.create({ name: "Plant A Party" });
    const { token } = await mint(a.companyId, a.users.owner.id);

    const list = await call(token, "customer_list", {});
    expect(list.status).toBe("ok");
    const names = (list.data.items as { name: string }[]).map((c) => c.name);
    expect(names).toContain("Plant A Party");
    expect(names).not.toContain("Plant B Party");

    expect((await call(token, "customer_get", { id: bCustomer.id })).status).toBe("not_found");
    const asked = await call(token, "customer_update", { id: bCustomer.id, name: "Taken over" });
    expect(asked.status).toBe("needs_confirm");
    const upd = await call(token, "orrn_confirm", { confirmId: asked.data.confirmId, path: "customer.update", input: { id: bCustomer.id, name: "Taken over" } });
    expect(upd.status).toBe("not_found");
    const still = await env.db.select({ name: customer.name }).from(customer).where(eq(customer.id, bCustomer.id)).get();
    expect(still?.name).toBe("Plant B Party");
  });
});

describe("denied procedures", () => {
  const DENIED = ["auth.setPassword", "buddy.grant.create", "company.membersUpdateRole", "platform.companiesList", "dieInstance.files.url"];

  test("absent from tools/list in every mode", async () => {
    const p = await plant();
    const { token } = await mint(p.companyId, p.users.owner.id);
    const flat = await toolNames(token, "flat");
    expect(flat).toContain("customer_create");
    expect(flat).toContain("bundle_listBundles");
    for (const path of DENIED) expect(flat).not.toContain(path.replace(/\./g, "_"));
    for (const top of ["auth", "buddy", "platform", "spool", "edge", "backup"]) {
      expect(flat.some((n) => n.startsWith(`${top}_`))).toBe(false);
    }
    const grouped = await toolNames(token, "grouped");
    for (const top of ["auth", "buddy", "platform", "spool", "edge", "backup"]) expect(grouped).not.toContain(`orrn_${top}`);
    const companyTool = (await rpc(token, "tools/list", {}, "grouped")).result.tools.find((t: { name: string }) => t.name === "orrn_company");
    expect(companyTool.inputSchema.properties.procedure.enum).not.toContain("membersUpdateRole");
    const search = await call(token, "orrn_search", { query: "set password role grant", limit: 50 }, "meta");
    for (const path of DENIED) expect((search.data.hits as { path: string }[]).map((h) => h.path)).not.toContain(path);
  });

  test("refused when called by name, in every mode", async () => {
    const p = await plant();
    const { token } = await mint(p.companyId, p.users.owner.id);
    for (const path of DENIED) {
      const flat = await rpc(token, "tools/call", { name: path.replace(/\./g, "_"), arguments: {} }, "flat");
      expect(flat.error).toMatchObject({ code: -32602 });
      expect((await call(token, "orrn_read", { path, input: {} }, "meta")).status).toBe("not_found");
      expect((await call(token, "orrn_change", { path, input: {} }, "meta")).status).toBe("not_found");
      expect((await call(token, "orrn_confirm", { path, input: {}, confirmId: "x" }, "meta")).status).toBe("not_found");
      expect((await call(token, "orrn_describe", { path }, "meta")).status).toBe("not_found");
    }
    const grouped = await rpc(token, "tools/call", { name: "orrn_buddy", arguments: { procedure: "grant.create" } }, "grouped");
    expect(grouped.error).toMatchObject({ code: -32602 });
    expect((await call(token, "orrn_company", { procedure: "membersUpdateRole", input: {} }, "grouped")).status).toBe("not_found");
    // A path the role does not hold is hidden too: admin lacks cast.enter (foundry.melts.save).
    const { token: adminToken } = await mint(p.companyId, p.users.admin.id);
    expect(await toolNames(adminToken)).not.toContain("foundry_melts_save");
    expect(await toolNames(token)).toContain("foundry_melts_save");
  });
});

describe("calls", () => {
  test("a read and a change run as the member; the change is audited with meta.mcp and an mcp.call row", async () => {
    const p = await plant();
    const { token, grantId } = await mint(p.companyId, p.users.admin.id);
    const asked = await call(token, "customer_create", { name: "MCP Party" });
    expect(asked.status).toBe("needs_confirm");
    const created = await call(token, "orrn_confirm", { confirmId: asked.data.confirmId, path: "customer.create", input: { name: "MCP Party" } });
    expect(created.status).toBe("ok");
    const id = created.data.id as string;
    const row = await env.db.select({ companyId: customer.companyId }).from(customer).where(eq(customer.id, id)).get();
    expect(row?.companyId).toBe(p.companyId);

    const own = await env.db.select().from(auditLog).where(and(eq(auditLog.action, "customer.create"), eq(auditLog.subjectId, id))).get();
    expect(own?.actorId).toBe(p.users.admin.id);
    expect((own?.meta as { mcp?: { grantId: string } }).mcp?.grantId).toBe(grantId);

    const calls = await env.db.select().from(mcpCall).where(eq(mcpCall.grantId, grantId)).all();
    expect(calls.map((c) => [c.path, c.outcome])).toContainEqual(["customer.create", "ok"]);
    expect(calls.map((c) => [c.path, c.outcome])).toContainEqual(["customer.create", "confirmed"]);
    const mcpAudit = await env.db.select().from(auditLog).where(and(eq(auditLog.action, "mcp.call"), eq(auditLog.companyId, p.companyId))).all();
    expect(mcpAudit.map((r) => (r.meta as { path: string }).path)).toContain("customer.create");
  });

  test("the server's own gates still apply: a module that is off refuses even the owner", async () => {
    const p = await plant();
    const { token } = await mint(p.companyId, p.users.owner.id);
    // billing is an opt-in module, off for this plant; its reads are gated by the router itself.
    const r = await call(token, "billing_invoices_list", {});
    expect(r.status).toBe("forbidden");
    expect(r.message).toContain("module");
  });

  test("an irreversible change runs only through orrn_confirm, once, with the same input and path", async () => {
    const p = await plant();
    const { token } = await mint(p.companyId, p.users.owner.id);
    const owner = env.caller({ role: "owner", companyId: p.companyId });
    const id = (await owner.customer.create({ name: "To delete" })).id;
    const first = await call(token, "customer_delete", { id });
    expect(first.status).toBe("needs_confirm");
    expect(first.data.reason).toBe("irreversible");
    const confirmId = first.data.confirmId as string;
    const alive = await env.db.select({ deletedAt: customer.deletedAt }).from(customer).where(eq(customer.id, id)).get();
    expect(alive?.deletedAt).toBeNull();

    // The confirm id cannot ride on the change tool itself.
    expect((await call(token, "customer_delete", { id, confirmId })).status).toBe("invalid");
    const otherId = (await owner.customer.create({ name: "Other" })).id;
    expect((await call(token, "orrn_confirm", { confirmId, path: "customer.delete", input: { id: otherId } })).status).toBe("invalid");
    expect((await call(token, "orrn_confirm", { confirmId, path: "customer.update", input: { id } })).status).toBe("invalid");

    const second = await call(token, "orrn_confirm", { confirmId, path: "customer.delete", input: { id } });
    expect(second.status).toBe("ok");
    const gone = await env.db.select({ deletedAt: customer.deletedAt }).from(customer).where(eq(customer.id, id)).get();
    expect(gone?.deletedAt).not.toBeNull();
    expect((await call(token, "orrn_confirm", { confirmId, path: "customer.delete", input: { id } })).status).toBe("invalid");
  });

  test("an unknown input key is refused, not dropped", async () => {
    const p = await plant();
    const { token } = await mint(p.companyId, p.users.owner.id);
    const r = await call(token, "customer_create", { name: "X", companyId: "someone-else" });
    expect(r.status).toBe("invalid");
    expect(r.message).toContain("companyId");
  });
});

describe("packing list parts in the summary", () => {
  test("an empty list, the client's default and no default never read alike, and company details name the insurance", async () => {
    const p = await plant();
    const { token } = await mint(p.companyId, p.users.owner.id);
    const customerId = (await call(token, "orrn_confirm", { confirmId: (await call(token, "customer_create", { name: "Parts Party" })).data.confirmId, path: "customer.create", input: { name: "Parts Party" } })).data.id as string;
    const summary = async (path: string, input: Record<string, unknown>) => {
      const asked = await call(token, path.replace(/\./g, "_"), input);
      expect(asked.status).toBe("needs_confirm");
      return (asked.data.summary as { label: string; value: string }[]).find((r) => r.label === "Leave off")?.value;
    };
    expect(await summary("customer.setPackingListParts", { id: customerId, hide: [] })).toBe("Nothing: print every part");
    expect(await summary("customer.setPackingListParts", { id: customerId, hide: null })).toBe("No default: print every part");
    expect(await summary("customer.setPackingListParts", { id: customerId, hide: ["companyDetails"] })).toBe("Our company details (the transit insurance policy goes with it)");
    const { draftCard } = await import("../src/lib/buddy/draftView");
    const card = (input: Record<string, unknown>) => draftCard("packingList.setPrintParts", "procedure", input).fields.find((f) => f.key === "hide")!;
    expect(card({ dispatchId: "d1", hide: null }).value).toBe("The client's default");
    expect(card({ dispatchId: "d1", hide: [] }).value).toBe("Nothing: print every part");
    expect(card({ dispatchId: "d1", hide: ["notes", "companyDetails"] })).toMatchObject({
      value: "Our company details (the transit insurance policy goes with it), Notes",
      plParts: { hide: ["companyDetails", "notes"], whenNull: "customerDefault" },
    });
  });
});

describe("results", () => {
  test("no read that needs no input returns a credential-like key or the wrapped spool key", async () => {
    const p = await env.seedCompany({
      modules: ["customers", "dies", "bundles", "dispatches", "orders", "foundry", "press", "ageing", "store", "purchase", "complaints", "qa", "pricing", "billing", "einvoice", "maintenance", "costing"],
    });
    await env.db.update(company).set({ spoolApiKeyWrapped: "WRAPPED-SECRET-VALUE" }).where(eq(company.id, p.companyId));
    const { token } = await mint(p.companyId, p.users.owner.id);
    const { proceduresFor } = await import("../src/lib/ownerMcp/catalogue");
    const reads = (await proceduresFor("owner")).filter((x) => x.kind === "query" && !(x.inputSchema.required as string[] | undefined)?.length);
    expect(reads.length).toBeGreaterThan(100);
    const KEY = /wrapped|hash|token|secret|password|apikey|privatekey/i;
    const hits: string[] = [];
    let ok = 0;
    for (const r of reads) {
      await env.db.delete(mcpCall).where(eq(mcpCall.companyId, p.companyId)); // stay under the rate limit
      const out = await call(token, r.name, {});
      if (out.status === "ok") ok += 1;
      const walk = (v: unknown, at: string): void => {
        if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${at}[${i}]`));
        else if (v && typeof v === "object") {
          for (const [k, x] of Object.entries(v)) {
            if (KEY.test(k)) hits.push(`${r.path} ${at}.${k}`);
            walk(x, `${at}.${k}`);
          }
        } else if (typeof v === "string" && v.includes("WRAPPED-SECRET")) hits.push(`${r.path} ${at}`);
      };
      walk(out.data, "");
    }
    expect(ok).toBeGreaterThan(100);
    expect(hits).toEqual([]);
  }, 180_000); // runs every such read once
});
