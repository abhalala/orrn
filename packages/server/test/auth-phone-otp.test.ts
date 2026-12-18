/**
 * Sign-in with a WhatsApp code (docs/WHATSAPP_OTP.md): off by default, per plant, existing accounts only, codes
 * short-lived, single-use, limited, locked after wrong tries, stored keyed and never logged.
 * The Cloud API is a fake `fetch`; every number here is made up.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { account, authThrottle, auditLog, company, membership, passkey, phoneOtp, platformAdmin, session, user, userPhone } from "@orrn/db/schema";
import { and, eq } from "drizzle-orm";

import { workersEnv } from "./env-mock";
import { createTestEnv, type TestEnv } from "./harness";

const SENDER = {
  WHATSAPP_OTP_PROVIDER: "cloud",
  WHATSAPP_CLOUD_TOKEN: "fake-cloud-token",
  WHATSAPP_CLOUD_PHONE_NUMBER_ID: "100000000000001",
  WHATSAPP_OTP_TEMPLATE: "login_code",
};
const ON = { settings: { whatsappOtpLogin: true } };

let env: TestEnv;
let sent: { url: string; token: string | null; body: any }[] = [];
let reply: () => Response;
const realFetch = globalThis.fetch;
const logs: string[] = [];

beforeAll(async () => {
  workersEnv.BETTER_AUTH_SECRET = "test-only-secret-for-phone-codes-0001";
  env = await createTestEnv();
  (await import("@orrn/auth")).resetAuthForTests();
  for (const level of ["log", "warn", "error", "info"] as const) {
    spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
  }
}, 60_000);

beforeEach(async () => {
  Object.assign(workersEnv, SENDER);
  (await import("@orrn/auth")).resetAuthForTests();
  sent = [];
  reply = () => Response.json({ messages: [{ id: "wamid.test" }] });
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (!url.startsWith("https://graph.facebook.com/")) return realFetch(input, init);
    sent.push({ url, token: new Headers(init.headers).get("authorization"), body: JSON.parse(init.body) });
    return reply();
  }) as typeof fetch;
  await env.db.delete(authThrottle);
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

afterAll(async () => {
  for (const key of [...Object.keys(SENDER), "BETTER_AUTH_SECRET"]) delete workersEnv[key];
  (await import("@orrn/auth")).resetAuthForTests();
  await env.dispose();
});

let n = 0;
const newPhone = () => `+9198000${String(10_000 + ++n)}`;
const codeOf = (i = -1): string => sent.at(i)!.body.template.components[0].parameters[0].text;
const wrong = (code: string) => (code === "000000" ? "111111" : "000000");

/** A packer of a plant that takes codes, with a verified number. */
async function person(opts: { settings?: Record<string, unknown>; phone?: string } = ON) {
  const { companyId, users } = await env.seedCompany({ settings: opts.settings });
  const phone = opts.phone ?? newPhone();
  await env.db.insert(userPhone).values({ userId: users.packer.id, phone, verifiedAt: new Date() });
  return { companyId, users, userId: users.packer.id, phone };
}

const ask = (phone: string) => env.caller(null).auth.phone.requestCode({ phone });
/** Moves the number's codes back in time, so the next one is past the resend gap. */
async function age(phone: string, ms: number) {
  for (const row of await env.db.select().from(phoneOtp).where(eq(phoneOtp.phone, phone))) {
    await env.db
      .update(phoneOtp)
      .set({ createdAt: new Date(row.createdAt.getTime() - ms), expiresAt: new Date(row.expiresAt.getTime() - ms) })
      .where(eq(phoneOtp.id, row.id));
  }
}

async function signIn(phoneNumber: string, code: string, headers: Record<string, string> = { "content-type": "application/json" }) {
  const auth = (await import("@orrn/auth")).createAuth();
  return auth.handler(
    new Request("https://api.test/api/auth/sign-in/phone-number", {
      method: "POST",
      headers: { origin: "https://app.test", ...headers },
      body: JSON.stringify({ phoneNumber, code }),
    }),
  );
}
const sessionsOf = (userId: string) => env.db.select().from(session).where(eq(session.userId, userId));
const refusal = async (p: Promise<unknown>) => p.then(() => null, (e) => e as { code: string; meta?: { reason?: string } });

