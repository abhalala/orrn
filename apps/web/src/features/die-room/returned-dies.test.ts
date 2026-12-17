import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createI18n } from "@orrn/i18n";

import { pressErrorView } from "../press/errors";
import { needsDieNumber } from "./copy-fields";

const read = (f: string) => readFileSync(join(import.meta.dir, "..", f), "utf8");

/**
 * The server leaves a die that went back to its party out of `dieInstance.list` / `die.get`, and calls it retired
 * in `dieInstance.get`, unless the caller says it knows that status. Every screen that shows dies must ask.
 */
describe("dies back with their party", () => {
  test("screens that show or name a die ask for them", () => {
    for (const f of [
      "die-room/copy-card.tsx",
      "die-room/lift-panel.tsx",
      "die-room/section-detail.tsx",
      "die-room/pickers.tsx",
      "masters/die-copies-page.tsx",
      "masters/die-copy-sheet.tsx",
      "masters/hub-page.tsx",
      "orders/order-detail-page.tsx",
      "pack/use-pack-server.ts",
    ]) {
      expect({ f, asks: read(f).includes("includeReturned: true") }).toEqual({ f, asks: true });
    }
  });

  test("screens that pick a die to press do not", () => {
    for (const f of ["press/late-entry-sheet.tsx", "orders/components/pickers.tsx"]) expect(read(f)).not.toContain("includeReturned");
  });
});

describe("a customer's die whose owner is not filled in", () => {
  const { t } = createI18n("en");
  test("the press says so, never a blank name", () => {
    const error = { message: "x", data: { code: "FORBIDDEN", meta: { ownerName: null, ownerUnknown: true } } };
    expect(pressErrorView(t, error).text).toBe("This die belongs to a customer whose name is not filled in");
  });

  test("no screen says 'belongs to' with an empty name", () => {
    for (const f of ["die-room/issues-page.tsx", "orders/components/other-lines.tsx"]) expect(read(f)).not.toContain('ownerName ?? ""');
  });
});

describe("the number box", () => {
  test("only a plant that types its numbers sees it", () => {
    expect(needsDieNumber(undefined)).toBe(false);
    expect(needsDieNumber({ naming: "oblique", code: "12170-3" })).toBe(false);
    expect(needsDieNumber({ naming: "typed", code: null })).toBe(true);
  });
});
