/**
 * The WhatsApp channel of the owner MCP (design 2026-12-17). Pins:
 * - linking: the code works once, for 10 minutes, only from the number it was made for, and only with the bot key;
 * - an admin links floor roles only, and never takes over a number that somebody proved is theirs;
 * - every call runs as the person the sender's number is linked to: their role, their plant; nothing without the bot key,
 *   and nothing for a number that is not linked or is linked to somebody else;
 * - the events that end a membership's grants end the link;
 * - a change runs only through the confirm, which the model is never offered; reads and changes are audited.
 * Synthetic data only.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { auditLog, company, customer, mcpGrant, membership, user, userPin, whatsappLinkCode } from "@orrn/db/schema";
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

type Opts = { key?: string | null; chat?: string; headers?: Record<string, string> };
/** What the bot sends for a sender: the number, and who orrn said it is. */
type Who = { phone: string; userId: string; linkId: string; account?: string };
/** The stand-in account id behind a number. */
const accountOf = (phone: string) => `7${phone}`;
function request(path: string, body: unknown, o: Opts = {}): Request {
  const headers: Record<string, string> = { "content-type": "application/json", ...(o.headers ?? {}) };
  if (o.key !== null) headers["x-orrn-bot-key"] = o.key ?? KEY;
  if (o.chat) headers["x-orrn-chat"] = o.chat;
  return new Request(`https://api.test${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}
const http = () => import("../src/lib/whatsapp/http");
type Linked = { linked: boolean; linkId?: string; me?: { userId: string; role: string; companyId: string } };

async function redeem(code: string, phone: string, o: Opts = {}): Promise<{ status: number } & Linked> {
  const res = await (await http()).handleWhatsappLink(request("/mcp/whatsapp/link", { code, phone, account: accountOf(phone) }, o), { db: env.db });
  return { status: res.status, ...((await res.json()) as Linked) };
}
async function whoIs(phone: string, o: Opts = {}, account = accountOf(phone)): Promise<{ status: number } & Linked> {
  const res = await (await http()).handleWhatsappWho(request("/mcp/whatsapp/who", { phone, account }, o), { db: env.db });
  return { status: res.status, ...((await res.json()) as Linked) };
}
async function raw(who: Partial<Who> | null, method: string, params: Record<string, unknown> = {}, o: Opts = {}): Promise<Response> {
  const headers = { ...(who?.phone ? { "x-orrn-phone": who.phone, "x-orrn-account": who.account ?? accountOf(who.phone) } : {}), ...(who?.userId ? { "x-orrn-user": who.userId } : {}), ...(who?.linkId ? { "x-orrn-link": who.linkId } : {}), ...(o.headers ?? {}) };
  return (await http()).handleWhatsappMcp(request("/mcp/whatsapp", { jsonrpc: "2.0", id: 1, method, params }, { ...o, headers }), { db: env.db });
}
async function rpc(who: Who, method: string, params: Record<string, unknown> = {}, o: Opts = {}): Promise<any> {
  const res = await raw(who, method, params, o);
  expect(res.status).toBe(200);
  return ((await res.json()) as { result?: any }).result;
}
async function call(who: Who, name: string, args: Record<string, unknown>, o: Opts = {}) {
  const r = await rpc(who, "tools/call", { name, arguments: args }, o);
  return { ...(JSON.parse(r.content[0].text) as { status: string; data?: any; message?: string }), open: r._meta?.openInGroup as boolean };
}
const works = async (who: Who) => (await raw(who, "ping")).status === 200;

const as = (role: CompanyRole, companyId = plant.companyId) => env.caller({ role, companyId });
const codeFor = async (role: CompanyRole, phone: string, companyId = plant.companyId) => (await as(role, companyId).whatsapp.code({ phone: `+${phone}` })).code;
async function link(role: CompanyRole, phone = nextPhone(), companyId = plant.companyId): Promise<Who> {
  const r = await redeem(await codeFor(role, phone, companyId), phone);
  expect(r.linked).toBe(true);
  return { phone, userId: r.me!.userId, linkId: r.linkId! };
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
    expect(r).toMatchObject({ linked: true, me: { userId: plant.users.packer.id, role: "packer", companyId: plant.companyId } });
    expect(JSON.stringify(r)).not.toContain("orrnm_");
    const who = { phone, userId: plant.users.packer.id, linkId: r.linkId! };
    expect((await as("packer").whatsapp.status()).link?.phone).toBe(phone);
    expect(await rpc(who, "orrn/me")).toMatchObject({ role: "packer" });
    await as("packer").whatsapp.unlink();
    expect((await as("packer").whatsapp.status()).link).toBeNull();
    expect((await raw(who, "ping")).status).toBe(401);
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
    expect(await redeem(code, nextPhone())).toEqual({ status: 200, linked: false });
    for (let i = 0; i < 4; i++) expect((await redeem(code, nextPhone())).linked).toBe(false);
    expect((await redeem(code, phone)).linked).toBe(false);
  });

  test("a code works once, also when two redeems arrive together", async () => {
    const phone = nextPhone();
    const code = await codeFor("owner", phone);
    const both = await Promise.all([redeem(code, phone), redeem(code, phone)]);
    expect(both.filter((r) => r.linked)).toHaveLength(1);
    expect((await redeem(code, phone)).linked).toBe(false);
    const live = await env.db.select().from(mcpGrant).where(and(eq(mcpGrant.phone, phone), isNull(mcpGrant.revokedAt))).all();
    expect(live).toHaveLength(1);
  });

  test("a code dies after 10 minutes, and when a newer one is made", async () => {
    const { setClockForTests } = await import("../src/lib/clock");
    const phone = nextPhone();
    const first = await codeFor("owner", phone);
    const second = await codeFor("owner", phone);
    expect((await redeem(first, phone)).linked).toBe(false);
    const later = new Date(Date.now() + 10 * 60_000 + 1000);
    setClockForTests(later);
    expect((await redeem(second, phone)).linked).toBe(false);
  });

  test("the role changing between the code and the link refuses the link", async () => {
    const phone = nextPhone();
    const code = await codeFor("manager", phone);
    await env.db.update(membership).set({ role: "owner" }).where(and(eq(membership.companyId, plant.companyId), eq(membership.userId, plant.users.manager.id)));
    expect((await redeem(code, phone)).linked).toBe(false);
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
    expect((await redeem(code, phone)).linked).toBe(false);
    code = await codeFor("owner", phone);
    await as("owner").whatsapp.unlink();
    expect((await redeem(code, phone)).linked).toBe(false);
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
    const { contextFromWhatsapp } = await import("../src/lib/ownerMcp/grant");
    const auth = await contextFromWhatsapp(env.db, await link("owner").then((w) => ({ phone: w.phone, account: accountOf(w.phone) })));
    if (!auth.ok) throw new Error("no context");
    const viaTool = appRouter.createCaller(auth.ctx);
    await expect(viaTool.whatsapp.code({ phone: "+919876543210" })).rejects.toThrow(/permission/);
    await expect(viaTool.whatsapp.links.list()).rejects.toThrow(/permission/);
    await env.db.update(user).set({ mustChangePassword: true }).where(eq(user.id, plant.users.owner.id));
    await expect(as("owner").whatsapp.code({ phone: "+919876543210" })).rejects.toThrow(/password/);
  });

  test("a PIN sign-in gets no code: an admin links that person", async () => {
    await env.db.update(company).set({ settings: { pinLogin: true } as never }).where(eq(company.id, plant.companyId));
    const set = { userId: plant.users.packer.id, companyId: plant.companyId, username: "wa-pin-test", pinHash: "x", setAt: new Date() };
    await env.db.insert(userPin).values(set).onConflictDoNothing();
    const pin = await env.callerForUser(plant.users.packer.id, { company: plant.companyId, signInMethod: "pin" });
    expect(await pin.whatsapp.status()).toMatchObject({ on: true, ownCode: false });
    await expect(pin.whatsapp.code({ phone: "+919876543210" })).rejects.toThrow(/Ask an admin/);
    const phone = nextPhone();
    await as("owner").whatsapp.links.add({ userId: plant.users.packer.id, phone: `+${phone}` });
    expect((await whoIs(phone)).linked).toBe(true);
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
  test("the bot key and a linked number are both needed; the number says who it is", async () => {
    const who = await link("owner");
    expect((await raw(who, "ping", {}, { key: null })).status).toBe(403);
    expect((await raw(who, "ping", {}, { key: `${KEY}x` })).status).toBe(403);
    expect((await whoIs(who.phone, { key: null })).status).toBe(403);
    expect((await redeem("ABCDEFGH", PHONE, { key: null })).status).toBe(403);
    expect((await raw(who, "ping", {}, { headers: { origin: "https://app.test" } })).status).toBe(403);
    for (const w of [null, { phone: who.phone }, { userId: who.userId }, { ...who, linkId: undefined }, { ...who, linkId: "other" }]) expect((await raw(w, "ping")).status).toBe(401);
    expect(await whoIs(who.phone)).toMatchObject({ linked: true, me: { userId: plant.users.owner.id, role: "owner" } });
    expect(await works(who)).toBe(true);
  });

  test("a number that is not linked, or linked to somebody else, gets nothing", async () => {
    const owner = await link("owner");
    const packer = await link("packer");
    const stranger = nextPhone();
    expect(await whoIs(stranger)).toEqual({ status: 200, linked: false });
    expect((await raw({ ...owner, phone: stranger }, "ping")).status).toBe(401);
    // A packer's phone with the owner's id is refused, not quietly run as either.
    expect((await raw({ ...packer, userId: owner.userId }, "ping")).status).toBe(401);
  });

  test("a link is not an MCP client grant, and a client token is no way in here", async () => {
    const { handleOwnerMcpRequest } = await import("../src/lib/ownerMcp/http");
    const { mintOwnerMcpGrant } = await import("../src/lib/ownerMcp/grant");
    const who = await link("owner");
    expect((await handleOwnerMcpRequest(request("/mcp/owner", { jsonrpc: "2.0", id: 1, method: "ping" }, { headers: { "x-orrn-phone": who.phone, "x-orrn-user": who.userId, "x-orrn-link": who.linkId, "x-orrn-account": accountOf(who.phone) } }), { db: env.db })).status).toBe(401);
    const client = await mintOwnerMcpGrant(env.db, { companyId: plant.companyId, userId: plant.users.owner.id, label: "c" });
    expect((await raw(null, "ping", {}, { headers: { authorization: `Bearer ${client.token}` } })).status).toBe(401);
  });

  test("a role change, a removal, a suspended plant and 60 idle days end the link", async () => {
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
    setClockForTests(new Date(Date.now() + 50 * 24 * 60 * 60_000));
    expect((await whoIs(idle.phone)).linked).toBe(true);
    setClockForTests(null);
    const later = new Date(Date.now() + (50 + 61) * 24 * 60 * 60_000);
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

  test("the bot ends a link only for the person it belongs to", async () => {
    const who = await link("packer");
    const { handleWhatsappUnlink } = await http();
    const end = (body: unknown) => http().then(() => handleWhatsappUnlink(request("/mcp/whatsapp/unlink", body), { db: env.db }));
    const account = accountOf(who.phone);
    await end({ ...who, account, userId: plant.users.owner.id });
    await end({ phone: who.phone, account });
    expect(await works(who)).toBe(true);
    await end({ ...who, account });
    expect(await works(who)).toBe(false);
  });
});

describe("an admin links a floor member", () => {
  const add = (role: CompanyRole, userId: string, phone: string, companyId = plant.companyId) => as(role, companyId).whatsapp.links.add({ userId, phone: `+${phone}` });

  test("the member messages the bot at once, with their own role, and the audit names the admin", async () => {
    const phone = nextPhone();
    await add("admin", plant.users.packer.id, phone);
    expect(await whoIs(phone)).toMatchObject({ linked: true, me: { userId: plant.users.packer.id, role: "packer" } });
    const row = await env.db.select().from(auditLog).where(and(eq(auditLog.companyId, plant.companyId), eq(auditLog.action, "whatsapp.link"))).get();
    expect(row?.actorId).toBe(plant.users.admin.id);
    expect(row?.meta).toMatchObject({ forUserId: plant.users.packer.id, phone });
    const people = await as("admin").whatsapp.links.people();
    expect(people.map((p: { userId: string }) => p.userId)).toContain(plant.users.packer.id);
    expect(people.map((p: { userId: string }) => p.userId)).not.toContain(plant.users.owner.id);
  });

  test("never a role that runs the plant or sees money, never by a packer, never without a fresh sign-in", async () => {
    for (const role of ["owner", "admin", "manager", "office", "accountant"] as const) await expect(add("owner", plant.users[role].id, nextPhone())).rejects.toThrow(/code/);
    await expect(add("packer", plant.users.packer.id, nextPhone())).rejects.toThrow();
    const old = env.caller({ role: "owner", companyId: plant.companyId, sessionCreatedAt: new Date(Date.now() - 11 * 60_000) });
    await expect(old.whatsapp.links.add({ userId: plant.users.packer.id, phone: `+${nextPhone()}` })).rejects.toThrow(/Sign in again/);
  });

  test("the first message ties the link to its WhatsApp account; a reused SIM ends it", async () => {
    const phone = nextPhone();
    await add("admin", plant.users.packer.id, phone);
    expect((await whoIs(phone)).linked).toBe(true);
    expect((await whoIs(phone, {}, "999")).linked).toBe(false);
    expect((await whoIs(phone)).linked).toBe(false);
    const coded = await link("operator");
    expect((await raw({ ...coded, account: "999" }, "ping")).status).toBe(401);
    expect(await works(coded)).toBe(false);
  });

  test("it ends when the admin who made it leaves or may not link any more", async () => {
    const phones = [nextPhone(), nextPhone()];
    await add("admin", plant.users.packer.id, phones[0]!);
    await add("admin", plant.users.supervisor.id, phones[1]!);
    expect((await whoIs(phones[0]!)).linked).toBe(true);
    const admin = and(eq(membership.companyId, plant.companyId), eq(membership.userId, plant.users.admin.id));
    await env.db.update(membership).set({ role: "office" }).where(admin);
    expect((await whoIs(phones[0]!)).linked).toBe(false);
    await env.db.delete(membership).where(admin);
    expect((await whoIs(phones[1]!)).linked).toBe(false);
  });

  test("the links an admin made stay ended when that admin is moved back", async () => {
    const phone = nextPhone();
    await add("admin", plant.users.packer.id, phone);
    expect((await whoIs(phone)).linked).toBe(true);
    const m = await env.db.select({ id: membership.id }).from(membership).where(and(eq(membership.companyId, plant.companyId), eq(membership.userId, plant.users.admin.id))).get();
    const owner = env.caller({ role: "owner", companyId: plant.companyId, sessionCreatedAt: new Date() });
    await owner.company.membersUpdateRole({ membershipId: m!.id, role: "office" });
    await owner.company.membersUpdateRole({ membershipId: m!.id, role: "admin" });
    expect((await whoIs(phone)).linked).toBe(false);
  });

  test("a link the member proved is not replaced; a dead one does not block", async () => {
    const { setClockForTests } = await import("../src/lib/clock");
    const mine = await link("packer");
    await expect(add("admin", plant.users.packer.id, nextPhone())).rejects.toThrow(/already linked/);
    await expect(add("admin", plant.users.supervisor.id, mine.phone)).rejects.toThrow(/already linked/);
    expect(await works(mine)).toBe(true);
    const later = Date.now() + 61 * 24 * 60 * 60_000;
    setClockForTests(new Date(later));
    const admin = env.caller({ role: "admin", companyId: plant.companyId, sessionCreatedAt: new Date(later) });
    await admin.whatsapp.links.add({ userId: plant.users.supervisor.id, phone: `+${mine.phone}` });
    expect(await whoIs(mine.phone)).toMatchObject({ linked: true, me: { userId: plant.users.supervisor.id } });
  });

  test("a plant that asks for a secure sign-in does not take an admin's word for it", async () => {
    const phone = nextPhone();
    await env.db.update(company).set({ settings: { requireStrongSignIn: true } as never }).where(eq(company.id, plant.companyId));
    const strong = env.caller({ role: "admin", companyId: plant.companyId, signInMethod: "passkey" } as never);
    await expect(strong.whatsapp.links.add({ userId: plant.users.packer.id, phone: `+${phone}` })).rejects.toThrow(/secure sign-in/);
    expect((await whoIs(phone)).linked).toBe(false);
  });

  test("not somebody of another plant, and not a number an office role or another plant holds", async () => {
    const other = await env.seedCompany();
    await turnOn(plant.companyId, other.companyId);
    await expect(add("owner", other.users.packer.id, nextPhone())).rejects.toThrow(/Not found/);
    const manager = await link("manager");
    await expect(add("owner", plant.users.packer.id, manager.phone)).rejects.toThrow(/code/);
    const theirs = await link("packer", nextPhone(), other.companyId);
    await expect(add("owner", plant.users.packer.id, theirs.phone)).rejects.toThrow(/code/);
    expect(await works(manager)).toBe(true);
    expect(await works(theirs)).toBe(true);
  });
});

describe("what a call may do", () => {
  test("a packer gets a packer's paths and refusals; the owner gets the owner's", async () => {
    const packer = await link("packer");
    const owner = await link("owner");
    const paths = async (t: Who) => ((await rpc(t, "orrn/catalogue")).procedures as { path: string }[]).map((p) => p.path);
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
    expect((await summary({ lines: [{ sectionId: dieId, note: null }] }))![0]!.value).toContain("(empty)");
    expect(await summary({ lines: [{ unheardOfId: "x" }] })).toBeNull();
    expect(await summary({ lines: [{ deep: [{ a: 1 }] }] })).toBeNull();
    expect(await summary({ note: "a\u202eb" })).toBeNull();
    const token = await link("owner");
    expect((await call(token, "orrn_change", { path: "orders.create", input: { customerId, lines: [{ sectionId: crypto.randomUUID(), cutLengthMm: 3660, kgG: 500_000 }] } })).status).toBe("invalid");
  });

  test("units read as people say them, and Hindi joiners stay", async () => {
    const { summaryForChat } = await import("../src/lib/whatsapp/rules");
    const one = (key: string, v: unknown) => summaryForChat("die.update", { [key]: v }, new Map())![0]!.value;
    expect(one("wallTenthMm", 15)).toBe("1.5 mm");
    expect(one("wallHundredthMm", 65)).toBe("0.65 mm");
    expect(one("legMm", 25)).toBe("25 mm");
    expect(one("kgPer12ftMilli", 2345)).toBe("2.345");
    expect(one("ratePaisePerKg", 25050)).toBe("\u20b9250.50 per kg");
    expect(one("gstBp", 1800)).toBe("18%");
    expect(one("weightMinG", 2500)).toBe("2.5 kg");
    expect(one("name", "\u0915\u094d\u200d\u0937")).toBe("\u0915\u094d\u200d\u0937");
  });

  test("the packing list parts say in words what an empty list and no choice do", async () => {
    const { summaryForChat } = await import("../src/lib/whatsapp/rules");
    const hide = (path: string, ref: Record<string, string>, v: unknown) =>
      summaryForChat(path, { ...ref, hide: v }, new Map([["dispatch:d1", "Dispatch 7"], ["packingList:l1", "PL/2026-27/5"], ["customer:c1", "Line Party"]]))!.find((r) => r.label === "Leave off")!.value;
    expect(hide("packingList.setPrintParts", { dispatchId: "d1" }, ["companyDetails", "poNumbers"])).toBe("Our company details (the transit insurance policy goes with it), PO numbers");
    expect(hide("packingList.setPrintParts", { dispatchId: "d1" }, ["companyDetails", "insurance"])).toBe("Our company details, Transit insurance policy");
    expect(hide("packingList.setPrintParts", { dispatchId: "d1" }, [])).toBe("Nothing: print every part");
    expect(hide("packingList.setPrintParts", { dispatchId: "d1" }, null)).toBe("The client's default");
    expect(hide("packingList.setPrintParts", { listId: "l1" }, null)).toBe("The client's default");
    expect(hide("customer.setPackingListParts", { id: "c1" }, [])).toBe("Nothing: print every part");
    expect(hide("customer.setPackingListParts", { id: "c1" }, null)).toBe("No default: print every part");
  });

  test("a print choice naming a dispatch and another dispatch's list is refused at YES, and neither changes", async () => {
    const owner = await link("owner");
    const customerId = (await as("owner").customer.create({ name: "Two Names" })).id;
    const dispatchId = (await as("owner").dispatch.create({ customerId })).id;
    // Another dispatch's list (its row is enough here: the parts read only the row and its dispatch).
    const otherDispatch = (await as("owner").dispatch.create({ customerId })).id;
    const { packingList } = await import("@orrn/db/schema");
    const listId = crypto.randomUUID();
    await env.db.insert(packingList).values({ id: listId, companyId: plant.companyId, dispatchId: otherDispatch, code: "PL/2026-27/91", snapshot: {}, plHide: [] });
    const input = { dispatchId, listId, hide: ["notes"] };
    const asked = await call(owner, "orrn_change", { path: "packingList.setPrintParts", input });
    const done = asked.status === "needs_confirm" ? await call(owner, "orrn_confirm", { confirmId: asked.data.confirmId, path: "packingList.setPrintParts", input }) : asked;
    expect(done.status).not.toBe("ok");
    expect(JSON.stringify(done)).toContain("not both");
    expect((await as("owner").packingList.printParts({ dispatchId })).own).toBeNull();
    expect((await as("owner").packingList.printParts({ listId })).own).toEqual([]);
  });

  test("a dispatch's print choice set over WhatsApp is saved like the screen's, and so is a client's default", async () => {
    const owner = await link("owner");
    const customerId = (await as("owner").customer.create({ name: "Print Party" })).id;
    const dispatchId = (await as("owner").dispatch.create({ customerId })).id;
    const change = async (path: string, input: unknown) => {
      const asked = await call(owner, "orrn_change", { path, input });
      expect(asked).toMatchObject({ status: "needs_confirm" });
      return call(owner, "orrn_confirm", { confirmId: asked.data.confirmId, path, input });
    };
    expect((await change("customer.setPackingListParts", { id: customerId, hide: ["notes"] })).status).toBe("ok");
    expect((await as("owner").packingList.printParts({ dispatchId })).hide).toEqual(["notes"]);
    expect((await change("packingList.setPrintParts", { dispatchId, hide: [] })).status).toBe("ok");
    expect((await as("owner").packingList.printParts({ dispatchId })).hide).toEqual([]);
    expect((await change("packingList.setPrintParts", { dispatchId, hide: null })).status).toBe("ok");
    expect((await as("owner").packingList.printParts({ dispatchId })).hide).toEqual(["notes"]);
  });

  test("an unknown key inside a line is refused; a list that replaces the saved one is made on its screen", async () => {
    const owner = await link("owner");
    const customerId = (await as("owner").customer.create({ name: "Nested Party" })).id;
    const line = { sectionId: await env.seedDie(plant.companyId), cutLengthMm: 3660, kgG: 500_000 };
    const odd = await call(owner, "orrn_change", { path: "orders.create", input: { customerId, lines: [{ ...line, rate: 250 }] } });
    expect(odd).toMatchObject({ status: "invalid", message: expect.stringContaining("lines.rate") });
    expect((await call(owner, "orrn_change", { path: "orders.create", input: { customerId, lines: [line] } })).status).toBe("needs_confirm");
    const { canConfirmInChat, summaryForChat } = await import("../src/lib/whatsapp/rules");
    expect(summaryForChat("orders.update", { lines: [{ cutLengthMm: 3660 }] }, new Map())).toBeNull();
    const { ownerCatalogue } = await import("../src/lib/ownerMcp/catalogue");
    const cat = await ownerCatalogue();
    for (const p of ["store.indents.approve", "billing.payments.void", "store.po.create", "maint.workOrders.move"]) expect(canConfirmInChat(cat.get(p)!)).toBe(false);
    for (const p of ["orders.create", "orders.update", "customer.create", "bundle.createReceipt"]) expect(canConfirmInChat(cat.get(p)!)).toBe(true);
    const offered = ((await rpc(owner, "orrn/catalogue")).procedures as { path: string }[]).map((p) => p.path);
    expect(offered).not.toContain("store.indents.approve");
    expect(cat.has("masters.bank.setActive")).toBe(false);
  });

  test("an edit that clears what is not sent must send every field", async () => {
    const owner = await link("owner");
    const id = (await as("owner").customer.create({ name: "Keep Mail", email: "keep@example.com" })).id;
    const part = await call(owner, "orrn_change", { path: "customer.update", input: { id, name: "Keep Mail 2" } });
    expect(part).toMatchObject({ status: "invalid", message: expect.stringMatching(/clears what is not sent.*email/) });
    const { ownerCatalogue } = await import("../src/lib/ownerMcp/catalogue");
    const { canConfirmInChat, notSent } = await import("../src/lib/whatsapp/rules");
    const cat = await ownerCatalogue();
    expect(canConfirmInChat(cat.get("die.update")!)).toBe(false);
    expect(notSent(cat.get("vendor.update")!, { id: "x" })).toEqual([]);
    expect(notSent(cat.get("ageing.ovens.save")!, { code: "O1" })).toEqual([]);
    expect(notSent(cat.get("ageing.ovens.save")!, { id: "x", code: "O1" })).toContain("note");
    const hidden = await call(owner, "orrn_change", { path: "masters.insurance.set", input: null });
    expect(hidden).toMatchObject({ status: "invalid", message: expect.stringContaining("own screen") });
  });

  test("a request key of the model is not used: the same one twice makes two changes", async () => {
    const owner = await link("owner");
    const customerId = (await as("owner").customer.create({ name: "Twice" })).id;
    const input = { customerId, lines: [{ sectionId: await env.seedDie(plant.companyId), cutLengthMm: 3660, kgG: 500_000 }], clientRequestId: "same" };
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const asked = await call(owner, "orrn_change", { path: "orders.create", input });
      const done = await call(owner, "orrn_confirm", { confirmId: asked.data.confirmId, path: "orders.create", input });
      expect(done.status).toBe("ok");
      ids.push(done.data.id);
    }
    expect(new Set(ids).size).toBe(2);
  });

  test("times read as India time, what orrn fills in is shown, and a bare id anywhere gets no confirm", async () => {
    const { summaryForChat, defaultRows } = await import("../src/lib/whatsapp/rules");
    expect(summaryForChat("dispatch.create", { shipDate: Date.UTC(2026, 11, 17, 6, 30) }, new Map())![0]!.value).toMatch(/17 Dec 2026.*12:00/);
    const { createId } = await import("../src/lib/id");
    expect(summaryForChat("packingList.combine", { ids: [createId()] }, new Map())).toBeNull();
    expect(summaryForChat("dispatch.create", { truckOf: crypto.randomUUID() }, new Map())).toBeNull();
    const { ownerCatalogue } = await import("../src/lib/ownerMcp/catalogue");
    expect(defaultRows((await ownerCatalogue()).get("die.create")!, {})).toContainEqual({ label: "Status", value: "active" });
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