describe("the happy path", () => {
  test("a code goes by authentication template and signs in the existing account, once", async () => {
    const p = await person();
    const before = (await env.db.select().from(user)).length;
    expect(await ask("0" + p.phone.slice(3))).toEqual({ ok: true });

    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://graph.facebook.com/v27.0/100000000000001/messages");
    expect(sent[0]!.token).toBe("Bearer fake-cloud-token");
    const code = codeOf();
    expect(code).toMatch(/^\d{6}$/);
    const parameters = [{ type: "text", text: code }];
    expect(sent[0]!.body).toMatchObject({
      to: p.phone.slice(1),
      type: "template",
      template: {
        name: "login_code",
        language: { code: "en" },
        components: [
          { type: "body", parameters },
          { type: "button", sub_type: "url", index: "0", parameters },
        ],
      },
    });

    const res = await signIn(p.phone, code);
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toContain("session_token");
    expect((await sessionsOf(p.userId)).map((s) => s.signInMethod)).toEqual(["whatsapp"]);
    expect((await env.db.select().from(user)).length).toBe(before);

    expect((await signIn(p.phone, code)).status).toBe(401);
    expect(await sessionsOf(p.userId)).toHaveLength(1);
  });

  test("the code is stored as a keyed hash and never logged", async () => {
    const p = await person();
    await ask(p.phone);
    const code = codeOf();
    const [row] = await env.db.select().from(phoneOtp).where(eq(phoneOtp.phone, p.phone));
    const plain = new Bun.CryptoHasher("sha256").update(code).digest("hex");
    expect(row!.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.codeHash).not.toBe(plain);
    expect(JSON.stringify(row)).not.toContain(`"${code}"`);

    await age(p.phone, 61_000);
    reply = () => Response.json({ error: { code: 131026, message: `to ${p.phone}` } }, { status: 400 });
    expect(await ask(p.phone)).toEqual({ ok: true });
    const failed = codeOf();
    expect((await signIn(p.phone, failed)).status).toBe(401);
    expect(logs.join("\n")).toContain("131026");
    for (const secret of [code, failed, p.phone, p.phone.slice(1), "fake-cloud-token"]) expect(logs.join("\n")).not.toContain(secret);
  });

  test("two sign-ins with the same code at once make one session", async () => {
    const p = await person();
    await ask(p.phone);
    const code = codeOf();
    const statuses = (await Promise.all([signIn(p.phone, code), signIn(p.phone, code)])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 401]);
    expect(await sessionsOf(p.userId)).toHaveLength(1);
  });
});

describe("off by default", () => {
  test("a plant without the flag: nothing is sent, and the answer is the same", async () => {
    const p = await person({ settings: {} });
    expect(await ask(p.phone)).toEqual({ ok: true });
    expect(sent).toHaveLength(0);
  });

  test("a stage without a sender: no button, nothing sent, no sign-in, and staff cannot switch a plant on", async () => {
    const p = await person();
    expect((await env.caller(null).auth.methods()).whatsapp).toBe(true);
    for (const missing of Object.keys(SENDER)) {
      Object.assign(workersEnv, SENDER);
      delete workersEnv[missing];
      expect((await env.caller(null).auth.methods()).whatsapp).toBe(false);
      await ask(p.phone);
    }
    expect(sent).toHaveLength(0);
    expect(await refusal(env.caller({ platformRole: "super_admin" }).platform.companiesSetWhatsappLogin({ companyId: p.companyId, on: true }))).toMatchObject({
      code: "PRECONDITION_FAILED",
    });
  });

  test("only Godseye switches it, it is audited, and other settings stay", async () => {
    const { companyId } = await env.seedCompany({ settings: { timezone: "Asia/Kolkata" } });
    const staff = env.caller({ platformRole: "super_admin" });
    expect((await staff.platform.companiesGet({ id: companyId })).company.whatsappLogin).toEqual({ on: false, ready: true });
    expect(await refusal(env.caller({ role: "owner", companyId }).platform.companiesSetWhatsappLogin({ companyId, on: true }))).not.toBeNull();
    await staff.platform.companiesSetWhatsappLogin({ companyId, on: true });
    const row = await env.db.select().from(company).where(eq(company.id, companyId)).get();
    expect(row!.settings).toEqual({ timezone: "Asia/Kolkata", whatsappOtpLogin: true });
    expect(await env.db.select().from(auditLog).where(and(eq(auditLog.companyId, companyId), eq(auditLog.action, "platform.company.whatsapp_login")))).toHaveLength(1);
  });

  test("an owner cannot switch it on through the plant's own settings", async () => {
    const { companyId } = await env.seedCompany();
    await env.caller({ role: "owner", companyId }).company.updateSettings({ whatsappOtpLogin: true } as never).catch(() => {});
    const row = await env.db.select().from(company).where(eq(company.id, companyId)).get();
    expect(row!.settings?.whatsappOtpLogin).toBeUndefined();
  });

  test("a code session opens only plants that take codes; switching the flag off ends its access", async () => {
    const p = await person();
    const other = await env.seedCompany();
    await env.addMembership(p.userId, other.companyId, "packer");
    const call = (companyId: string, signInMethod: string) => env.callerForUser(p.userId, { company: companyId, signInMethod }).company.membersList();
    expect(await refusal(call(p.companyId, "whatsapp"))).toBeNull();
    expect(await refusal(call(other.companyId, "whatsapp"))).toMatchObject({ code: "FORBIDDEN", meta: { reason: "PHONE_SIGN_IN_OFF" } });
    expect(await refusal(call(other.companyId, "google"))).toBeNull();
    await env.caller({ platformRole: "super_admin" }).platform.companiesSetWhatsappLogin({ companyId: p.companyId, on: false });
    expect(await refusal(call(p.companyId, "whatsapp"))).toMatchObject({ meta: { reason: "PHONE_SIGN_IN_OFF" } });
  });
});

