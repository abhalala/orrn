import { parsePackingListSnapshot, PL_PARTS, type PlPart } from "@orrn/documents/packing-list/model";
import { describe, expect, test } from "bun:test";
import { inflateSync } from "node:zlib";

import { COMPANY_DETAILS, letterheadSnapshot, PART_TEXT, unlabelled } from "../../../../../packages/documents/src/packing-list/fixtures";
import { buildPackingListPdfBlob } from "./packingListPdf";

function snapshot(rowCount: number, groupCount = 1) {
  const rows = Array.from({ length: rowCount }, (_, i) => ({
    sr: i + 1,
    bundleNo: `26J${4000 + i}`,
    section: "12170",
    item: "Domal",
    weightG: 25_000,
    cutFt: 12,
    cutIn: 0,
    pcs: 10,
    kgPer12ftMilli: 2_500,
    range12ft: 2.5,
    po: null,
  }));
  const groupSize = Math.ceil(rowCount / groupCount);
  const groups = Array.from({ length: groupCount }, (_, i) => {
    const groupRows = rows.slice(i * groupSize, (i + 1) * groupSize);
    return {
      key: `line-${i + 1}`,
      salesOrderLineId: `line-${i + 1}`,
      orderNumber: "SO-4",
      orderPeriod: "2026-27",
      lineNo: i + 1,
      sectionCode: "12170",
      item: "Domal",
      finish: null,
      poNumber: null,
      rows: groupRows,
      subtotal: { bundles: groupRows.length, pcs: groupRows.length * 10, weightG: groupRows.length * 25_000 },
    };
  });
  return {
    version: 2,
    dispatch: { code: "DSP-000090", customer: { name: "Shivam" }, shipDate: null, notes: null, completedAt: null },
    company: { name: "Fourcubes" },
    items: [],
    generatedAt: "2026-10-03T06:30:00.000Z",
    header: {
      plNumber: "PL/2026-27/90",
      date: "2026-10-03",
      dispatchCode: "DSP-000090",
      company: { name: "Fourcubes", legalName: "Fourcubes Aluminium Pvt Ltd", gstin: null, address: null, phone: null },
      billTo: { name: "Shivam", gstin: null, address: null },
      shipTo: { name: "Shivam", gstin: null, address: null },
      vehicleNo: null,
      driverName: null,
      driverPhone: null,
      transporter: null,
      poNumbers: [],
      invoiceNumber: null,
      invoiceDate: null,
    },
    columns: ["sr", "bundleNo", "section", "item", "weightKg", "cutFt", "cutIn", "pcs", "kgPer12ft", "range12ft", "po"],
    groups,
    summary: { bundles: rowCount, pcs: rowCount * 10, weightG: rowCount * 25_000, text: `${rowCount} bundles · 2,250.00 kg` },
    issue: { revision: 3, dispatchCodes: ["DSP-000090"], branding: { show: false, tagline: null, logoUrl: null } },
  };
}

function pdfTextStreams(bytes: ArrayBuffer): string[] {
  const source = Buffer.from(bytes).toString("latin1");
  const streams: string[] = [];
  for (const match of source.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    const raw = match[1]!;
    let text = raw;
    try {
      text = inflateSync(Buffer.from(raw, "latin1")).toString("latin1");
    } catch {
      // Page text may be stored without compression.
    }
    if (text.includes("BT")) {
      const decoded = text.replace(/\[([^\]]*)\]\s*TJ/g, (_, run: string) =>
        [...run.matchAll(/<([0-9A-Fa-f]+)>/g)].map((part) => Buffer.from(part[1]!, "hex").toString("latin1")).join(""),
      );
      streams.push([...decoded.matchAll(/BT[\s\S]*?Tf\s*\n([\s\S]*?)\nET/g)].map((run) => run[1]).join(""));
    }
  }
  return streams;
}

