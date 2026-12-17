import { describe, expect, test } from "bun:test";

import { PL_PARTS, plHideFor, plSameParts, plWithPart, readPlHide } from "./packingListParts";

describe("the saved choice of what a packing list prints", () => {
  test("reads only known parts, in the list's order, once each; anything else is no choice", () => {
    expect(readPlHide(["notes", "poNumbers", "notes", "somethingOld"])).toEqual(["notes", "poNumbers"]);
    expect(readPlHide(["dispatchNumber", "companyDetails"])).toEqual(["companyDetails", "dispatchNumber"]);
    expect(readPlHide([])).toEqual([]);
    for (const none of [null, undefined, "notes", {}, 3]) expect(readPlHide(none)).toBeNull();
  });

  test("this dispatch's choice wins, then the client's default, then the full list", () => {
    expect(plHideFor({ own: ["notes"], customer: ["poNumbers"] })).toEqual({ hide: ["notes"], source: "own" });
    expect(plHideFor({ own: null, customer: ["poNumbers"] })).toEqual({ hide: ["poNumbers"], source: "customer" });
    expect(plHideFor({ own: null, customer: null })).toEqual({ hide: [], source: "full" });
    // "Print everything" is a choice too: it beats a client default that leaves parts out.
    expect(plHideFor({ own: [], customer: ["poNumbers"] })).toEqual({ hide: [], source: "own" });
  });

  test("turning a part on and off keeps the others, in the list's order", () => {
    expect(plWithPart(["notes"], "companyDetails", false)).toEqual(["companyDetails", "notes"]);
    expect(plWithPart(["companyDetails", "notes"], "notes", true)).toEqual(["companyDetails"]);
    expect(plWithPart(["notes"], "notes", false)).toEqual(["notes"]);
    expect(plSameParts(["notes", "poNumbers"], ["poNumbers", "notes"])).toBe(true);
    expect(plSameParts(["notes"], [])).toBe(false);
  });

  test("the PO number and the dispatch number are their own parts", () => {
    expect(PL_PARTS).toContain("poNumbers");
    expect(PL_PARTS).toContain("dispatchNumber");
  });
});
