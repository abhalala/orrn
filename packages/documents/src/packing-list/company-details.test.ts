import { describe, expect, test } from "bun:test";
import * as XLSX from "xlsx";

import { withoutCompanyDetails } from "./company-details";
import { COMPANY_DETAILS, letterheadSnapshot, unlabelled } from "./fixtures";
import { buildPackingListHtml } from "./html";
import { packingListModel } from "./rows";
import { parsePackingListSnapshot } from "./types";
import { buildPackingListXlsxBase64, buildPackingListXlsxBuffer } from "./xlsx";

const v2 = () => parsePackingListSnapshot(letterheadSnapshot());
const v1 = () => parsePackingListSnapshot(unlabelled);
const CODE = "PL/2026-27/14";
const V1_COMPANY = "Fourcubes Extrusion";

/** Every file inside the workbook as text: the cells and the docProps metadata. */
function workbookText(pl: ReturnType<typeof v2>, opts: { companyDetails?: boolean }): string {
  const files = XLSX.read(buildPackingListXlsxBuffer(pl, CODE, undefined, opts), { type: "array", bookFiles: true }) as unknown as {
    files: Record<string, { content: Uint8Array }>;
  };
  return Object.values(files.files)
    .map((f) => new TextDecoder().decode(new Uint8Array(f.content)))
    .join("\n");
}

describe("packing list with the plant's details (default)", () => {
  test("the default and an explicit yes are the same paper, with every detail on it", () => {
    for (const pl of [v1(), v2()]) {
      expect(buildPackingListHtml(pl, CODE, undefined, { companyDetails: true })).toBe(buildPackingListHtml(pl, CODE));
      expect(buildPackingListXlsxBase64(pl, CODE, undefined, { companyDetails: true })).toBe(buildPackingListXlsxBase64(pl, CODE));
    }
    const html = buildPackingListHtml(v2(), CODE);
    // With a legal name the print never shows the short name; the screen and the PDF do.
    for (const detail of COMPANY_DETAILS.filter((d) => d !== "Testmetal")) expect(html).toContain(detail);
    const sheet = workbookText(v2(), {});
    for (const detail of ["Testmetal Extrusions Pvt Ltd", "24AAACT0000A1Z5", "Plot 1, Sample Estate"]) expect(sheet).toContain(detail);
    expect(buildPackingListHtml(v1(), "PL-0007")).toContain(V1_COMPANY);
  });
});

describe("packing list without the plant's details", () => {
  const off = { companyDetails: false };

  test("v2 print: nothing of the plant in the header, logo, footer or title; the rest stays", () => {
    const html = buildPackingListHtml(v2(), CODE, undefined, off);
    for (const detail of COMPANY_DETAILS) expect(html).not.toContain(detail);
    expect(html).not.toContain("<img");
    expect(html).toContain('@bottom-left { content: "Not a tax invoice. Printed from PL/2026-27/14 revision 1 as issued."');
    expect(html).toContain("<title>PL-2026-27-14_Sample Traders</title>");
    // The document name takes the plant's place, once.
    expect(html).toContain("<h1>Packing list</h1>");
    expect(html).not.toContain("PACKING LIST");
    expect(html).not.toContain("<h1></h1>");
    for (const kept of ["Sample Traders", "GSTIN 27AAACS0000B1Z1", "12 Market Road", "Sample Traders Depot", "Demo Roadlines", "26J4000", "1 bundle · 25.00 kg", "Packed by"]) {
      expect(html).toContain(kept);
    }
  });

  test("v1 print: nothing of the plant; customer, totals and rows stay", () => {
    const html = buildPackingListHtml(v1(), "PL-0007", undefined, off);
    expect(html).not.toContain("Fourcubes");
    expect(html).toContain("<h1>Packing list</h1>");
    expect(html).not.toContain("<h2>Packing list</h2>");
    expect(html).toContain('content: "Not a tax invoice. Printed from PL-0007 revision 1 as issued."');
    expect(html).toContain("Shivam Aluminium, Bhavnagar");
    expect(html).toContain("24AAKFS4821M1Z3");
    expect(html).toContain("3 bundles · 152.97 kg");
  });

  test("Excel: no From rows, no blank first row, nothing in the file's metadata", () => {
    const text = workbookText(v2(), off);
    for (const detail of COMPANY_DETAILS) expect(text).not.toContain(detail);
    const rows = (pl: ReturnType<typeof v2>, opts: object) => {
      const wb = XLSX.read(buildPackingListXlsxBuffer(pl, CODE, undefined, opts), { type: "array" });
      return XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Packing list"]!, { header: 1 });
    };
    const isFrom = (r: unknown[]) => String(r[0] ?? "").startsWith("From");
    expect(rows(v2(), off)).toEqual(rows(v2(), {}).filter((r) => !isFrom(r)));
    expect(workbookText(v1(), off)).not.toContain(V1_COMPANY);
    expect(rows(v1(), off)).toEqual(rows(v1(), {}).slice(1));
    expect(rows(v1(), off)[0]).toEqual(["Packing list", CODE]);
  });

  test("the v1 total kg keeps its number format when the first row goes", () => {
    const wb = XLSX.read(buildPackingListXlsxBuffer(v1(), CODE, undefined, off), { type: "array", cellNF: true });
    const cells = Object.entries(wb.Sheets["Packing list"]!) as [string, XLSX.CellObject][];
    const label = cells.find(([, c]) => c.v === "Total kg")![0];
    expect(wb.Sheets["Packing list"]![label.replace("A", "B")].z).toBe("#,##0.00#");
  });

  test("taking the details off leaves the stored snapshot and everything else as it was", () => {
    const pl = v2();
    const before = structuredClone(pl);
    const plain = withoutCompanyDetails(pl);
    expect(pl).toEqual(before);
    for (const detail of COMPANY_DETAILS) expect(JSON.stringify(plain)).not.toContain(detail);
    expect(plain.groups).toEqual(pl.groups!);
    expect(plain.summary).toEqual(pl.summary!);
    expect(plain.dispatch).toEqual(pl.dispatch);
    expect({ ...plain.header, company: null }).toEqual({ ...pl.header, company: null } as never);
    expect(packingListModel(v1(), off)).toEqual({ ...packingListModel(v1()), header: { ...packingListModel(v1()).header, companyName: "" } });
  });
});
