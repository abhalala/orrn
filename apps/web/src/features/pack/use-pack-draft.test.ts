import { describe, expect, test } from "bun:test";

import {
  MAX_BUNDLES,
  PACK_DRAFT_KEY,
  addBundle,
  clearDraft,
  emptyDraft,
  reachableStep,
  readDraft,
  readDraftFor,
  receiptRequestKey,
  removeBundle,
  replaceBundle,
  toReceiptInput,
  writeDraft,
  type PackDraft,
} from "./use-pack-draft";

/** In-memory Storage (sessionStorage stand-in). */
function memoryStorage(): Storage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => void map.set(k, String(v)),
  };
}

function draftWith(over: Partial<PackDraft> = {}): PackDraft {
  return { ...emptyDraft("co-1"), dieId: "die-1", defaults: { lengthMm: 3505, po: "PO-9" }, ...over };
}

describe("draft persistence (sessionStorage key orrn.packDraft)", () => {
  test("uses the agreed key", () => {
    expect(PACK_DRAFT_KEY).toBe("orrn.packDraft");
  });

  test("write then read round-trips the draft", () => {
    const s = memoryStorage();
    const d = addBundle(draftWith({ step: 1 }), { weightG: 52_400, pieces: 21 });
    writeDraft(s, d);
    expect(s.map.has("orrn.packDraft")).toBe(true);
    expect(readDraft(s, "co-1")).toEqual(d);
  });

  test("a draft from another company is ignored", () => {
    const s = memoryStorage();
    writeDraft(s, draftWith());
    expect(readDraft(s, "co-2")).toBeNull();
  });

  test("a draft typed by another person at this station is not theirs", () => {
    // Shared packing station: A types bundles, B signs in on the same tab.
    const s = memoryStorage();
    const mine = addBundle({ ...emptyDraft("co-1", "u-a"), dieId: "die-1", defaults: { lengthMm: 3505 } }, {
      weightG: 47_900,
      pieces: 20,
    });
    writeDraft(s, mine);
    expect(readDraft(s, "co-1", "u-b")).toBeNull();
    expect(readDraft(s, "co-1", "u-a")).toEqual(mine);
  });

  test("a draft from before drafts carried the packer still opens", () => {
    const s = memoryStorage();
    writeDraft(s, draftWith());
    expect(readDraft(s, "co-1", "u-a")?.dieId).toBe("die-1");
  });

  test("a non-string packer id is a corrupt draft", () => {
    const s = memoryStorage();
    s.setItem(PACK_DRAFT_KEY, JSON.stringify({ ...draftWith(), userId: 7 }));
    expect(readDraft(s, "co-1")).toBeNull();
  });

  test("corrupt or wrong-shaped JSON reads as no draft", () => {
    const s = memoryStorage();
    for (const junk of ["{", "null", "[]", '{"v":1}', '{"v":1,"companyId":"co-1","bundles":[{"weightG":"x"}]}']) {
      s.setItem(PACK_DRAFT_KEY, junk);
      expect(readDraft(s, "co-1")).toBeNull();
    }
  });

  test("storage that throws (private mode) never breaks the screen", () => {
    const throwing = {
      getItem() {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("denied");
      },
      removeItem() {
        throw new Error("denied");
      },
    } as unknown as Storage;
    expect(readDraft(throwing, "co-1")).toBeNull();
    expect(() => writeDraft(throwing, draftWith())).not.toThrow();
    expect(() => clearDraft(throwing)).not.toThrow();
  });

  test("an empty draft is removed rather than stored", () => {
    const s = memoryStorage();
    writeDraft(s, draftWith());
    writeDraft(s, emptyDraft("co-1"));
    expect(s.map.has(PACK_DRAFT_KEY)).toBe(false);
  });

  test("the /pack list reads the draft by company and person, like the write", () => {
    const s = memoryStorage();
    const mine = addBundle(emptyDraft("co-1", "u-a"), { weightG: 47_900, pieces: 20 });
    writeDraft(s, mine);
    expect(readDraftFor(s, "co-1", "u-a")).toEqual(mine);
    expect(readDraftFor(s, "co-1", "u-b")).toBeNull();
    expect(readDraftFor(s, "co-2", "u-a")).toBeNull();
  });

  test("a draft from before drafts carried the packer shows on the list for whoever is signed in", () => {
    const s = memoryStorage();
    writeDraft(s, addBundle(draftWith(), { weightG: 47_900, pieces: 20 }));
    expect(readDraftFor(s, "co-1", "u-a")?.bundles).toHaveLength(1);
  });

  test("an empty draft for one person never removes another person's stored draft", () => {
    const s = memoryStorage();
    const mine = addBundle(emptyDraft("co-1", "u-a"), { weightG: 47_900, pieces: 20 });
    writeDraft(s, mine);
    writeDraft(s, emptyDraft("co-1", "u-b"));
    expect(readDraftFor(s, "co-1", "u-a")).toEqual(mine);
    // The owner emptying their own draft still removes it.
    writeDraft(s, emptyDraft("co-1", "u-a"));
    expect(s.map.has(PACK_DRAFT_KEY)).toBe(false);
  });

  test("clearDraft removes it", () => {
    const s = memoryStorage();
    writeDraft(s, draftWith());
    clearDraft(s);
    expect(readDraft(s, "co-1")).toBeNull();
  });
});

