/** Sign-in with an email and a personal PIN (docs/PIN_LOGIN.md): who may, how guessing ends, and what a PIN session cannot do. */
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

async function signIn(email: string, pin: string, ip?: string, contentType = "application/json") {
  const auth = (await import("@orrn/auth")).createAuth();
  return auth.handler(
    new Request("https://api.test/api/auth/sign-in/pin", {
      method: "POST",
      headers: { origin: "https://app.test", "content-type": contentType, ...(ip ? { "cf-connecting-ip": ip } : {}) },
      body: JSON.stringify({ email, pin }),
    }),
  );
}

async function person(role = "packer", settings: Record<string, unknown> = { pinLogin: true }, pin: string | null = PIN) {
  const { companyId } = await env.seedCompany({ settings });
  const id = crypto.randomUUID();
  const email = `pin.${id.slice(0, 8)}@test.orrn`;
  await env.db.insert(user).values({ id, name: "Pin test", email, emailVerified: true } as never);
  await env.addMembership(id, companyId, role as never);
  if (pin) {
    const { savePin } = await import("@orrn/auth/pin");
    await savePin(env.db as never, id, pin, { secret: SECRET, nowMs: Date.now() });
  }
  return { id, email, companyId };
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
    const { personForPin, savePin } = await import("@orrn/auth/pin");
    const p = await person("packer", { pinLogin: true }, null);
    await savePin(env.db as never, p.id, PIN, { secret: SECRET, nowMs: Date.now() });
    expect((await rowOf(p.id))?.pinHash).not.toContain(PIN);
    expect(await personForPin(env.db as never, { email: p.email, pin: PIN }, { secret: "another-secret" })).toBeNull();
    expect(await personForPin(env.db as never, { email: p.email, pin: PIN }, { secret: SECRET })).toBe(p.id);
  });
});

