import { field, rangeCheck } from "./field";
import type { TargetDef } from "./types";

/** `dieInstanceStatuses` in packages/db/src/schema/dies.ts. */
export const DIE_COPY_STATUSES = ["in_use", "available", "at_nitriding", "at_maker", "retired", "on_trial"] as const;

/** Commit through `dieInstance.create`. */
export const dieCopiesTarget: TargetDef = {
  id: "die_copies",
  order: 31,
  fields: [
    field("series", { note: "Blank when the die has no series" }),
    field("sectionCode", { required: true, resolver: "section_by_code" }),
    field("dieNo", { resolver: "die_copy_by_code", note: "The plant's own number of the die, permanent. Not the maker's number" }),
    field("tierRank", { kind: "count", check: rangeCheck(1, 99, "out_of_range") }),
    field("makerDieNo", { resolver: "die_copy_by_code" }),
    field("makerProjectNo"),
    field("supplier"),
    field("trialKgPer12ft", { kind: "linear_mass", magnitude: "die.band" }),
    field("hardness", { kind: "count", note: "Surface hardness, HV" }),
    field("lifeKg", { kind: "mass", note: "Life in kg, stored in grams" }),
    field("status", { enum: DIE_COPY_STATUSES }),
    field("notes"),
  ],
  keys: ["dieNo", "makerDieNo"],
  keyResolvers: { dieNo: "die_copy_by_code", makerDieNo: "die_copy_by_code" },
  checkRow: null,
};
