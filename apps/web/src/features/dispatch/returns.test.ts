import { createI18n } from "@orrn/i18n";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { returnErrorText, returnProblem, togglePicked, type ReturnBundle } from "./returns";

const { t } = createI18n("en");
const err = (code: string, message: string) => ({ message, data: { code } });
const day = (ymd: string) => `day ${ymd}`;
const days = { leftOn: "2026-11-02", today: "2026-11-05" };

describe("returnProblem", () => {
  const ok = { picked: 2, returnedOn: "2026-11-04", reason: "Wrong length" };
  test("a complete form has no problem, on the day it left and today too", () => {
    expect(returnProblem(ok, days)).toBeNull();
    expect(returnProblem({ ...ok, returnedOn: "2026-11-02" }, days)).toBeNull();
    expect(returnProblem({ ...ok, returnedOn: "2026-11-05" }, days)).toBeNull();
  });
  test("names the first thing that is missing", () => {
    expect(returnProblem({ ...ok, picked: 0, reason: "" }, days)).toEqual({ field: "bundles", key: "dispatch.returns.errors.pick" });
    expect(returnProblem({ ...ok, picked: 501 }, days)?.key).toBe("dispatch.returns.errors.tooMany");
    expect(returnProblem({ ...ok, returnedOn: "" }, days)?.key).toBe("dispatch.returns.errors.noDate");
    expect(returnProblem({ ...ok, returnedOn: "2026-11-06" }, days)?.key).toBe("dispatch.returns.errors.future");
    expect(returnProblem({ ...ok, returnedOn: "2026-11-01" }, days)?.key).toBe("dispatch.returns.errors.beforeLeft");
    expect(returnProblem({ ...ok, reason: " a " }, days)).toEqual({ field: "reason", key: "dispatch.returns.errors.noReason" });
  });
});

test("ticking twice takes the bundle off again", () => {
  const b: ReturnBundle = { bundleId: "b1", serial: "T-1", weightG: 1000 };
  const once = togglePicked(new Map(), b);
  expect([...once.keys()]).toEqual(["b1"]);
  expect(togglePicked(once, b).size).toBe(0);
});

describe("returnErrorText", () => {
  test("says why an undo is refused, with the bundles", () => {
    expect(returnErrorText(t, err("BAD_REQUEST", "Cannot undo. On another dispatch since: T-1, T-2"), day)).toBe("Can't undo. On another dispatch since: T-1, T-2");
    expect(returnErrorText(t, err("BAD_REQUEST", "Cannot undo. Held for an order, release first: T-1, T-2, T-3, T-4, T-5 and 3 more"), day)).toBe(
      "Can't undo. Held for an order, release first: T-1, T-2, T-3, T-4, T-5 +3",
    );
  });
  test("the day before the truck left is said in the plant's date", () => {
    expect(returnErrorText(t, err("BAD_REQUEST", "This dispatch left on 2026-11-02; a return cannot be before that"), day)).toBe(
      "The truck left on day 2026-11-02. The return can't be before that.",
    );
  });

  /** Every sentence the server can refuse with has words here; a new one fails until it is mapped. */
  test("every refusal of the server is mapped", () => {
    const src = readFileSync(join(import.meta.dir, "../../../../../packages/server/src/routers/dispatchReturn.ts"), "utf8");
    const generic = t("errors.generic");
    const said: string[] = [];
    for (const m of src.matchAll(/(?:bad\(|message: )(["`])(.+?)\1/g)) said.push(m[2]!.replace(/\$\{leftOn\}/g, "2026-11-02").replace(/\$\{.+\}/g, "T-1"));
    for (const m of src.matchAll(/, "([^"]+)"\);$/gm)) if (m[0]!.length > 0 && /refuse/.test(src.slice(src.lastIndexOf("\n", m.index!), m.index!))) said.push(`Cannot undo. ${m[1]}: T-1`);
    const changed = /const CHANGED = "(.+)";/.exec(src)![1]!;
    said.push(changed);
    expect(said.length).toBeGreaterThan(14);
    const unmapped = said.filter((s) => !/not found$|^Cannot undo\. T-1/i.test(s) && returnErrorText(t, err("BAD_REQUEST", s), day) === generic);
    expect(unmapped).toEqual([]);
  });
});
