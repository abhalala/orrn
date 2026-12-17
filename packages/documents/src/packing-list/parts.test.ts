import { describe, expect, test } from "bun:test";
import * as XLSX from "xlsx";

import { COMPANY_DETAILS, letterheadSnapshot, PART_TEXT, unlabelled } from "./fixtures";
import { buildPackingListHtml } from "./html";
import { PL_PARTS, plCopy, plHidden, plNumberWithoutPrefix, plPartChoices, type PlPart } from "./parts";
import { packingListModel } from "./rows";
import { parsePackingListSnapshot } from "./types";
import { buildPackingListXlsxBase64, buildPackingListXlsxBuffer } from "./xlsx";

const v2 = () => parsePackingListSnapshot(letterheadSnapshot());
const v1 = () => parsePackingListSnapshot(unlabelled);
const CODE = "TM/PL/2026-27/14";
const V1_COMPANY = "Fourcubes Extrusion";
type Opts = { hide?: readonly PlPart[] };

/** The text a person sees, and the title: no style rules, so "Driver" in a class name can't pass or fail a test. */
const seen = (html: string) => html.replace(/\.[\w-]+ \{[^}]*\}/g, "");
/** The four signature lines name the driver on every copy. */
const withoutSignatures = (text: string) => text.replace(/<div class="signatures">[\s\S]*$/, "");
const print = (pl: ReturnType<typeof v2>, opts: Opts = {}, code = CODE) => buildPackingListHtml(pl, code, undefined, opts);

/** Every file inside the workbook as text: the cells and the docProps metadata. */
function workbookText(pl: ReturnType<typeof v2>, opts: Opts): string {
  const files = XLSX.read(buildPackingListXlsxBuffer(pl, CODE, undefined, opts), { type: "array", bookFiles: true }) as unknown as {
    files: Record<string, { content: Uint8Array }>;
  };
  return Object.values(files.files)
    .map((f) => new TextDecoder().decode(new Uint8Array(f.content)))
    .join("\n");
}
const rows = (pl: ReturnType<typeof v2>, opts: Opts) => {
  const wb = XLSX.read(buildPackingListXlsxBuffer(pl, CODE, undefined, opts), { type: "array" });
  return XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Packing list"]!, { header: 1 });
};

const KEPT = ["Sample Traders", "27AAACS0000B1Z1", "12 Market Road", "Sample Traders Depot", "PO-778", "26J4000", "Domal", "1 bundle · 25.00 kg"];

describe("the default copy", () => {
  test("nothing left out is the same paper as no choice at all, with everything on it", () => {
    for (const pl of [v1(), v2()]) {
      expect(print(pl, { hide: [] })).toBe(print(pl));
      expect(buildPackingListXlsxBase64(pl, CODE, undefined, { hide: [] })).toBe(buildPackingListXlsxBase64(pl, CODE));
      expect(plCopy(pl, [])).toBe(pl);
    }
    const html = print(v2());
    // With a legal name the print never shows the short name; the screen and the PDF do.
    for (const detail of COMPANY_DETAILS.filter((d) => d !== "Testmetal")) expect(html).toContain(detail);
    for (const texts of Object.values(PART_TEXT)) for (const text of texts) expect(html).toContain(text);
    const sheet = workbookText(v2(), {});
    for (const detail of ["Testmetal Extrusions Pvt Ltd", "24AAACT0000A1Z5", "Plot 1, Sample Estate"]) expect(sheet).toContain(detail);
    for (const texts of Object.values(PART_TEXT)) expect(sheet).toContain(texts[0]);
    expect(print(v1(), {}, "PL-0007")).toContain(V1_COMPANY);
  });
});

