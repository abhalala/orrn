/** How many wrong passwords and codes a sign-in takes (packages/auth/src/sign-in-throttle.ts). */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createOTP } from "@better-auth/utils/otp";
import { base32 } from "@better-auth/utils/base32";
import { account, authThrottle, session, user } from "@orrn/db/schema";
import { eq, like, sql } from "drizzle-orm";

import { workersEnv } from "./env-mock";
import { createTestEnv, type TestEnv } from "./harness";

let env: TestEnv;
let secretBefore: unknown;
const PASSWORD = "Right-password-1!";
const WRONG = "Wrong-password-1!";

beforeAll(async () => {
  secretBefore = workersEnv.BETTER_AUTH_SECRET;
  workersEnv.BETTER_AUTH_SECRET = "limits-test-secret-0123456789abcdef";
  env = await createTestEnv();
  (await import("@orrn/auth")).resetAuthForTests();
}, 60_000);

afterAll(async () => {
  workersEnv.BETTER_AUTH_SECRET = secretBefore as never;
  (await import("@orrn/auth")).resetAuthForTests();
  await env.dispose();
});

let lastIp = 0;
/** An address no other test uses. */
const freshIp = () => `198.51.100.${(lastIp += 1)}`;

async function call(path: string, opts: { body: Record<string, unknown>; ip?: string; cookie?: string }) {
  const auth = (await import("@orrn/auth")).createAuth();
  return auth.handler(
    new Request(`https://api.test/api/auth/${path}`, {
      method: "POST",
      headers: {
        origin: "https://app.test",
        "content-type": "application/json",
        ...(opts.ip ? { "cf-connecting-ip": opts.ip } : {}),
        ...(opts.cookie ? { cookie: opts.cookie } : {}),
      },
      body: JSON.stringify(opts.body),
    }),
  );
}
const signIn = (email: string, password: string, ip?: string) => call("sign-in/email", { body: { email, password }, ip });
const setCookies = (res: Response) => (res.headers as Headers & { getSetCookie(): string[] }).getSetCookie();
/** The cookies a browser would keep: one set to nothing is a deletion. */
const cookies = (res: Response) => setCookies(res).map((c) => c.split(";")[0]!).filter((c) => !c.endsWith("=")).join("; ");

async function person() {
  const { hashPassword } = await import("@orrn/auth/password");
  const id = crypto.randomUUID();
  const email = `limit.${id.slice(0, 8)}@test.orrn`;
  await env.db.insert(user).values({ id, name: "Limit test", email, emailVerified: true } as never);
  await env.db.insert(account).values({ id: crypto.randomUUID(), accountId: id, providerId: "credential", userId: id, password: await hashPassword(PASSWORD) } as never);
  return { id, email };
}

/** Someone with the authenticator app on, and their code right now. */
async function personWithCode() {
  const p = await person();
  const ip = freshIp();
  const cookie = cookies(await signIn(p.email, PASSWORD, ip));
  const enabled = await call("two-factor/enable", { body: { password: PASSWORD }, cookie, ip });
  expect(enabled.status).toBe(200);
  const { totpURI, backupCodes } = (await enabled.json()) as { totpURI: string; backupCodes: string[] };
  const secret = new TextDecoder().decode(base32.decode(new URL(totpURI).searchParams.get("secret")!));
  const code = () => createOTP(secret, { digits: 6, period: 30 }).totp();
  expect((await call("two-factor/verify-totp", { body: { code: await code() }, cookie, ip })).status).toBe(200);
  await env.db.delete(session).where(eq(session.userId, p.id));
  /** The password step, which hands out the cookie the code step needs. */
  const passwordStep = async (from = freshIp()) => cookies(await signIn(p.email, PASSWORD, from));
  return { ...p, code, backupCodes, passwordStep };
}

const ageWindows = (pattern: string) =>
  env.db.update(authThrottle).set({ windowStart: sql`${authThrottle.windowStart} - ${16 * 60 * 1000}` }).where(like(authThrottle.key, pattern));

