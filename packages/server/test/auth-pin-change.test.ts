/** A temporary PIN (docs/PIN_LOGIN.md): after signing in with it, a person chooses their own before anything else. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { auditLog, session, userPin } from "@orrn/db/schema";
import { and, eq } from "drizzle-orm";

import { workersEnv } from "./env-mock";
import { createTestEnv, type TestEnv } from "./harness";

let env: TestEnv;
const SECRET = "pin-change-secret-0123456789abcdef";
const TEMPORARY = "480273";
const OWN = "905318";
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

async function signIn(username: string, pin: string) {
  const auth = (await import("@orrn/auth")).createAuth();
  const res = await auth.handler(
    new Request("https://api.test/api/auth/sign-in/pin", {
      method: "POST",
      headers: { origin: "https://app.test", "content-type": "application/json" },
      body: JSON.stringify({ username, pin }),
    }),
  );
  const cookie = (res.headers as Headers & { getSetCookie(): string[] }).getSetCookie().map((c) => c.split(";")[0]!).join("; ");
  return { status: res.status, cookie };
}

/** A caller on the real session the cookie names, through the server's own `createContext`. */
async function onCookie(cookie: string) {
  const { createContext } = await import("../src/context");
  const { appRouter } = await import("../src/routers/index");
  const raw = new Request("https://api.test/trpc", { headers: { cookie } });
  return appRouter.createCaller(await createContext({ context: { env: workersEnv, req: { raw, header: (n: string) => raw.headers.get(n) ?? undefined } } as never }));
}

async function operator(opts: { temporary?: boolean } = { temporary: true }) {
  const { companyId } = await env.seedCompany({ settings: { pinLogin: true } });
  const username = `op-${crypto.randomUUID().slice(0, 8)}`;
  const owner = env.caller({ role: "owner", companyId });
  const { membershipId } = await owner.company.membersAddOperator({ name: "Floor hand", role: "packer", username, pin: TEMPORARY, ...opts });
  const id = (await env.db.select().from(userPin).where(eq(userPin.username, username)).get())!.userId;
  return { id, companyId, username, owner, membershipId };
}

const rowOf = (userId: string) => env.db.select().from(userPin).where(eq(userPin.userId, userId)).get();
const sessionsOf = (userId: string) => env.db.select().from(session).where(eq(session.userId, userId)).all();
async function refusal(p: Promise<unknown>) {
  try {
    await p;
  } catch (error) {
    const e = error as { code?: string; meta?: Record<string, unknown> };
    return { code: e.code, reason: e.meta?.reason };
  }
  return null;
}
const HELD = { code: "FORBIDDEN", reason: "PIN_CHANGE_NEEDED" };