describe("bundle list edits", () => {
  test("add, replace and remove keep order", () => {
    let d = draftWith();
    d = addBundle(d, { weightG: 1000, pieces: 1 });
    d = addBundle(d, { weightG: 2000, pieces: 2 });
    d = addBundle(d, { weightG: 3000, pieces: 3 });
    d = replaceBundle(d, 1, { weightG: 2500, pieces: 2, lengthMm: 3048 });
    expect(d.bundles.map((b) => b.weightG)).toEqual([1000, 2500, 3000]);
    d = removeBundle(d, 0);
    expect(d.bundles.map((b) => b.weightG)).toEqual([2500, 3000]);
  });

  test("never more than the server's 200 bundles per session", () => {
    let d = draftWith();
    for (let i = 0; i < MAX_BUNDLES + 5; i++) d = addBundle(d, { weightG: 1000 + i, pieces: 1 });
    expect(MAX_BUNDLES).toBe(200);
    expect(d.bundles).toHaveLength(200);
  });

  test("edits are immutable", () => {
    const d = draftWith();
    const next = addBundle(d, { weightG: 1000, pieces: 1 });
    expect(d.bundles).toHaveLength(0);
    expect(next).not.toBe(d);
  });
});

describe("toReceiptInput (bundle.createReceipt payload)", () => {
  test("session defaults fill each row; overrides win", () => {
    let d = draftWith();
    d = addBundle(d, { weightG: 52_400, pieces: 21 });
    d = addBundle(d, { weightG: 40_000, pieces: 20, lengthMm: 3048, po: "PO-ODD" });
    expect(toReceiptInput(d, "inch")).toEqual({
      dieId: "die-1",
      unit: "inch",
      purchaseOrderRef: "PO-9",
      // D20: no order line = the deliberate "Plant stock" choice.
      source: "plant_stock",
      rows: [
        { quantity: 21, weightG: 52_400, lengthMm: 3505, poNumber: null },
        { quantity: 20, weightG: 40_000, lengthMm: 3048, poNumber: "PO-ODD" },
      ],
    });
  });

  test("the session carries the unit its cut length was typed in, else the plant's", () => {
    const d = addBundle(draftWith({ defaults: { lengthMm: 3658, lengthUnit: "ft" } }), { weightG: 1000, pieces: 1 });
    expect(toReceiptInput(d, "inch")?.unit).toBe("ft");
    expect(toReceiptInput(addBundle(draftWith(), { weightG: 1000, pieces: 1 }), "inch")?.unit).toBe("inch");
  });

  test("D20 / D15: an order line sends source order; overridePin only with a line and a copy", () => {
    const base = { lengthMm: 3505, salesOrderLineId: "line-1", dieInstanceId: "copy-2" };
    const withLine = addBundle(draftWith({ defaults: base }), { weightG: 1000, pieces: 1 });
    expect(toReceiptInput(withLine, "inch")).toMatchObject({ source: "order", salesOrderLineId: "line-1", dieInstanceId: "copy-2" });
    expect(toReceiptInput(withLine, "inch")).not.toHaveProperty("overridePin");
    const overridden = addBundle(draftWith({ defaults: { ...base, overridePin: true } }), { weightG: 1000, pieces: 1 });
    expect(toReceiptInput(overridden, "inch")?.overridePin).toBe(true);
    const plant = addBundle(draftWith({ defaults: { lengthMm: 3505, dieInstanceId: "copy-2", overridePin: true } }), { weightG: 1000, pieces: 1 });
    expect(toReceiptInput(plant, "inch")).toMatchObject({ source: "plant_stock" });
    expect(toReceiptInput(plant, "inch")).not.toHaveProperty("overridePin");
  });

  test("blank PO is sent as null", () => {
    const d = addBundle(draftWith({ defaults: { lengthMm: 3658, po: "  " } }), { weightG: 1000, pieces: 1 });
    expect(toReceiptInput(d, "mm")?.purchaseOrderRef).toBeNull();
  });

  test("40-bundle session builds 40 rows", () => {
    let d = draftWith();
    for (let i = 0; i < 40; i++) d = addBundle(d, { weightG: 50_000 + i * 10, pieces: 20 });
    expect(toReceiptInput(d, "inch")?.rows).toHaveLength(40);
  });

  test("null until the die, cut length and a bundle are there", () => {
    expect(toReceiptInput(draftWith(), "inch")).toBeNull();
    expect(toReceiptInput(addBundle(draftWith({ dieId: null }), { weightG: 1, pieces: 1 }), "inch")).toBeNull();
    expect(
      toReceiptInput(addBundle(draftWith({ defaults: { lengthMm: 0 } }), { weightG: 1, pieces: 1 }), "inch"),
    ).toBeNull();
  });
});