describe("who may use it", () => {
  test("an unknown number, and one only typed by an admin: same answer, nothing sent, no account made", async () => {
    const p = await person();
    const typed = newPhone();
    const m = await env.db.select().from(membership).where(eq(membership.userId, p.users.press.id)).get();
    await env.caller({ role: "admin", companyId: p.companyId }).company.membersSetPhone({ membershipId: m!.id, phone: typed });
    const before = (await env.db.select().from(user)).length;
    for (const phone of [newPhone(), typed]) {
      expect(await ask(phone)).toEqual({ ok: true });
      expect((await signIn(phone, "123456")).status).toBe(401);
    }
    expect(sent).toHaveLength(0);
    expect((await env.db.select().from(user)).length).toBe(before);
  });

  test("not with an authenticator app, a password change owed, staff rights, a strict or suspended plant, or a number unused for 60 days", async () => {
    const blocks: ((p: Awaited<ReturnType<typeof person>>) => Promise<unknown>)[] = [
      (p) => env.db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, p.userId)),
      (p) => env.db.update(user).set({ mustChangePassword: true }).where(eq(user.id, p.userId)),
      (p) => env.db.insert(platformAdmin).values({ userId: p.userId, role: "support" }),
      (p) => env.db.update(company).set({ settings: { whatsappOtpLogin: true, requireStrongSignIn: true } }).where(eq(company.id, p.companyId)),
      (p) => env.db.update(company).set({ status: "suspended" }).where(eq(company.id, p.companyId)),
      (p) => env.db.delete(membership).where(eq(membership.userId, p.userId)),
      (p) => env.db.update(userPhone).set({ verifiedAt: new Date(Date.now() - 61 * 86_400_000) }).where(eq(userPhone.userId, p.userId)),
      (p) =>
        env.db
          .update(userPhone)
          .set({ verifiedAt: new Date(Date.now() - 200 * 86_400_000), lastUsedAt: new Date(Date.now() - 61 * 86_400_000) })
          .where(eq(userPhone.userId, p.userId)),
    ];
    for (const block of blocks) {
      const p = await person();
      await ask(p.phone);
      expect(sent).toHaveLength(1);
      const code = codeOf();
      await block(p);
      // Judged again when the code is typed, not only when it was sent.
      expect((await signIn(p.phone, code)).status).toBe(401);
      await age(p.phone, 61_000);
      await ask(p.phone);
      expect(sent).toHaveLength(1);
      expect(await sessionsOf(p.userId)).toHaveLength(0);
      sent = [];
    }
  });
});

