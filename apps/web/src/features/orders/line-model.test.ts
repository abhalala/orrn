import { describe, expect, test } from "bun:test";

import { cutLengthMm, draftFromLine, lengthInputOf, lineProblems, newLine, parseKgG, parsePieces, quoteArgs, ratePaiseOf, toLineEditInput, toLineInput, wantedMilliOf, type LineDraft } from "./line-model";

const base = (patch: Partial<LineDraft>): LineDraft => ({
  ...newLine("k"),
  die: { id: "die-1", label: "14701 Patti" },
  feet: "18",
  ...patch,
});

describe("rate entry is exact (units layer slice b)", () => {
  test("regression: 1.005 per kg is 101 paise; the float product gave 100", () => {
    expect(Math.round(1.005 * 100)).toBe(100);
    expect(ratePaiseOf("1.005")).toBe(101);
    expect(ratePaiseOf("201.5")).toBe(20_150);
    expect(ratePaiseOf("0.285")).toBe(29); // float: 28.499999999999996
    expect(Math.round(0.285 * 100)).toBe(28);
  });
  test("what parsed before still parses, and junk is still null", () => {
    for (const [text, paise] of [["12,345.5", 1_234_550], [".5", 50], ["5.", 500], ["0", 0], [" 201 ", 20_100]] as const) {
      expect(ratePaiseOf(text)).toBe(paise);
    }
    for (const text of ["", "abc", "12abc", "-1", "1e3"]) expect(ratePaiseOf(text)).toBeNull();
  });
  test("over a seeded range it equals the exact decimal arithmetic", () => {
    let seed = 99;
    const next = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
    for (let i = 0; i < 5000; i++) {
      const whole = Math.floor(next() * 5000);
      const frac = String(Math.floor(next() * 1000)).padStart(3, "0");
      // whole.frac rupees, three decimals: paise = whole*100 + round-half-up(frac/10)
      const want = whole * 100 + Math.floor((Number(frac) + 5) / 10);
      expect(ratePaiseOf(`${whole}.${frac}`)).toBe(want);
    }
  });
});

describe("line input", () => {
  test("feet and inches become whole mm; mm companies read mm", () => {
    expect(cutLengthMm({ feet: "18", inches: "", mm: "" }, "inch")).toBe(5486);
    expect(cutLengthMm({ feet: "12", inches: "6", mm: "" }, "inch")).toBe(3810);
    expect(cutLengthMm({ feet: "", inches: "", mm: "3658" }, "mm")).toBe(3658);
    expect(cutLengthMm({ feet: "", inches: "", mm: "" }, "inch")).toBeNull();
  });

  test("pieces are whole and positive; kg goes to grams", () => {
    expect(parsePieces("30")).toBe(30);
    expect(parsePieces("1,200")).toBe(1200);
    expect(parsePieces("0")).toBeNull();
    expect(parsePieces("2.5")).toBeNull();
    expect(parseKgG("553.5")).toBe(553_500);
    expect(parseKgG("")).toBeNull();
  });
});

describe("quoteArgs", () => {
  test("nothing to quote until die, length and one side are in", () => {
    expect(quoteArgs(base({}), "inch")).toBeNull();
    expect(quoteArgs(base({ basis: "pcs", pcsText: "" }), "inch")).toBeNull();
    expect(quoteArgs(base({ die: null, basis: "pcs", pcsText: "30" }), "inch")).toBeNull();
  });

  test("by pieces sends pcs only; by kg sends grams only", () => {
    expect(quoteArgs(base({ basis: "pcs", pcsText: "30", copy: "copy:c1" }), "inch")).toEqual({
      sectionId: "die-1",
      dieInstanceId: "c1",
      cutLengthMm: 5486,
      qtyBasis: "pcs",
      weightBasis: "copy_current",
      pcs: 30,
    });
    expect(quoteArgs(base({ basis: "kg", kgText: "8000", copy: "tier:1" }), "inch")).toEqual({
      sectionId: "die-1",
      dieInstanceId: null,
      cutLengthMm: 5486,
      qtyBasis: "kg",
      weightBasis: "copy_current",
      kgG: 8_000_000,
    });
  });
});

