import { describe, expect, test } from "bun:test";

import type { Me } from "./me";
import { homeFor, homeTarget } from "./home";

function me(over: Partial<Me> & { user?: Partial<Me["user"]> } = {}): Me {
  const { user, ...rest } = over;
  return {
    user: { id: "u1", name: "U", email: "u@orrn.local", onboardingCompleted: true, mustChangePassword: false, ...user },
    company: { id: "c1", name: "Co", slug: "co", status: "active", plan: "growth", role: "owner" },
    isPlatformAdmin: false,
    platformRole: null,
    impersonation: null,
    ...rest,
  } as Me;
}

describe("homeFor", () => {
  test("tenant member with onboarding done lands on /today", () => {
    expect(homeFor(me())).toBe("/today");
    expect(homeFor(me({ company: { ...me().company!, role: "viewer" } }))).toBe("/today");
  });

  test("a temporary PIN holds them at /welcome, with a plant or without", () => {
    const user = { ...me().user, pinSession: true, mustChangePin: true };
    expect(homeFor(me({ user }))).toBe("/welcome");
    expect(homeFor(me({ user, company: null }))).toBe("/welcome");
  });

  test("platform staff without a company land on /admin, not /no-access", () => {
    expect(homeFor(me({ company: null, isPlatformAdmin: true, platformRole: "owner" as never }))).toBe("/admin");
  });

  test("user with no company and no staff role lands on /no-access", () => {
    expect(homeFor(me({ company: null }))).toBe("/no-access");
  });

  test("outstanding steps send the user to /welcome", () => {
    expect(homeFor(me({ user: { mustChangePassword: true } }))).toBe("/welcome");
    expect(homeFor(me({ user: { onboardingCompleted: false } }))).toBe("/welcome");
    expect(
      homeFor(me({ company: null, isPlatformAdmin: true, platformRole: "owner" as never, user: { mustChangePassword: true } })),
    ).toBe("/welcome");
  });

  test("an account with no password goes to /welcome to set one, even when set up", () => {
    // Magic-link accounts: once the session ends there is no other way back in.
    expect(homeFor(me({ user: { hasPassword: false } }))).toBe("/welcome");
    expect(homeFor(me({ company: null, user: { hasPassword: false } }))).toBe("/welcome");
    expect(homeFor(me({ user: { hasPassword: true } }))).toBe("/today");
  });

  test("an impersonating admin lands on /today regardless of own onboarding", () => {
    expect(
      homeFor(
        me({
          isPlatformAdmin: true,
          platformRole: "owner" as never,
          user: { onboardingCompleted: false },
          impersonation: { actorUserId: "u1", companyId: "c1", grantId: "g1", expiresAt: "2099-01-01T00:00:00.000Z" },
        }),
      ),
    ).toBe("/today");
  });
});

describe("homeTarget", () => {
  test("is where homeFor says, /welcome included", () => {
    expect(homeTarget(me())).toBe("/today");
    expect(homeTarget(me({ user: { mustChangePassword: true } }))).toBe("/welcome");
    expect(homeTarget(me({ user: { onboardingCompleted: false } }))).toBe("/welcome");
    expect(homeTarget(me({ company: null }))).toBe("/no-access");
  });
});

describe("homeFor: several plants (plan 2026-11-18, Task 9)", () => {
  const two = {
    memberships: [
      { companyId: "c1", name: "Co", role: "owner" as const, setupPending: false },
      { companyId: "c2", name: "Other", role: "packer" as const, setupPending: true },
    ],
  };

  test("nothing picked since this sign-in: /choose-plant", () => {
    expect(homeFor(me(two))).toBe("/choose-plant");
    expect(homeFor(me(two), false)).toBe("/choose-plant");
  });

  test("picked: the plant's own home", () => {
    expect(homeFor(me(two), true)).toBe("/today");
    expect(homeFor(me({ ...two, company: { ...me().company!, setupPending: true } }), true)).toBe("/welcome");
  });

  test("a password chore comes before the picker; impersonating never sees it", () => {
    expect(homeFor(me({ ...two, user: { mustChangePassword: true } }))).toBe("/welcome");
    const grant = { actorUserId: "u1", companyId: "c1", grantId: "g1", expiresAt: "2099-01-01T00:00:00.000Z" };
    expect(homeFor(me({ ...two, impersonation: grant, isPlatformAdmin: true, platformRole: "owner" as never }))).toBe("/today");
  });

  test("a plant that requires secure sign-in, without a strong method: /welcome", () => {
    const strict = { ...me().company!, requireStrongSignIn: true, setupPending: false };
    expect(homeFor(me({ company: strict }))).toBe("/welcome");
    expect(homeFor(me({ company: strict, user: { hasGoogle: true } }))).toBe("/today");
  });
});
