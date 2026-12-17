/**
 * What people already hold must outlive a Better Auth update: the cookies, the authenticator secret, the backup codes and
 * the trusted device below were made by 1.6.9 with a test secret. If this fails, the update signs everybody out.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { dirname } from "node:path";

import { createOTP } from "@better-auth/utils/otp";
import { account, session, twoFactor, user, verification } from "@orrn/db/schema";

import { workersEnv } from "./env-mock";
import { createTestEnv, type TestEnv } from "./harness";

const PASSWORD = "Right-password-1!";
const EMAIL = "old.version@test.orrn";
const USER = "old-user";
const MADE_BY_1_6_9 = {
  secret: "before-the-update-test-secret-0123456789",
  passwordHash: "w8:6975997a8e2ee081cf1f3c55421a498a:e7748ea3bb978dbe17848f704bc9ddb9cec16299591a5c264b36852f4aaf50db8082f595cfc154d44f7b53950e23491b94afab170bf9815c8a7d2e9873fa5a4d",
  sessionToken: "ZuN8aomGhRtkBUgj4rZ6OCY7hja7BDVD",
  sessionCookie: "better-auth.session_token=ZuN8aomGhRtkBUgj4rZ6OCY7hja7BDVD.UCGcLskKebV6EVlNzdVRl29df3ap0UslsM1yynGd%2BNk%3D",
  trustCookie: "better-auth.trust_device=qtCsWkkHlJRfDTESFaCCPXUVd9RF_q5filMH36ClEdc!trust-device-fEbSIAqOfqNwq2dGo_9VW43HNjWwxUm0.wmc3fkl%2BOdMsXPvIR7CgAkHBMBm0SGCAZUfLii7CbUk%3D",
  trustId: "trust-device-fEbSIAqOfqNwq2dGo_9VW43HNjWwxUm0",
  authenticatorSecret: "1CKhZfG9_d0pXTOpyIH_H0zp9I4hBEYe",
  storedSecret: "c949b01c43b7750c2950b81971db982f954275cda98c43d902df75347db547f6ad8daaa7cdf320d03877c96712faff4b202e46a52e83413572c253aa5a16a12543fc616d27b81ba1",
  backupCode: "dQrJl-iBozV",
  storedBackupCodes: "f1a40104f4e3592d92d6e943069861d40c1bd497fe7f689c253421feefacbf220d6574ea76ff776718861720c4ad52559cff959fe98da3dbaef1cdcc47a2b7a147584df65205750eabd31ef9b6dace9ef972db06ac72ec0653513757c8742a81d3274b5d1e66f50b12454fba6d2342e477562fb96e26b66e42aa5669f48fc392bfb097e9385d1fb2ad4c34224e896c7c3f746dc1378dabeec985a871fbc423f63c8a2934465c9953eb518d79afa04e9a49e430ecb4",
};

let env: TestEnv;
let secretBefore: unknown;
const tomorrow = () => new Date(Date.now() + 24 * 60 * 60 * 1000);

beforeAll(async () => {
  secretBefore = workersEnv.BETTER_AUTH_SECRET;
  workersEnv.BETTER_AUTH_SECRET = MADE_BY_1_6_9.secret;
  env = await createTestEnv();
  (await import("@orrn/auth")).resetAuthForTests();
  await env.db.insert(user).values({ id: USER, name: "Old", email: EMAIL, emailVerified: true, twoFactorEnabled: true } as never);
  await env.db.insert(account).values({ id: "old-account", accountId: USER, providerId: "credential", userId: USER, password: MADE_BY_1_6_9.passwordHash } as never);
  // As 1.6.9 left the row: the two new columns hold nothing.
  await env.db.insert(twoFactor).values({ id: "old-codes", userId: USER, secret: MADE_BY_1_6_9.storedSecret, backupCodes: MADE_BY_1_6_9.storedBackupCodes, verified: true, failedVerificationCount: null });
  await env.db.insert(session).values({ id: "old-session", token: MADE_BY_1_6_9.sessionToken, userId: USER, expiresAt: tomorrow(), signInMethod: "totp" } as never);
  await env.db.insert(verification).values({ id: "old-trust", identifier: MADE_BY_1_6_9.trustId, value: USER, expiresAt: tomorrow() });
}, 60_000);

afterAll(async () => {
  workersEnv.BETTER_AUTH_SECRET = secretBefore as never;
  (await import("@orrn/auth")).resetAuthForTests();
  await env.dispose();
});

async function call(path: string, opts: { body?: Record<string, unknown>; cookie?: string; headers?: Record<string, string> } = {}) {
  const auth = (await import("@orrn/auth")).createAuth();
  return auth.handler(
    new Request(`https://api.test/api/auth/${path}`, {
      method: opts.body ? "POST" : "GET",
      headers: { origin: "https://app.test", "content-type": "application/json", ...(opts.cookie ? { cookie: opts.cookie } : {}), ...opts.headers },
      ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
    }),
  );
}
const setCookies = (res: Response) => (res.headers as Headers & { getSetCookie(): string[] }).getSetCookie();
const cookies = (res: Response) => setCookies(res).map((c) => c.split(";")[0]!).filter((c) => !c.endsWith("=")).join("; ");
const passwordStep = (cookie?: string) => call("sign-in/email", { body: { email: EMAIL, password: PASSWORD }, cookie });

describe("made before the update", () => {
  test("a session stays signed in", async () => {
    const res = await call("get-session", { cookie: MADE_BY_1_6_9.sessionCookie });
    expect(((await res.json()) as { user: { id: string } } | null)?.user.id).toBe(USER);
  });

  test("the authenticator app still gives the right code", async () => {
    const code = await createOTP(MADE_BY_1_6_9.authenticatorSecret, { digits: 6, period: 30 }).totp();
    expect((await call("two-factor/verify-totp", { body: { code }, cookie: cookies(await passwordStep()) })).status).toBe(200);
  });

  test("a backup code works once", async () => {
    const enter = async () => (await call("two-factor/verify-backup-code", { body: { code: MADE_BY_1_6_9.backupCode }, cookie: cookies(await passwordStep()) })).status;
    expect(await enter()).toBe(200);
    expect(await enter()).toBe(401);
  });

  test("a trusted device is not asked for the code; turning the app off there sets each cookie once", async () => {
    const res = await passwordStep(MADE_BY_1_6_9.trustCookie);
    expect(((await res.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBeUndefined();
    expect(cookies(res)).toContain("session_token=");
    const off = await call("two-factor/disable", { body: { password: PASSWORD }, cookie: cookies(res) });
    expect(off.status).toBe(200);
    const names = setCookies(off).map((c) => c.split("=")[0]);
    expect(names).toContain("better-auth.session_token");
    expect(new Set(names).size).toBe(names.length);
  });
});

test("people behind one proxy chain do not share Better Auth's own limit", async () => {
  const context = await (await import("@orrn/auth")).createAuth().$context;
  const before = context.rateLimit.enabled;
  context.rateLimit.enabled = true;
  try {
    for (let i = 1; i <= 5; i += 1) {
      const headers = { "x-forwarded-for": "10.0.0.1, 192.0.2.1", "cf-connecting-ip": `192.0.2.${i}` };
      expect((await call("sign-in/email", { body: { email: `nobody${i}@test.orrn`, password: PASSWORD }, headers })).status).toBe(401);
    }
  } finally {
    context.rateLimit.enabled = before;
  }
});

// "No request state found" on a fresh Worker: each of two first requests made its own store (fixed in 1.6.24).
test("two requests that start a fresh server together both find their request state", async () => {
  const betterAuth = dirname(realpathSync(Bun.resolveSync("better-auth", `${import.meta.dir}/../../auth/src`)));
  const core = Bun.resolveSync("@better-auth/core/context", betterAuth);
  const script = `
    const { runWithRequestState, getCurrentRequestState } = await import(${JSON.stringify(core)});
    const first = () => runWithRequestState(new WeakMap(), async () => { await getCurrentRequestState(); return "ok"; }).catch((e) => e.message);
    console.log(JSON.stringify(await Promise.all([first(), first()])));`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
  expect(JSON.parse(await new Response(child.stdout).text())).toEqual(["ok", "ok"]);
});
