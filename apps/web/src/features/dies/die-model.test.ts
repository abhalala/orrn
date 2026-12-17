import { describe, expect, test } from "bun:test";

import { dieToDraft, draftToDieInput, draftToExtrasInput, EMPTY_DIE_DRAFT, geometryText, kgText, parseGeometry, validateDieDraft, type StoredDie } from "./die-model";

const DIE: StoredDie = {
  series: "PATTI",
  sectionCode: "14701",
  name: 'Patti 1" x 1/8"',
  legMm: null,
  widthMm: 25,
  thicknessMm: 10,
  dimensions: { widthMm: 25, thicknessMm: 10, heightMm: 4 },
  weightMinG: 2400,
  weightMaxG: 2650,
  status: "active",
  notes: null,
};

describe("kgText", () => {
  test("grams to kg text without float noise or trailing zeros", () => {
    expect(kgText(2400)).toBe("2.4");
    expect(kgText(2650)).toBe("2.65");
    expect(kgText(2455)).toBe("2.455");
    expect(kgText(3000)).toBe("3");
  });
});

describe("geometryText and parseGeometry", () => {
  test("mm companies see mm, inch companies see inches to 3 decimals", () => {
    expect(geometryText(10, "mm")).toBe("10");
    expect(geometryText(3.2, "mm")).toBe("3.2");
    expect(geometryText(10, "inch")).toBe("0.394");
    expect(geometryText(25.4, "inch")).toBe("1");
    expect(geometryText(3.2, "inch")).toBe("0.126");
    expect(geometryText(null, "inch")).toBe("");
  });

  test("text back to mm at the server's 0.1 mm precision", () => {
    expect(parseGeometry("10", "mm")).toBe(10);
    expect(parseGeometry("3.25", "mm")).toBe(3.3);
    expect(parseGeometry("0.125", "inch")).toBe(3.2);
    expect(parseGeometry("1", "inch")).toBe(25.4);
    expect(parseGeometry("", "inch")).toBeNull();
    expect(parseGeometry("  ", "mm")).toBeNull();
    expect(parseGeometry("1.2.3", "mm")).toBe("invalid");
    expect(parseGeometry("abc", "mm")).toBe("invalid");
  });
});

describe("dieToDraft", () => {
  test("weights in kg/12ft, geometry in the company unit", () => {
    expect(dieToDraft(DIE, "inch")).toEqual({
      series: "PATTI",
      sectionCode: "14701",
      name: 'Patti 1" x 1/8"',
      weightMin: "2.4",
      weightMax: "2.65",
      status: "active",
      notes: "",
      width: "0.984",
      thickness: "0.394",
      leg: "",
      profileKind: "",
      alloy: "",
      temper: "",
      wall: "",
      ownerId: "",
      ownerName: "",
      ownerUnknown: false,
    });
  });

  test("width and thickness fall back to the legacy dimensions blob", () => {
    const legacy = { ...DIE, widthMm: null, thicknessMm: null, dimensions: { widthMm: 30, thicknessMm: 2 } };
    expect(dieToDraft(legacy, "mm")).toMatchObject({ width: "30", thickness: "2" });
  });
});