describe("wrong passwords", () => {
  test("ten for an account at one address; then even the right one waits fifteen minutes", async () => {
    const p = await person();
    const ip = freshIp();
    for (let i = 0; i < 10; i += 1) expect((await signIn(p.email, WRONG, ip)).status).toBe(401);
    const stopped = await signIn(p.email, PASSWORD, ip);
    expect(stopped.status).toBe(429);
    expect(setCookies(stopped).join()).not.toContain("session_token");
    await ageWindows("pw:%");
    expect((await signIn(p.email, PASSWORD, ip)).status).toBe(200);
  });

  test("the same person at another address, and another person at the same one, still sign in", async () => {
    const [p, other] = [await person(), await person()];
    const ip = freshIp();
    for (let i = 0; i < 11; i += 1) await signIn(p.email, WRONG, ip);
    expect((await signIn(p.email, PASSWORD, freshIp())).status).toBe(200);
    expect((await signIn(other.email, PASSWORD, ip)).status).toBe(200);
  });

  test("tries sent at once all count", async () => {
    const p = await person();
    const ip = freshIp();
    const statuses = await Promise.all(Array.from({ length: 16 }, async () => (await signIn(p.email, WRONG, ip)).status));
    expect(statuses.filter((s) => s === 401)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(6);
  });

  test("a right password is not counted, and does not clear the wrong ones", async () => {
    const p = await person();
    const ip = freshIp();
    for (let i = 0; i < 12; i += 1) expect((await signIn(p.email, PASSWORD, ip)).status).toBe(200);
    for (let i = 0; i < 9; i += 1) expect((await signIn(p.email, WRONG, ip)).status).toBe(401);
    expect((await signIn(p.email, PASSWORD, ip)).status).toBe(200);
    expect((await signIn(p.email, WRONG, ip)).status).toBe(401);
    expect((await signIn(p.email, WRONG, ip)).status).toBe(429);
  });

  test("an address with no account gets the same answers, and capitals are the same account", async () => {
    const ip = freshIp();
    const email = `nobody.${crypto.randomUUID().slice(0, 8)}@test.orrn`;
    for (let i = 0; i < 10; i += 1) expect((await signIn(i % 2 ? email : email.toUpperCase(), WRONG, ip)).status).toBe(401);
    expect((await signIn(email, WRONG, ip)).status).toBe(429);
  });

  test("sixty from one address over all accounts; an IPv6 line counts as one", async () => {
    const p = await person();
    const from = (n: number) => `2001:db8:77:7700::${n.toString(16)}`;
    for (let i = 0; i < 60; i += 1) expect((await signIn(`spray.${i}@test.orrn`, WRONG, from(i + 1))).status).toBe(401);
    expect((await signIn(p.email, PASSWORD, from(99))).status).toBe(429);
    expect((await signIn(p.email, PASSWORD, freshIp())).status).toBe(200);
  }, 60_000);

  test("somebody who keeps trying a stopped account does not use up the address for the others", async () => {
    const [p, other] = [await person(), await person()];
    const ip = freshIp();
    for (let i = 0; i < 75; i += 1) await signIn(p.email, WRONG, ip);
    expect((await signIn(other.email, PASSWORD, ip)).status).toBe(200);
  }, 60_000);

  test("a hundred for one account from everywhere; a new password from the email link ends that too", async () => {
    const p = await person();
    for (let n = 0; n < 10; n += 1) {
      const ip = freshIp();
      for (let i = 0; i < 10; i += 1) expect((await signIn(p.email, WRONG, ip)).status).toBe(401);
    }
    expect((await signIn(p.email, PASSWORD, freshIp())).status).toBe(429);
    expect((await signIn((await person()).email, PASSWORD, freshIp())).status).toBe(200);
    const { forgetPasswordTries } = await import("@orrn/auth/sign-in-throttle");
    await forgetPasswordTries(env.db as never, p.email);
    expect((await signIn(p.email, PASSWORD, freshIp())).status).toBe(200);
  }, 60_000);

  test("a form on another website uses up nobody's tries", async () => {
    const p = await person();
    const ip = freshIp();
    const auth = (await import("@orrn/auth")).createAuth();
    // Better Auth turns its cross-site check off under test; on for this one, as in production.
    const context = (await auth.$context) as { skipOriginCheck: unknown; skipCSRFCheck: unknown };
    const before = { ...context };
    Object.assign(context, { skipOriginCheck: false, skipCSRFCheck: false });
    try {
      for (let i = 0; i < 12; i += 1) {
        const res = await auth.handler(
          new Request("https://api.test/api/auth/sign-in/email", {
            method: "POST",
            headers: { origin: "https://elsewhere.example", "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site", "sec-fetch-mode": i % 2 ? "navigate" : "no-cors", "cf-connecting-ip": ip },
            body: new URLSearchParams({ email: p.email, password: WRONG }).toString(),
          }),
        );
        expect(res.status).toBe(403);
      }
      expect((await signIn(p.email, PASSWORD, ip)).status).toBe(200);
    } finally {
      Object.assign(context, { skipOriginCheck: before.skipOriginCheck, skipCSRFCheck: before.skipCSRFCheck });
    }
  });

  test("pressing Sign in twice at the last try does not stop the person", async () => {
    const p = await person();
    const ip = freshIp();
    for (let i = 0; i < 9; i += 1) await signIn(p.email, WRONG, ip);
    await Promise.all([signIn(p.email, PASSWORD, ip), signIn(p.email, PASSWORD, ip)]);
    expect((await signIn(p.email, PASSWORD, ip)).status).toBe(200);
  });

  test("a request with no address is limited by account", async () => {
    const p = await person();
    for (let i = 0; i < 10; i += 1) expect((await signIn(p.email, WRONG)).status).toBe(401);
    expect((await signIn(p.email, PASSWORD)).status).toBe(429);
  });

  test("the email is not stored in the clear", async () => {
    const p = await person();
    await signIn(p.email, WRONG, freshIp());
    expect(await env.db.select().from(authThrottle).where(like(authThrottle.key, `%${p.email}%`)).all()).toHaveLength(0);
  });

  test("setting a new password from the email link ends the wait", async () => {
    const p = await person();
    const ip = freshIp();
    for (let i = 0; i < 11; i += 1) await signIn(p.email, WRONG, ip);
    const auth = (await import("@orrn/auth")).createAuth();
    const token = crypto.randomUUID();
    const ctx = await auth.$context;
    await ctx.internalAdapter.createVerificationValue({ identifier: `reset-password:${token}`, value: p.id, expiresAt: new Date(Date.now() + 60_000) });
    expect((await call("reset-password", { body: { token, newPassword: "Another-password-2!" }, ip })).status).toBe(200);
    expect((await signIn(p.email, "Another-password-2!", ip)).status).toBe(200);
  });
});

describe("the password asked for again while signed in", () => {
  test.each([
    ["change-password", (password: string) => ({ currentPassword: password, newPassword: "Another-password-2!" })],
    ["two-factor/enable", (password: string) => ({ password })],
    ["two-factor/disable", (password: string) => ({ password })],
    ["two-factor/get-totp-uri", (password: string) => ({ password })],
    ["two-factor/generate-backup-codes", (password: string) => ({ password })],
    ["verify-password", (password: string) => ({ password })],
  ])("%s takes ten wrong ones, the same ten as the sign-in page", async (path, body) => {
    const p = await personWithCode();
    const ip = freshIp();
    const cookie = cookies(await call("two-factor/verify-totp", { body: { code: await p.code() }, cookie: await p.passwordStep(), ip }));
    for (let i = 0; i < 10; i += 1) expect([400, 401]).toContain((await call(path, { body: body(WRONG), cookie, ip })).status);
    expect((await call(path, { body: body(PASSWORD), cookie, ip })).status).toBe(429);
    expect((await signIn(p.email, PASSWORD, ip)).status).toBe(429);
  });

  test("turning the authenticator app off with the right password is not counted", async () => {
    const p = await person();
    const ip = freshIp();
    let cookie = cookies(await signIn(p.email, PASSWORD, ip));
    for (let i = 0; i < 9; i += 1) await signIn(p.email, WRONG, ip);
    const off = await call("two-factor/disable", { body: { password: PASSWORD }, cookie, ip });
    expect(off.status).toBe(200);
    cookie = cookies(off);
    expect((await signIn(p.email, PASSWORD, ip)).status).toBe(200);
  });
});

test("the right password is not counted when a plant's rule refuses the change", async () => {
  const p = await personWithCode();
  const { companyId } = await env.seedCompany({ settings: { requireStrongSignIn: true } });
  await env.addMembership(p.id, companyId, "packer");
  const ip = freshIp();
  const cookie = cookies(await call("two-factor/verify-totp", { body: { code: await p.code() }, cookie: await p.passwordStep(), ip }));
  for (let i = 0; i < 11; i += 1) {
    const refused = await call("two-factor/disable", { body: { password: PASSWORD }, cookie, ip });
    expect(refused.status).not.toBe(200);
    expect(refused.status).not.toBe(429);
  }
});

test("an answer about something else than the password is not counted", async () => {
  const p = await person();
  const ip = freshIp();
  const cookie = cookies(await signIn(p.email, PASSWORD, ip));
  for (let i = 0; i < 11; i += 1) {
    expect((await call("two-factor/generate-backup-codes", { body: { password: PASSWORD }, cookie, ip })).status).toBe(400);
    expect((await call("change-password", { body: { currentPassword: PASSWORD, newPassword: "short" }, cookie, ip })).status).toBe(400);
    expect((await call("two-factor/get-totp-uri", { body: { password: PASSWORD }, cookie, ip })).status).toBe(400);
  }
  expect((await signIn(p.email, PASSWORD, ip)).status).toBe(200);
});

test("a try that cannot be given back stops nothing else: the password change finishes", async () => {
  const p = await person();
  const ip = freshIp();
  const cookie = cookies(await signIn(p.email, PASSWORD, ip));
  let failed = false;
  env.beforeStatement(/update "auth_throttle" set "hits" = max\(0/i, async () => {
    failed = true;
    throw new Error("D1 is away");
  });
  const changed = await call("change-password", { body: { currentPassword: PASSWORD, newPassword: "Another-password-2!" }, cookie, ip });
  expect(failed).toBe(true);
  expect(changed.status).toBe(200);
  expect((await signIn(p.email, "Another-password-2!", ip)).status).toBe(200);
});

describe("wrong codes", () => {
  test("ten for a person, whatever the address, the kind of code or the password step they came from", async () => {
    const p = await personWithCode();
    for (let i = 0; i < 10; i += 1) {
      const cookie = await p.passwordStep();
      const res = i % 2
        ? await call("two-factor/verify-totp", { body: { code: "000000" }, cookie, ip: freshIp() })
        : await call("two-factor/verify-backup-code", { body: { code: "aaaaa-bbbbb" }, cookie, ip: freshIp() });
      expect(res.status).toBe(401);
    }
    const cookie = await p.passwordStep();
    expect((await call("two-factor/verify-totp", { body: { code: await p.code() }, cookie, ip: freshIp() })).status).toBe(429);
    expect((await call("two-factor/verify-backup-code", { body: { code: p.backupCodes[0]! }, cookie, ip: freshIp() })).status).toBe(429);
    await ageWindows("2fa:%");
    expect((await call("two-factor/verify-totp", { body: { code: await p.code() }, cookie, ip: freshIp() })).status).toBe(200);
  });

  test("a right code is not counted", async () => {
    const p = await personWithCode();
    const enter = async (code: string) => (await call("two-factor/verify-totp", { body: { code }, cookie: await p.passwordStep(), ip: freshIp() })).status;
    for (let i = 0; i < 9; i += 1) expect(await enter("000000")).toBe(401);
    expect(await enter(await p.code())).toBe(200);
    expect(await enter(await p.code())).toBe(200);
  });

  test("five wrong codes end the code step; the password starts a new one", async () => {
    const p = await personWithCode();
    const cookie = await p.passwordStep();
    const enter = (code: string, held: string) => call("two-factor/verify-totp", { body: { code }, cookie: held, ip: freshIp() });
    for (let i = 0; i < 5; i += 1) expect((await enter("000000", cookie)).status).toBe(401);
    const ended = await enter(await p.code(), cookie);
    expect(ended.status).toBe(400);
    expect(((await ended.json()) as { code: string }).code).toBe("TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE");
    // The right code was not looked at, so it is not a sixth wrong one.
    const counted = await env.db.select({ hits: authThrottle.hits }).from(authThrottle).where(eq(authThrottle.key, `2fa:u:${p.id}`)).get();
    expect(counted?.hits).toBe(5);
    expect(((await (await enter(await p.code(), cookie)).json()) as { code: string }).code).toBe("INVALID_TWO_FACTOR_COOKIE");
    expect((await enter(await p.code(), await p.passwordStep())).status).toBe(200);
  });

  test("a session of somebody else does not hide whose code is tried", async () => {
    const [p, other] = [await personWithCode(), await personWithCode()];
    const held = cookies(await call("two-factor/verify-totp", { body: { code: await other.code() }, cookie: await other.passwordStep(), ip: freshIp() }));
    for (let i = 0; i < 10; i += 1) await call("two-factor/verify-totp", { body: { code: "000000" }, cookie: `${await p.passwordStep()}; ${held}`, ip: freshIp() });
    expect((await call("two-factor/verify-totp", { body: { code: await p.code() }, cookie: await p.passwordStep(), ip: freshIp() })).status).toBe(429);
  });

  test("held beside a session without the app on, nobody's code is checked, not even the right one", async () => {
    const p = await personWithCode();
    const held = cookies(await signIn((await person()).email, PASSWORD, freshIp()));
    const res = await call("two-factor/verify-totp", { body: { code: await p.code() }, cookie: `${await p.passwordStep()}; ${held}`, ip: freshIp() });
    expect(((await res.json()) as { code: string }).code).toBe("TOTP_NOT_ENABLED");
  });

  test("codes tried while signed in count too", async () => {
    const p = await personWithCode();
    const done = await call("two-factor/verify-totp", { body: { code: await p.code() }, cookie: await p.passwordStep(), ip: freshIp() });
    const cookie = cookies(done);
    for (let i = 0; i < 10; i += 1) expect((await call("two-factor/verify-totp", { body: { code: "000000" }, cookie, ip: freshIp() })).status).toBe(401);
    expect((await call("two-factor/verify-totp", { body: { code: await p.code() }, cookie, ip: freshIp() })).status).toBe(429);
  });
});