describe("limits", () => {
  test("a code dies after five minutes", async () => {
    const p = await person();
    await ask(p.phone);
    await age(p.phone, 5 * 60_000 + 1000);
    expect((await signIn(p.phone, codeOf())).status).toBe(401);
  });

  test("a newer code ends the older one", async () => {
    const p = await person();
    await ask(p.phone);
    const first = codeOf();
    await age(p.phone, 61_000);
    await ask(p.phone);
    if (codeOf() !== first) expect((await signIn(p.phone, first)).status).toBe(401);
    expect((await signIn(p.phone, codeOf())).status).toBe(200);
  });

  test("one code a minute, five an hour, ten a day, also when asked at once", async () => {
    const p = await person();
    await Promise.all([ask(p.phone), ask(p.phone), ask(p.phone)]);
    expect(sent).toHaveLength(1);
    for (let i = 0; i < 6; i++) {
      await age(p.phone, 61_000);
      await ask(p.phone);
    }
    expect(sent).toHaveLength(5);
    for (let i = 0; i < 8; i++) {
      await age(p.phone, 61 * 60_000);
      await ask(p.phone);
    }
    expect(sent).toHaveLength(10);
  });

  test("five wrong tries end a code, also when sent at once; the right code no longer works", async () => {
    const p = await person();
    await ask(p.phone);
    const code = codeOf();
    const tries = await Promise.all(Array.from({ length: 8 }, () => signIn(p.phone, wrong(code))));
    expect(new Set(tries.map((r) => r.status))).toEqual(new Set([401]));
    const [row] = await env.db.select().from(phoneOtp).where(eq(phoneOtp.phone, p.phone));
    expect(row!.failures).toBe(5);
    expect((await signIn(p.phone, code)).status).toBe(401);
  });

  test("ten wrong tries in a day lock the number: no code is sent or taken until a day has passed", async () => {
    const p = await person();
    for (let round = 0; round < 2; round++) {
      await ask(p.phone);
      for (let i = 0; i < 5; i++) await signIn(p.phone, wrong(codeOf()));
      await age(p.phone, 61_000);
    }
    expect(sent).toHaveLength(2);
    await ask(p.phone);
    expect(sent).toHaveLength(2);
    await age(p.phone, 24 * 60 * 60_000);
    await ask(p.phone);
    expect(sent).toHaveLength(3);
    expect((await signIn(p.phone, codeOf())).status).toBe(200);
  });

  test("each client address is limited on both public calls", async () => {
    const ip = { "cf-connecting-ip": "203.0.113.7", "content-type": "application/json" };
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await signIn(newPhone(), "123456", ip)).status);
    expect(statuses.slice(0, 30).every((s) => s === 401)).toBe(true);
    expect(statuses[30]).toBe(429);
    const { phoneCallAllowed } = await import("@orrn/auth/phone-sign-in");
    const from = (address: string) => phoneCallAllowed(env.db as never, "send", new Headers({ "cf-connecting-ip": address }), Date.now());
    const sends: boolean[] = [];
    // One IPv6 /64, a new address each time: still one caller.
    for (let i = 0; i < 31; i++) sends.push(await from(`2001:db8:1:2::${i.toString(16)}`));
    expect(sends).toEqual([...Array(30).fill(true), false]);
    expect(await from("2001:db8:1:3::1")).toBe(true);
  });

  test("a sign-in that is not JSON (what a cross-site form can send) is refused", async () => {
    const p = await person();
    await ask(p.phone);
    expect((await signIn(p.phone, codeOf(), { "content-type": "text/plain" })).status).toBeGreaterThanOrEqual(400);
    expect(await sessionsOf(p.userId)).toHaveLength(0);
  });
});

