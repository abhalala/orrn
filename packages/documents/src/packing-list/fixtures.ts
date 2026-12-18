/**
 * Test fixtures: packing list snapshots exactly as the server stores them
 * today (`packingList.ts` buildSnapshot, v1). `groupId` there is
 * `groupLabel ?? bundle.groupId`, so an unlabelled bundle leaks its packing
 * session (bundle group) id: a UUID in production, `dev-group-NNN` in the seed.
 */
export const RECEIPT_UUID = "3f2b9c1e-8a4d-4f6b-9c2e-7d1a5b8e0f42";

type RawItem = {
  bundleSerial: string;
  die: { series: string; sectionCode: string; name?: string | null };
  groupId: string;
  groupLabel?: string | null;
  quantity: number;
  weightG: number;
  lengthMm: number;
};

export function v1Snapshot(items: RawItem[], overrides: Record<string, unknown> = {}) {
  const totalWeightG = items.reduce((s, i) => s + i.weightG, 0);
  return {
    dispatch: {
      code: "D-0042",
      customer: {
        id: "cust-1",
        name: "Shivam Aluminium, Bhavnagar",
        phone: "+91 98250 41177",
        email: null,
        billingAddress: null,
        shippingAddress: null,
        taxId: "24AAKFS4821M1Z3",
      },
      shipDate: "2026-10-04T00:00:00.000Z",
      notes: "",
      status: "completed",
      completedAt: "2026-10-03T09:12:00.000Z",
    },
    company: { id: "co-1", name: "Fourcubes Extrusion" },
    items,
    totals: {
      totalBundles: items.length,
      totalQuantity: items.reduce((s, i) => s + i.quantity, 0),
      totalWeightKg: Number((totalWeightG / 1000).toFixed(3)),
      totalLengthM: 99.999,
    },
    generatedAt: "2026-10-03T09:12:01.000Z",
    generatedBy: "user-1",
    ...overrides,
  };
}

const patti = { series: "PATTI", sectionCode: "14701" };
const angle = { series: "ANGLE", sectionCode: "11250" };

/** Two sections, no packing group labels: groups must be the sections, never the receipt UUID. */
export const unlabelled = v1Snapshot([
  { bundleSerial: "26I4087", die: patti, groupId: RECEIPT_UUID, quantity: 21, weightG: 52_400, lengthMm: 3658 },
  { bundleSerial: "26I4086", die: patti, groupId: RECEIPT_UUID, quantity: 20, weightG: 50_455, lengthMm: 3658 },
  { bundleSerial: "26I4101", die: angle, groupId: "dev-group-007", quantity: 24, weightG: 50_116, lengthMm: 3505 },
]);

/** Packing group labels set on the dispatch (stored uppercase by setItemGroupLabel). */
export const labelled = v1Snapshot([
  { bundleSerial: "26I4101", die: angle, groupId: "B", quantity: 24, weightG: 50_116, lengthMm: 3505 },
  { bundleSerial: "26I4086", die: patti, groupId: "A", quantity: 20, weightG: 50_455, lengthMm: 3658 },
  { bundleSerial: "26I4087", die: patti, groupId: "A", quantity: 21, weightG: 52_400, lengthMm: 3658 },
]);

/** Everything the made-up plant of `letterheadSnapshot` prints about itself. */
export const COMPANY_DETAILS = [
  "Testmetal",
  "Testmetal Extrusions Pvt Ltd",
  "24AAACT0000A1Z5",
  "Plot 1, Sample Estate",
  "+91 00000 00001",
  "Made for tests",
  "https://example.com/logo.png",
] as const;

/** What else `letterheadSnapshot` prints, by the part that takes it off. */
export const PART_TEXT = {
  insurance: ["POL-12345", "Sample Insurance Co", "Transit insurance"],
  notes: ["Handle with care"],
  transport: ["GJ01AB1234", "Test Driver", "Demo Roadlines", "Vehicle", "Driver"],
  poNumbers: ["PO-778", "PO-91", "PO date"],
  dispatchNumber: ["DSP-000014", "Dispatch"],
  orderNumbers: ["SO-4", "SO-3", "INV/26-27/9", "Invoice"],
  numberPrefix: ["TM/PL", "TM-PL"],
} as const;

