/**
 * Die form model (plan Task 23, audit N6/W9, spec Q1).
 *
 * - The weight range is edited in kg per 12 ft and stored as whole grams (`kgToG`).
 * - Width, thickness and leg are typed in the company's length unit and stored in mm at
 *   0.1 mm precision (ruling R16).
 * - N6: a field the person didn't touch is sent with its stored value exactly, never re-derived
 *   from its display text. An inch company opening a die with a 10 mm thickness and saving it
 *   untouched must still store 10 mm (an inch display rounds, and a round trip would drift).
 */
import { kgToG, MM_PER_INCH, parseDecimal, usableRange, wallMmText, type LengthUnit } from "@orrn/domain";
import type { MessageKey } from "@orrn/i18n";

import { parseWallHundredths } from "@/features/die-room/die-room-model";

export type DieStatus = "active" | "archived";

/** The fields of a stored die the form reads (die.get). */
export type StoredDie = {
  series: string;
  sectionCode: string;
  name: string | null;
  legMm: number | null;
  widthMm: number | null;
  thicknessMm: number | null;
  dimensions: Record<string, unknown> | null;
  weightMinG: number;
  weightMaxG: number;
  /** False: nobody has stated this range (it is a guess, or there is none), so the form opens with it empty. */
  rangeDeclared?: boolean;
  status: DieStatus;
  notes: string | null;
  /** Die room columns (D16). Absent on a die read from an older shape. */
  profileKind?: DieProfileKind | null;
  alloy?: string | null;
  temper?: string | null;
  wallTenthMm?: number | null;
  /** The exact wall (0.65 mm = 65); null on a wall typed to one decimal. */
  wallHundredthMm?: number | null;
  ownerCustomerId?: string | null;
  ownerName?: string | null;
  ownerUnknown?: boolean;
};

export type DieProfileKind = "hollow" | "solid" | "semi";
export const PROFILE_KINDS: readonly DieProfileKind[] = ["hollow", "solid", "semi"];

/** Alloys and tempers the plant already runs; the form offers them and still takes any other text. */
export const KNOWN_ALLOYS = ["6063", "6061", "6082", "6005A", "6060", "6101", "6351"] as const;
export const KNOWN_TEMPERS = ["T5", "T6", "T4", "T52", "T66", "O"] as const;

export type DieDraft = {
  series: string;
  sectionCode: string;
  name: string;
  weightMin: string;
  weightMax: string;
  status: DieStatus;
  notes: string;
  width: string;
  thickness: string;
  leg: string;
  /** "" = not set. */
  profileKind: "" | DieProfileKind;
  alloy: string;
  temper: string;
  /** Wall in mm as typed ("1.2"); "" = not set. */
  wall: string;
  /** Section owner customer id; "" = plant-owned. */
  ownerId: string;
  ownerName: string;
  /** A customer's die whose owner's name is still to fill in. */
  ownerUnknown: boolean;
};

/** 25.4 mm as an exact integer number of tenths. */
const TENTHS_MM_PER_INCH = MM_PER_INCH * 10;

export const GEOMETRY_FIELDS = ["width", "thickness", "leg"] as const;
export type GeometryField = (typeof GEOMETRY_FIELDS)[number];

const GEOMETRY_COLUMN = {
  width: "widthMm",
  thickness: "thicknessMm",
  leg: "legMm",
} as const satisfies Record<GeometryField, keyof StoredDie>;

export const EMPTY_DIE_DRAFT: DieDraft = {
  series: "",
  sectionCode: "",
  name: "",
  weightMin: "",
  weightMax: "",
  status: "active",
  notes: "",
  width: "",
  thickness: "",
  leg: "",
  profileKind: "",
  alloy: "",
  temper: "",
  wall: "",
  ownerId: "",
  ownerName: "",
  ownerUnknown: false,
};

/** What die.create / die.update take. */
export type DieInput = {
  series: string;
  sectionCode: string;
  name: string | null;
  /** Both left out when the weight range is not known and was left empty (`rangeLeftEmpty`). */
  weightMinG?: number;
  weightMaxG?: number;
  /** True when the person typed the range of a die that had none stated (it may equal a guess orrn holds). */
  rangeStated?: true;
  status: DieStatus;
  notes: string | null;
  widthMm: number | null;
  thicknessMm: number | null;
  legMm: number | null;
  dimensions: Record<string, unknown>;
};

function trimNumber(n: number, digits: number): string {
  return String(Number(n.toFixed(digits)));
}