describe("a temporary PIN", () => {
  test("signs in, and then opens nothing but the new PIN and who the person is", async () => {
    const p = await operator();
    const { status, cookie } = await signIn(p.username, TEMPORARY);
    expect(status).toBe(200);
    const me = await onCookie(cookie);
    expect((await me.auth.me()).user).toMatchObject({ pinSession: true, mustChangePin: true });
    for (const held of [
      me.company.getSettings(),
      me.company.membersList(),
      me.company.switch({ companyId: p.companyId }),
      me.auth.signInMethods(),
      me.auth.completeOnboarding({}),
      me.auth.setPassword({ password: "a-long-new-password-1" }),
    ]) {
      expect(await refusal(held)).toEqual(HELD);
    }
  });

  test("every signed-in procedure is held, not only the ones tried above", async () => {
    const { appRouter, loadAllRouters } = await import("../src/routers/index");
    await loadAllRouters();
    const p = await operator();
    const me = await onCookie((await signIn(p.username, TEMPORARY)).cookie);
    const open: string[] = [];
    const paths = Object.keys((appRouter as unknown as { _def: { procedures: Record<string, unknown> } })._def.procedures);
    expect(paths.length).toBeGreaterThan(300);
    for (const path of paths) {
      const call = path.split(".").reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], me) as (input: unknown) => Promise<unknown>;
      const answer = await refusal(Promise.resolve().then(() => call(undefined)));
      if (answer?.reason !== "PIN_CHANGE_NEEDED") open.push(path);
    }
    // The public ones act for nobody signed in; the portal refuses every PIN session.
    expect(open.filter((path) => !path.startsWith("portal.")).sort()).toEqual(
      ["auth.changeInitialPin", "auth.me", "auth.methods", "auth.phone.requestCode", "die.share.view", "healthCheck", "invite.acceptByToken", "invite.sendSetPasswordLink", "invite.status", "release.check", "resolve.publicBundle", "waitlist.submit"].sort(),
    );
  }, 60_000);

  test("the person's own PIN clears it, keeps this session and ends the others", async () => {
    const p = await operator();
    const [mine, other] = [await signIn(p.username, TEMPORARY), await signIn(p.username, TEMPORARY)];
    expect(await sessionsOf(p.id)).toHaveLength(2);
    await (await onCookie(mine.cookie)).auth.changeInitialPin({ pin: OWN });
    expect(await rowOf(p.id)).toMatchObject({ temporary: false, failures: 0, wrongTotal: 0 });
    expect(await sessionsOf(p.id)).toHaveLength(1);
    const me = await onCookie(mine.cookie);
    expect((await me.auth.me()).user.mustChangePin).toBe(false);
    await expect(me.company.getSettings()).resolves.toBeDefined();
    expect((await refusal((await onCookie(other.cookie)).auth.me()))?.code).toBe("UNAUTHORIZED");
    expect((await signIn(p.username, TEMPORARY)).status).toBe(401);
    expect((await signIn(p.username, OWN)).status).toBe(200);
  });

  test("the new PIN keeps the rules and is not the temporary one", async () => {
    const p = await operator();
    const me = await onCookie((await signIn(p.username, TEMPORARY)).cookie);
    for (const [pin, reason] of [["123456", "PIN_WEAK"], ["12345", "PIN_WEAK"], [TEMPORARY, "PIN_SAME"]] as const) {
      expect(await refusal(me.auth.changeInitialPin({ pin }))).toEqual({ code: "BAD_REQUEST", reason });
    }
    expect((await rowOf(p.id))?.temporary).toBe(true);
  });

  test("only a session made with the temporary PIN may use it, once", async () => {
    const p = await operator();
    expect((await refusal(env.callerForUser(p.id, { signInMethod: "password" }).auth.changeInitialPin({ pin: OWN })))?.code).toBe("FORBIDDEN");
    const me = await onCookie((await signIn(p.username, TEMPORARY)).cookie);
    await me.auth.changeInitialPin({ pin: OWN });
    expect((await refusal(me.auth.changeInitialPin({ pin: "716394" })))?.code).toBe("FORBIDDEN");
    const settled = await operator({ temporary: false });
    expect((await refusal((await onCookie((await signIn(settled.username, TEMPORARY)).cookie)).auth.changeInitialPin({ pin: OWN })))?.code).toBe("FORBIDDEN");
    expect((await signIn(p.username, OWN)).status).toBe(200);
  });

  test("a PIN the manager set meanwhile wins", async () => {
    const p = await operator();
    const me = await onCookie((await signIn(p.username, TEMPORARY)).cookie);
    env.beforeNextBatch(() => p.owner.company.membersSetPin({ membershipId: p.membershipId, username: p.username, pin: "716394", temporary: true }));
    expect((await refusal(me.auth.changeInitialPin({ pin: OWN })))?.code).toBe("CONFLICT");
    expect((await signIn(p.username, OWN)).status).toBe(401);
    expect((await signIn(p.username, "716394")).status).toBe(200);
    expect(await env.db.select().from(auditLog).where(and(eq(auditLog.actorId, p.id), eq(auditLog.action, "auth.pin.change"))).all()).toHaveLength(0);
  });

  test("a session the manager has just ended cannot replace the PIN they set", async () => {
    for (const temporary of [true, false]) {
      const p = await operator({ temporary });
      // This request read its session before the reset, and calls after it.
      const late = await onCookie((await signIn(p.username, TEMPORARY)).cookie);
      await p.owner.company.membersSetPin({ membershipId: p.membershipId, username: p.username, pin: "716394", temporary: true });
      expect((await refusal(late.auth.changeInitialPin({ pin: OWN })))?.code).toBe("CONFLICT");
      expect((await signIn(p.username, OWN)).status).toBe(401);
      expect((await signIn(p.username, "716394")).status).toBe(200);
    }
  });

  test("a session ended by the new PIN gets nothing through while its request is being read", async () => {
    const p = await operator();
    const [mine, other] = [await signIn(p.username, TEMPORARY), await signIn(p.username, TEMPORARY)];
    const first = await onCookie(mine.cookie);
    env.beforeStatement(/select "temporary" from "user_pin"/i, () => first.auth.changeInitialPin({ pin: OWN }));
    const late = await onCookie(other.cookie);
    expect((await rowOf(p.id))?.temporary).toBe(false);
    expect((await refusal(late.company.getSettings()))?.code).toBe("UNAUTHORIZED");
  });

  test("the plant turning PINs off ends this too", async () => {
    const p = await operator();
    const me = await signIn(p.username, TEMPORARY);
    await p.owner.company.updateSettings({ pinLogin: false });
    expect((await refusal((await onCookie(me.cookie)).auth.changeInitialPin({ pin: OWN })))?.code).toBe("FORBIDDEN");
  });

  test("the audit log says it happened, and holds no PIN", async () => {
    const p = await operator();
    await (await onCookie((await signIn(p.username, TEMPORARY)).cookie)).auth.changeInitialPin({ pin: OWN });
    const rows = await env.db.select().from(auditLog).where(eq(auditLog.companyId, p.companyId)).all();
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(["member.addOperator", "auth.pin.change"]));
    expect(JSON.stringify(rows)).not.toMatch(new RegExp(`${OWN}|${TEMPORARY}`));
  });
});

test("Set PIN marks it temporary only when asked, each time", async () => {
  const p = await operator({});
  expect((await rowOf(p.id))?.temporary).toBe(false);
  const set = (temporary?: boolean) => p.owner.company.membersSetPin({ membershipId: p.membershipId, username: p.username, pin: OWN, temporary });
  await set(true);
  expect((await rowOf(p.id))?.temporary).toBe(true);
  await set();
  expect((await rowOf(p.id))?.temporary).toBe(false);
});
