import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { emptyReport, splitAsked } from "../features/dispatch/paste";
import { addOutcome, blockOf, unavailableMessage, type AddBundlesReport, type RefusedRow } from "../features/scan/outcome";
import { bundleHref, bundlesOf, choiceCode, choiceStatus, numberQuestion } from "../features/scan/scan-flow";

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

describe("a number that is on two bundles and is also a section and its die", () => {
  const dies = [
    { kind: "die", id: "copy-1", code: "90001-1" },
    { kind: "section", id: "section-2", code: "90001-1" },
  ];
  const shared = choices.map((c) => ({ ...c, serial: "90001-1" }));

  test("asks both questions at once: every bundle and every die is listed", () => {
    const q = numberQuestion(bundlesOf({ kind: "ambiguous", candidates: shared }), dies);
    expect(q).toEqual({ key: "dieRoom.lookup.title", dies, bundles: shared });
    // A picked bundle still goes by its own code, so the same question is not asked again.
    expect(q.bundles!.map((b) => choiceCode(b, "90001-1"))).toEqual(["c-live", "c-sold"]);
  });

  test("one bundle beside the dies is listed too", () => {
    const one = bundlesOf({ kind: "bundle", number: "90001-1", bundleId: "id-live" });
    expect(numberQuestion(one, dies).bundles).toEqual([{ bundleId: "id-live", number: "90001-1", year: 0 }]);
  });

  test("a number that hits one case only asks that question", () => {
    expect(numberQuestion(shared, [])).toEqual({ key: "scan.ambiguous", dies: null, bundles: shared });
    expect(numberQuestion(bundlesOf({ kind: "not_found" }), dies)).toEqual({ key: "dieRoom.lookup.title", dies, bundles: null });
  });

  test("the scan tab asks this way from the bundle lookup and from the die lookup, and a pick clears both lists", () => {
    const scan = read("features/scan/scan-view.tsx");
    expect(scan).toMatch(/ask\(id, serial, target\.candidates, orDie && mayBeDieNumber\(serial\) \? await findDies\(serial\) : \[\]\)/);
    expect(scan).toMatch(/ask\(id, code, bundlesOf\(hit\), matches\)/);
    expect(scan.match(/setCandidates\(null\);\s+setDieChoices\(null\);/g)!.length).toBeGreaterThanOrEqual(4);
  });
});
