/** Sign-in with a username and a PIN (docs/PIN_LOGIN.md): who may, how guessing ends, and what a PIN session cannot do. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { account, company, membership, platformAdmin, session, user, userPin } from "@orrn/db/schema";
import { eq } from "drizzle-orm";

import { workersEnv } from "./env-mock";
import { createTestEnv, type TestEnv } from "./harness";

let env: TestEnv;
const SECRET = "pin-test-secret-0123456789abcdef";
let secretBefore: unknown;

beforeAll(async () => {
  secretBefore = workersEnv.BETTER_AUTH_SECRET;
  workersEnv.BETTER_AUTH_SECRET = SECRET;
  env = await createTestEnv();
  (await import("@orrn/auth")).resetAuthForTests();
}, 60_000);

afterAll(async () => {
  workersEnv.BETTER_AUTH_SECRET = secretBefore as never;
  (await import("@orrn/auth")).resetAuthForTests();
  await env.dispose();
});

const PIN = "480273";

async function signIn(username: string, pin: string, ip?: string, contentType = "application/json") {
  const auth = (await import("@orrn/auth")).createAuth();
  return auth.handler(
    new Request("https://api.test/api/auth/sign-in/pin", {
      method: "POST",
      headers: { origin: "https://app.test", "content-type": contentType, ...(ip ? { "cf-connecting-ip": ip } : {}) },
      body: JSON.stringify({ username, pin }),
    }),
  );
}

async function setPin(p: { id: string; companyId: string; username: string }, pin: string) {
  const { hashPin } = await import("@orrn/auth/pin");
  const values = { companyId: p.companyId, username: p.username, pinHash: await hashPin(SECRET, p.id, pin), failures: 0, wrongTotal: 0, setAt: new Date() };
  await env.db.insert(userPin).values({ userId: p.id, ...values }).onConflictDoUpdate({ target: userPin.userId, set: values });
}

async function person(role = "packer", settings: Record<string, unknown> = { pinLogin: true }, pin: string | null = PIN) {
  const { companyId } = await env.seedCompany({ settings });
  const id = crypto.randomUUID();
  const email = `pin.${id.slice(0, 8)}@test.orrn`;
  const username = `op-${id.slice(0, 8)}`;
  await env.db.insert(user).values({ id, name: "Pin test", email, emailVerified: true } as never);
  await env.addMembership(id, companyId, role as never);
  if (pin) {
    await setPin({ id, companyId, username }, pin);
  }
  return { id, email, username, companyId };
}

const rowOf = (userId: string) => env.db.select().from(userPin).where(eq(userPin.userId, userId)).get();
const patch = (companyId: string, settings: Record<string, unknown>) => env.db.update(company).set({ settings } as never).where(eq(company.id, companyId));
async function refusal(p: Promise<unknown>) {
  try {
    await p;
  } catch (error) {
    const e = error as { code?: string; meta?: Record<string, unknown> };
    return { code: e.code, reason: e.meta?.reason };
  }
  return null;
}

describe("the PIN itself", () => {
  test("six digits, and not one of the first anybody tries", async () => {
    const { pinProblem } = await import("@orrn/auth/pin");
    for (const bad of ["", "12345", "1234567", "12a456", "४८०२७३"]) expect(pinProblem(bad)).toBe("format");
    for (const weak of ["111111", "121212", "123123", "123456", "987654", "789012", "112233", "123321", "159753", "000001", "140890", "900814"]) expect(pinProblem(weak)).toBe("weak");
    expect(pinProblem(PIN)).toBeNull();
  });

  test("only a hash is stored, and it needs the server's secret too", async () => {
    const { personForPin } = await import("@orrn/auth/pin");
    const p = await person();
    expect((await rowOf(p.id))?.pinHash).not.toContain(PIN);
    expect(await personForPin(env.db as never, { username: p.username, pin: PIN }, { secret: "another-secret" })).toBeNull();
    expect(await personForPin(env.db as never, { username: p.username, pin: PIN }, { secret: SECRET })).toMatchObject({ userId: p.id });
  });
});

describe("POST /sign-in/pin", () => {
  test("the right PIN makes a one-day session marked `pin`", async () => {
    const p = await person();
    const res = await signIn(p.username.toUpperCase(), PIN);
    expect(res.status).toBe(200);
    expect((await res.json()) as unknown).toEqual({ status: true });
    const [row] = await env.db.select().from(session).where(eq(session.userId, p.id)).all();
    expect(row?.signInMethod).toBe("pin");
    expect(row!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  });

  test("every refusal is the same answer", async () => {
    const good = await person();
    const answers = [await signIn(good.username, "480274"), await signIn("nobody", PIN), await signIn(good.username, "abc")];
    for (const p of [
      await person("owner"),
      await person("admin"),
      await person("manager"),
      await person("office"),
      await person("packer", {}),
      await person("packer", { pinLogin: true, requireStrongSignIn: true }),
      await person("packer", { pinLogin: true }, null),
    ]) {
      answers.push(await signIn(p.username, PIN));
    }
    const bodies = await Promise.all(answers.map(async (r) => `${r.status} ${await r.text()}`));
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).toStartWith("401 ");
    expect(bodies[0]).toContain("PIN_REFUSED");
  });

  test("an authenticator app, an owed password change, Godseye staff and a suspended plant rule it out", async () => {
    const twoFactor = await person();
    await env.db.update(user).set({ twoFactorEnabled: true }).where(eq(user.id, twoFactor.id));
    const owes = await person();
    await env.db.update(user).set({ mustChangePassword: true }).where(eq(user.id, owes.id));
    const staff = await person();
    await env.db.insert(platformAdmin).values({ userId: staff.id } as never);
    const suspended = await person();
    await env.db.update(company).set({ status: "suspended" }).where(eq(company.id, suspended.companyId));
    for (const p of [twoFactor, owes, staff, suspended]) expect((await signIn(p.username, PIN)).status).toBe(401);
  });

  test("a form post is refused", async () => {
    const p = await person();
    expect((await signIn(p.username, PIN, undefined, "text/plain")).status).toBe(415);
  });

  test("an IP is limited", async () => {
    const { PIN_IP_LIMIT } = await import("@orrn/auth/pin-sign-in");
    const { authThrottle } = await import("@orrn/db/schema/auth");
    const p = await person();
    await env.db.insert(authThrottle).values({ key: "pin:i:203.0.113.9", windowStart: Date.now(), hits: PIN_IP_LIMIT.max } as never);
    expect((await signIn(p.username, PIN, "203.0.113.9")).status).toBe(429);
    expect((await signIn(p.username, PIN, "203.0.113.10")).status).toBe(200);
  });
});

describe("guessing", () => {
  test("ten wrong tries in a row, sent at once or not, end the PIN until a new one is set", async () => {
    const { PIN_TRIES } = await import("@orrn/auth/pin");
    const p = await person();
    const wrong = await Promise.all(Array.from({ length: PIN_TRIES + 2 }, () => signIn(p.username, "480274")));
    expect(wrong.every((r) => r.status === 401)).toBe(true);
    expect((await rowOf(p.id))?.failures).toBe(PIN_TRIES);
    expect((await signIn(p.username, PIN)).status).toBe(401);
    const manager = env.caller({ role: "manager", companyId: p.companyId });
    const member = (await manager.company.membersList()).find((m) => m.userId === p.id)!;
    expect(member.pin).toEqual({ username: p.username, locked: true });
    await manager.company.membersSetPin({ membershipId: member.id, username: p.username, pin: "905318" });
    expect((await signIn(p.username, "905318")).status).toBe(200);
  }, 60_000);

  test("a right PIN clears the run but not the lifetime count, which ends the PIN too", async () => {
    const { PIN_LIFETIME_TRIES } = await import("@orrn/auth/pin");
    const p = await person();
    await signIn(p.username, "480274");
    expect((await signIn(p.username, PIN)).status).toBe(200);
    expect(await rowOf(p.id)).toMatchObject({ failures: 0, wrongTotal: 1 });
    await env.db.update(userPin).set({ wrongTotal: PIN_LIFETIME_TRIES }).where(eq(userPin.userId, p.id));
    expect((await signIn(p.username, PIN)).status).toBe(401);
  });
});

describe("what a PIN session may do", () => {
  const asPin = (id: string) => env.callerForUser(id, { signInMethod: "pin" });

  test("works in a plant that takes PINs, and stops when the switch goes off or the person leaves the floor roles", async () => {
    const p = await person();
    await expect(asPin(p.id).company.getSettings()).resolves.toBeDefined();
    await env.db.update(membership).set({ role: "manager" }).where(eq(membership.userId, p.id));
    expect(await refusal(asPin(p.id).company.getSettings())).toEqual({ code: "FORBIDDEN", reason: "PIN_SIGN_IN_OFF" });
    await env.db.update(membership).set({ role: "packer" }).where(eq(membership.userId, p.id));
    await patch(p.companyId, {});
    expect(await refusal(asPin(p.id).company.getSettings())).toEqual({ code: "FORBIDDEN", reason: "PIN_SIGN_IN_OFF" });
  });

  test("never satisfies secure sign-in", async () => {
    const { isStrongSession } = await import("@orrn/auth/session-method");
    expect(isStrongSession("pin")).toBe(false);
    const p = await person("packer", { pinLogin: true, requireStrongSignIn: true });
    expect((await refusal(asPin(p.id).company.getSettings()))?.code).toBe("FORBIDDEN");
  });

  test("cannot change how the person signs in", async () => {
    const p = await person();
    for (const call of [asPin(p.id).auth.setPassword({ password: "a-long-new-password-1" })]) {
      expect((await refusal(call))?.code).toBe("FORBIDDEN");
    }
    const { assertEnrolmentAllowed } = await import("@orrn/auth/enrolment-guard");
    await expect(assertEnrolmentAllowed(env.db as never, { userId: p.id, signInMethod: "pin" })).rejects.toThrow("PIN");
    await expect(assertEnrolmentAllowed(env.db as never, { userId: p.id, signInMethod: "password" })).resolves.toBeUndefined();
    expect(await rowOf(p.id)).toBeDefined();
  });
});

describe("what the security review broke", () => {
  const cookieOf = (res: Response) => (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie().map((c) => c.slice(0, c.indexOf(";"))).join("; ");
  const post = async (path: string, cookie: string, body: unknown) =>
    (await import("@orrn/auth")).createAuth().handler(
      new Request(`https://api.test/api/auth/${path}`, { method: "POST", headers: { origin: "https://app.test", "content-type": "application/json", cookie }, body: JSON.stringify(body) }),
    );

  test("H1: a PIN session ends after 24 hours even when the browser hides its one-day cookie", async () => {
    const { createContext } = await import("../src/context");
    const p = await person();
    const cookie = cookieOf(await signIn(p.username, PIN)).split("; ").filter((c) => c.includes("session_token")).join("; ");
    const ask = async () => {
      const raw = new Request("https://api.test/trpc/auth.me", { headers: { cookie } });
      return (await createContext({ context: { env: workersEnv, req: { raw, header: (n: string) => raw.headers.get(n) ?? undefined } } as never })).session;
    };
    expect((await ask())?.user.id).toBe(p.id);
    await env.db.update(session).set({ createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000), expiresAt: new Date(Date.now() + 5 * 86_400_000) }).where(eq(session.userId, p.id));
    expect(await ask()).toBeNull();
  });

  test("H1: a new PIN ends the sessions the old one made, and removing the person ends them all", async () => {
    const p = await person();
    const owner = env.caller({ role: "owner", companyId: p.companyId });
    const member = (await owner.company.membersList()).find((m) => m.userId === p.id)!;
    const count = async () => (await env.db.select().from(session).where(eq(session.userId, p.id)).all()).length;
    await signIn(p.username, PIN);
    expect(await count()).toBe(1);
    await owner.company.membersSetPin({ membershipId: member.id, username: p.username, pin: "905318" });
    expect(await count()).toBe(0);
    await signIn(p.username, "905318");
    await owner.company.membersRemove({ membershipId: member.id });
    expect(await count()).toBe(0);
    expect(await rowOf(p.id)).toBeUndefined();
  });

  test("N1: tries sent at once do not slip past the plant's limit, and the plant's audit log says so once", async () => {
    const { PIN_PLANT_LIMIT } = await import("@orrn/auth/pin");
    const { auditLog, authThrottle } = await import("@orrn/db/schema");
    const p = await person();
    await env.db.insert(authThrottle).values({ key: `pin:c:${p.companyId}`, windowStart: Date.now(), hits: PIN_PLANT_LIMIT.max - 2 } as never);
    await Promise.all(Array.from({ length: 8 }, () => signIn(p.username, "480274")));
    expect((await rowOf(p.id))?.failures).toBe(2);
    const rows = await env.db.select().from(auditLog).where(eq(auditLog.companyId, p.companyId)).all();
    expect(rows.filter((r) => r.action === "auth.pin.plantLimited")).toHaveLength(1);
  });

  test("a right PIN is not counted against the address or the plant", async () => {
    const { authThrottle } = await import("@orrn/db/schema/auth");
    const p = await person();
    for (let i = 0; i < 3; i += 1) expect((await signIn(p.username, PIN, "203.0.113.77")).status).toBe(200);
    for (const key of ["pin:i:203.0.113.77", `pin:c:${p.companyId}`]) {
      expect((await env.db.select().from(authThrottle).where(eq(authThrottle.key, key)).get())?.hits).toBe(0);
    }
  });

  test("M1: it writes no settings of a plant it cannot open", async () => {
    const p = await person();
    const other = await env.seedCompany({ settings: { facilityLocation: "Before" } });
    await env.addMembership(p.id, other.companyId, "owner");
    const caller = env.callerForUser(p.id, { signInMethod: "pin", company: other.companyId });
    await caller.auth.completeOnboarding({ facilityLocation: "Changed", primaryContact: "Someone", timezone: "Asia/Kolkata", pressCount: 9 }).catch(() => null);
    const row = await env.db.select().from(company).where(eq(company.id, other.companyId)).get();
    expect(row?.settings).toEqual({ facilityLocation: "Before" } as never);
  });

  test("M2: it opens neither the portal nor Godseye", async () => {
    const p = await person();
    const caller = env.callerForUser(p.id, { signInMethod: "pin" });
    expect((await refusal(caller.portal.me()))?.reason).toBe("PIN_SIGN_IN_OFF");
    expect(await caller.portal.access()).toEqual([]);
    const staff = env.caller({ platformRole: "super", signInMethod: "pin" } as never);
    expect((await refusal(staff.platform.staffList()))?.reason).toBe("PIN_SIGN_IN_OFF");
  });

  test("M3, L2, L3: Better Auth's own endpoints refuse it any change to sign-in", async () => {
    const p = await person();
    await env.db.insert(account).values({ id: crypto.randomUUID(), accountId: p.id, providerId: "credential", userId: p.id, password: "x" } as never);
    const cookie = cookieOf(await signIn(p.username, PIN));
    for (const [path, body] of [
      ["unlink-account", { providerId: "credential" }],
      ["change-password", { currentPassword: "x", newPassword: "a-long-new-password-1", revokeOtherSessions: true }],
      ["verify-password", { password: "x" }],
      ["two-factor/enable", { password: "x" }],
      ["get-access-token", { providerId: "google" }],
      ["refresh-token", { providerId: "google" }],
      ["update-user", { name: "Someone" }],
    ] as const) {
      const res = await post(path, cookie, body);
      expect([path, res.status]).toEqual([path, 403]);
      expect(await res.text()).toContain("PIN_SESSION_LIMITED");
    }
    expect((await env.db.select().from(account).where(eq(account.userId, p.id)).all()).length).toBe(1);
  });

  test("M5: wrong tries across a plant stop every PIN there for a while, and no other plant's", async () => {
    const { PIN_PLANT_LIMIT } = await import("@orrn/auth/pin");
    const { authThrottle } = await import("@orrn/db/schema/auth");
    const p = await person();
    const elsewhere = await person();
    await env.db.insert(authThrottle).values({ key: `pin:c:${p.companyId}`, windowStart: Date.now(), hits: PIN_PLANT_LIMIT.max - 1 } as never);
    expect((await signIn(p.username, PIN)).status).toBe(200);
    await signIn(p.username, "480274");
    expect((await signIn(p.username, PIN)).status).toBe(401);
    expect((await signIn(elsewhere.username, PIN)).status).toBe(200);
    await env.db.update(authThrottle).set({ windowStart: new Date(Date.now() - PIN_PLANT_LIMIT.windowMs - 1) as never }).where(eq(authThrottle.key, `pin:c:${p.companyId}`)).catch(async () =>
      env.db.update(authThrottle).set({ windowStart: (Date.now() - PIN_PLANT_LIMIT.windowMs - 1) as never }).where(eq(authThrottle.key, `pin:c:${p.companyId}`)),
    );
    expect((await signIn(p.username, PIN)).status).toBe(200);
  });

  test("M5: an IPv6 /56 is one address", async () => {
    const { ipKey } = await import("@orrn/auth/pin-sign-in");
    expect(ipKey("2001:db8:1:2::1")).toBe(ipKey("2001:0db8:1:2:ffff:1:2:3"));
    expect(ipKey("2001:db8::1")).toBe(ipKey("2001:db8:0:0:5::9"));
    expect(ipKey("2001:db8:1:200::1")).toBe(ipKey("2001:db8:1:2ff::1"));
    expect(ipKey("2001:db8:1:200::1")).not.toBe(ipKey("2001:db8:1:300::1"));
    expect(ipKey("203.0.113.9")).toBe("203.0.113.9");
  });

  test("M5: the plant's audit log shows a PIN that wrong tries ended", async () => {
    const { PIN_TRIES } = await import("@orrn/auth/pin");
    const { auditLog } = await import("@orrn/db/schema");
    const p = await person();
    await env.db.update(userPin).set({ failures: PIN_TRIES - 1 }).where(eq(userPin.userId, p.id));
    await signIn(p.username, "480274");
    const rows = await env.db.select().from(auditLog).where(eq(auditLog.companyId, p.companyId)).all();
    expect(rows.filter((r) => r.action === "auth.pin.locked")).toMatchObject([{ actorId: null, subjectId: p.id }]);
  });

  test("L5: turning on the authenticator app refuses the sessions a PIN made", async () => {
    const { pinSessionRefused } = await import("../src/lib/tenantContext");
    const ctx = (twoFactorEnabled: boolean) => ({ session: { session: { signInMethod: "pin" }, user: { twoFactorEnabled } }, membership: { role: "packer", pinLogin: true } as never });
    expect(pinSessionRefused(ctx(false))).toBe(false);
    expect(pinSessionRefused(ctx(true))).toBe(true);
  });
});

describe("what the review of the username version broke", () => {
  const cookies = (res: Response) => (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie().map((c) => c.slice(0, c.indexOf(";")));
  const signInOn = async (username: string, pin: string, ip: string, cookie: string) =>
    (await import("@orrn/auth")).createAuth().handler(
      new Request("https://api.test/api/auth/sign-in/pin", {
        method: "POST",
        headers: { origin: "https://app.test", "content-type": "application/json", "cf-connecting-ip": ip, cookie },
        body: JSON.stringify({ username, pin }),
      }),
    );
  const memberOf = async (p: { id: string; companyId: string }) => (await env.caller({ role: "owner", companyId: p.companyId }).company.membersList()).find((m) => m.userId === p.id)!;

  test("H1: a PIN session reads nothing about the account but itself", async () => {
    const p = await person();
    const auth = (await import("@orrn/auth")).createAuth();
    const cookie = cookies(await signIn(p.username, PIN)).join("; ");
    const read = (path: string) => auth.handler(new Request(`https://api.test/api/auth/${path}`, { headers: { cookie } }));
    for (const path of ["list-accounts", "list-sessions", "passkey/list-user-passkeys"]) expect([path, (await read(path)).status]).toEqual([path, 403]);
    expect((await read("get-session")).status).toBe(200);
  });

  test("M1: tries at a PIN already stopped cost the plant nothing", async () => {
    const { PIN_TRIES } = await import("@orrn/auth/pin");
    const { authThrottle } = await import("@orrn/db/schema/auth");
    const p = await person();
    for (let i = 0; i < PIN_TRIES + 5; i += 1) await signIn(p.username, "480274");
    expect((await env.db.select().from(authThrottle).where(eq(authThrottle.key, `pin:c:${p.companyId}`)).get())?.hits).toBe(PIN_TRIES);
  }, 60_000);

  test("M2: an address used up by a stranger does not stop a device somebody has signed in on", async () => {
    const { PIN_IP_LIMIT } = await import("@orrn/auth/pin-sign-in");
    const { authThrottle } = await import("@orrn/db/schema/auth");
    const p = await person();
    const ip = "203.0.113.50";
    const device = cookies(await signIn(p.username, PIN, ip)).find((c) => c.includes("pin_device"))!;
    await env.db.update(authThrottle).set({ hits: PIN_IP_LIMIT.max }).where(eq(authThrottle.key, `pin:i:${ip}`));
    expect((await signInOn(p.username, PIN, ip, "")).status).toBe(429);
    expect((await signInOn(p.username, PIN, ip, device)).status).toBe(200);
    expect((await signInOn(p.username, PIN, ip, `${device.slice(0, device.indexOf("="))}=${p.id}.forged`)).status).toBe(429);
    const id = /pin-device(?:%3A|:)[\w-]+(?:%3A|:)([\da-f-]{36})/.exec(device)![1]!;
    await env.db.update(authThrottle).set({ hits: PIN_IP_LIMIT.max }).where(eq(authThrottle.key, `pin:d:${id}`));
    expect((await signInOn(p.username, PIN, ip, device)).status).toBe(429);
  });

  test("M3: a plant's backup leaves the PINs out", async () => {
    const { EXCLUDED_TABLES } = await import("../src/lib/backup");
    expect(EXCLUDED_TABLES.has("user_pin")).toBe(true);
  });

  test("L1, L2: a PIN session neither switches to another plant nor joins one", async () => {
    const p = await person();
    const other = await env.seedCompany({});
    await env.addMembership(p.id, other.companyId, "packer");
    const pinned = env.callerForUser(p.id, { signInMethod: "pin", company: p.companyId });
    expect((await refusal(pinned.company.switch({ companyId: other.companyId })))?.code).toBeDefined();
    const { noEmailFor } = await import("@orrn/auth/pin-roles");
    expect((await refusal(env.caller({ role: "owner", companyId: other.companyId }).invite.create({ email: noEmailFor(p.id), role: "viewer" })))?.code).toBe("BAD_REQUEST");
    const { invite } = await import("@orrn/db/schema");
    const token = crypto.randomUUID();
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    const tokenHash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    await env.db.insert(invite).values({ id: crypto.randomUUID(), companyId: other.companyId, email: p.email, role: "viewer", tokenHash, expiresAt: new Date(Date.now() + 60_000) } as never);
    expect((await refusal(pinned.invite.acceptByToken({ token })))?.code).toBe("FORBIDDEN");
  });

  test("L3: only those who set PINs see an operator's username", async () => {
    const { companyId } = await env.seedCompany({ settings: { pinLogin: true } });
    const username = `hand-${crypto.randomUUID().slice(0, 8)}`;
    await env.caller({ role: "owner", companyId }).company.membersAddOperator({ name: "Floor hand", role: "packer", username, pin: PIN });
    expect(JSON.stringify(await env.caller({ role: "viewer", companyId }).company.membersList())).not.toContain(username);
    expect(JSON.stringify(await env.caller({ role: "manager", companyId }).company.membersList())).toContain(username);
  });

  test("L5: leaving the floor roles deletes the PIN, and somebody with no email cannot leave them", async () => {
    const p = await person();
    const owner = env.caller({ role: "owner", companyId: p.companyId }).company;
    await signIn(p.username, PIN);
    await owner.membersUpdateRole({ membershipId: (await memberOf(p)).id, role: "office" });
    expect(await rowOf(p.id)).toBeUndefined();
    expect(await env.db.select().from(session).where(eq(session.userId, p.id)).all()).toEqual([]);
    const { membershipId } = await owner.membersAddOperator({ name: "Floor hand", role: "packer", username: `hand-${crypto.randomUUID().slice(0, 8)}`, pin: PIN });
    expect(await refusal(owner.membersUpdateRole({ membershipId, role: "admin" }))).toEqual({ code: "PRECONDITION_FAILED", reason: "PIN_ONLY" });
    await owner.membersUpdateRole({ membershipId, role: "supervisor" });
  });

  test("L6: a try given back late leaves a newer window's wrong tries alone", async () => {
    const { giveTryBack } = await import("@orrn/auth/pin");
    const { authThrottle } = await import("@orrn/db/schema/auth");
    const key = `pin:c:${crypto.randomUUID()}`;
    await env.db.insert(authThrottle).values({ key, windowStart: 2_000, hits: 5 });
    await giveTryBack(env.db as never, { key, windowStart: 1_000 });
    expect((await env.db.select().from(authThrottle).where(eq(authThrottle.key, key)).get())?.hits).toBe(5);
  });
});

describe("what the re-check broke", () => {
  const cookies = (res: Response) => (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie().map((c) => c.slice(0, c.indexOf(";")));
  const ask = async (path: string, cookie = "", ip = "203.0.113.90", body?: unknown) =>
    (await import("@orrn/auth")).createAuth().handler(
      new Request(`https://api.test/api/auth/${path}`, {
        method: body ? "POST" : "GET",
        headers: { origin: "https://app.test", "content-type": "application/json", "cf-connecting-ip": ip, ...(cookie ? { cookie } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
  const tryPin = (username: string, pin: string, ip: string, cookie = "") => ask("sign-in/pin", cookie, ip, { username, pin });
  const deviceOf = async (username: string, ip: string) => cookies(await tryPin(username, PIN, ip)).find((c) => c.includes("pin_device"))!;
  const fill = async (key: string, hits: number) => {
    const { authThrottle } = await import("@orrn/db/schema/auth");
    await env.db.insert(authThrottle).values({ key, windowStart: Date.now(), hits }).onConflictDoUpdate({ target: authThrottle.key, set: { windowStart: Date.now(), hits } });
  };

  test("N1: no other cookie the server signs passes for a device", async () => {
    const { PIN_IP_LIMIT } = await import("@orrn/auth/pin-sign-in");
    const p = await person();
    const ip = "203.0.113.91";
    const name = (await deviceOf(p.username, ip)).split("=")[0]!;
    const signed = [...cookies(await ask("passkey/generate-authenticate-options", "", ip)), ...cookies(await tryPin(p.username, PIN, ip))].filter((c) => !c.startsWith(`${name}=`));
    expect(signed.length).toBeGreaterThanOrEqual(2);
    await fill(`pin:i:${ip}`, PIN_IP_LIMIT.max);
    for (const c of signed) expect((await tryPin(p.username, PIN, ip, `${name}=${c.slice(c.indexOf("=") + 1)}`)).status).toBe(429);
  });

  test("N2: the stored hash is not over a digest made with the cookie secret itself", async () => {
    const { verifyPassword } = await import("@orrn/auth/password");
    const p = await person();
    const text = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", text.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, text.encode(`user-pin:${p.id}:${PIN}`));
    expect(await verifyPassword({ hash: (await rowOf(p.id))!.pinHash, password: Buffer.from(mac).toString("hex") })).toBe(false);
  });

  test("N3: any number of tries sent at once at one username costs the plant ten", async () => {
    const { PIN_PLANT_LIMIT, PIN_TRIES } = await import("@orrn/auth/pin");
    const { authThrottle } = await import("@orrn/db/schema/auth");
    const p = await person();
    await Promise.all(Array.from({ length: PIN_PLANT_LIMIT.max + 20 }, () => signIn(p.username, "480274")));
    expect((await rowOf(p.id))?.failures).toBe(PIN_TRIES);
    expect((await env.db.select().from(authThrottle).where(eq(authThrottle.key, `pin:c:${p.companyId}`)).get())?.hits).toBe(PIN_TRIES);
  }, 120_000);

  test("N3: tries refused because the plant is over its limit do not stop the person's PIN", async () => {
    const { PIN_PLANT_LIMIT } = await import("@orrn/auth/pin");
    const p = await person();
    await fill(`pin:c:${p.companyId}`, PIN_PLANT_LIMIT.max);
    for (let i = 0; i < 12; i += 1) expect((await signIn(p.username, "480274")).status).toBe(401);
    expect(await rowOf(p.id)).toMatchObject({ failures: 0, wrongTotal: 0 });
  }, 60_000);

  test("N4: using up one device leaves the person's other devices working", async () => {
    const { PIN_IP_LIMIT } = await import("@orrn/auth/pin-sign-in");
    const p = await person();
    const ip = "203.0.113.94";
    const [one, two] = [await deviceOf(p.username, ip), await deviceOf(p.username, ip)];
    for (let i = 0; i < PIN_IP_LIMIT.max; i += 1) await tryPin("nobody", PIN, ip, two);
    expect((await tryPin(p.username, PIN, ip, two)).status).toBe(429);
    expect((await tryPin(p.username, PIN, ip, one)).status).toBe(200);
  }, 60_000);

  test("N4: past a person's total their devices count by address again", async () => {
    const { PIN_DEVICES_LIMIT, PIN_IP_LIMIT } = await import("@orrn/auth/pin-sign-in");
    const p = await person();
    const ip = "203.0.113.95";
    const device = await deviceOf(p.username, ip);
    await fill(`pin:u:${p.id}`, PIN_DEVICES_LIMIT.max);
    expect((await tryPin(p.username, PIN, ip, device)).status).toBe(200);
    await fill(`pin:u:${p.id}`, PIN_DEVICES_LIMIT.max);
    await fill(`pin:i:${ip}`, PIN_IP_LIMIT.max);
    expect((await tryPin(p.username, PIN, ip, device)).status).toBe(429);
  });

  test("N5: a password reset sends nothing to an operator's placeholder address", async () => {
    const { companyId } = await env.seedCompany({ settings: { pinLogin: true } });
    const username = `hand-${crypto.randomUUID().slice(0, 8)}`;
    await env.caller({ role: "owner", companyId }).company.membersAddOperator({ name: "Floor hand", role: "packer", username, pin: PIN });
    const operator = await env.db.select().from(userPin).where(eq(userPin.username, username)).get();
    const real = await person();
    const sent: string[] = [];
    const before = workersEnv.EMAIL;
    workersEnv.EMAIL = { send: async (m: { to: string }) => (sent.push(m.to), { messageId: "test" }) } as never;
    try {
      const { noEmailFor } = await import("@orrn/auth/pin-roles");
      const answers = [];
      for (const email of [noEmailFor(operator!.userId), real.email]) answers.push(await (await ask("request-password-reset", "", "203.0.113.96", { email })).text());
      expect(answers[0]).toBe(answers[1]!);
      expect(sent).toEqual([real.email]);
    } finally {
      workersEnv.EMAIL = before as never;
    }
  });

  test("N6: a session that cannot be read is refused, not let through", async () => {
    const { pinSessionGuard } = await import("@orrn/auth/pin-sign-in");
    const ctx = { path: "/get-access-token", getSignedCookie: async () => "token", context: { secret: SECRET, authCookies: { sessionToken: { name: "s" } } } };
    const broken = { select: () => { throw new Error("D1 is away"); } };
    await expect(pinSessionGuard(broken as never, ctx)).rejects.toThrow("D1 is away");
  });
});

describe("setting it up", () => {
  const plant = (settings: Record<string, unknown> = { pinLogin: true }) => env.seedCompany({ settings });
  const newOperator = (username: string) => ({ name: "Floor hand", role: "packer" as const, username, pin: PIN });

  test("an admin adds an operator with no email or Google account, who then works with the username and PIN", async () => {
    const { companyId } = await plant();
    const username = `hand-${crypto.randomUUID().slice(0, 8)}`;
    const admin = env.caller({ role: "admin", companyId });
    await admin.company.membersAddOperator(newOperator(username.toUpperCase()));
    expect((await signIn(username, PIN)).status).toBe(200);
    const member = (await admin.company.membersList()).find((m) => m.user.name === "Floor hand")!;
    expect(member.user.email).toBe(username);
    expect(member.pin).toEqual({ username, locked: false });
    const me = await env.callerForUser(member.userId, { signInMethod: "pin" }).auth.me();
    expect(me.user).toMatchObject({ pinSession: true, hasPassword: false });
    expect(me.company?.role).toBe("packer");
    expect(me.company?.setupPending).toBe(false);
    const stored = await env.db.select().from(user).where(eq(user.id, member.userId)).get();
    expect(stored?.email).toEndWith("@no-email.invalid");
  });

  test("a username is taken once, and an easy PIN or an office role is refused", async () => {
    const { companyId } = await plant();
    const other = await plant();
    const username = `hand-${crypto.randomUUID().slice(0, 8)}`;
    await env.caller({ role: "owner", companyId }).company.membersAddOperator(newOperator(username));
    const again = env.caller({ role: "owner", companyId: other.companyId }).company;
    expect(await refusal(again.membersAddOperator(newOperator(username)))).toEqual({ code: "CONFLICT", reason: "USERNAME_TAKEN" });
    expect(await refusal(again.membersAddOperator({ ...newOperator("fresh-hand"), pin: "123456" }))).toEqual({ code: "BAD_REQUEST", reason: "PIN_WEAK" });
    expect((await refusal(again.membersAddOperator({ ...newOperator("fresh-hand"), role: "office" as never })))?.code).toBe("BAD_REQUEST");
    expect((await refusal(again.membersAddOperator(newOperator("no spaces"))))?.code).toBe("BAD_REQUEST");
  });

  test("a manager resets a PIN but adds nobody; a supervisor does neither", async () => {
    const p = await person();
    const member = (await env.caller({ role: "owner", companyId: p.companyId }).company.membersList()).find((m) => m.userId === p.id)!;
    const change = { membershipId: member.id, username: p.username, pin: "905318" };
    const supervisor = env.caller({ role: "supervisor", companyId: p.companyId });
    expect((await refusal(supervisor.company.membersSetPin(change)))?.code).toBe("FORBIDDEN");
    expect((await supervisor.company.membersList()).every((m) => m.pin === null)).toBe(true);
    const manager = env.caller({ role: "manager", companyId: p.companyId });
    expect((await refusal(manager.company.membersAddOperator(newOperator("fresh-hand"))))?.code).toBe("FORBIDDEN");
    await manager.company.membersSetPin(change);
    expect((await signIn(p.username, PIN)).status).toBe(401);
    expect((await signIn(p.username, "905318")).status).toBe(200);
  });

  test("nobody sets a PIN for an office role, for another plant's member, or where PINs are off", async () => {
    const p = await person();
    const office = await person("office");
    const off = await person("packer", {}, null);
    const idOf = async (who: { id: string }) => (await env.db.select().from(membership).where(eq(membership.userId, who.id)).get())!.id;
    const owner = (companyId: string) => env.caller({ role: "owner", companyId }).company;
    const change = { username: "fresh-hand", pin: "905318" };
    expect((await refusal(owner(office.companyId).membersSetPin({ membershipId: await idOf(office), ...change })))?.code).toBe("FORBIDDEN");
    expect((await refusal(owner(office.companyId).membersSetPin({ membershipId: await idOf(p), ...change })))?.code).toBe("NOT_FOUND");
    expect((await refusal(owner(off.companyId).membersSetPin({ membershipId: await idOf(off), ...change })))?.code).toBe("PRECONDITION_FAILED");
  });

  test("a PIN opens only the plant that set it, and another plant cannot replace it", async () => {
    const p = await person();
    const other = await plant();
    await env.addMembership(p.id, other.companyId, "packer");
    const pinned = env.callerForUser(p.id, { signInMethod: "pin", company: other.companyId });
    expect((await refusal(pinned.company.getSettings()))?.reason).toBe("PIN_SIGN_IN_OFF");
    const membershipId = (await env.caller({ role: "owner", companyId: other.companyId }).company.membersList()).find((m) => m.userId === p.id)!.id;
    expect((await refusal(env.caller({ role: "owner", companyId: other.companyId }).company.membersSetPin({ membershipId, username: "fresh-hand", pin: "905318" })))?.code).toBe("PRECONDITION_FAILED");
    const { resolveTenantContext } = await import("../src/lib/tenantContext");
    expect((await resolveTenantContext(env.db as never, { userId: p.id, pinSession: true })).companyId).toBe(p.companyId);
  });

  test("only an owner switches it on, and the sign-in page then offers it", async () => {
    const { companyId } = await env.seedCompany({});
    expect((await refusal(env.caller({ role: "admin", companyId }).company.updateSettings({ pinLogin: true })))?.code).toBe("FORBIDDEN");
    await env.caller({ role: "owner", companyId }).company.updateSettings({ pinLogin: true });
    const row = await env.db.select().from(company).where(eq(company.id, companyId)).get();
    expect((row?.settings as { pinLogin?: boolean }).pinLogin).toBe(true);
    expect((await env.caller(null).auth.methods()).pin).toBe(true);
  });
});