/** A v2 list with a full letterhead and branding on, and something to print for every part staff may leave off a copy. Made-up names. */
export function letterheadSnapshot() {
  return {
    version: 2,
    dispatch: { code: "DSP-000014", customer: { name: "Sample Traders" }, shipDate: null, notes: "Handle with care", completedAt: null },
    company: { id: "co-1", name: "Testmetal" },
    items: [],
    generatedAt: "2026-10-03T06:30:00.000Z",
    header: {
      plNumber: "TM/PL/2026-27/14",
      date: "2026-10-03",
      dispatchCode: "DSP-000014",
      company: {
        name: "Testmetal",
        legalName: "Testmetal Extrusions Pvt Ltd",
        gstin: "24AAACT0000A1Z5",
        address: "Plot 1, Sample Estate",
        phone: "+91 00000 00001",
      },
      billTo: { name: "Sample Traders", gstin: "27AAACS0000B1Z1", address: "12 Market Road" },
      shipTo: { name: "Sample Traders Depot", gstin: null, address: "Shed 4, Dock Lane" },
      vehicleNo: "GJ01AB1234",
      driverName: "Test Driver",
      driverPhone: null,
      transporter: "Demo Roadlines",
      poNumbers: ["PO-778", "PO-91"],
      invoiceNumber: "INV/26-27/9",
      invoiceDate: "2026-10-03",
      packingMode: "Loose",
      transitInsurance: { policyNo: "POL-12345", insurer: "Sample Insurance Co", validTo: "2027-03-31" },
    },
    columns: ["sr", "bundleNo", "section", "item", "weightKg", "cutFt", "cutIn", "pcs", "kgPer12ft", "range12ft", "po"],
    groups: [
      {
        key: "line-1",
        salesOrderLineId: "line-1",
        orderNumber: "SO-4",
        orderPeriod: "2026-27",
        lineNo: 1,
        sectionCode: "12170",
        item: "Domal",
        finish: null,
        poNumber: "PO-778",
        poDate: "2026-09-20",
        rows: [
          { sr: 1, bundleNo: "26J4000", section: "12170", item: "Domal", weightG: 25_000, cutFt: 12, cutIn: 0, pcs: 10, kgPer12ftMilli: 2_500, range12ft: 2.5, po: "PO-778" },
        ],
        subtotal: { bundles: 1, pcs: 10, weightG: 25_000 },
      },
      // A second PO of the same client on the same truck.
      {
        key: "line-2",
        salesOrderLineId: "line-2",
        orderNumber: "SO-5",
        orderPeriod: "2026-27",
        lineNo: 1,
        sectionCode: "14701",
        item: "Patti",
        finish: null,
        poNumber: "PO-91",
        rows: [
          { sr: 2, bundleNo: "26J4001", section: "14701", item: "Patti", weightG: 20_000, cutFt: 12, cutIn: 0, pcs: 10, kgPer12ftMilli: 2_000, range12ft: 2, po: "PO-91" },
        ],
        subtotal: { bundles: 1, pcs: 10, weightG: 20_000 },
      },
    ],
    summary: { bundles: 2, pcs: 20, weightG: 45_000, text: "2 bundles · 45.00 kg" },
    issue: {
      revision: 1,
      dispatchCodes: ["DSP-000014"],
      branding: { show: true, tagline: "Made for tests", logoUrl: "https://example.com/logo.png" },
    },
    rowInfo: { "26J4000": { partyNo: "26J4000", originalSo: "SO-3 / 2" }, "26J4001": { partyNo: "26J4001", originalSo: "SO-5 / 1" } },
    print: { showBranding: true, showOriginalSo: true },
  };
}