describe("lineProblems", () => {
  test("a blank line names what is missing", () => {
    expect(lineProblems(newLine("k"), "inch")).toEqual({
      die: "orders.form.errors.die",
      length: "orders.form.errors.length",
      qty: "orders.form.errors.qty",
    });
    expect(lineProblems(base({ basis: "pcs", pcsText: "30" }), "inch")).toEqual({});
  });
  test("a rate the exact parser refuses is a problem when rates are on, never dropped without a word", () => {
    const line = (rate: string) => base({ basis: "pcs", pcsText: "30", rate });
    for (const rate of ["10,00", "1,0000", "12abc", "-5"]) {
      expect(lineProblems(line(rate), "inch", true)).toEqual({ rate: "orders.form.errors.rate" });
      expect(toLineInput(line(rate), "inch", true)).not.toHaveProperty("ratePaise");
    }
    for (const rate of ["", "  ", "285", "285.50", "1,200.50"]) expect(lineProblems(line(rate), "inch", true)).toEqual({});
    // rates off (the person does not see the box), or the old two-argument call: no rate problem
    expect(lineProblems(line("10,00"), "inch", false)).toEqual({});
    expect(lineProblems(line("10,00"), "inch")).toEqual({});
  });
});

describe("toLineInput", () => {
  test("only the typed side goes to the server; alloy and temper stay with the server unless edited", () => {
    const input = toLineInput(base({ basis: "pcs", pcsText: "30", copy: "tier:2", finish: "anodise" }), "inch", false);
    expect(input).toEqual({
      sectionId: "die-1",
      cutLengthMm: 5486,
      qtyBasis: "pcs",
      pcs: 30,
      weightBasis: "copy_current",
      tierRank: 2,
      finish: "anodise",
    });
  });

  test("an edited alloy wins; a rate is sent only when rates are on", () => {
    const d = base({ basis: "kg", kgText: "100", alloy: " 6061 ", rate: "201.5" });
    expect(toLineInput(d, "inch", true)).toMatchObject({ alloy: "6061", ratePaise: 20_150, kgG: 100_000 });
    expect(toLineInput(d, "inch", false)).not.toHaveProperty("ratePaise");
  });
});

describe("editing a booked line (review I-1)", () => {
  const stored = {
    lineId: "line-1",
    sectionId: "die-1",
    sectionCode: "14701",
    sectionName: "Patti",
    series: "PATTI",
    cutLengthMm: 5486,
    orderedPcs: 30,
    orderedG: 553_500,
    finish: "anodise" as string | null,
  };
  const detail = {
    dieInstanceId: null as string | null,
    tierRank: 1 as number | null,
    qtyBasis: "pcs" as string | null,
    weightBasis: "copy_current" as string | null,
    alloy: "6063",
    temper: "T6",
    ratePaise: 20150 as number | null | undefined,
  };

  test("the length goes back into the fields it was typed in", () => {
    expect(lengthInputOf(5486, "inch")).toEqual({ feet: "18", inches: "", mm: "" });
    expect(lengthInputOf(3810, "inch")).toEqual({ feet: "12", inches: "6", mm: "" });
    expect(lengthInputOf(3664, "inch")).toEqual({ feet: "12", inches: "0.25", mm: "" });
    expect(lengthInputOf(3658, "mm")).toEqual({ feet: "", inches: "", mm: "3658" });
  });

  test("a stored line becomes a draft with its id, copy choice, committed side and basis", () => {
    const d = draftFromLine("k1", stored, detail, "inch", true);
    expect(d).toMatchObject({
      id: "line-1",
      die: { id: "die-1", label: "14701 Patti" },
      copy: "tier:1",
      feet: "18",
      inches: "",
      basis: "pcs",
      pcsText: "30",
      kgText: "",
      weightBasis: "copy_current",
      alloy: "6063",
      temper: "T6",
      finish: "anodise",
      rate: "201.50",
    });
    expect(cutLengthMm(d, "inch")).toBe(5486);
    const kgLine = draftFromLine("k2", stored, { ...detail, qtyBasis: "kg", dieInstanceId: "c-9", tierRank: null, weightBasis: "band_start" }, "inch", false);
    expect(kgLine).toMatchObject({ copy: "copy:c-9", basis: "kg", kgText: "553.500", pcsText: "", weightBasis: "band_start", rate: "" });
    // A PL-8 line (no qtyBasis) is edited by kg unless it only has pieces.
    expect(draftFromLine("k3", stored, { ...detail, qtyBasis: null }, "inch", false).basis).toBe("kg");
  });

  test("the edit input carries the line id, only the typed side, and an explicit unpin", () => {
    const d = draftFromLine("k1", stored, detail, "inch", false);
    const input = toLineEditInput({ ...d, pcsText: "31" }, "inch", false);
    expect(input).toMatchObject({ id: "line-1", sectionId: "die-1", cutLengthMm: 5486, qtyBasis: "pcs", pcs: 31, dieInstanceId: null, tierRank: 1 });
    expect("kgG" in input).toBe(false);
    const fresh = toLineEditInput({ ...newLine("n"), die: { id: "die-2", label: "x" }, feet: "12", basis: "kg", kgText: "100" }, "inch", false);
    expect(fresh).toMatchObject({ sectionId: "die-2", kgG: 100_000, dieInstanceId: null, tierRank: null });
    expect("id" in fresh).toBe(false);
  });

  test("a booked line is quoted on its own locked basis (lineId)", () => {
    const d = draftFromLine("k1", stored, detail, "inch", false);
    expect(quoteArgs(d, "inch")).toMatchObject({ lineId: "line-1", pcs: 30 });
    expect(quoteArgs(base({ basis: "pcs", pcsText: "3" }), "inch")).not.toHaveProperty("lineId");
  });
});