describe("draftToDieInput (N6: untouched fields keep the stored value exactly)", () => {
  test("an inch company saving an untouched die with 10 mm thickness still sends 10 mm", () => {
    const draft = dieToDraft(DIE, "inch");
    const input = draftToDieInput(draft, "inch", DIE);
    expect(input.thicknessMm).toBe(10);
    expect(input.widthMm).toBe(25);
    expect(input.weightMinG).toBe(2400);
    expect(input.weightMaxG).toBe(2650);
    // Without N6 the round trip would send 0.394 in = 10.0076 mm -> 10, but 0.984 in = 24.99 mm -> 25.0
    // only by luck; a 3.2 mm thickness shown as 0.126 in would come back as 3.2004 -> 3.2 and a
    // 9.9 mm one as 0.39 in -> 9.9. The rule is simple: untouched means unchanged.
    expect(input.dimensions).toEqual({ widthMm: 25, thicknessMm: 10, heightMm: 4 });
  });

  test("a stored value off the 0.1 mm grid goes back exactly when untouched", () => {
    // A legacy 1.27 mm (0.05 in) thickness shows as "0.05" in an inch plant and as "1.3" in a mm
    // plant; parsing either back would store 1.3 mm. Untouched must send 1.27.
    const legacy: StoredDie = { ...DIE, thicknessMm: null, dimensions: { thicknessMm: 1.27, widthMm: 25 } };
    for (const unit of ["inch", "mm"] as const) {
      const input = draftToDieInput(dieToDraft(legacy, unit), unit, legacy);
      expect(input.thicknessMm).toBe(1.27);
      expect(input.dimensions).toEqual({ thicknessMm: 1.27, widthMm: 25 });
    }
    // A stored weight in grams that kg text would round (2455.4 is not whole grams) is not rewritten either.
    const grams: StoredDie = { ...DIE, weightMinG: 2400.4 };
    expect(draftToDieInput(dieToDraft(grams, "mm"), "mm", grams).weightMinG).toBe(2400.4);
  });

  test("a changed field is converted from the company unit; other fields stay as stored", () => {
    const draft = { ...dieToDraft(DIE, "inch"), thickness: "0.125" };
    const input = draftToDieInput(draft, "inch", DIE);
    expect(input.thicknessMm).toBe(3.2);
    expect(input.widthMm).toBe(25);
    expect(input.dimensions).toEqual({ widthMm: 25, thicknessMm: 3.2, heightMm: 4 });
  });

  test("clearing a measurement sends null and drops it from dimensions", () => {
    const draft = { ...dieToDraft(DIE, "mm"), width: "" };
    const input = draftToDieInput(draft, "mm", DIE);
    expect(input.widthMm).toBeNull();
    expect(input.dimensions).toEqual({ thicknessMm: 10, heightMm: 4 });
  });

  test("weights typed in kg/12ft are stored as whole grams", () => {
    const draft = { ...dieToDraft(DIE, "mm"), weightMin: "2.45", weightMax: "2.7" };
    const input = draftToDieInput(draft, "mm", DIE);
    expect(input.weightMinG).toBe(2450);
    expect(input.weightMaxG).toBe(2700);
  });

  test("a new die converts everything and trims text", () => {
    const draft = {
      ...EMPTY_DIE_DRAFT,
      series: " TEE ",
      sectionCode: " 13090 ",
      name: "  ",
      weightMin: "2.7",
      weightMax: "2.9",
      width: "1.25",
    };
    expect(draftToDieInput(draft, "inch")).toEqual({
      series: "TEE",
      sectionCode: "13090",
      name: null,
      weightMinG: 2700,
      weightMaxG: 2900,
      status: "active",
      notes: null,
      widthMm: 31.8,
      thicknessMm: null,
      legMm: null,
      dimensions: { widthMm: 31.8 },
    });
  });
});

describe("validateDieDraft", () => {
  const ok = { ...EMPTY_DIE_DRAFT, series: "TEE", sectionCode: "13090", weightMin: "2.7", weightMax: "2.9" };

  test("a complete draft has no errors", () => {
    expect(validateDieDraft(ok, "mm")).toEqual({});
  });

  test("only the section code is required; a series is not, and the weight range may be left empty when nobody knows it", () => {
    expect(validateDieDraft(EMPTY_DIE_DRAFT, "mm")).toEqual({
      sectionCode: "errors.required",
    });
    const unknown = { ...ok, weightMin: "", weightMax: " " };
    expect(validateDieDraft(unknown, "mm")).toEqual({});
    const input = draftToDieInput(unknown, "mm");
    expect(input).not.toHaveProperty("weightMinG");
    expect(input).not.toHaveProperty("weightMaxG");
  });

  test("half a weight range is refused", () => {
    expect(validateDieDraft({ ...ok, weightMax: "" }, "mm")).toEqual({ weightMax: "errors.required" });
    expect(validateDieDraft({ ...ok, weightMin: "" }, "mm")).toEqual({ weightMin: "errors.required" });
  });

  test("emptying both weights of a stated range says it is not known; emptying one is refused", () => {
    const empty = { ...dieToDraft(DIE, "mm"), weightMin: "", weightMax: "" };
    expect(validateDieDraft(empty, "mm")).toEqual({});
    const input = draftToDieInput(empty, "mm", DIE);
    expect(input.rangeStated).toBe(false);
    expect(input).not.toHaveProperty("weightMinG");
    expect(validateDieDraft({ ...dieToDraft(DIE, "mm"), weightMax: "" }, "mm")).toEqual({ weightMax: "errors.required" });
  });

  test("a guessed range opens empty and stays untouched", () => {
    const guessed = { ...DIE, rangeDeclared: false };
    const draft = dieToDraft(guessed, "mm");
    expect([draft.weightMin, draft.weightMax]).toEqual(["", ""]);
    expect(validateDieDraft(draft, "mm")).toEqual({});
    expect(draftToDieInput(draft, "mm", guessed)).not.toHaveProperty("weightMinG");
    expect(draftToDieInput(draft, "mm", guessed)).not.toHaveProperty("rangeStated");
    // Typed into the empty form, the figures are the person's own, even when they equal the guess.
    const typed = { ...draft, weightMin: kgText(DIE.weightMinG), weightMax: kgText(DIE.weightMaxG) };
    expect(draftToDieInput(typed, "mm", guessed)).toMatchObject({ weightMinG: DIE.weightMinG, weightMaxG: DIE.weightMaxG, rangeStated: true });
    expect(draftToDieInput(dieToDraft(DIE, "mm"), "mm", DIE)).not.toHaveProperty("rangeStated");
  });

  test("weights must be above zero and max can't be below min", () => {
    expect(validateDieDraft({ ...ok, weightMin: "0" }, "mm")).toEqual({ weightMin: "errors.notPositive" });
    expect(validateDieDraft({ ...ok, weightMin: "3", weightMax: "2.9" }, "mm")).toEqual({ weightMax: "dies.form.rangeOrder" });
    expect(validateDieDraft({ ...ok, weightMin: "2.9", weightMax: "2.9" }, "mm")).toEqual({});
  });

  test("a comma is digit grouping only, never a decimal point (2,65 is not 265)", () => {
    expect(validateDieDraft({ ...ok, weightMin: "2,65" }, "mm")).toEqual({ weightMin: "errors.invalidNumber" });
    expect(validateDieDraft({ ...ok, weightMax: "2,9" }, "mm")).toEqual({ weightMax: "errors.invalidNumber" });
    expect(validateDieDraft({ ...ok, thickness: "0,125" }, "inch")).toEqual({ thickness: "errors.invalidNumber" });
    expect(validateDieDraft({ ...ok, width: "1,2,3" }, "mm")).toEqual({ width: "errors.invalidNumber" });
    // Real grouping still reads: 1,250.5 mm and the Indian 1,25,000.
    expect(validateDieDraft({ ...ok, width: "1,250.5" }, "mm")).toEqual({});
    expect(parseGeometry("1,250.5", "mm")).toBe(1250.5);
    expect(parseGeometry("1,25,000", "mm")).toBe(125000);
    expect(parseGeometry("0,125", "inch")).toBe("invalid");
  });

  test("measurements are optional but must be numbers", () => {
    expect(validateDieDraft({ ...ok, thickness: "1.2.3" }, "mm")).toEqual({ thickness: "errors.invalidNumber" });
    expect(validateDieDraft({ ...ok, thickness: "" }, "inch")).toEqual({});
  });
});