/** Grams to kg text: "2.4", "2.65", never "2.4000000001". */
export function kgText(g: number): string {
  return trimNumber(g / 1000, 3);
}

/** Stored mm as text in the company unit: mm to 0.1, inches to 3 decimals. */
export function geometryText(mm: number | null | undefined, unit: LengthUnit): string {
  if (mm === null || mm === undefined || !Number.isFinite(mm)) return "";
  return unit === "mm" ? trimNumber(mm, 1) : trimNumber(mm / MM_PER_INCH, 3);
}

/**
 * A typed number, or null. A comma is accepted only as digit grouping ("1,250.5", the Indian "1,25,000"): "2,65" is not 265.
 * The rule lives in the shared `parseDecimal` (units layer sweep 3), so this is the same read.
 */
export function readDecimal(text: string): number | null {
  return parseDecimal(text);
}

/** Text in the company unit to mm at 0.1 mm; null when empty, "invalid" when not a number. */
export function parseGeometry(text: string, unit: LengthUnit): number | null | "invalid" {
  if (text.trim() === "") return null;
  const n = readDecimal(text);
  if (n === null) return "invalid";
  // Inches x 254 is tenths of a mm, rounded to the 0.1 mm the server keeps (R16): 1/8 in is
  // 31.75 tenths, so it is stored as 3.2 mm and reads back as 0.126 in.
  return unit === "mm" ? Math.round(n * 10) / 10 : Math.round(n * TENTHS_MM_PER_INCH) / 10;
}

function storedGeometry(die: StoredDie, field: GeometryField): number | null {
  const column = die[GEOMETRY_COLUMN[field]] as number | null;
  if (column !== null && column !== undefined) return column;
  // Older dies kept width and thickness only in the dimensions blob.
  if (field === "width" || field === "thickness") {
    const legacy = die.dimensions?.[GEOMETRY_COLUMN[field]];
    if (typeof legacy === "number" && Number.isFinite(legacy)) return legacy;
  }
  return null;
}

/** Whether the die's own weight range was stated by somebody; a guess is never shown or sent back as one. */
export function rangeStated(die: Pick<StoredDie, "weightMinG" | "weightMaxG" | "rangeDeclared">): boolean {
  return die.rangeDeclared !== false && usableRange(die.weightMinG, die.weightMaxG);
}

function storedWall(die: StoredDie): string {
  const hundredth = die.wallHundredthMm ?? (die.wallTenthMm ?? 0) * 10;
  return hundredth > 0 ? wallMmText(hundredth) : "";
}

export function dieToDraft(die: StoredDie, unit: LengthUnit): DieDraft {
  return {
    series: die.series,
    sectionCode: die.sectionCode,
    name: die.name ?? "",
    weightMin: rangeStated(die) ? kgText(die.weightMinG) : "",
    weightMax: rangeStated(die) ? kgText(die.weightMaxG) : "",
    status: die.status,
    notes: die.notes ?? "",
    width: geometryText(storedGeometry(die, "width"), unit),
    thickness: geometryText(storedGeometry(die, "thickness"), unit),
    leg: geometryText(storedGeometry(die, "leg"), unit),
    profileKind: die.profileKind ?? "",
    alloy: die.alloy ?? "",
    temper: die.temper ?? "",
    wall: storedWall(die),
    ownerId: die.ownerCustomerId ?? "",
    ownerName: die.ownerName ?? "",
    ownerUnknown: die.ownerUnknown ?? false,
  };
}

/** The die room columns die.create / die.update take (D16). Undefined = leave as is. */
export type DieExtrasInput = {
  profileKind?: DieProfileKind | null;
  alloy?: string | null;
  temper?: string | null;
  wallHundredthMm?: number | null;
  ownerCustomerId?: string | null;
  ownerUnknown?: boolean;
};

/**
 * Shape, alloy, temper, wall and (only when `canSetOwner`) owner. On an edit a field the person did
 * not touch is left out so the server keeps it; a field they emptied is sent as null (cleared). The
 * owner is never sent without `canSetOwner`, so a role without masters.publish cannot change it.
 */
