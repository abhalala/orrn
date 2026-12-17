/**
 * An invite opened with a different Google account than the one invited.
 *
 * Google still never makes an account for an email without a live invite (google-guard.ts). A refused
 * sign-in that started on a live member invite link only notes the email Google verified on that invite;
 * an admin confirms it in Settings > Team (`invite.confirmEmail`), which moves the invite to that email,
 * and the person signs in again through the ordinary rule.
 *
 * No network: the real Google provider runs and `fetch` answers Google's JWKS and token endpoints.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { account, auditLog, invite, membership, platformAdmin, user } from "@orrn/db/schema";
import { and, eq } from "drizzle-orm";

import { workersEnv } from "./env-mock";
import { createTestEnv, type TestEnv } from "./harness";

const CLIENT_ID = "orrn-test.apps.googleusercontent.com";
const KID = "orrn-mismatch-kid";
const DAY = 86_400_000;

let env: TestEnv;
let privateKey: CryptoKey;
let nextIdToken = "";
const realFetch = globalThis.fetch;

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const b64json = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));

type Claims = { sub: string; email: string; email_verified?: boolean };
async function idToken(claims: Claims) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64json({ alg: "RS256", kid: KID, typ: "JWT" });
  const body = b64json({ iss: "https://accounts.google.com", aud: CLIENT_ID, iat: now, exp: now + 3600, name: "Google Person", email_verified: true, ...claims });
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(signature))}`;
}

beforeAll(async () => {
  env = await createTestEnv();
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  privateKey = pair.privateKey;
  const jwk = { ...((await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey), kid: KID, alg: "RS256", use: "sig" };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://www.googleapis.com/oauth2/v3/certs")) return Response.json({ keys: [jwk] });
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      return Response.json({ access_token: "test-access", id_token: nextIdToken, expires_in: 3600, token_type: "Bearer", scope: "openid email profile" });
    }
    if (/googleapis\.com|accounts\.google\.com/.test(url)) throw new Error(`unexpected network call in a test: ${url}`);
    return realFetch(input, init);
  }) as typeof fetch;
  workersEnv.GOOGLE_CLIENT_ID = CLIENT_ID;
  workersEnv.GOOGLE_CLIENT_SECRET = "orrn-test-google-secret";
  await import("../src/context");
  (await import("@orrn/auth")).resetAuthForTests();
}, 60_000);

afterAll(async () => {
  globalThis.fetch = realFetch;
  delete workersEnv.GOOGLE_CLIENT_ID;
  delete workersEnv.GOOGLE_CLIENT_SECRET;
  (await import("@orrn/auth")).resetAuthForTests();
  await env.dispose();
});

const unique = (tag: string) => `${tag}.${crypto.randomUUID().slice(0, 8)}@test.orrn`;
const person = (tag: string) => ({ sub: crypto.randomUUID(), email: unique(tag) });
const cookieHeader = (res: Response) =>
  (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie().map((c) => c.slice(0, c.indexOf(";"))).join("; ");

async function sha256(text: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
}

async function makeInvite(over: Partial<typeof invite.$inferInsert> = {}) {
  const companyId = over.companyId ?? (await env.seedCompany()).companyId;
  const id = crypto.randomUUID();
  const token = crypto.randomUUID();
  const email = over.email ?? unique("invited");
  await env.db.insert(invite).values({ id, role: "manager", tokenHash: await sha256(token), expiresAt: new Date(Date.now() + DAY), ...over, companyId, email });
  return { id, token, companyId, email };
}

/** "Continue with Google" in the browser, started from `next` the way google-sign-in.ts starts it. */
async function google(claims: Claims, next?: string) {
  const handler = (await import("@orrn/auth")).createAuth().handler;
  const keep = next ? `next=${encodeURIComponent(next)}` : "";
  const start = await handler(
    new Request("https://api.test/api/auth/sign-in/social", {
      method: "POST",
      headers: { origin: "https://app.test", "content-type": "application/json" },
      body: JSON.stringify({
        provider: "google",
        callbackURL: `https://app.test/login?via=google${keep ? `&${keep}` : ""}`,
        errorCallbackURL: `https://app.test/login${keep ? `?${keep}` : ""}`,
        disableRedirect: true,
      }),
    }),
  );
  expect(start.status).toBe(200);
  const state = new URL(((await start.json()) as { url: string }).url).searchParams.get("state")!;
  nextIdToken = await idToken(claims);
  const res = await handler(
    new Request(`https://api.test/api/auth/callback/google?code=test-code&state=${encodeURIComponent(state)}`, {
      headers: { origin: "https://app.test", cookie: cookieHeader(start) },
    }),
  );
  expect(res.status).toBe(302);
  return new URL(res.headers.get("location")!);
}

