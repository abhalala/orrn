import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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

const { sharePackingListPdf, sharePackingListXlsx } = await import("../lib/packing-list-export");

/** Every file inside the workbook, cells and properties: the Excel writer stores them uncompressed. */
const workbookText = () => Buffer.from(workbook, "base64").toString("utf8");

describe("sharing a packing list from the phone, our company details in or out", () => {
  const lists = [
    // Lists stored with the plant's letterhead, and the older ones with its name alone.
    { raw: { ...letterheadSnapshot(), items: unlabelled.items }, company: "Testmetal", customer: "Sample Traders" },
    { raw: unlabelled, company: "Fourcubes", customer: "Shivam Aluminium, Bhavnagar" },
  ];

  for (const { raw, company, customer } of lists) {
    test(`${company}: in, the PDF and Excel name the plant; out, they do not and the rest stays`, async () => {
      const pl = toPlSnapshot(raw)!;
      for (const companyDetails of [true, false]) {
        await sharePackingListPdf(pl, "D-0042", "mm", { companyDetails });
        await sharePackingListXlsx(pl, "D-0042", "mm", { companyDetails });
        for (const text of [html, workbookText()]) {
          expect(text.includes(company)).toBe(companyDetails);
          expect(text).toContain(customer);
          expect(text).toContain("26I4086");
          expect(text).toContain("3 bundles");
        }
      }
      expect(html).toContain("<h1>Packing list</h1>");
      expect(shared.every((uri) => /packing-list-D-0042\.(pdf|xlsx)$/.test(uri))).toBe(true);
    });
  }

  test("the section starts with the details in, keeps the choice to one list and sends it with both files", () => {
    const src = readFileSync(join(import.meta.dir, "../features/dispatch/packing-list-section.tsx"), "utf8");
    expect(src).toContain("useState<string | null>(null);\n  const companyDetails = plainListId !== list.id;");
    expect(src).toContain("(kind === \"pdf\" ? sharePackingListPdf : sharePackingListXlsx)(snapshot, dispatchCode, length.unit, { companyDetails })");
    expect(src).toContain('accessibilityLabel={t("packingList.companyDetails")}');
  });
});