describe("proving a number in Settings", () => {
  const fresh = async (role: "packer" | "press" = "packer", settings: Record<string, unknown> = ON.settings) => {
    const { companyId, users } = await env.seedCompany({ settings });
    return { companyId, userId: users[role].id, caller: env.caller({ role, companyId, signInMethod: "google" }).auth.phone };
  };

  test("the code proves it, it is audited without the number, and it then signs in", async () => {
    const p = await fresh();
    const phone = newPhone();
    expect(await p.caller.mine()).toEqual({ phone: null, suggested: null, available: true });
    await p.caller.startVerify({ phone });
    expect(await refusal(p.caller.confirmVerify({ phone, code: wrong(codeOf()) }))).toMatchObject({ code: "BAD_REQUEST" });
    // A code sent to prove a number never signs in.
    expect((await signIn(phone, codeOf())).status).toBe(401);
    await p.caller.confirmVerify({ phone, code: codeOf() });
    expect((await p.caller.mine()).phone).toBe(phone);
    const audit = await env.db.select().from(auditLog).where(and(eq(auditLog.actorId, p.userId), eq(auditLog.action, "auth.phone.add")));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.companyId).toBeNull();
    expect(JSON.stringify(audit)).not.toContain(phone.slice(3));
    await ask(phone);
    expect((await signIn(phone, codeOf())).status).toBe(200);
  });

  test("a code for one number or person proves no other", async () => {
    const [a, b] = [await fresh(), await fresh()];
    const phone = newPhone();
    await a.caller.startVerify({ phone });
    expect(await refusal(a.caller.confirmVerify({ phone: newPhone(), code: codeOf() }))).toMatchObject({ code: "BAD_REQUEST" });
    expect(await refusal(b.caller.confirmVerify({ phone, code: codeOf() }))).toMatchObject({ code: "BAD_REQUEST" });
  });

  test("a number proved by a second person leaves the first (reissued numbers)", async () => {
    const first = await person();
    const second = await fresh();
    await ask(first.phone);
    const oldCode = codeOf();
    await second.caller.startVerify({ phone: first.phone });
    await second.caller.confirmVerify({ phone: first.phone, code: codeOf() });
    expect(await env.db.select().from(userPhone).where(eq(userPhone.userId, first.userId))).toHaveLength(0);
    expect((await signIn(first.phone, oldCode)).status).toBe(401);
  });

  test("refused from an old session, a code session, and a plant without the flag", async () => {
    const p = await fresh();
    const phone = newPhone();
    const old = env.caller({ role: "packer", companyId: p.companyId, signInMethod: "google", sessionCreatedAt: new Date(Date.now() - 11 * 60_000) });
    const byCode = env.caller({ role: "packer", companyId: p.companyId, signInMethod: "whatsapp" });
    for (const c of [old, byCode]) {
      expect(await refusal(c.auth.phone.startVerify({ phone }))).toMatchObject({ code: "FORBIDDEN", meta: { reason: "FRESH_SIGN_IN_NEEDED" } });
    }
    const off = await fresh("packer", {});
    expect(await refusal(off.caller.startVerify({ phone }))).toMatchObject({ code: "FORBIDDEN" });
    expect(sent).toHaveLength(0);
  });

  test("a session made with a PIN reads, proves and removes no number", async () => {
    const p = await person();
    const asPin = env.callerForUser(p.userId, { signInMethod: "pin" }).auth.phone;
    const phone = newPhone();
    for (const call of [() => asPin.mine(), () => asPin.startVerify({ phone }), () => asPin.confirmVerify({ phone, code: "123456" }), () => asPin.remove()]) {
      expect(await refusal(call())).toMatchObject({ code: "FORBIDDEN", meta: { reason: "PIN_SESSION_LIMITED" } });
    }
    expect(sent).toHaveLength(0);
    expect(await env.db.select().from(userPhone).where(eq(userPhone.userId, p.userId))).toHaveLength(1);
  });

  test("one person cannot text many numbers", async () => {
    const p = await fresh();
    await p.caller.startVerify({ phone: newPhone() });
    expect(await refusal(p.caller.startVerify({ phone: newPhone() }))).toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(sent).toHaveLength(1);
  });

  test("removing it ends phone sign-in and the sessions codes made, and no others", async () => {
    const p = await person();
    await ask(p.phone);
    await signIn(p.phone, codeOf());
    const row = (id: string, signInMethod: string) => ({ id, token: id, userId: p.userId, signInMethod, expiresAt: new Date(Date.now() + 60_000), updatedAt: new Date() });
    await env.db.insert(session).values(row(crypto.randomUUID(), "google"));
    await env.callerForUser(p.userId, { signInMethod: "google" }).auth.phone.remove();
    expect((await sessionsOf(p.userId)).map((s) => s.signInMethod)).toEqual(["google"]);
    sent = [];
    await age(p.phone, 61_000);
    await ask(p.phone);
    expect(sent).toHaveLength(0);
  });
});

