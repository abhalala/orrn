import { describe, expect, test } from "bun:test";

import { needsPassword } from "@/shared/lib/home";

import { operatorPinErrorKey } from "./operator-pin-errors";

describe("operator PIN", () => {
  test("a refusal names the field to correct", () => {
    const refused = (code: string, reason?: string) => operatorPinErrorKey({ data: { code, meta: reason ? { reason } : null } });
    expect(refused("BAD_REQUEST", "PIN_WEAK")).toBe("settings.team.pin.weak");
    expect(refused("CONFLICT", "USERNAME_TAKEN")).toBe("settings.team.pin.taken");
    expect(refused("FORBIDDEN", "PHONE_SESSION_REFUSED")).toBe("auth.errors.phoneSessionNoAccess");
    expect(refused("PRECONDITION_FAILED")).toBe("settings.team.pin.cannot");
    expect(operatorPinErrorKey(new Error("x"))).toBe("errors.generic");
  });

  test("an operator with only a PIN is not asked to set a password", () => {
    const me = (pinSession: boolean) => ({ user: { id: "u", name: "A", email: "a", hasPassword: false, pinSession } }) as never;
    expect(needsPassword(me(true))).toBe(false);
    expect(needsPassword(me(false))).toBe(true);
  });
});
