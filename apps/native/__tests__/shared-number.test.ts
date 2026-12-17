import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { emptyReport, splitAsked } from "../features/dispatch/paste";
import { addOutcome, blockOf, unavailableMessage, type AddBundlesReport, type RefusedRow } from "../features/scan/outcome";
import { bundleHref, choiceCode, choiceStatus } from "../features/scan/scan-flow";

const read = (f: string) => readFileSync(join(import.meta.dir, "..", f), "utf8");

// A sold bundle and one in stock with the same printed number: each has its own code.
const choice = (bundleId: string, number: string, status: "available" | "dispatched") => ({
  bundleId,
  number,
  serial: "26A7",
  year: 2026,
  section: "PATTI 101",
  weightG: 20_000,
  pieces: 5,
  lengthMm: 3658,
  packedAt: 0,
  status,
});
const choices = [choice("id-live", "c-live", "available"), choice("id-sold", "c-sold", "dispatched")];
const refused: RefusedRow = { serial: "26A7", code: "ambiguous", reason: "", heldBy: null, customerName: null, candidates: ["c-live", "c-sold"], choices };
const report: AddBundlesReport = { ...emptyReport(), added: ["26A1"], notFound: ["26A7", "26A99"], refused: [refused] };

describe("a bundle number two bundles share", () => {
  test("the refusal says the printed number once, never the codes that open each", () => {
    expect(unavailableMessage(blockOf(report, "26A7")!)).toEqual({ key: "scan.continuous.ambiguous", vars: { numbers: "26A7" } });
    expect(addOutcome({ ...emptyReport(), refused: [refused] }, "26A7")).toMatchObject({ kind: "rejected", code: "ambiguous", choices });
  });

  test("an older server without the facts still lists its numbers", () => {
    const { choices: _none, ...old } = { ...refused, candidates: ["25J5", "24J5"] };
    expect(unavailableMessage(blockOf({ ...emptyReport(), refused: [old] }, "26A7")!).vars).toEqual({ numbers: "25J5, 24J5" });
  });

  test("a pick sends a code that names that bundle alone", () => {
    expect(choiceCode(choices[0]!, "26a7")).toBe("c-live");
    expect(choiceCode({ bundleId: "id-x", number: "26A7" }, " 26a7 ")).toBe("id-x");
  });

  test("a list opens the bundle by its id, under its printed number", () => {
    expect(bundleHref({ id: "id-live", serial: "26A7" })).toBe("/b/26A7?id=id-live");
    for (const f of ["features/stock/bundle-list.tsx", "features/dispatch/group-card.tsx", "app/(tabs)/pack/[id].tsx"]) {
      expect(read(f)).not.toMatch(/params: \{ serial: b\.serial \}|encodeURIComponent\(r\.serial\)/);
    }
  });

  test("in stock and sold are said in words, in every status", () => {
    expect(choiceStatus("available")).toEqual({ key: "scan.choice.inStock", tone: "green" });
    expect(choiceStatus("dispatched")).toEqual({ key: "scan.choice.sold", tone: "neutral" });
    expect(choiceStatus("void")).toEqual({ key: "status.bundle.void", tone: "red" });
  });

  test("a paste reports it as several bundles, not as not found", () => {
    const { report: rest, ambiguous } = splitAsked(report);
    expect(ambiguous).toEqual(["26A7"]);
    expect(rest).toMatchObject({ added: ["26A1"], notFound: ["26A99"], unavailable: [] });
    expect(splitAsked(emptyReport()).ambiguous).toEqual([]);
  });
});
