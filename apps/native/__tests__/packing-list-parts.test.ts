import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { PL_PARTS, plPartChoices } from "../../../packages/documents/src/packing-list/parts";
import { letterheadSnapshot, unlabelled } from "../../../packages/documents/src/packing-list/fixtures";
import { toPlSnapshot } from "../features/dispatch/packing-list";

/** The phone's own share functions, with the device modules answering in place of a phone. */
let html = "";
let workbook = "";
const shared: string[] = [];
mock.module("expo-print", () => ({
  printToFileAsync: async (o: { html: string }) => {
    html = o.html;
    return { uri: "file:///cache/print.pdf" };
  },
}));
mock.module("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  EncodingType: { Base64: "base64" },
  deleteAsync: async () => {},
  moveAsync: async () => {},
  writeAsStringAsync: async (_uri: string, data: string) => {
    workbook = data;
  },
}));
mock.module("expo-sharing", () => ({ isAvailableAsync: async () => true, shareAsync: async (uri: string) => void shared.push(uri) }));

const { plShareCode, sharePackingListPdf, sharePackingListXlsx } = await import("../lib/packing-list-export");

/** Every file inside the workbook, cells and properties: the Excel writer stores them uncompressed. */
const workbookText = () => Buffer.from(workbook, "base64").toString("utf8");

describe("sharing a packing list from the phone with parts left out", () => {
  const PL_NO = "TM/PL/2026-27/14";
  const lists = [
    // Lists stored with the plant's letterhead, and the older ones with its name alone.
    { raw: { ...letterheadSnapshot(), items: unlabelled.items }, company: "Testmetal", customer: "Sample Traders" },
    { raw: { ...unlabelled, dispatch: { ...unlabelled.dispatch, notes: "Handle with care" } }, company: "Fourcubes", customer: "Shivam Aluminium, Bhavnagar" },
  ];
  const share = async (pl: NonNullable<ReturnType<typeof toPlSnapshot>>, hide: (typeof PL_PARTS)[number][]) => {
    const code = plShareCode(pl.dispatch.code, PL_NO, hide);
    await sharePackingListPdf(pl, code, "mm", { hide });
    await sharePackingListXlsx(pl, code, "mm", { hide });
    return [html, workbookText()];
  };

  for (const { raw, company, customer } of lists) {
    test(`${company}: the usual files name the plant; with everything off nothing of it is left and the goods stay`, async () => {
      const pl = toPlSnapshot(raw)!;
      for (const text of await share(pl, [])) for (const t of [company, customer, "Handle with care", pl.dispatch.code, "26I4086", "3 bundles"]) expect(text).toContain(t);
      expect(shared.at(-1)).toBe(`file:///cache/packing-list-${pl.dispatch.code}.xlsx`);

      for (const text of await share(pl, [...PL_PARTS])) {
        for (const t of [company, "Handle with care", pl.dispatch.code, "Dispatch", "TM/PL", "TM-PL"]) expect(text).not.toContain(t);
        for (const t of [customer, "26I4086", "3 bundles", "2026-27/14"]) expect(text).toContain(t);
      }
      expect(html).toContain("<h1>Packing list</h1>");
      expect(shared.slice(-2)).toEqual(["file:///cache/packing-list-2026-27-14.pdf", "file:///cache/packing-list-2026-27-14.xlsx"]);
    });
  }

  test("one part off: the others stay", async () => {
    const pl = toPlSnapshot(lists[0]!.raw)!;
    for (const text of await share(pl, ["notes"])) {
      expect(text).not.toContain("Handle with care");
      expect(text).toContain("Testmetal");
    }
    for (const text of await share(pl, ["companyDetails"])) {
      expect(text).not.toContain("Testmetal");
      expect(text).toContain("Handle with care");
    }
  });

  test("the phone offers the web's six parts, and says which this copy does not print", () => {
    const choices = plPartChoices(toPlSnapshot(lists[0]!.raw)! as never, PL_NO, []);
    expect(choices.map((c) => c.part)).toEqual([...PL_PARTS]);
    // The phone's file is the simpler layout: it has never printed insurance or transport.
    expect(choices.filter((c) => c.hint === "absent").map((c) => c.part)).toEqual(["insurance", "transport"]);
  });

  test("the section starts full, keeps the choice to one list and sends it with both files", () => {
    const src = readFileSync(join(import.meta.dir, "../features/dispatch/packing-list-section.tsx"), "utf8");
    expect(src).toContain("const hide = choice?.listId === list.id ? choice.hide : [];");
    expect(src).toContain("(snapshot, plShareCode(dispatchCode, list.code, hide), length.unit, { hide })");
    expect(src).toContain("plPartChoices(snapshot, list.code, hide)");
  });
});