describe("POST /sign-in/pin", () => {
  test("the right PIN makes a one-day session marked `pin`", async () => {
    const p = await person();
    const res = await signIn(p.email.toUpperCase(), PIN);
    expect(res.status).toBe(200);
    expect((await res.json()) as unknown).toEqual({ status: true });
    const [row] = await env.db.select().from(session).where(eq(session.userId, p.id)).all();
    expect(row?.signInMethod).toBe("pin");
    expect(row!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  });

  test("every refusal is the same answer", async () => {
    const good = await person();
    const answers = [await signIn(good.email, "480274"), await signIn("nobody@test.orrn", PIN), await signIn(good.email, "abc")];
    for (const p of [
      await person("owner"),
      await person("admin"),
      await person("packer", {}),
      await person("packer", { pinLogin: true, requireStrongSignIn: true }),
      await person("packer", { pinLogin: true }, null),
    ]) {
      answers.push(await signIn(p.email, PIN));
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
    for (const p of [twoFactor, owes, staff, suspended]) expect((await signIn(p.email, PIN)).status).toBe(401);
  });

  test("a form post is refused", async () => {
    const p = await person();
    expect((await signIn(p.email, PIN, undefined, "text/plain")).status).toBe(415);
  });

  test("an IP is limited", async () => {
    const { PIN_IP_LIMIT } = await import("@orrn/auth/pin-sign-in");
    const { authThrottle } = await import("@orrn/db/schema/auth");
    const p = await person();
    await env.db.insert(authThrottle).values({ key: "pin:i:203.0.113.9", windowStart: Date.now(), hits: PIN_IP_LIMIT.max } as never);
    expect((await signIn(p.email, PIN, "203.0.113.9")).status).toBe(429);
    expect((await signIn(p.email, PIN, "203.0.113.10")).status).toBe(200);
  });
});

describe("guessing", () => {
  test("ten wrong tries in a row, sent at once or not, end the PIN until a new one is set", async () => {
    const { PIN_TRIES, savePin } = await import("@orrn/auth/pin");
    const p = await person();
    const wrong = await Promise.all(Array.from({ length: PIN_TRIES + 2 }, () => signIn(p.email, "480274")));
    expect(wrong.every((r) => r.status === 401)).toBe(true);
    expect((await rowOf(p.id))?.failures).toBe(PIN_TRIES);
    expect((await signIn(p.email, PIN)).status).toBe(401);
    expect((await env.callerForUser(p.id).auth.signInMethods()).pin).toEqual({ set: true, locked: true, allowed: true });
    await savePin(env.db as never, p.id, "905318", { secret: SECRET, nowMs: Date.now() });
    expect((await signIn(p.email, "905318")).status).toBe(200);
  }, 60_000);

  test("a right PIN clears the run but not the lifetime count, which ends the PIN too", async () => {
    const { PIN_LIFETIME_TRIES } = await import("@orrn/auth/pin");
    const p = await person();
    await signIn(p.email, "480274");
    expect((await signIn(p.email, PIN)).status).toBe(200);
    expect(await rowOf(p.id)).toMatchObject({ failures: 0, wrongTotal: 1 });
    await env.db.update(userPin).set({ wrongTotal: PIN_LIFETIME_TRIES }).where(eq(userPin.userId, p.id));
    expect((await signIn(p.email, PIN)).status).toBe(401);
    expect((await env.callerForUser(p.id).auth.signInMethods()).pin.locked).toBe(true);
  });
});

describe("what a PIN session may do", () => {
  const asPin = (id: string) => env.callerForUser(id, { signInMethod: "pin" });

  test("works in a plant that takes PINs, and stops when the switch goes off or the person becomes an admin", async () => {
    const p = await person();
    await expect(asPin(p.id).company.getSettings()).resolves.toBeDefined();
    await env.db.update(membership).set({ role: "admin" }).where(eq(membership.userId, p.id));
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
    for (const call of [asPin(p.id).auth.setPin({ pin: "905318" }), asPin(p.id).auth.removePin(), asPin(p.id).auth.setPassword({ password: "a-long-new-password-1" })]) {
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
    const cookie = cookieOf(await signIn(p.email, PIN)).split("; ").filter((c) => c.includes("session_token")).join("; ");
    const ask = async () => {
      const raw = new Request("https://api.test/trpc/auth.me", { headers: { cookie } });
      return (await createContext({ context: { env: workersEnv, req: { raw, header: (n: string) => raw.headers.get(n) ?? undefined } } as never })).session;
    };
    expect((await ask())?.user.id).toBe(p.id);
    await env.db.update(session).set({ createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000), expiresAt: new Date(Date.now() + 5 * 86_400_000) }).where(eq(session.userId, p.id));
    expect(await ask()).toBeNull();
  });

  test("H1: a new PIN, or none, ends the sessions the old one made", async () => {
    const { removePin, savePin } = await import("@orrn/auth/pin");
    const p = await person();
    const count = async () => (await env.db.select().from(session).where(eq(session.userId, p.id)).all()).length;
    await signIn(p.email, PIN);
    expect(await count()).toBe(1);
    await savePin(env.db as never, p.id, "905318", { secret: SECRET, nowMs: Date.now() });
    expect(await count()).toBe(0);
    await signIn(p.email, "905318");
    await removePin(env.db as never, p.id);
    expect(await count()).toBe(0);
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
    const cookie = cookieOf(await signIn(p.email, PIN));
    for (const [path, body] of [
      ["unlink-account", { providerId: "credential" }],
      ["change-password", { currentPassword: "x", newPassword: "a-long-new-password-1", revokeOtherSessions: true }],
      ["verify-password", { password: "x" }],
      ["two-factor/enable", { password: "x" }],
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
    expect((await signIn(p.email, PIN)).status).toBe(200);
    await signIn(p.email, "480274");
    expect((await signIn(p.email, PIN)).status).toBe(401);
    expect((await signIn(elsewhere.email, PIN)).status).toBe(200);
    await env.db.update(authThrottle).set({ windowStart: new Date(Date.now() - PIN_PLANT_LIMIT.windowMs - 1) as never }).where(eq(authThrottle.key, `pin:c:${p.companyId}`)).catch(async () =>
      env.db.update(authThrottle).set({ windowStart: (Date.now() - PIN_PLANT_LIMIT.windowMs - 1) as never }).where(eq(authThrottle.key, `pin:c:${p.companyId}`)),
    );
    expect((await signIn(p.email, PIN)).status).toBe(200);
  });

  test("M5: an IPv6 /64 is one address", async () => {
    const { ipKey } = await import("@orrn/auth/pin-sign-in");
    expect(ipKey("2001:db8:1:2::1")).toBe(ipKey("2001:0db8:1:2:ffff:1:2:3"));
    expect(ipKey("2001:db8::1")).toBe(ipKey("2001:db8:0:0:5::9"));
    expect(ipKey("2001:db8:1:2::1")).not.toBe(ipKey("2001:db8:1:3::1"));
    expect(ipKey("203.0.113.9")).toBe("203.0.113.9");
  });

  test("M5: the plant's audit log shows a PIN that wrong tries ended", async () => {
    const { PIN_TRIES } = await import("@orrn/auth/pin");
    const { auditLog } = await import("@orrn/db/schema");
    const p = await person();
    await env.db.update(userPin).set({ failures: PIN_TRIES - 1 }).where(eq(userPin.userId, p.id));
    await signIn(p.email, "480274");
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

describe("setting it up", () => {
  test("a person sets and removes their own, right after signing in another way", async () => {
    const p = await person("packer", { pinLogin: true }, null);
    const caller = env.callerForUser(p.id, { signInMethod: "password" });
    expect((await refusal(caller.auth.setPin({ pin: "123456" })))?.code).toBe("BAD_REQUEST");
    await caller.auth.setPin({ pin: PIN });
    expect((await signIn(p.email, PIN)).status).toBe(200);
    await caller.auth.removePin();
    expect((await signIn(p.email, PIN)).status).toBe(401);
  });

  test("an owner, or anyone in a plant without PINs, cannot set one", async () => {
    for (const p of [await person("owner", { pinLogin: true }, null), await person("packer", {}, null)]) {
      expect((await refusal(env.callerForUser(p.id, { signInMethod: "password" }).auth.setPin({ pin: PIN })))?.code).toBe("FORBIDDEN");
    }
  });

  test("only an owner switches it on, and the sign-in page then offers it", async () => {
    const { companyId } = await env.seedCompany({});
    expect((await refusal(env.caller({ role: "admin", companyId }).company.updateSettings({ pinLogin: true })))?.code).toBe("FORBIDDEN");
    await env.caller({ role: "owner", companyId }).company.updateSettings({ pinLogin: true });
    const row = await env.db.select().from(company).where(eq(company.id, companyId)).get();
    expect((row?.settings as { pinLogin?: boolean }).pinLogin).toBe(true);
    expect((await env.caller(null).auth.methods()).pin).toBe(true);
  });

  test("a password reset removes the PIN", async () => {
    const p = await person();
    await env.db.insert(account).values({ id: crypto.randomUUID(), accountId: p.id, providerId: "credential", userId: p.id, password: "x" } as never);
    const { verification } = await import("@orrn/db/schema");
    const token = crypto.randomUUID().replaceAll("-", "");
    const at = new Date();
    await env.db.insert(verification).values({ id: crypto.randomUUID(), identifier: `reset-password:${token}`, value: p.id, expiresAt: new Date(at.getTime() + 600_000), createdAt: at, updatedAt: at } as never);
    const auth = (await import("@orrn/auth")).createAuth();
    const res = await auth.handler(
      new Request("https://api.test/api/auth/reset-password", {
        method: "POST",
        headers: { origin: "https://app.test", "content-type": "application/json" },
        body: JSON.stringify({ newPassword: "a-long-new-password-1", token }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await rowOf(p.id)).toBeUndefined();
  });
});