describe("draftToExtrasInput (D16: shape, alloy, temper, wall, owner)", () => {
  const SHAPED: StoredDie = { ...DIE, profileKind: "hollow", alloy: "6063", temper: "T6", wallTenthMm: 12, ownerCustomerId: "cust-1", ownerName: "KD Extrusion" };

  test("an edit that touches none of them sends none of them", () => {
    expect(draftToExtrasInput(dieToDraft(SHAPED, "mm"), "mm", SHAPED, true)).toEqual({});
  });

  test("a changed field is sent; the wall is typed in mm and stored in tenths", () => {
    const draft = { ...dieToDraft(SHAPED, "mm"), profileKind: "solid" as const, alloy: " 6061 ", temper: "T5", wall: "1.4" };
    expect(draftToExtrasInput(draft, "mm", SHAPED, true)).toEqual({ profileKind: "solid", alloy: "6061", temper: "T5", wallHundredthMm: 140 });
  });

  test("an emptied field is sent as null so the server clears it", () => {
    const draft = { ...dieToDraft(SHAPED, "mm"), alloy: "", wall: "", profileKind: "" as const, ownerId: "", ownerName: "" };
    expect(draftToExtrasInput(draft, "mm", SHAPED, true)).toEqual({ profileKind: null, alloy: null, wallHundredthMm: null, ownerCustomerId: null });
  });

  test("the owner is never sent by a role that cannot publish masters", () => {
    const draft = { ...dieToDraft(SHAPED, "mm"), ownerId: "cust-2", ownerName: "Other" };
    expect(draftToExtrasInput(draft, "mm", SHAPED, false)).toEqual({});
    expect(draftToExtrasInput(draft, "mm", SHAPED, true)).toEqual({ ownerCustomerId: "cust-2" });
  });

  test("a new die sends only what was filled, so a blank alloy takes the plant default", () => {
    const draft = { ...EMPTY_DIE_DRAFT, series: "TEE", sectionCode: "1", profileKind: "semi" as const, wall: "2" };
    expect(draftToExtrasInput(draft, "mm", undefined, true)).toEqual({ profileKind: "semi", wallHundredthMm: 200 });
  });

  test("a wall that is not a number of mm is a field error", () => {
    const bad = { ...EMPTY_DIE_DRAFT, series: "TEE", sectionCode: "1", weightMin: "2.7", weightMax: "2.9", wall: "abc" };
    expect(validateDieDraft(bad, "mm")).toEqual({ wall: "dieRoom.band.wallInvalid" });
  });
});
