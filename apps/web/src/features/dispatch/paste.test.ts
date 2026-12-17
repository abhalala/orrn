import { describe, expect, test } from "bun:test";

import type { AddBundlesReport } from "@/features/scan/scan-outcome";

import { PASTE_CHUNK, addInChunks, askedCodes, emptyReport, reportTotal, withPicked } from "./paste";

const serials = (n: number) => Array.from({ length: n }, (_, i) => `26I${4000 + i}`);

describe("addInChunks", () => {
  test("sends at most 100 serials per request (the server and D1 limit) and merges the reports", async () => {
    const calls: string[][] = [];
    const progress: [number, number][] = [];
    const result = await addInChunks(
      serials(250),
      async (chunk) => {
        calls.push(chunk);
        return { ...emptyReport(), added: chunk.slice(0, -1), alreadyInDispatch: chunk.slice(-1) };
      },
      (done, total) => progress.push([done, total]),
    );
    expect(PASTE_CHUNK).toBe(100);
    expect(calls.map((c) => c.length)).toEqual([100, 100, 50]);
    expect(result.error).toBeUndefined();
    expect(result.report.added).toHaveLength(247);
    expect(result.report.alreadyInDispatch).toHaveLength(3);
    expect(progress).toEqual([
      [0, 250],
      [100, 250],
      [200, 250],
      [250, 250],
    ]);
  });

  test("a failed chunk keeps what earlier chunks added and reports the error", async () => {
    let n = 0;
    const boom = new Error("network");
    const result = await addInChunks(serials(150), async (chunk) => {
      n += 1;
      if (n === 2) throw boom;
      return { ...emptyReport(), added: chunk };
    });
    expect(result.report.added).toHaveLength(100);
    expect(result.error).toBe(boom);
    expect(result.unsent).toHaveLength(50);
  });

  test("nothing to send sends nothing", async () => {
    let called = false;
    const result = await addInChunks([], async () => {
      called = true;
      return emptyReport();
    });
    expect(called).toBe(false);
    expect(reportTotal(result.report)).toBe(0);
  });
});

describe("reportTotal", () => {
  test("counts every serial in a report", () => {
    const r: AddBundlesReport = {
      added: ["A", "B"],
      alreadyInDispatch: ["C"],
      notFound: ["D"],
      unavailable: [{ serial: "E", reason: "Bundle is void", code: "void", status: "void", heldBy: null }],
    };
    expect(reportTotal(r)).toBe(5);
  });
});

describe("a pasted number two bundles share", () => {
  const choice = (bundleId: string, status: "available" | "dispatched") => ({
    bundleId, number: `c-${bundleId}`, serial: "26A7", year: 2026, section: "R D1", weightG: 1_000, pieces: 2, lengthMm: 3_658, packedAt: 0, status,
  });
  const asked = {
    ...emptyReport(),
    added: ["26A1"],
    notFound: ["26A7", "26A99"],
    refused: [{ serial: "26A7", code: "ambiguous" as const, reason: "", heldBy: null, customerName: null, candidates: ["c-a", "c-b"], choices: [choice("a", "available"), choice("b", "dispatched")] }],
  } as unknown as Parameters<typeof withPicked>[0];

  test("asks, and the picked bundle takes the question's place", () => {
    expect([...askedCodes(asked)]).toEqual(["26A7"]);
    const next = withPicked(asked, "26A7", { ...emptyReport(), added: ["26A7"] });
    expect(next).toMatchObject({ added: ["26A1", "26A7"], notFound: ["26A99"], refused: [] });
    expect(askedCodes(next).size).toBe(0);
  });

  test("picking the sold one shows why it was refused", () => {
    const sold = { serial: "26A7", code: "dispatched", reason: "", status: "dispatched", heldBy: null };
    const next = withPicked(asked, "26A7", { ...emptyReport(), unavailable: [sold] } as unknown as Parameters<typeof withPicked>[2]);
    expect(next.unavailable.map((u) => [u.serial, u.code])).toEqual([["26A7", "dispatched"]]);
    expect(next.notFound).toEqual(["26A99"]);
  });
});
