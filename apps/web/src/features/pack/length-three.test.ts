import { describe, expect, test as it } from "bun:test";

import { feetInchesText, lengthBoxTexts, lengthDoubt, lengthMmOf, lengthTypedFromMm, typeLength, type LengthTyped } from "./length-three";

describe("pack cut length, three boxes", () => {
  it("feet typed: inch and mm follow (12.5 ft = 150 in = 3810 mm)", () => {
    const v = { typed: "ft", text: "12.5" } as const;
    expect(lengthMmOf(v)).toBe(3810);
    expect(lengthBoxTexts(v)).toEqual({ ft: "12.5", in: "150", mm: "3810" });
  });
  it("inch typed with decimals", () => {
    const v = { typed: "in", text: "150" } as const;
    expect(lengthMmOf(v)).toBe(3810);
    expect(lengthBoxTexts(v)).toEqual({ ft: "12.5", in: "150", mm: "3810" });
    expect(lengthMmOf({ typed: "in", text: "10.5" })).toBe(267); // 266.7
  });
  it("mm typed: ft and in trimmed to 3 decimals", () => {
    expect(lengthBoxTexts({ typed: "mm", text: "3658" })).toEqual({ ft: "12.001", in: "144.016", mm: "3658" });
    expect(lengthMmOf({ typed: "mm", text: "3658.4" })).toBe(3658);
    expect(lengthMmOf({ typed: "mm", text: "3658.5" })).toBe(3659);
  });
  it("empty and junk give no length and no derived text", () => {
    expect(lengthMmOf({ typed: "ft", text: "" })).toBeNull();
    expect(lengthMmOf({ typed: "mm", text: "abc" })).toBeNull();
    expect(lengthBoxTexts({ typed: "in", text: "" })).toEqual({ ft: "", in: "", mm: "" });
  });
  it("zero, negative and unsafe lengths stay invalid without plausible derived values", () => {
    expect(lengthBoxTexts({ typed: "ft", text: "0" })).toEqual({ ft: "0", in: "", mm: "" });
    expect(lengthBoxTexts({ typed: "in", text: "-1" })).toEqual({ ft: "", in: "-1", mm: "" });
    const tooLong = "9".repeat(100);
    expect(lengthMmOf({ typed: "ft", text: tooLong })).toBeNull();
    expect(lengthBoxTexts({ typed: "ft", text: tooLong })).toEqual({ ft: tooLong, in: "", mm: "" });
  });
  it("a default in mm shows typed in the mm box", () => {
    expect(lengthTypedFromMm(3658)).toEqual({ typed: "mm", text: "3658" });
    expect(lengthTypedFromMm(0)).toEqual({ typed: "mm", text: "" });
  });
});

/** Types in the boxes in order, starting from an empty or prefilled length. */
const typed = (steps: [LengthTyped["typed"], string][], from: LengthTyped = lengthTypedFromMm(0)) =>
  steps.reduce((v, [box, text]) => typeLength(v, box, text), from);

describe("pack cut length: when the packer must confirm it", () => {
  it("a normal length typed in one box needs nothing", () => {
    expect(lengthDoubt(typed([["ft", "1"], ["ft", "11"], ["ft", "11.5"]]), 0)).toBeNull();
    expect(lengthDoubt(typed([["in", "138"]]), 0)).toBeNull();
    expect(lengthDoubt(typed([["mm", "3505"]]), 0)).toBeNull();
  });
  it("11 in Feet then 6 in Inch: the 6 in replaced 11 ft, and 11 ft 6 in is offered", () => {
    const d = lengthDoubt(typed([["ft", "11"], ["in", "6"]]), 0)!;
    expect(d.mm).toBe(152);
    expect(d.short).toBe(true);
    expect(d.firstMm).toBe(3353);
    expect(d.sum).toEqual({ typed: "in", text: "138", hand: true });
    expect(lengthMmOf(d.sum!)).toBe(3505);
    expect(lengthDoubt(d.sum!, 0)).toBeNull();
  });
  it("the order of the two boxes does not matter", () => {
    const d = lengthDoubt(typed([["in", "6"], ["ft", "11"]]), 0)!;
    expect(d.mm).toBe(3353);
    expect(d.short).toBe(false);
    expect(d.firstMm).toBe(152);
    expect(d.sum?.text).toBe("138");
  });
  it("the first length is kept while the second box is cleared and typed again", () => {
    expect(lengthDoubt(typed([["ft", "11"], ["in", "13"], ["in", ""], ["in", "6"]]), 0)?.firstMm).toBe(3353);
  });
  it("12 inches or more, or part feet, is a whole length: nothing to add up, still confirmed", () => {
    const d = lengthDoubt(typed([["ft", "11"], ["in", "1326"]]), 0)!;
    expect(d.firstMm).toBe(3353);
    expect(d.sum).toBeNull();
    expect(lengthDoubt(typed([["ft", "11.5"], ["in", "6"]]), 0)?.sum).toBeNull();
    expect(lengthDoubt(typed([["ft", "11"], ["mm", "6"]]), 0)?.sum).toBeNull();
  });
  it("11 in Feet then 138 in Inch is asked about too: 11 ft was replaced", () => {
    const d = lengthDoubt(typed([["ft", "11"], ["in", "138"]]), 0)!;
    expect(d).toMatchObject({ mm: 3505, short: false, firstMm: 3353, sum: null });
  });
  it("the same length typed in two boxes, or a box cleared first, replaces nothing", () => {
    expect(lengthDoubt(typed([["ft", "11.5"], ["in", "138"]]), 0)).toBeNull();
    expect(lengthDoubt(typed([["ft", "11"], ["ft", ""], ["in", "138"]]), 0)).toBeNull();
  });
  it("under 3 ft is short; 3 ft is not", () => {
    expect(lengthDoubt(typed([["in", "35.9"]]), 0)).toMatchObject({ short: true, firstMm: null, sum: null });
    expect(lengthDoubt(typed([["ft", "3"]]), 0)).toBeNull();
  });
  it("a length from the order, the trolley or the draft is never questioned, nor is replacing it", () => {
    expect(lengthDoubt(lengthTypedFromMm(600), 0)).toBeNull();
    expect(lengthDoubt(typed([["ft", "11.5"]], lengthTypedFromMm(3658)), 0)).toBeNull();
  });
  it("a length already accepted is not asked again; nothing typed is no doubt", () => {
    expect(lengthDoubt(typed([["in", "6"]]), 152)).toBeNull();
    expect(lengthDoubt(typed([["ft", "0"]]), 0)).toBeNull();
  });
  it("the full length reads in feet and inches on every plant", () => {
    expect(feetInchesText(3505)).toBe("11 ft 6 in");
    expect(feetInchesText(3353)).toBe("11 ft");
    expect(feetInchesText(152)).toBe("6 in");
  });
});