describe("leaving parts off a copy", () => {
  const others = PL_PARTS.filter((p): p is keyof typeof PART_TEXT => p !== "companyDetails");

  for (const part of others) {
    test(`${part} goes alone, label and all, from the print and the Excel`, () => {
      const html = withoutSignatures(seen(print(v2(), { hide: [part] })));
      const sheet = workbookText(v2(), { hide: [part] });
      for (const text of PART_TEXT[part]) {
        expect(html).not.toContain(text);
        expect(sheet).not.toContain(text);
      }
      for (const text of [...KEPT, "Testmetal Extrusions Pvt Ltd", ...others.filter((p) => p !== part).map((p) => PART_TEXT[p][0])]) {
        expect(html).toContain(text);
        expect(sheet).toContain(text);
      }
    });
  }

  test("without our company details the insurance policy goes too, whatever was asked for it", () => {
    expect([...plHidden(["companyDetails"])].sort()).toEqual(["companyDetails", "insurance"]);
    const html = print(v2(), { hide: ["companyDetails"] });
    for (const text of [...COMPANY_DETAILS, ...PART_TEXT.insurance]) expect(html).not.toContain(text);
    expect(html).not.toContain("<img");
    expect(html).toContain('@bottom-left { content: "Not a tax invoice. Printed from TM/PL/2026-27/14 revision 1 as issued."');
    // The document name takes the plant's place, once.
    expect(html).toContain("<h1>Packing list</h1>");
    expect(html).not.toContain("PACKING LIST");
    const sheet = workbookText(v2(), { hide: ["companyDetails"] });
    for (const text of [...COMPANY_DETAILS, ...PART_TEXT.insurance]) expect(sheet).not.toContain(text);
    const gone = (r: unknown[]) => String(r[0] ?? "").startsWith("From") || r[0] === "Transit insurance";
    expect(rows(v2(), { hide: ["companyDetails"] })).toEqual(rows(v2(), {}).filter((r) => !gone(r)));
  });

  test("everything off: nothing of the plant is left in the print or the Excel, and the goods stay", () => {
    const off = { hide: PL_PARTS };
    const html = withoutSignatures(seen(print(v2(), off)));
    const sheet = workbookText(v2(), off);
    for (const text of [...COMPANY_DETAILS, ...Object.values(PART_TEXT).flat()]) {
      expect(html).not.toContain(text);
      expect(sheet).not.toContain(text);
    }
    for (const kept of KEPT) {
      expect(html).toContain(kept);
      expect(sheet).toContain(kept);
    }
    expect(html).toContain("<title>2026-27-14_Sample Traders</title>");
    expect(html).toContain("Printed from 2026-27/14 revision 1 as issued.");
    // The packing mode is the goods' and stays; with nothing left for it the whole box goes.
    expect(html).toContain("Packing Loose");
    const bare = v2();
    bare.header = { ...bare.header!, packingMode: null };
    expect(print(bare, off)).toContain("repeat(3, 1fr)");
    expect(print(bare, off).match(/<div class="box">/g)).toHaveLength(3);
  });

  test("an older list (v1): the plant, notes, dispatch number and prefix go; the rest stays", () => {
    const pl = v1();
    pl.dispatch.notes = "Handle with care";
    const html = seen(print(pl, { hide: PL_PARTS }, "PL-0007"));
    for (const gone of ["Fourcubes", "Handle with care", pl.dispatch.code, "Dispatch", "PL-0007"]) expect(html).not.toContain(gone);
    for (const kept of ["<h1>Packing list</h1>", "Printed from 0007 revision 1", "Shivam Aluminium, Bhavnagar", "24AAKFS4821M1Z3", "3 bundles · 152.97 kg"]) expect(html).toContain(kept);
    expect(rows(v1(), { hide: ["companyDetails"] })).toEqual(rows(v1(), {}).slice(1));
    expect(packingListModel(v1(), { hide: ["ourNumbers"] }).header.dispatchCode).toBeNull();
    // The total keeps its number format when rows above it go.
    const wb = XLSX.read(buildPackingListXlsxBuffer(v1(), CODE, undefined, { hide: PL_PARTS }), { type: "array", cellNF: true });
    const cells = Object.entries(wb.Sheets["Packing list"]!) as [string, XLSX.CellObject][];
    const label = cells.find(([, c]) => c.v === "Total kg")![0];
    expect(wb.Sheets["Packing list"]![label.replace("A", "B")].z).toBe("#,##0.00#");
  });

  test("the stored snapshot is never changed, and taking parts off twice is the same as once", () => {
    const pl = v2();
    const before = structuredClone(pl);
    const once = plCopy(pl, PL_PARTS);
    expect(pl).toEqual(before);
    expect(plCopy(once, PL_PARTS)).toEqual(once);
    expect(once.summary).toEqual(pl.summary!);
    expect(once.groups!.map((g) => g.rows)).toEqual(pl.groups!.map((g) => g.rows));
  });
});

test("the PL number without its letters is always a part of the full number, so a search for it finds the list", () => {
  for (const [full, short] of [
    ["PL/2026-27/14", "2026-27/14"],
    ["TM/PL/2026-27/14", "2026-27/14"],
    ["TM/26-27/0014", "26-27/0014"],
    ["T4/2026-27/9", "2026-27/9"],
    ["T42026-27/9", "2026-27/9"],
    ["2026-27/14", "2026-27/14"],
    ["PL-0007", "0007"],
    ["LIST", "LIST"],
  ] as const) {
    expect(plNumberWithoutPrefix(full)).toBe(short);
    expect(full).toContain(short);
  }
});

describe("the choices the web and the phone show", () => {
  const of = (pl: ReturnType<typeof v2>, code: string, hide: PlPart[]) => Object.fromEntries(plPartChoices(pl, code, hide).map((c) => [c.part, c]));

  test("all six, in one order, all on by default", () => {
    const all = plPartChoices(v2(), CODE, []);
    expect(all.map((c) => c.part)).toEqual([...PL_PARTS]);
    expect(all.every((c) => c.on && !c.locked)).toBe(true);
  });

  test("insurance is off and locked while our details are off, and comes back with them", () => {
    expect(of(v2(), CODE, ["companyDetails"]).insurance).toEqual({ part: "insurance", on: false, locked: true, hint: "withCompany" });
    expect(of(v2(), CODE, []).insurance!.on).toBe(true);
    expect(of(v2(), CODE, ["insurance"]).companyDetails!.on).toBe(true);
  });

  test("a part the list does not have is offered as not on this copy", () => {
    const c = of(v1(), "2026-27/7", []);
    for (const part of ["insurance", "transport", "numberPrefix"]) expect(c[part]).toEqual({ part, on: false, locked: true, hint: "absent" } as never);
  });
});