describe("a PL-8 line left untouched", () => {
  test("is sent back with its stored figures and no committed side; touched, it takes the Wave 1 maths", () => {
    const stored = { lineId: "l", sectionId: "d", sectionCode: "1", sectionName: null, series: "S", cutLengthMm: 3658, orderedPcs: 40, orderedG: 100_000, finish: null };
    const detail = { dieInstanceId: null, tierRank: null, qtyBasis: null, weightBasis: null, alloy: null, temper: null };
    const d = draftFromLine("k", stored, detail, "inch", false);
    const same = toLineEditInput(d, "inch", false);
    expect(same).toMatchObject({ id: "l", kgG: 100_000, pcs: 40 });
    expect(same).not.toHaveProperty("qtyBasis");
    const touched = toLineEditInput({ ...d, kgText: "120" }, "inch", false);
    expect(touched).toMatchObject({ id: "l", qtyBasis: "kg", kgG: 120_000 });
  });
});

describe("wanted kg/12ft (information only)", () => {
  const stored = { lineId: "l1", sectionId: "die-1", sectionCode: "14701", sectionName: "Patti", series: "S", cutLengthMm: 5486, orderedPcs: 30, orderedG: 553_500, finish: null };
  const w1 = { dieInstanceId: null, tierRank: null, qtyBasis: "pcs", weightBasis: "copy_current", alloy: null, temper: null };

  test("typed kg becomes grams per 12 ft; blank, zero and junk are none", () => {
    expect(wantedMilliOf("2.45")).toBe(2_450);
    expect(wantedMilliOf("12")).toBe(12_000);
    for (const text of ["", "0", "2,5", "abc", "-1"]) expect(wantedMilliOf(text)).toBeNull();
  });

  test("a new line sends it only when typed; a wrong number is a problem, a blank is not", () => {
    const line = (wantedKg12: string) => base({ basis: "pcs", pcsText: "30", wantedKg12 });
    expect(toLineInput(line("2.45"), "inch", false)).toMatchObject({ wantedKgPer12ftMilli: 2_450 });
    expect("wantedKgPer12ftMilli" in toLineInput(line(""), "inch", false)).toBe(false);
    expect(lineProblems(line("2,5"), "inch")).toEqual({ wanted: "orders.form.errors.wanted" });
    expect(lineProblems(line("0"), "inch")).toEqual({ wanted: "orders.form.errors.wanted" });
    expect(lineProblems(line(""), "inch")).toEqual({});
  });

  test("it is not part of the quote", () => {
    const line = base({ basis: "pcs", pcsText: "30" });
    expect(quoteArgs({ ...line, wantedKg12: "2.45" }, "inch")).toEqual(quoteArgs(line, "inch"));
  });

  test("a saved line comes back to edit and clearing the box sends null", () => {
    const d = draftFromLine("k", { ...stored, wantedKgPer12ftMilli: 2_450 }, w1, "inch", false);
    expect(d.wantedKg12).toBe("2.450");
    expect(toLineEditInput(d, "inch", false)).toMatchObject({ id: "l1", wantedKgPer12ftMilli: 2_450 });
    expect(toLineEditInput({ ...d, wantedKg12: "" }, "inch", false).wantedKgPer12ftMilli).toBeNull();
  });

  test("writing it on an older line keeps that line's stored kg and pieces", () => {
    const d = draftFromLine("k", { ...stored, wantedKgPer12ftMilli: null }, { ...w1, qtyBasis: null, weightBasis: null }, "inch", false);
    const sent = toLineEditInput({ ...d, wantedKg12: "2.45" }, "inch", false);
    expect(sent).toMatchObject({ kgG: 553_500, pcs: 30, wantedKgPer12ftMilli: 2_450 });
    expect("qtyBasis" in sent).toBe(false);
  });
});