export function draftToExtrasInput(draft: DieDraft, unit: LengthUnit, original: StoredDie | undefined, canSetOwner: boolean): DieExtrasInput {
  const opened = original ? dieToDraft(original, unit) : null;
  // Edit: send what changed (an emptied field clears). New die: send only what was filled, so a blank
  // alloy or temper still takes the plant default on the server.
  const send = (field: keyof DieDraft) => (opened ? String(draft[field]).trim() !== String(opened[field]).trim() : String(draft[field]).trim() !== "");
  const out: DieExtrasInput = {};
  if (send("profileKind")) out.profileKind = draft.profileKind || null;
  if (send("alloy")) out.alloy = draft.alloy.trim() || null;
  if (send("temper")) out.temper = draft.temper.trim() || null;
  if (send("wall")) out.wallHundredthMm = parseWallHundredths(draft.wall);
  if (canSetOwner && draft.ownerUnknown) {
    // Marking it takes the old name off on the server, so the name never travels beside the mark.
    if (!opened?.ownerUnknown) out.ownerUnknown = true;
  } else if (canSetOwner) {
    if (send("ownerId")) out.ownerCustomerId = draft.ownerId || null;
    if (opened?.ownerUnknown) out.ownerUnknown = false;
  }
  return out;
}

function kgToGrams(text: string): number {
  return kgToG(readDecimal(text) ?? 0);
}

/**
 * The die.create / die.update input. With `original` (an edit), any field whose text still equals
 * the text the form opened with is sent exactly as stored (N6).
 */
export function draftToDieInput(draft: DieDraft, unit: LengthUnit, original?: StoredDie): DieInput {
  const opened = original ? dieToDraft(original, unit) : null;
  const untouched = (field: keyof DieDraft) => opened !== null && String(draft[field]).trim() === String(opened[field]).trim();

  const geometry = {} as Record<GeometryField, number | null>;
  for (const field of GEOMETRY_FIELDS) {
    if (original && untouched(field)) {
      geometry[field] = storedGeometry(original, field);
    } else {
      const mm = parseGeometry(draft[field], unit);
      geometry[field] = mm === "invalid" ? null : mm;
    }
  }

  const dimensions: Record<string, unknown> = { ...(original?.dimensions ?? {}) };
  for (const field of ["width", "thickness"] as const) {
    const key = GEOMETRY_COLUMN[field];
    if (geometry[field] === null) delete dimensions[key];
    else dimensions[key] = geometry[field];
  }

  const name = draft.name.trim();
  const notes = draft.notes.trim();
  const noRange = rangeLeftEmpty(draft, original);
  return {
    series: draft.series.trim(),
    sectionCode: draft.sectionCode.trim(),
    name: name || null,
    ...(noRange
      ? {}
      : {
          weightMinG: original && untouched("weightMin") ? original.weightMinG : kgToGrams(draft.weightMin),
          weightMaxG: original && untouched("weightMax") ? original.weightMaxG : kgToGrams(draft.weightMax),
          ...(original && !rangeStated(original) ? { rangeStated: true as const } : {}),
        }),
    status: draft.status,
    notes: notes || null,
    widthMm: geometry.width,
    thicknessMm: geometry.thickness,
    legMm: geometry.leg,
    dimensions,
  };
}

export type DieDraftErrors = Partial<Record<keyof DieDraft, MessageKey>>;

/** Both weights left empty: nobody knows the range yet. Not on an edit of a die whose range was stated. */
function rangeLeftEmpty(draft: DieDraft, original: StoredDie | undefined): boolean {
  return (original === undefined || !rangeStated(original)) && !draft.weightMin.trim() && !draft.weightMax.trim();
}

/** Field errors as message keys; an empty object when the draft can be saved. */
export function validateDieDraft(draft: DieDraft, unit: LengthUnit, original?: StoredDie): DieDraftErrors {
  const errors: DieDraftErrors = {};
  if (!draft.sectionCode.trim()) errors.sectionCode = "errors.required";

  const weight = (field: "weightMin" | "weightMax"): number | null => {
    const text = draft[field];
    if (!text.trim()) {
      errors[field] = "errors.required";
      return null;
    }
    const n = readDecimal(text);
    if (n === null) {
      errors[field] = "errors.invalidNumber";
      return null;
    }
    // Stored as whole grams, at least 1 g.
    if (kgToG(n) < 1) {
      errors[field] = "errors.notPositive";
      return null;
    }
    return n;
  };
  const noRange = rangeLeftEmpty(draft, original);
  const min = noRange ? null : weight("weightMin");
  const max = noRange ? null : weight("weightMax");
  if (min !== null && max !== null && max < min) errors.weightMax = "dies.form.rangeOrder";

  for (const field of GEOMETRY_FIELDS) {
    if (parseGeometry(draft[field], unit) === "invalid") errors[field] = "errors.invalidNumber";
  }
  if (draft.wall.trim() !== "" && parseWallHundredths(draft.wall) === null) errors.wall = "dieRoom.band.wallInvalid";
  return errors;
}