describe("yard (location) for the session", () => {
  test("the yard goes on the payload as locationId", () => {
    const d = addBundle(draftWith({ defaults: { lengthMm: 3505, locationId: "loc-y3" } }), { weightG: 47_900, pieces: 20 });
    expect(toReceiptInput(d, "inch")?.locationId).toBe("loc-y3");
  });

  test("no yard chosen sends no locationId (companies without yards)", () => {
    const d = addBundle(draftWith(), { weightG: 47_900, pieces: 20 });
    expect(toReceiptInput(d, "inch")).not.toHaveProperty("locationId");
  });

  test("a stored yard survives a reload; a non-string yard makes the draft unreadable", () => {
    const storage = memoryStorage();
    const d = addBundle(draftWith({ defaults: { lengthMm: 3505, locationId: "loc-y3" } }), { weightG: 1, pieces: 1 });
    writeDraft(storage, d);
    expect(readDraft(storage, "co-1")?.defaults.locationId).toBe("loc-y3");
    storage.setItem(PACK_DRAFT_KEY, JSON.stringify({ ...d, defaults: { lengthMm: 3505, locationId: 7 } }));
    expect(readDraft(storage, "co-1")).toBeNull();
  });

  test("reachableStep keeps the packer on step 1 until die, cut length and (when the company has yards) the yard are set", () => {
    const withBundle = addBundle(draftWith({ step: 2 }), { weightG: 1, pieces: 1 });
    expect(reachableStep(withBundle, { yardIds: [] })).toBe(2);
    expect(reachableStep(withBundle, { yardIds: ["loc-y1", "loc-y2"] })).toBe(0);
    const yard = { ...withBundle, defaults: { ...withBundle.defaults, locationId: "loc-y1" } };
    expect(reachableStep(yard, { yardIds: ["loc-y1", "loc-y2"] })).toBe(2);
    expect(reachableStep({ ...yard, bundles: [] }, { yardIds: ["loc-y1"] })).toBe(1);
    expect(reachableStep({ ...yard, dieId: null }, { yardIds: ["loc-y1"] })).toBe(0);
  });

  test("a yard retired since the draft was typed sends the packer back to pick another", () => {
    const d = addBundle(draftWith({ step: 1, defaults: { lengthMm: 3505, locationId: "loc-y6" } }), {
      weightG: 1,
      pieces: 1,
    });
    expect(reachableStep(d, { yardIds: ["loc-y1", "loc-y2"] })).toBe(0);
    // A company that has no yards any more packs without one; the stale id is not a blocker.
    expect(reachableStep(d, { yardIds: [] })).toBe(1);
  });

  test("toReceiptInput leaves out a yard the company no longer has yards for", () => {
    const d = addBundle(draftWith({ defaults: { lengthMm: 3505, locationId: "loc-y6" } }), { weightG: 1, pieces: 1 });
    expect(toReceiptInput(d, "inch", { yardIds: [] })).not.toHaveProperty("locationId");
    expect(toReceiptInput(d, "inch", { yardIds: ["loc-y6"] })?.locationId).toBe("loc-y6");
  });
});

