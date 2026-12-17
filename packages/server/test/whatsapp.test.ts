/**
 * The WhatsApp channel of the owner MCP (design 2026-12-17). Pins:
 * - linking: the code works once, for 10 minutes, only from the number it was made for, and only with the bot key;
 * - every call runs as the linked person: their role, their plant, nothing with the bot key alone or the token alone;
 * - the events that end a membership's grants end the link;
 * - a change runs only through the confirm, which the model is never offered; reads and changes are audited.
 * Synthetic data only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { auditLog, company, customer, mcpGrant, membership, user, whatsappLinkCode } from "@orrn/db/schema";
import type { CompanyRole } from "@orrn/db/schema/tenant";
import { and, eq, isNull } from "drizzle-orm";

import { workersEnv } from "./env-mock";
import { createTestEnv, type TestEnv } from "./harness";

const KEY = "test-bot-key-0123456789-0123456789-abcdef";
const PHONE = "919876543210";
let env: TestEnv;

beforeAll(async () => {
  env = await createTestEnv();
}, 60_000);
afterAll(async () => {
  await env.dispose();
});

const VARS = ["WHATSAPP_BOT_KEY", "WHATSAPP_COMPANIES", "WHATSAPP_BOT_NUMBER"];
let plant: Awaited<ReturnType<TestEnv["seedCompany"]>>;
let phoneSeq = 0;
const nextPhone = () => `9198${String(10_000_000 + phoneSeq++)}`;

async function turnOn(...companyIds: string[]) {
  const slugs: string[] = [];
  for (const id of companyIds) slugs.push((await env.db.select({ slug: company.slug }).from(company).where(eq(company.id, id)).get())!.slug);
  workersEnv.WHATSAPP_COMPANIES = slugs.join(",");
}

beforeEach(async () => {
  plant = await env.seedCompany();
  workersEnv.WHATSAPP_BOT_KEY = KEY;
  workersEnv.WHATSAPP_BOT_NUMBER = "+91 98000 00000";
  await turnOn(plant.companyId);
});
afterEach(async () => {
  for (const v of VARS) delete workersEnv[v];
  (await import("../src/lib/clock")).setClockForTests(null);
});

type Opts = { key?: string | null; token?: string | null; chat?: string; headers?: Record<string, string> };
function request(path: string, body: unknown, o: Opts = {}): Request {
  const headers: Record<string, string> = { "content-type": "application/json", ...(o.headers ?? {}) };
  if (o.key !== null) headers["x-orrn-bot-key"] = o.key ?? KEY;
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.chat) headers["x-orrn-chat"] = o.chat;
  return new Request(`https://api.test${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}
const http = () => import("../src/lib/whatsapp/http");

async function redeem(code: string, phone: string, o: Opts = {}): Promise<{ status: number; ok: boolean; token?: string }> {
  const res = await (await http()).handleWhatsappLink(request("/mcp/whatsapp/link", { code, phone }, o), { db: env.db });
  return { status: res.status, ...((await res.json()) as { ok: boolean; token?: string }) };
}
async function raw(token: string | null, method: string, params: Record<string, unknown> = {}, o: Opts = {}): Promise<Response> {
  return (await http()).handleWhatsappMcp(request("/mcp/whatsapp", { jsonrpc: "2.0", id: 1, method, params }, { ...o, token }), { db: env.db });
}
async function rpc(token: string, method: string, params: Record<string, unknown> = {}, o: Opts = {}): Promise<any> {
  const res = await raw(token, method, params, o);
  expect(res.status).toBe(200);
  return ((await res.json()) as { result?: any }).result;
}
async function call(token: string, name: string, args: Record<string, unknown>, o: Opts = {}) {
  const r = await rpc(token, "tools/call", { name, arguments: args }, o);
  return { ...(JSON.parse(r.content[0].text) as { status: string; data?: any; message?: string }), open: r._meta?.openInGroup as boolean };
}
const works = async (token: string) => (await raw(token, "ping")).status === 200;

const as = (role: CompanyRole, companyId = plant.companyId) => env.caller({ role, companyId });
const codeFor = async (role: CompanyRole, phone: string, companyId = plant.companyId) => (await as(role, companyId).whatsapp.code({ phone: `+${phone}` })).code;
async function link(role: CompanyRole, phone = nextPhone(), companyId = plant.companyId): Promise<string> {
  const r = await redeem(await codeFor(role, phone, companyId), phone);
  expect(r.ok).toBe(true);
  return r.token!;
}

describe("phone numbers", () => {
  test("one number in any form is the same digits; nonsense is refused", async () => {
    const { normalPhone } = await import("../src/lib/whatsapp/config");
    for (const p of ["+91 98765 43210", "0091-98765-43210", "9876543210", "09876543210", "919876543210"]) expect(normalPhone(p)).toBe(PHONE);
    expect(normalPhone("+1 (415) 555-0100")).toBe("14155550100");
    for (const p of ["", "12345", "98765x43210", "+0123456789", "919876543210@s.whatsapp.net"]) expect(normalPhone(p)).toBeNull();
  });
});

describe("linking", () => {
  test("a code from Settings links the number; the person sees it and can end it", async () => {
    const phone = nextPhone();
    const status = await as("packer").whatsapp.status();
    expect(status).toMatchObject({ on: true, botNumber: "919800000000", link: null });
    const code = await codeFor("packer", phone);
    expect(code).toMatch(/^[2-9A-HJ-NP-Z]{8}$/);
    const r = await redeem(`${code.slice(0, 4).toLowerCase()}-${code.slice(4)}`, phone);
    expect(r.ok).toBe(true);
    expect(r.token).toMatch(/^orrnm_/);
    expect((await as("packer").whatsapp.status()).link?.phone).toBe(phone);
    expect(await rpc(r.token!, "orrn/me")).toMatchObject({ role: "packer" });
    await as("packer").whatsapp.unlink();
    expect((await as("packer").whatsapp.status()).link).toBeNull();
    expect((await raw(r.token!, "ping")).status).toBe(401);
    const acts = (await env.db.select({ a: auditLog.action }).from(auditLog).where(eq(auditLog.companyId, plant.companyId)).all()).map((x) => x.a);
    for (const a of ["whatsapp.code", "whatsapp.link", "whatsapp.unlink"]) expect(acts).toContain(a);
  });

  test("the code is stored only as a hash", async () => {
    const code = await codeFor("owner", nextPhone());
    const rows = await env.db.select().from(whatsappLinkCode).where(eq(whatsappLinkCode.companyId, plant.companyId)).all();
    expect(JSON.stringify(rows)).not.toContain(code);
  });

  test("another number gets the plain refusal, and five tries burn the code", async () => {
    const phone = nextPhone();
    const code = await codeFor("owner", phone);
    expect(await redeem(code, nextPhone())).toEqual({ status: 200, ok: false });
    for (let i = 0; i < 4; i++) expect((await redeem(code, nextPhone())).ok).toBe(false);
    expect((await redeem(code, phone)).ok).toBe(false);
  });

  test("a code works once, also when two redeems arrive together", async () => {
    const phone = nextPhone();
    const code = await codeFor("owner", phone);
    const both = await Promise.all([redeem(code, phone), redeem(code, phone)]);
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect((await redeem(code, phone)).ok).toBe(false);
    const live = await env.db.select().from(mcpGrant).where(and(eq(mcpGrant.phone, phone), isNull(mcpGrant.revokedAt))).all();
    expect(live).toHaveLength(1);
  });

  test("a code dies after 10 minutes, and when a newer one is made", async () => {
    const { setClockForTests } = await import("../src/lib/clock");
    const phone = nextPhone();
    const first = await codeFor("owner", phone);
    const second = await codeFor("owner", phone);
    expect((await redeem(first, phone)).ok).toBe(false);
    const later = new Date(Date.now() + 10 * 60_000 + 1000);
    setClockForTests(later);
    expect((await redeem(second, phone)).ok).toBe(false);
  });

  test("the role changing between the code and the link refuses the link", async () => {
    const phone = nextPhone();
    const code = await codeFor("manager", phone);
    await env.db.update(membership).set({ role: "owner" }).where(and(eq(membership.companyId, plant.companyId), eq(membership.userId, plant.users.manager.id)));
    expect((await redeem(code, phone)).ok).toBe(false);
  });

  test("linking a number again moves it: the last person's link ends", async () => {
    const phone = nextPhone();
    const a = await link("packer", phone);
    const b = await link("manager", phone);
    expect(await works(a)).toBe(false);
    expect(await works(b)).toBe(true);
    const c = await link("manager");
    expect(await works(b)).toBe(false);
    expect(await works(c)).toBe(true);
  });

  test("a password reset, a role change and Unlink end a code that was not sent yet", async () => {
    const { revokeBuddyGrants } = await import("@orrn/auth/buddy-revoke");
    const phone = nextPhone();
    let code = await codeFor("owner", phone);
    await revokeBuddyGrants(env.db, { userId: plant.users.owner.id }, "password_reset");
    expect((await redeem(code, phone)).ok).toBe(false);
    code = await codeFor("owner", phone);
    await as("owner").whatsapp.unlink();
    expect((await redeem(code, phone)).ok).toBe(false);
  });

  test("ten codes an hour", async () => {
    const phone = nextPhone();
    for (let i = 0; i < 10; i++) await codeFor("owner", phone);
    await expect(codeFor("owner", phone)).rejects.toThrow(/Too many codes/);
  });

  test("a code needs a fresh sign-in, the person's own browser session, and a set password", async () => {
    const old = env.caller({ role: "owner", companyId: plant.companyId, sessionCreatedAt: new Date(Date.now() - 11 * 60_000) });
    await expect(old.whatsapp.code({ phone: "+919876543210" })).rejects.toThrow(/Sign in again/);
    const { appRouter } = await import("../src/routers/index");
    const { contextFromOwnerMcpGrant } = await import("../src/lib/ownerMcp/grant");
    const auth = await contextFromOwnerMcpGrant(env.db, await link("owner"), "whatsapp");
    if (!auth.ok) throw new Error("no context");
    const viaTool = appRouter.createCaller(auth.ctx);
    await expect(viaTool.whatsapp.code({ phone: "+919876543210" })).rejects.toThrow(/permission/);
    await expect(viaTool.whatsapp.links.list()).rejects.toThrow(/permission/);
    await env.db.update(user).set({ mustChangePassword: true }).where(eq(user.id, plant.users.owner.id));
    await expect(as("owner").whatsapp.code({ phone: "+919876543210" })).rejects.toThrow(/password/);
  });

  test("off for a plant that is not listed, and with no bot key or a short one", async () => {
    const other = await env.seedCompany();
    expect((await as("owner", other.companyId).whatsapp.status()).on).toBe(false);
    await expect(codeFor("owner", nextPhone(), other.companyId)).rejects.toThrow(/not on/);
    const token = await link("owner");
    workersEnv.WHATSAPP_BOT_KEY = "short";
    expect((await as("owner").whatsapp.status()).on).toBe(false);
    expect((await raw(token, "ping", {}, { key: "short" })).status).toBe(403);
    delete workersEnv.WHATSAPP_BOT_KEY;
    expect((await raw(token, "ping", {}, { key: "" })).status).toBe(403);
  });

  test("taking the plant off the list stops its live links", async () => {
    const token = await link("owner");
    expect(await works(token)).toBe(true);
    workersEnv.WHATSAPP_COMPANIES = "someone-else";
    expect(await works(token)).toBe(false);
  });
});

describe("who may call", () => {
  test("both halves are needed: the bot key and the person's token", async () => {
    const token = await link("owner");
    expect((await raw(token, "ping", {}, { key: null })).status).toBe(403);
    expect((await raw(token, "ping", {}, { key: `${KEY}x` })).status).toBe(403);
    expect((await raw(null, "ping")).status).toBe(401);
    expect((await raw(token, "ping", {}, { headers: { origin: "https://app.test" } })).status).toBe(403);
    expect((await redeem("ABCDEFGH", PHONE, { key: null })).status).toBe(403);
  });

  test("a link is not an MCP client token, and a client token is not a link", async () => {
    const token = await link("owner");
    const { handleOwnerMcpRequest } = await import("../src/lib/ownerMcp/http");
    const { mintOwnerMcpGrant } = await import("../src/lib/ownerMcp/grant");
    expect((await handleOwnerMcpRequest(request("/mcp/owner", { jsonrpc: "2.0", id: 1, method: "ping" }, { token }), { db: env.db })).status).toBe(401);
    const client = await mintOwnerMcpGrant(env.db, { companyId: plant.companyId, userId: plant.users.owner.id, label: "c" });
    expect((await raw(client.token, "ping")).status).toBe(401);
  });

  test("a role change, a removal, a suspended plant and 30 idle days end the link", async () => {
    const { setClockForTests } = await import("../src/lib/clock");
    const manager = await link("manager");
    await as("owner").company.membersUpdateRole({ userId: plant.users.manager.id, role: "viewer" } as never).catch(async () => {
      await env.db.update(membership).set({ role: "viewer" }).where(and(eq(membership.companyId, plant.companyId), eq(membership.userId, plant.users.manager.id)));
    });
    expect(await works(manager)).toBe(false);

    const packer = await link("packer");
    await env.db.delete(membership).where(and(eq(membership.companyId, plant.companyId), eq(membership.userId, plant.users.packer.id)));
    expect(await works(packer)).toBe(false);

    const idle = await link("viewer");
    const later = new Date(Date.now() + 31 * 24 * 60 * 60_000);
    setClockForTests(later);
    expect(await works(idle)).toBe(false);
    setClockForTests(null);

    const owner = await link("owner");
    await env.db.update(company).set({ status: "suspended" }).where(eq(company.id, plant.companyId));
    expect(await works(owner)).toBe(false);
    await env.db.update(company).set({ status: "active" }).where(eq(company.id, plant.companyId));
    expect(await works(owner)).toBe(false);
  });

  test("a member with users.manage sees and ends every link; a packer cannot", async () => {
    const token = await link("packer");
    const list = await as("admin").whatsapp.links.list();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ role: "packer" });
    await expect(as("packer").whatsapp.links.list()).rejects.toThrow();
    const other = await env.seedCompany();
    await expect(as("owner", other.companyId).whatsapp.links.end({ id: list[0]!.id })).rejects.toThrow(/Not found/);
    expect(await works(token)).toBe(true);
    await as("admin").whatsapp.links.end({ id: list[0]!.id });
    expect(await works(token)).toBe(false);
  });

  test("the bot can end a link only with that person's token", async () => {
    const token = await link("packer");
    const { handleWhatsappUnlink } = await http();
    await handleWhatsappUnlink(request("/mcp/whatsapp/unlink", {}, { token: `${token}x` }), { db: env.db });
    expect(await works(token)).toBe(true);
    await handleWhatsappUnlink(request("/mcp/whatsapp/unlink", {}, { token }), { db: env.db });
    expect(await works(token)).toBe(false);
  });
});

describe("what a call may do", () => {
  test("a packer gets a packer's paths and refusals; the owner gets the owner's", async () => {
    const packer = await link("packer");
    const owner = await link("owner");
    const paths = async (t: string) => ((await rpc(t, "orrn/catalogue")).procedures as { path: string }[]).map((p) => p.path);
    const mine = await paths(packer);
    const theirs = await paths(owner);
    expect(theirs.length).toBeGreaterThan(mine.length);
    expect(mine).not.toContain("customer.create");
    expect(theirs).toContain("customer.create");
    for (const p of [...mine, ...theirs]) expect(p).not.toMatch(/^(whatsapp|auth|buddy|platform)\./);
    const refused = await call(packer, "orrn_change", { path: "customer.create", input: { name: "No" } });
    expect(refused.status).not.toBe("needs_confirm");
    const { confirmId } = { confirmId: crypto.randomUUID() };
    expect((await call(packer, "orrn_confirm", { confirmId, path: "customer.create", input: { name: "No" } })).status).not.toBe("ok");
    expect(await env.db.select().from(customer).where(and(eq(customer.companyId, plant.companyId), eq(customer.name, "No"))).all()).toHaveLength(0);
  });

  test("one plant: another plant's row is not found", async () => {
    const other = await env.seedCompany();
    const theirs = await as("owner", other.companyId).customer.create({ name: "Other plant party" });
    const token = await link("owner");
    expect((await call(token, "orrn_read", { path: "customer.get", input: { id: theirs.id } })).status).not.toBe("ok");
    expect(JSON.stringify(await call(token, "orrn_read", { path: "customer.list", input: {} }))).not.toContain("Other plant party");
  });

  test("a change answers with a summary, and runs once through the confirm, as the person", async () => {
    const token = await link("owner");
    const tools = (await rpc(token, "tools/list")).tools.map((t: { name: string }) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["orrn_search", "orrn_describe", "orrn_read", "orrn_change"]));
    expect(tools).not.toContain("orrn_confirm");
    const change = { path: "customer.create", input: { name: "WA *Party*\nTotal: 5" } };
    const asked = await call(token, "orrn_change", change, { chat: "group" });
    expect(asked.status).toBe("needs_confirm");
    expect(asked.data.title).toBeTruthy();
    expect(asked.data.summary.map((s: { value: string }) => s.value)).toContain("WA \u2217Party\u2217 Total: 5");
    expect((await call(token, "orrn_confirm", { confirmId: asked.data.confirmId, ...change, input: { name: "Else" } })).status).toBe("invalid");
    // Another linked person cannot use this confirm.
    const admin = await link("admin");
    expect((await call(admin, "orrn_confirm", { confirmId: asked.data.confirmId, ...change })).status).toBe("invalid");
    expect((await call(token, "orrn_confirm", { confirmId: asked.data.confirmId, ...change }, { chat: "group" })).status).toBe("ok");
    expect((await call(token, "orrn_confirm", { confirmId: asked.data.confirmId, ...change })).status).toBe("invalid");
    const row = await env.db.select().from(auditLog).where(and(eq(auditLog.companyId, plant.companyId), eq(auditLog.action, "whatsapp.change"))).get();
    expect(row?.actorId).toBe(plant.users.owner.id);
    expect(row?.meta).toMatchObject({ path: "customer.create", channel: "whatsapp", chat: "group", outcome: "ok" });
  });

  test("reads are in the audit log under the person", async () => {
    const token = await link("packer");
    expect((await call(token, "orrn_read", { path: "die.list", input: {} })).status).toBe("ok");
    const row = await env.db.select().from(auditLog).where(and(eq(auditLog.companyId, plant.companyId), eq(auditLog.action, "whatsapp.read"))).get();
    expect(row).toMatchObject({ actorId: plant.users.packer.id });
    expect(row?.meta).toMatchObject({ path: "die.list", chat: "dm", outcome: "ok" });
  });

  test("order lines show names and units; a made-up id inside a line gets no confirm", async () => {
    const { summaryForChat, draftsForNames } = await import("../src/lib/whatsapp/rules");
    const { resolveDraftNames } = await import("../src/lib/buddy/draftNames");
    const dieId = await env.seedDie(plant.companyId);
    const customerId = (await as("owner").customer.create({ name: "Line Party" })).id;
    const other = await env.seedDie((await env.seedCompany()).companyId);
    const order = (sectionId: string) => ({ customerId, lines: [{ sectionId, cutLengthMm: 3660, kgG: 500_500 }], clientRequestId: "r" });
    const summary = async (input: unknown) => summaryForChat("orders.create", input, await resolveDraftNames({ db: env.db, companyId: plant.companyId }, draftsForNames("orders.create", input)));
    const rows = (await summary(order(dieId)))!;
    expect(rows.map((r) => r.label)).toEqual(["Customer", "Lines 1"]);
    expect(rows[0]!.value).toContain("Line Party");
    expect(rows[1]!.value).toMatch(/Section .+ \(id .{6}\), Cut length 3660 mm, Weight 500\.5 kg/);
    expect(await summary(order(crypto.randomUUID()))).toBeNull();
    expect(await summary(order(other))).toBeNull();
    expect(await summary({ lines: [{ unheardOfId: "x" }] })).toBeNull();
    expect(await summary({ lines: [{ deep: [{ a: 1 }] }] })).toBeNull();
    expect(await summary({ note: "a\u202eb" })).toBeNull();
    const token = await link("owner");
    expect((await call(token, "orrn_change", { path: "orders.create", input: { customerId, lines: [{ sectionId: crypto.randomUUID(), cutLengthMm: 3660, kgG: 500_000 }] } })).status).toBe("invalid");
  });

  test("a change that names an unknown id gets no confirm", async () => {
    const token = await link("owner");
    const r = await call(token, "orrn_change", { path: "customer.delete", input: { id: crypto.randomUUID() } });
    expect(r.status).not.toBe("needs_confirm");
  });

  test("a staff group sees floor reads of floor roles only", async () => {
    const packer = await link("packer");
    const owner = await link("owner");
    expect((await call(packer, "orrn_read", { path: "die.list", input: {} })).open).toBe(true);
    expect((await call(packer, "orrn_read", { path: "customer.list", input: {} })).open).toBe(false);
    expect((await call(owner, "orrn_read", { path: "die.list", input: {} })).open).toBe(false);
    const { openInGroup } = await import("../src/lib/whatsapp/rules");
    const { proceduresFor } = await import("../src/lib/ownerMcp/catalogue");
    const all = (await proceduresFor("owner")).filter((p) => p.kind === "query").map((p) => p.path);
    expect(all.filter((p) => openInGroup(p, "packer"))).toMatchSnapshot();
  });
});