const errorOf = (location: URL) => location.searchParams.get("error");
const rowOf = (id: string) => env.db.select().from(invite).where(eq(invite.id, id)).get();
const userByEmail = (email: string) => env.db.select().from(user).where(eq(user.email, email)).get();
/** Who joined this plant through Google (the seeded plant has staff of its own). */
const joined = (companyId: string) =>
  env.db
    .select({ userId: membership.userId, role: membership.role })
    .from(membership)
    .innerJoin(account, and(eq(account.userId, membership.userId), eq(account.providerId, "google")))
    .where(eq(membership.companyId, companyId))
    .all();
const confirmAudit = (id: string) =>
  env.db.select().from(auditLog).where(and(eq(auditLog.action, "member.invite.confirmEmail"), eq(auditLog.subjectId, id))).all();
async function codeOf(promise: Promise<unknown>) {
  try {
    await promise;
    return "OK";
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("a Google account that was not the one invited", () => {
  test("is refused, makes no account, and waits on the invite for an admin", async () => {
    const inv = await makeInvite();
    const other = person("other");
    const back = await google(other, `/invite/${inv.token}`);
    expect(errorOf(back)).toBe("GOOGLE_INVITE_WAITING");
    expect(back.searchParams.get("next")).toBe(`/invite/${inv.token}`);
    expect(await userByEmail(other.email)).toBeUndefined();
    const row = await rowOf(inv.id);
    expect(row).toMatchObject({ email: inv.email, claimEmail: other.email, acceptedAt: null });
    expect(row?.claimAt).toBeInstanceOf(Date);
  });

  test("gets the plain refusal when the invite is dead, for a party, unknown, or not where they started", async () => {
    const dead = [
      await makeInvite({ expiresAt: new Date(Date.now() - 60_000) }),
      await makeInvite({ revokedAt: new Date() }),
      await makeInvite({ acceptedAt: new Date() }),
      await makeInvite({ kind: "portal" }),
    ];
    for (const inv of dead) {
      expect(errorOf(await google(person("other"), `/invite/${inv.token}`))).toBe("GOOGLE_NOT_INVITED");
      expect((await rowOf(inv.id))?.claimEmail).toBeNull();
    }
    expect(errorOf(await google(person("other"), `/invite/${crypto.randomUUID()}`))).toBe("GOOGLE_NOT_INVITED");
    expect(errorOf(await google(person("other"), "/today"))).toBe("GOOGLE_NOT_INVITED");
    expect(errorOf(await google(person("other")))).toBe("GOOGLE_NOT_INVITED");
  }, 30_000);

  test("an email Google has not verified is never noted", async () => {
    const inv = await makeInvite();
    expect(errorOf(await google({ ...person("other"), email_verified: false }, `/invite/${inv.token}`))).toBe("GOOGLE_EMAIL_NOT_VERIFIED");
    expect((await rowOf(inv.id))?.claimEmail).toBeNull();
  });

  test("waiting lets nobody in: trying again before an admin confirms is refused again", async () => {
    const inv = await makeInvite();
    const other = person("other");
    await google(other, `/invite/${inv.token}`);
    expect(errorOf(await google(other, `/invite/${inv.token}`))).toBe("GOOGLE_INVITE_WAITING");
    expect(await userByEmail(other.email)).toBeUndefined();
    expect(await joined(inv.companyId)).toHaveLength(0);
  }, 30_000);
});

describe("invite.confirmEmail", () => {
  test("confirmed: the same Google account then joins once, with the invited role, and the first email no longer can", async () => {
    const inv = await makeInvite();
    const other = person("other");
    await google(other, `/invite/${inv.token}`);
    await env.caller({ role: "admin", companyId: inv.companyId }).invite.confirmEmail({ inviteId: inv.id, email: other.email });
    expect(await rowOf(inv.id)).toMatchObject({ email: other.email, claimEmail: null, claimAt: null, role: "manager" });
    const audits = await confirmAudit(inv.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.meta).toMatchObject({ email: other.email, invitedEmail: inv.email, role: "manager" });

    expect(errorOf(await google({ sub: crypto.randomUUID(), email: inv.email }))).toBe("GOOGLE_NOT_INVITED");
    expect(errorOf(await google(other, `/invite/${inv.token}`))).toBeNull();
    const made = await userByEmail(other.email);
    expect(await joined(inv.companyId)).toEqual([{ userId: made!.id, role: "manager" }]);
    expect((await env.db.select().from(account).where(eq(account.userId, made!.id)).all()).map((a) => [a.providerId, a.accountId])).toEqual([["google", other.sub]]);
    // Used: a third account gets nothing from the same link.
    expect(errorOf(await google(person("third"), `/invite/${inv.token}`))).toBe("GOOGLE_NOT_INVITED");
  }, 30_000);

  test("a double tap answers the same and writes one audit row", async () => {
    const inv = await makeInvite({ claimEmail: "twice@test.orrn", claimAt: new Date() });
    const admin = env.caller({ role: "admin", companyId: inv.companyId });
    await admin.invite.confirmEmail({ inviteId: inv.id, email: "twice@test.orrn" });
    await admin.invite.confirmEmail({ inviteId: inv.id, email: "twice@test.orrn" });
    expect(await confirmAudit(inv.id)).toHaveLength(1);
  });

  test("only the email the admin saw is confirmed: another account that came after is a conflict", async () => {
    const inv = await makeInvite({ claimEmail: "second@test.orrn", claimAt: new Date() });
    const admin = env.caller({ role: "admin", companyId: inv.companyId });
    expect(await codeOf(admin.invite.confirmEmail({ inviteId: inv.id, email: "first@test.orrn" }))).toBe("CONFLICT");
    expect(await rowOf(inv.id)).toMatchObject({ email: inv.email, claimEmail: "second@test.orrn" });
    expect(await confirmAudit(inv.id)).toHaveLength(0);
  });

  test("not for another plant, a role that cannot invite, or an owner invite confirmed by an admin", async () => {
    const claim = { claimEmail: "claimed@test.orrn", claimAt: new Date() };
    const inv = await makeInvite(claim);
    const input = { inviteId: inv.id, email: claim.claimEmail };
    const elsewhere = (await env.seedCompany()).companyId;
    expect(await codeOf(env.caller({ role: "owner", companyId: elsewhere }).invite.confirmEmail(input))).toBe("NOT_FOUND");
    expect(await codeOf(env.caller({ role: "manager", companyId: inv.companyId }).invite.confirmEmail(input))).toBe("FORBIDDEN");
    expect((await rowOf(inv.id))?.email).toBe(inv.email);

    const owners = await makeInvite({ ...claim, role: "owner" });
    const ownerInput = { inviteId: owners.id, email: claim.claimEmail };
    expect(await codeOf(env.caller({ role: "admin", companyId: owners.companyId }).invite.confirmEmail(ownerInput))).toBe("FORBIDDEN");
    expect(await codeOf(env.caller({ role: "owner", companyId: owners.companyId }).invite.confirmEmail(ownerInput))).toBe("OK");
  });

  test("a dead invite, or an email already in the plant, is refused", async () => {
    const claim = { claimEmail: "late@test.orrn", claimAt: new Date() };
    for (const over of [{ expiresAt: new Date(Date.now() - 1000) }, { revokedAt: new Date() }, { acceptedAt: new Date() }]) {
      const inv = await makeInvite({ ...claim, ...over });
      const admin = env.caller({ role: "admin", companyId: inv.companyId });
      expect(await codeOf(admin.invite.confirmEmail({ inviteId: inv.id, email: claim.claimEmail }))).toBe("BAD_REQUEST");
      expect((await rowOf(inv.id))?.email).toBe(inv.email);
    }
    const here = unique("here");
    const inv = await makeInvite({ claimEmail: here, claimAt: new Date() });
    const id = crypto.randomUUID();
    await env.db.insert(user).values({ id, name: "Here", email: here } as never);
    await env.db.insert(membership).values({ id: crypto.randomUUID(), userId: id, companyId: inv.companyId, role: "viewer" });
    expect(await codeOf(env.caller({ role: "admin", companyId: inv.companyId }).invite.confirmEmail({ inviteId: inv.id, email: here }))).toBe("BAD_REQUEST");
  });

  test("sending the invite again drops the waiting email with the old link", async () => {
    const inv = await makeInvite({ claimEmail: "old-link@test.orrn", claimAt: new Date() });
    await env.caller({ role: "admin", companyId: inv.companyId }).invite.resend({ inviteId: inv.id });
    expect(await rowOf(inv.id)).toMatchObject({ claimEmail: null, claimAt: null });
  });

  test("Godseye staff opening an invite with Google are refused as staff and never noted", async () => {
    const staff = person("staff");
    const id = crypto.randomUUID();
    await env.db.insert(user).values({ id, name: "Staff", email: staff.email, emailVerified: true } as never);
    await env.db.insert(platformAdmin).values({ userId: id, role: "support" });
    const inv = await makeInvite();
    expect(errorOf(await google(staff, `/invite/${inv.token}`))).toBe("GOOGLE_NOT_FOR_STAFF");
    expect((await rowOf(inv.id))?.claimEmail).toBeNull();
  });
});

describe("after a confirm, the old link holder has no way in", () => {
  const PASSWORD = "link-holder-password-1";
  const confirm = (inv: { id: string; companyId: string }, email: string) =>
    env.caller({ role: "owner", companyId: inv.companyId }).invite.confirmEmail({ inviteId: inv.id, email });
  const claimed = async () => {
    const claimEmail = unique("claimed");
    return { claimEmail, inv: await makeInvite({ claimEmail, claimAt: new Date() }) };
  };
  async function signUp(email: string, inviteToken: string) {
    const handler = (await import("@orrn/auth")).createAuth().handler;
    return handler(
      new Request("https://api.test/api/auth/sign-up/email", {
        method: "POST",
        headers: { origin: "https://app.test", "content-type": "application/json" },
        body: JSON.stringify({ name: "Link Holder", email, password: PASSWORD, inviteToken }),
      }),
    );
  }

  test("a password sign-up with the confirmed email and the link is refused, and says the same for a wrong guess", async () => {
    const { inv, claimEmail } = await claimed();
    await confirm(inv, claimEmail);
    for (const email of [claimEmail, unique("guess")]) {
      const res = await signUp(email, inv.token);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code?: string }).code).toBe("SIGN_UP_INVITE_GOOGLE_ONLY");
      expect(await userByEmail(email)).toBeUndefined();
    }
  }, 30_000);

  test("an account on the confirmed email that never proved its mailbox cannot accept; a proven one can", async () => {
    const { inv, claimEmail } = await claimed();
    const id = crypto.randomUUID();
    await env.db.insert(user).values({ id, name: "Unproven", email: claimEmail, emailVerified: false } as never);
    await confirm(inv, claimEmail);
    const accept = () => env.callerForUser(id).invite.acceptByToken({ token: inv.token });
    // Its own code, not the "different email" one: the email is right, the way in is not.
    expect(await codeOf(accept())).toBe("PRECONDITION_FAILED");
    expect((await rowOf(inv.id))?.acceptedAt).toBeNull();
    await env.db.update(user).set({ emailVerified: true }).where(eq(user.id, id));
    expect(await codeOf(accept())).toBe("OK");
  });

  test("the old link cannot put another email on a confirmed invite", async () => {
    const { inv, claimEmail } = await claimed();
    await confirm(inv, claimEmail);
    expect(errorOf(await google({ sub: crypto.randomUUID(), email: inv.email }, `/invite/${inv.token}`))).toBe("GOOGLE_NOT_INVITED");
    expect(await rowOf(inv.id)).toMatchObject({ email: claimEmail, claimEmail: null });
  }, 30_000);

  test("sending a confirmed invite again makes a new link that takes a password; the old one is dead", async () => {
    const { inv, claimEmail } = await claimed();
    await confirm(inv, claimEmail);
    const { link } = await env.caller({ role: "owner", companyId: inv.companyId }).invite.resend({ inviteId: inv.id });
    const old = await signUp(claimEmail, inv.token);
    expect(((await old.json()) as { code?: string }).code).toBe("SIGN_UP_INVITE_NOT_VALID");
    expect((await signUp(claimEmail, link.split("/invite/")[1]!)).status).toBe(200);
  }, 30_000);

  test("an accept by the first email that read the invite before the confirm does not land", async () => {
    const { inv, claimEmail } = await claimed();
    const id = crypto.randomUUID();
    await env.db.insert(user).values({ id, name: "First", email: inv.email, emailVerified: true } as never);
    env.beforeNextBatch(() => confirm(inv, claimEmail));
    expect(await codeOf(env.callerForUser(id).invite.acceptByToken({ token: inv.token }))).toBe("BAD_REQUEST");
    expect(await rowOf(inv.id)).toMatchObject({ email: claimEmail, acceptedAt: null });
    expect(await env.db.select().from(membership).where(eq(membership.userId, id)).all()).toHaveLength(0);
  });

  test("a resend that read the invite before the confirm changes nothing and mails nobody", async () => {
    const { inv, claimEmail } = await claimed();
    const before = (await rowOf(inv.id))!.tokenHash;
    env.beforeNextBatch(() => confirm(inv, claimEmail));
    expect(await codeOf(env.caller({ role: "owner", companyId: inv.companyId }).invite.resend({ inviteId: inv.id }))).toBe("BAD_REQUEST");
    expect(await rowOf(inv.id)).toMatchObject({ email: claimEmail, tokenHash: before });
  });

  test("a claim, revoke or resend that lands between the confirm's read and its write wins", async () => {
    const changes: ((id: string) => Promise<unknown>)[] = [
      (id) => env.db.update(invite).set({ claimEmail: "newer@test.orrn" }).where(eq(invite.id, id)),
      (id) => env.db.update(invite).set({ revokedAt: new Date() }).where(eq(invite.id, id)),
      (id) => env.db.update(invite).set({ tokenHash: crypto.randomUUID() }).where(eq(invite.id, id)),
      (id) => env.db.update(invite).set({ acceptedAt: new Date() }).where(eq(invite.id, id)),
    ];
    for (const change of changes) {
      const { inv, claimEmail } = await claimed();
      env.beforeNextBatch(() => change(inv.id));
      expect(await codeOf(confirm(inv, claimEmail))).toBe("CONFLICT");
      expect((await rowOf(inv.id))?.email).toBe(inv.email);
      expect(await confirmAudit(inv.id)).toHaveLength(0);
    }
  }, 30_000);
});

test("invite.list shows the email waiting on an owner invite to owners only, who alone can confirm it", async () => {
  const claimEmail = unique("co-owner");
  const inv = await makeInvite({ role: "owner", claimEmail, claimAt: new Date() });
  const seen = async (role: "owner" | "admin") => (await env.caller({ role, companyId: inv.companyId }).invite.list()).find((i) => i.id === inv.id)?.claimEmail;
  expect(await seen("owner")).toBe(claimEmail);
  expect(await seen("admin")).toBeNull();
});

test("invite.list never hands out the token hash, and the waiting email only to a role that can invite", async () => {
  const claimEmail = unique("private");
  const inv = await makeInvite({ claimEmail, claimAt: new Date() });
  const seen = async (role: "admin" | "viewer") => (await env.caller({ role, companyId: inv.companyId }).invite.list()).find((i) => i.id === inv.id)!;
  expect(await seen("admin")).toMatchObject({ email: inv.email, claimEmail });
  expect(await seen("viewer")).toMatchObject({ email: inv.email, claimEmail: null });
  expect(Object.keys(await seen("admin"))).not.toContain("tokenHash");
});