describe("clientRequestId of a save (BACKLOG 50)", () => {
  const key = "0b6f0c1e-2f1a-4c55-9a64-3f1d2e7a9b10";
  test("the same session and bundles give the same key; any change gives another", () => {
    const d = addBundle(draftWith({ step: 2 }), { weightG: 52_400, pieces: 21 });
    const input = toReceiptInput(d, "inch")!;
    const first = receiptRequestKey(key, input);
    expect(receiptRequestKey(key, toReceiptInput(d, "inch")!)).toBe(first);
    expect(first).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    const more = toReceiptInput(addBundle(d, { weightG: 50_000, pieces: 20 }), "inch")!;
    expect(receiptRequestKey(key, more)).not.toBe(first);
    expect(receiptRequestKey("1c2d3e4f-0000-4000-8000-000000000000", input)).not.toBe(first);
  });

  test("the session key survives a reload, and a bad one drops the draft", () => {
    const s = memoryStorage();
    const d = { ...addBundle(draftWith(), { weightG: 52_400, pieces: 21 }), sessionKey: key };
    writeDraft(s, d);
    expect(readDraft(s, "co-1")?.sessionKey).toBe(key);
    s.setItem(PACK_DRAFT_KEY, JSON.stringify({ ...d, sessionKey: "no spaces allowed" }));
    expect(readDraft(s, "co-1")).toBeNull();
  });
});

describe("W3-AG-W: the trolley line in the draft and the receipt", () => {
  test("the chosen line goes into the receipt, and survives a reload", () => {
    const d = addBundle(draftWith({ defaults: { lengthMm: 3658, ageingRowId: "row-9" } }), { weightG: 1000, pieces: 1 });
    expect(toReceiptInput(d, "inch")).toMatchObject({ ageingRowId: "row-9" });
    const s = memoryStorage();
    writeDraft(s, d);
    expect(readDraft(s, "co-1")?.defaults.ageingRowId).toBe("row-9");
  });

  test("no line, no key (a hand pack sends nothing about a trolley)", () => {
    const d = addBundle(draftWith(), { weightG: 1000, pieces: 1 });
    expect(toReceiptInput(d, "inch")).not.toHaveProperty("ageingRowId");
  });

  test("a stored draft with a line that is not text is dropped", () => {
    const s = memoryStorage();
    s.setItem("orrn.packDraft", JSON.stringify({ ...draftWith(), defaults: { lengthMm: 3658, ageingRowId: 5 } }));
    expect(readDraft(s, "co-1")).toBeNull();
  });
});

describe("recut reason", () => {
  const base = draftWith({ defaults: { lengthMm: 3000, ageingRowId: "row-9", trolleyCutMm: 3658 } });
  const rows = (d: PackDraft) => toReceiptInput(d, "mm")!.rows;

  test("sent only for a row shorter than the trolley line, and only when not blank", () => {
    let d = addBundle(base, { weightG: 1000, pieces: 1, recutReason: "  Bend at one end " });
    d = addBundle(d, { weightG: 1000, pieces: 1, lengthMm: 3658, recutReason: "stale" });
    d = addBundle(d, { weightG: 1000, pieces: 1, recutReason: "   " });
    d = addBundle(d, { weightG: 1000, pieces: 1 });
    const r = rows(d);
    expect(r[0]?.recutReason).toBe("Bend at one end");
    expect(r[1]).not.toHaveProperty("recutReason");
    expect(r[2]).not.toHaveProperty("recutReason");
    expect(r[3]).not.toHaveProperty("recutReason");
  });

  test("never sent without a trolley line", () => {
    const d = addBundle(draftWith({ defaults: { lengthMm: 3000 } }), { weightG: 1000, pieces: 1, recutReason: "x" });
    expect(rows(d)[0]).not.toHaveProperty("recutReason");
  });

  test("a stored draft from before the field loads, and a new one round-trips", () => {
    const s = memoryStorage();
    const old = addBundle(draftWith({ defaults: { lengthMm: 3000, ageingRowId: "row-9" } }), { weightG: 1000, pieces: 1 });
    s.setItem("orrn.packDraft", JSON.stringify(old));
    expect(readDraft(s, "co-1")?.bundles[0]?.recutReason).toBeUndefined();
    writeDraft(s, addBundle(base, { weightG: 1000, pieces: 1, recutReason: "Bend" }));
    expect(readDraft(s, "co-1")?.bundles[0]?.recutReason).toBe("Bend");
    expect(readDraft(s, "co-1")?.defaults.trolleyCutMm).toBe(3658);
  });
});