describe("packing list PDF print polish", () => {
  test("a long list keeps all signature labels on the last page and the footer on every page", async () => {
    const pl = parsePackingListSnapshot(snapshot(90));
    const blob = await buildPackingListPdfBlob(pl, "PL/2026-27/90");
    const streams = pdfTextStreams(await blob.arrayBuffer());
    const pages = streams.filter((text) => text.includes("Not a tax invoice."));

    expect(pages.length).toBeGreaterThan(1);
    const numbers = pages.map((page) => page.match(/Page (\d+) of (\d+)/));
    const total = Number(numbers[0]?.[2]);
    expect(total).toBe(pages.length);
    expect(numbers.map((match) => Number(match?.[1])).sort((a, b) => a - b)).toEqual(Array.from({ length: total }, (_, i) => i + 1));
    for (const page of pages) {
      expect(page).toContain("Fourcubes Aluminium Pvt Ltd · Not a tax invoice. Printed from PL/2026-27/90 revision 3 as issued.");
    }
    const labels = ["Packed by", "Checked by", "Driver", "Receiver's signature"];
    const signed = pages.filter((page) => labels.every((label) => page.includes(label)));
    expect(signed).toHaveLength(1);
    expect(signed[0]).toContain(`Page ${total} of ${total}`);
    const positions = labels.map((label) => signed[0]!.indexOf(label));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  test("around a page break the signatures stay with the grand total and no page is header-only", async () => {
    for (const rowCount of [88, 89, 90, 91, 92]) {
      const blob = await buildPackingListPdfBlob(parsePackingListSnapshot(snapshot(rowCount, 4)), "PL/2026-27/90");
      const pages = pdfTextStreams(await blob.arrayBuffer()).filter((text) => text.includes("Not a tax invoice."));
      const signed = pages.filter((page) => page.includes("Packed by"));
      expect(signed, `${rowCount} rows`).toHaveLength(1);
      expect(signed[0], `${rowCount} rows`).toContain("Total");
      expect(signed[0], `${rowCount} rows`).toContain("Checked by");
      expect(signed[0], `${rowCount} rows`).toContain("Driver");
      expect(signed[0], `${rowCount} rows`).toContain("Receiver's signature");
      const kg = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(rowCount * 25);
      expect(signed[0], `${rowCount} rows`).toContain(kg);
      for (const page of pages) {
        if (!page.includes("26J")) expect(page, `${rowCount} rows`).toContain("Total");
      }
    }
  });

  test("the paper stays English when the caller supplies Hindi print text", async () => {
    const blob = await buildPackingListPdfBlob(parsePackingListSnapshot(snapshot(1)), "PL/2026-27/90", {
      printText: {
        lockedSnapshotFooter: () => "यह टैक्स इनवॉइस नहीं है।",
        packedBy: "पैक करने वाला",
        checkedBy: "जाँच करने वाला",
        driverReceived: "ड्राइवर",
        orderedKgPer12ft: (kg) => `ऑर्डर kg/12ft ${kg}`,
        poDate: (date) => `PO तारीख ${date}`,
      },
    });
    const text = pdfTextStreams(await blob.arrayBuffer()).join("");
    expect(text).toContain("Packed by");
    expect(text).toContain("Checked by");
    expect(text).toContain("Driver");
    expect(text).toContain("Receiver's signature");
    expect(text).toContain("Not a tax invoice.");
    expect(text).not.toContain("पैक करने वाला");
    expect(text).not.toContain("जाँच करने वाला");
    expect(text).not.toContain("यह टैक्स इनवॉइस नहीं है।");
  });

  test("both PDF signature styles reserve 40 points above each line", async () => {
    const source = await Bun.file(new URL("./packingListPdf.tsx", import.meta.url)).text();
    expect(source.match(/signatureLine: \{ height: 40,/g)).toHaveLength(2);
  });

  test("the PDF group heading carries optional order details", async () => {
    const raw = snapshot(1);
    Object.assign(raw.groups[0]!, { orderedKgPer12ftMilli: 2_500, poDate: "2026-09-30" });
    const blob = await buildPackingListPdfBlob(parsePackingListSnapshot(raw), "PL/2026-27/90");
    const text = pdfTextStreams(await blob.arrayBuffer()).join("");
    expect(text).toContain("Ordered kg/12ft 2.500 · PO date 30 Sep 2026");
  });
});

/** The PDF's document information (Title, Author, ...): each entry points at its own string object. */
function pdfInfo(bytes: ArrayBuffer): Record<string, string> {
  const source = Buffer.from(bytes).toString("latin1");
  const info = source.match(/<<\n(\/Producer [\s\S]*?)\n>>/)![1]!;
  return Object.fromEntries(
    [...info.matchAll(/\/(\w+) (\d+) 0 R/g)].map(([, key, id]) => [key!, source.match(new RegExp(`(?:^|\\n)${id} 0 obj\\n\\(([\\s\\S]*?)\\)\\nendobj`))![1]!]),
  );
}

describe("packing list PDF: parts left off a copy", () => {
  const CODE = "TM/PL/2026-27/14";
  const render = async (raw: unknown, code: string, opts?: { hide?: readonly PlPart[] }) => {
    const bytes = await (await buildPackingListPdfBlob(parsePackingListSnapshot(raw), code, opts)).arrayBuffer();
    return { text: pdfTextStreams(bytes).join("\n"), info: pdfInfo(bytes) };
  };
  // This PDF has never drawn the logo file, the notes of a list with a letterhead, nor the header's "Dispatch DSP-.." wording.
  const drawn = (t: string) => !t.startsWith("http") && t !== "Handle with care";
  const KEPT = ["Not a tax invoice.", "Sample Traders", "27AAACS0000B1Z1", "26J4000", "26J4001", "25.00", "Packed by"];
  /** The signature line "Driver" is on every copy. */
  const unsigned = (text: string) => text.replace(/Packed by[\s\S]*?Receiver's signature/g, "");

  test("everything by default: the letterhead, every part, the footer and the author name the plant", async () => {
    for (const opts of [undefined, { hide: [] }]) {
      const { text, info } = await render(letterheadSnapshot(), CODE, opts);
      for (const t of [...COMPANY_DETAILS, ...PART_TEXT.insurance, ...PART_TEXT.transport, ...PART_TEXT.poNumbers, ...PART_TEXT.dispatchNumber, ...PART_TEXT.orderNumbers, "TM/PL"].filter(drawn)) expect(text).toContain(t);
      expect(text).toContain("Testmetal Extrusions Pvt Ltd · Not a tax invoice.");
      expect(info.Author).toBe("Testmetal");
    }
    const old = await render(unlabelled, "PL-0007");
    expect(old.text).toContain("Fourcubes Extrusion · Not a tax invoice.");
    expect(old.info.Author).toBe("Fourcubes Extrusion");
  });

  test("our company details off: the insurance policy goes with them, the other parts stay", async () => {
    const { text, info } = await render(letterheadSnapshot(), CODE, { hide: ["companyDetails"] });
    for (const t of [...COMPANY_DETAILS, ...PART_TEXT.insurance]) {
      expect(text).not.toContain(t);
      expect(JSON.stringify(info)).not.toContain(t);
    }
    expect(info.Title).toBe("TM/PL/2026-27/14 packing list");
    expect(info).not.toHaveProperty("Author");
    expect(text.match(/Packing list/g)).toHaveLength(1);
    for (const t of [...KEPT, "Demo Roadlines", "DSP-000014", "INV/26-27/9", "PO-778", "PO-91"]) expect(text).toContain(t);
  });

  test("one part off leaves our company details on", async () => {
    for (const part of ["insurance", "transport", "poNumbers", "dispatchNumber", "orderNumbers", "numberPrefix"] as const) {
      const { text } = await render(letterheadSnapshot(), CODE, { hide: [part] });
      for (const t of PART_TEXT[part]) expect(unsigned(text)).not.toContain(t);
      for (const t of [...KEPT, "Testmetal Extrusions Pvt Ltd"]) expect(text).toContain(t);
    }
  });

  test("PO numbers off: no PO line, no PO column, nothing in the group headings; the bundles stay apart by order", async () => {
    const { text, info } = await render(letterheadSnapshot(), CODE, { hide: ["poNumbers"] });
    expect(text + JSON.stringify(info)).not.toMatch(/\bPO\b/);
    for (const t of ["SO-3", "SO-4", "26J4000", "26J4001", "DSP-000014"]) expect(text).toContain(t);
  });

  test("everything off: nothing of the plant on any page or in the metadata", async () => {
    const { text, info } = await render(letterheadSnapshot(), CODE, { hide: PL_PARTS });
    for (const t of [...COMPANY_DETAILS, ...Object.values(PART_TEXT).flat()]) {
      expect(unsigned(text)).not.toContain(t);
      expect(JSON.stringify(info)).not.toContain(t);
    }
    expect(info.Title).toBe("2026-27/14 packing list");
    for (const t of KEPT) expect(text).toContain(t);

    const old = await render({ ...unlabelled, dispatch: { ...unlabelled.dispatch, notes: "Handle with care" } }, "PL-0007", { hide: PL_PARTS });
    for (const t of ["Fourcubes", "Handle with care", "Dispatch", "PL-0007"]) expect(old.text + JSON.stringify(old.info)).not.toContain(t);
    for (const t of ["Shivam Aluminium, Bhavnagar", "24AAKFS4821M1Z3", "26I4086", "152.97"]) expect(old.text).toContain(t);
  });
});