describe("the number on a member (company.membersSetPhone)", () => {
  const memberOf = async (userId: string, companyId: string) =>
    (await env.db.select().from(membership).where(and(eq(membership.userId, userId), eq(membership.companyId, companyId))).get())!;

  test("owner and admin set it in E.164; others cannot, nor see it; it suggests itself in Settings", async () => {
    const { companyId, users } = await env.seedCompany(ON);
    const m = await memberOf(users.supervisor.id, companyId);
    const set = (role: "owner" | "admin" | "manager" | "packer", phone: string | null) =>
      env.caller({ role, companyId }).company.membersSetPhone({ membershipId: m.id, phone });
    for (const role of ["manager", "packer"] as const) expect(await refusal(set(role, "9800000001"))).toMatchObject({ code: "FORBIDDEN" });
    expect(await set("admin", "98000 00001")).toEqual({ phone: "+919800000001" });
    expect(await refusal(set("admin", "12"))).toMatchObject({ code: "BAD_REQUEST" });

    const seen = async (role: "admin" | "packer" | "supervisor") =>
      (await env.caller({ role, companyId }).company.membersList()).find((r) => r.id === m.id)!.phone;
    expect([await seen("admin"), await seen("packer"), await seen("supervisor")]).toEqual(["+919800000001", null, "+919800000001"]);
    expect(await env.caller({ role: "supervisor", companyId }).auth.phone.mine()).toMatchObject({ phone: null, suggested: "+919800000001" });

    const audit = await env.db.select().from(auditLog).where(and(eq(auditLog.companyId, companyId), eq(auditLog.action, "member.phone")));
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain("9800000001");
    expect(await set("owner", null)).toEqual({ phone: null });
  });

  test("one member per number in a plant; another plant is neither blocked nor told; an owner's is the owner's to change", async () => {
    const [a, b] = [await env.seedCompany(), await env.seedCompany()];
    const phone = newPhone();
    const admin = (companyId: string) => env.caller({ role: "admin", companyId }).company;
    const id = async (c: typeof a, role: "packer" | "press" | "owner") => (await memberOf(c.users[role].id, c.companyId)).id;
    await admin(a.companyId).membersSetPhone({ membershipId: await id(a, "packer"), phone });
    expect(await refusal(admin(a.companyId).membersSetPhone({ membershipId: await id(a, "press"), phone }))).toMatchObject({ code: "CONFLICT" });
    expect(await admin(b.companyId).membersSetPhone({ membershipId: await id(b, "packer"), phone })).toEqual({ phone });
    expect(await refusal(admin(a.companyId).membersSetPhone({ membershipId: await id(a, "owner"), phone: newPhone() }))).toMatchObject({ code: "FORBIDDEN" });
    expect(await refusal(admin(a.companyId).membersSetPhone({ membershipId: await id(b, "packer"), phone: null }))).toMatchObject({ code: "NOT_FOUND" });
  });
});

test("phone numbers are read the way people type them", async () => {
  const { toE164 } = await import("@orrn/auth/phone-number");
  for (const raw of ["9800000001", "09800000001", "+91 98000 00001", "0091-98000-00001", "919800000001"]) expect(toE164(raw)).toBe("+919800000001");
  for (const raw of ["", "12345", "abc9800000001", "+0800000001", "98000000019800000001"]) expect(toE164(raw)).toBeNull();
});

