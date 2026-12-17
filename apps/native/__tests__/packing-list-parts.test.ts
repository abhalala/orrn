import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { PL_PARTS, plPartChoices, type PlPart } from "../../../packages/documents/src/packing-list/parts";
import { letterheadSnapshot, PART_TEXT, unlabelled } from "../../../packages/documents/src/packing-list/fixtures";
import { plTable, savedPlFigures, toPlSnapshot } from "../features/dispatch/packing-list";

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
/** What a person reads: no style rules, and not the four signature lines (one is the driver's on every copy). */
const seen = (page: string) => page.replace(/\.[\w-]+ \{[^}]*\}/g, "").replace(/<div class="signatures">[\s\S]*$/, "");

describe("sharing a packing list from the phone with parts left out", () => {
  const PL_NO = "TM/PL/2026-27/14";
  /** A list as the server stores it today, and one from before the plant's letterhead was kept on it. */
  const today = { ...letterheadSnapshot(), items: unlabelled.items };
  const older = { ...unlabelled, dispatch: { ...unlabelled.dispatch, notes: "Handle with care" } };
  const share = async (raw: unknown, hide: PlPart[], kgPerPiece = false) => {
    const pl = toPlSnapshot(raw)!;
    await sharePackingListPdf(pl, PL_NO, "mm", { hide, kgPerPiece });
    await sharePackingListXlsx(pl, PL_NO, "mm", { hide, kgPerPiece });
    return [seen(html), workbookText()];
  };

  test("the phone's files are the web's: letterhead, transport, insurance and every PO number", async () => {
    for (const text of await share(today, [])) {
      expect(text).toContain("Testmetal Extrusions Pvt Ltd");
      for (const texts of Object.values(PART_TEXT)) expect(text).toContain(texts[0]);
      for (const t of ["PO-778", "PO-91", "26J4000", "26J4001", "2 bundles"]) expect(text).toContain(t);
      expect(text).not.toContain("kg/pc");
    }
    expect(shared.slice(-2)).toEqual(["file:///cache/packing-list-TM-PL-2026-27-14.pdf", "file:///cache/packing-list-TM-PL-2026-27-14.xlsx"]);
    for (const text of await share(today, [], true)) expect(text).toContain("kg/pc");
  });

  for (const part of Object.keys(PART_TEXT) as (keyof typeof PART_TEXT)[]) {
    test(`${part} off: gone from both files, and the other parts stay`, async () => {
      for (const text of await share(today, [part])) {
        for (const t of PART_TEXT[part]) expect(text).not.toContain(t);
        for (const other of Object.keys(PART_TEXT) as (keyof typeof PART_TEXT)[]) if (other !== part) expect(text).toContain(PART_TEXT[other][0]);
        for (const t of ["26J4000", "26J4001", "2 bundles"]) expect(text).toContain(t);
      }
    });
  }

  test("our company details off takes the insurance policy too", async () => {
    for (const text of await share(today, ["companyDetails"])) {
      for (const t of ["Testmetal", "24AAACT0000A1Z5", ...PART_TEXT.insurance]) expect(text).not.toContain(t);
      expect(text).toContain("Handle with care");
    }
  });

  test("an older list keeps its simpler file: the plant's name, the notes and our dispatch number go when asked", async () => {
    const code = older.dispatch.code;
    for (const text of await share(older, [])) for (const t of ["Fourcubes", "Handle with care", code, PL_NO, "26I4086", "3 bundles"]) expect(text).toContain(t);
    for (const text of await share(older, [...PL_PARTS])) {
      for (const t of ["Fourcubes", "Handle with care", code, "Dispatch", "TM/PL", "TM-PL"]) expect(text).not.toContain(t);
      for (const t of ["Shivam Aluminium, Bhavnagar", "26I4086", "3 bundles", "2026-27/14"]) expect(text).toContain(t);
    }
    expect(shared.at(-1)).toBe("file:///cache/packing-list-2026-27-14.xlsx");
  });

  test("the phone offers the web's parts, and an older list says what it has never printed", () => {
    const choices = plPartChoices(toPlSnapshot(today)! as never, PL_NO, []);
    expect(choices.map((c) => c.part)).toEqual([...PL_PARTS]);
    expect(choices.filter((c) => c.hint === "absent")).toEqual([]);
    expect(plPartChoices(toPlSnapshot(older)! as never, PL_NO, []).filter((c) => c.hint === "absent").map((c) => c.part)).toEqual([
      "insurance",
      "transport",
      "poNumbers",
      "orderNumbers",
    ]);
  });

  test("each bundle on the phone's list names its own PO", () => {
    const items = ["26J4000", "26J4001", "26J4002"].map((bundleSerial) => ({ ...unlabelled.items[0]!, bundleSerial }));
    const raw = { ...today, items };
    const rows = plTable(toPlSnapshot(raw)!, savedPlFigures(raw)).sections.flatMap((s) => s.rows);
    expect(rows.map((r) => [r.serial, r.po])).toEqual([
      ["26J4000", "PO-778"],
      ["26J4001", "PO-91"],
      ["26J4002", null],
    ]);
  });
});

describe("the phone's What to print popup", () => {
  const src = (file: string) => readFileSync(join(import.meta.dir, "..", file), "utf8");
  const parts = src("features/dispatch/packing-list-parts.tsx");
  const section = src("features/dispatch/packing-list-section.tsx");

  test("the choice is the server's, and nothing is shared before it is read", () => {
    expect(parts).toContain("trpc.packingList.printParts.queryOptions(");
    expect(section).toContain("const hide = parts.hide;");
    expect(section).toContain("if (!snapshot || !hide || sharing) return;");
    expect(section).toContain("(snapshot, list.code, length.unit, { hide, kgPerPiece })");
  });

  test("an untouched popup saves nothing, and only people who may change the dispatch save for everybody", () => {
    expect(parts).toContain("plSaveHide({ own, start }, draft, back)");
    expect(parts).toContain('can(me, "dispatch.update")');
    expect(parts).toContain("if (!maySave) {");
  });

  test("a dispatch being built has the same three-dot popup, and its PO numbers", () => {
    const screen = src("app/(tabs)/dispatch/[id].tsx");
    expect(screen).toContain("<PrintPartsButton");
    expect(screen).toContain("<PoList pos={detail.data.pos} />");
  });

  test("a client's defaults are changed only by the people who publish masters", () => {
    expect(src("app/more/customers/[id].tsx")).toContain("<PackingListDefaults customer={customer} />");
    expect(src("features/customers/packing-list-defaults.tsx")).toContain('<Can do="masters.publish">');
  });
});