describe("what a session made with a code can never do", () => {
  const codeSession = async (settings: Record<string, unknown> = ON.settings) => {
    const p = await person({ settings });
    await ask(p.phone);
    const res = await signIn(p.phone, codeOf());
    expect(res.status).toBe(200);
    const cookie = (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie().map((c) => c.slice(0, c.indexOf(";"))).join("; ");
    return { ...p, cookie };
  };
  const auth = async (path: string, cookie: string, body?: unknown) =>
    (await import("@orrn/auth")).createAuth().handler(
      new Request(`https://api.test/api/auth/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { origin: "https://app.test", cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const key = (userId: string) => ({ id: crypto.randomUUID(), name: "Own phone", publicKey: "pk", userId, credentialID: crypto.randomUUID(), counter: 0, deviceType: "singleDevice", backedUp: false, transports: "internal" });

  test("add, link or remove another way to sign in", async () => {
    const p = await codeSession();
    await env.db.insert(passkey).values(key(p.userId) as never);
    await env.db.insert(account).values({ id: crypto.randomUUID(), accountId: p.userId, providerId: "credential", userId: p.userId, password: "x" } as never);
    const [own] = await env.db.select().from(passkey).where(eq(passkey.userId, p.userId));
    const tries: [string, unknown?][] = [
      ["passkey/generate-register-options"],
      ["passkey/verify-registration", { response: {} }],
      ["link-social", { provider: "google", idToken: { token: "x" } }],
      ["two-factor/enable", { password: "x" }],
      ["passkey/delete-passkey", { id: own!.id }],
      ["unlink-account", { providerId: "credential" }],
    ];
    for (const [path, body] of tries) {
      const res = await auth(path, p.cookie, body);
      expect({ path, status: res.status, code: ((await res.json()) as { code?: string }).code }).toEqual({ path, status: 403, code: "PHONE_SESSION_REFUSED" });
    }
    expect(await env.db.select().from(passkey).where(eq(passkey.userId, p.userId))).toHaveLength(1);
    expect(await env.db.select().from(account).where(eq(account.userId, p.userId))).toHaveLength(1);
    expect((await sessionsOf(p.userId)).map((s) => s.signInMethod)).toEqual(["whatsapp"]);
  });

  test("set a first password", async () => {
    const p = await person();
    expect(await refusal(env.callerForUser(p.userId, { signInMethod: "whatsapp" }).auth.setPassword({ password: "a-long-password-1" }))).toMatchObject({ code: "FORBIDDEN" });
    expect(await env.db.select().from(account).where(eq(account.userId, p.userId))).toHaveLength(0);
  });

  test("read or write a plant without the switch through auth.*, even as its owner", async () => {
    const p = await person();
    const other = await env.seedCompany({ settings: { facilityLocation: "Before" } });
    await env.addMembership(p.userId, other.companyId, "owner");
    const me = (signInMethod: string) => env.callerForUser(p.userId, { company: other.companyId, signInMethod }).auth;
    expect((await me("whatsapp").me()).company!.settings).toEqual({});
    expect((await me("google").me()).company!.settings).toMatchObject({ facilityLocation: "Before" });
    await me("whatsapp").completeOnboarding({ facilityLocation: "After", primaryContact: "x", timezone: "Asia/Kolkata", pressCount: 1 });
    const row = await env.db.select().from(company).where(eq(company.id, other.companyId)).get();
    expect(row!.settings?.facilityLocation).toBe("Before");
  });

  test("enter the party portal or Godseye", async () => {
    const off = { code: "FORBIDDEN", meta: { reason: "PHONE_SIGN_IN_OFF" } };
    const p = await person();
    expect(await refusal(env.callerForUser(p.userId, { signInMethod: "whatsapp" }).portal.me())).toMatchObject(off);
    expect(await refusal(env.caller({ platformRole: "super_admin", signInMethod: "whatsapp" }).platform.companiesGet({ id: p.companyId }))).toMatchObject(off);
  });

  test("take the number off and stay signed in, or leave one behind when no number is saved", async () => {
    const p = await codeSession();
    expect(await env.callerForUser(p.userId, { signInMethod: "whatsapp" }).auth.phone.remove()).toEqual({ removed: true });
    expect(await sessionsOf(p.userId)).toHaveLength(0);
    await env.db.insert(session).values({ id: crypto.randomUUID(), token: crypto.randomUUID(), userId: p.userId, signInMethod: "whatsapp", expiresAt: new Date(Date.now() + 60_000), updatedAt: new Date() });
    expect(await env.callerForUser(p.userId, { signInMethod: "google" }).auth.phone.remove()).toEqual({ removed: false });
    expect(await sessionsOf(p.userId)).toHaveLength(0);
  });

  test("give anybody access, even as the owner", async () => {
    const refused = { code: "FORBIDDEN", meta: { reason: "PHONE_SESSION_REFUSED" } };
    const { companyId, users } = await env.seedCompany({ settings: { whatsappOtpLogin: true, portalEnabled: true } });
    const owner = (signInMethod: string) => env.callerForUser(users.owner.id, { company: companyId, signInMethod });
    const { inviteId } = await owner("google").invite.create({ email: "new.person@test.orrn", role: "packer" });
    const target = await env.db.select().from(membership).where(and(eq(membership.companyId, companyId), eq(membership.userId, users.packer.id))).get();
    const byCode = owner("whatsapp");
    expect(await refusal(byCode.invite.create({ email: "thief@test.orrn", role: "owner" }))).toMatchObject(refused);
    expect(await refusal(byCode.invite.resend({ inviteId }))).toMatchObject(refused);
    expect(await refusal(byCode.company.membersUpdateRole({ membershipId: target!.id, role: "admin" }))).toMatchObject(refused);
    expect(await refusal(byCode.invite.confirmEmail({ inviteId, email: "thief@test.orrn" }))).toMatchObject(refused);
    expect(await refusal(byCode.company.membersAddOperator({ name: "Thief", role: "packer", username: "thief.one", pin: "493817" }))).toMatchObject(refused);
    expect(await refusal(byCode.company.membersSetPin({ membershipId: target!.id, username: "thief.two", pin: "493817" }))).toMatchObject(refused);
    expect(await refusal(byCode.whatsapp.code({ phone: newPhone() }))).toMatchObject(refused);
    expect(await refusal(byCode.whatsapp.links.add({ userId: users.packer.id, phone: newPhone() }))).toMatchObject(refused);
    expect(await refusal(byCode.portal.users.grant({ customerId: "none", email: "thief@test.orrn" }))).toMatchObject(refused);
    expect(await refusal(byCode.edge.enroll({ nodeName: "Test node", siteLabel: "Test site" } as never))).toMatchObject(refused);
    expect(await refusal(byCode.die.share.create({ sectionId: "none" }))).toMatchObject(refused);
  });

  test("live on after the number is changed, moved or the plant is switched off", async () => {
    const changed = await codeSession();
    const next = newPhone();
    const me = env.callerForUser(changed.userId, { signInMethod: "google" }).auth.phone;
    await me.startVerify({ phone: next });
    await me.confirmVerify({ phone: next, code: codeOf() });
    expect(await sessionsOf(changed.userId)).toHaveLength(0);

    const former = await codeSession();
    const holder = await env.seedCompany(ON);
    const taking = env.caller({ role: "packer", companyId: holder.companyId, signInMethod: "google" }).auth.phone;
    await age(former.phone, 61_000);
    await taking.startVerify({ phone: former.phone });
    await taking.confirmVerify({ phone: former.phone, code: codeOf() });
    expect(await sessionsOf(former.userId)).toHaveLength(0);
    expect(await env.db.select().from(auditLog).where(and(eq(auditLog.subjectId, former.userId), eq(auditLog.action, "auth.phone.remove")))).toHaveLength(1);

    const offNow = await codeSession();
    const staff = env.caller({ platformRole: "super_admin" }).platform;
    await staff.companiesSetWhatsappLogin({ companyId: offNow.companyId, on: false });
    await staff.companiesSetWhatsappLogin({ companyId: offNow.companyId, on: true });
    expect(await sessionsOf(offNow.userId)).toHaveLength(0);
  });
});

test("a database failure never puts the number in the log or the answer", async () => {
  const p = await person();
  const from = logs.length;
  // The driver's own failure: Drizzle wraps it in an error whose message lists the bound values.
  const { phoneSignIn } = await import("@orrn/auth/phone-sign-in");
  const { createDb } = await import("@orrn/db");
  const broken = createDb({ prepare: () => ({ bind: () => ({ run: async () => ({}), raw: async () => Promise.reject(new Error("D1 down")), all: async () => Promise.reject(new Error("D1 down")) }) }) } as never);
  const endpoint = phoneSignIn(broken as never, { ...workersEnv } as never).endpoints.signInPhoneNumber as unknown as (input: unknown) => Promise<unknown>;
  const error = await endpoint({ body: { phoneNumber: p.phone, code: "123456" }, headers: new Headers(), context: { internalAdapter: {} } }).then(
    () => null,
    (e: Error) => e,
  );
  expect(error).toMatchObject({ status: "INTERNAL_SERVER_ERROR" });
  expect(String(error)).not.toContain(p.phone);
  expect(logs.slice(from).join("\n")).toContain("WhatsApp sign-in failed");
  expect(logs.slice(from).join("\n")).not.toContain(p.phone);
});
