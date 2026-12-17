import type { LengthUnit } from "@orrn/domain";

import { MAX_BUNDLES, type PendingBundle } from "./each-session";
import { DEFAULT_SOURCE, lengthFieldsToMm, receiptPayload, type DraftBundle, type DraftReject, type LengthFields, type PackSource } from "./pack-math";
import { receiptRequestKey } from "./pack-submit";

/**
 * The open packing session, kept on the phone so an OS kill mid-session (a call, the camera) does not lose
 * it (ruling T29): which bundles are saved, which labels are still to come, and the request key of a
 * bundle orrn has not answered for. Version 1 held typed bundles only; it is still read (`wholeSave`). Pure
 * (de)serialisation here; lib/pack-draft-file.ts reads and writes the file.
 */
export const DRAFT_VERSION = 2;

export type PackDraft = {
  version: 1 | typeof DRAFT_VERSION;
  /** `${userId}:${companyId}`: a draft is only ever offered back to its packer in that company. */
  owner: string;
  die: { id: string; label: string; weightMinG: number; weightMaxG: number };
  unit: LengthUnit;
  lengthFields: LengthFields;
  po: string;
  locationId: string | null;
  bundles: DraftBundle[];
  /** What the bundles are for (D20), the die copy, the cast and the logo. Drafts from before this have none. */
  source?: PackSource;
  /** Pieces rejected at pack (FP-PK-14). */
  rejects?: DraftReject[];
  /**
   * This session's nonce for `clientRequestId` (BACKLOG 50): kept with the draft so a save sent again after the
   * app was killed and reopened still carries the same key for the same bundles.
   */
  sessionKey?: string;
  /** The session its saved bundles are in, and its code. */
  groupId?: string;
  code?: string;
  removed?: number;
  pending?: PendingBundle;
  rejectsSent?: boolean;
  savedAt: number;
};

/**
 * The one request the older app made for a version 1 draft: every bundle and the rejects, under the
 * session's key. That app could save it, lose the answer and keep the draft, and nothing in the file says
 * so. Sent as it was, orrn answers what it saved then, or saves it once. Built from the draft alone, in the
 * draft's own unit, or the key would differ. Null for a draft the older app could not have sent this way.
 */
export function wholeSave(d: PackDraft): PendingBundle | null {
  if (d.version !== 1 || !d.sessionKey || d.groupId || d.pending || d.bundles.length === 0) return null;
  const lengthMm = lengthFieldsToMm(d.unit, d.lengthFields);
  if (lengthMm === null) return null;
  const input = receiptPayload({
    dieId: d.die.id,
    unit: d.unit,
    defaults: { lengthMm, po: d.po },
    locationId: d.locationId ?? undefined,
    bundles: d.bundles,
    source: d.source ?? DEFAULT_SOURCE,
    rejects: d.rejects ?? [],
  });
  return { key: receiptRequestKey(d.sessionKey, input), bundle: d.bundles[0]!, groupId: null, input, unsure: false, whole: true };
}

export function serializeDraft(draft: PackDraft): string {
  return JSON.stringify(draft);
}

const isString = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function isBundle(v: unknown): v is DraftBundle {
  const b = v as Record<string, unknown> | null;
  return (
    !!b &&
    isString(b.key) &&
    isNum(b.weightG) &&
    b.weightG > 0 &&
    isNum(b.pieces) &&
    b.pieces > 0 &&
    (b.lengthMm === null || (isNum(b.lengthMm) && b.lengthMm > 0)) &&
    (b.po === null || isString(b.po)) &&
    (b.weightSource === undefined || b.weightSource === "scale" || b.weightSource === "manual") &&
    (b.scaleReadingG === undefined || (isNum(b.scaleReadingG) && b.scaleReadingG > 0)) &&
    (b.weightOverrideReason === undefined || isString(b.weightOverrideReason)) &&
    (b.saved === undefined || isSaved(b.saved)) &&
    (b.label === undefined || isLabel(b.label))
  );
}

function isSaved(v: unknown): boolean {
  const s = v as Record<string, unknown> | null;
  return !!s && isString(s.id) && isString(s.serial) && (s.partyNo === null || isString(s.partyNo));
}

function isLabel(v: unknown): boolean {
  const l = v as Record<string, unknown> | null;
  return !!l && ["sent", "printed", "failed", "unknown", "none"].includes(l.state as string) && optionalString(l.logId) && (l.again === undefined || typeof l.again === "boolean");
}

function isPending(v: unknown): v is PendingBundle {
  const p = v as Record<string, unknown> | null;
  return (
    !!p &&
    isString(p.key) &&
    /^[A-Za-z0-9_-]{8,64}$/.test(p.key) &&
    isBundle(p.bundle) &&
    (p.groupId === null || isString(p.groupId)) &&
    !!p.input &&
    Array.isArray((p.input as { rows?: unknown }).rows) &&
    typeof p.unsure === "boolean" &&
    (p.whole === undefined || p.whole === true)
  );
}

const optionalString = (v: unknown) => v === undefined || isString(v);

function isSource(v: unknown): v is PackSource {
  const s = v as Record<string, unknown> | null;
  return (
    !!s &&
    typeof s.showLogo === "boolean" &&
    optionalString(s.salesOrderLineId) &&
    optionalString(s.dieInstanceId) &&
    optionalString(s.castId) &&
    (s.overridePin === undefined || typeof s.overridePin === "boolean")
  );
}

function isReject(v: unknown): v is DraftReject {
  const r = v as Record<string, unknown> | null;
  return (
    !!r &&
    isNum(r.pcs) &&
    r.pcs > 0 &&
    (r.weightG === undefined || (isNum(r.weightG) && r.weightG > 0)) &&
    isString(r.reasonCode) &&
    r.reasonCode !== "" &&
    optionalString(r.note)
  );
}

/** The stored draft if it is valid, belongs to `owner` and holds a bundle or an open session; else null. */
export function parseDraft(text: string | null | undefined, owner: string): PackDraft | null {
  if (!text) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const d = raw as Partial<PackDraft> | null;
  if (!d || (d.version !== 1 && d.version !== DRAFT_VERSION) || d.owner !== owner) return null;
  const die = d.die as PackDraft["die"] | undefined;
  if (!die || !isString(die.id) || !isString(die.label) || !isNum(die.weightMinG) || !isNum(die.weightMaxG)) return null;
  if (d.unit !== "mm" && d.unit !== "inch") return null;
  const lf = d.lengthFields as LengthFields | undefined;
  if (!lf || !isString(lf.mm) || !isString(lf.feet) || !isString(lf.inches)) return null;
  if (!isString(d.po) || !(d.locationId === null || isString(d.locationId)) || !isNum(d.savedAt)) return null;
  if (!Array.isArray(d.bundles) || d.bundles.length > MAX_BUNDLES || !d.bundles.every(isBundle)) return null;
  if (d.source !== undefined && !isSource(d.source)) return null;
  if (d.rejects !== undefined && !(Array.isArray(d.rejects) && d.rejects.length <= 50 && d.rejects.every(isReject))) return null;
  if (d.sessionKey !== undefined && !(isString(d.sessionKey) && /^[A-Za-z0-9_-]{8,55}$/.test(d.sessionKey))) return null;
  if (!optionalString(d.groupId) || !optionalString(d.code) || (d.removed !== undefined && !isNum(d.removed)) || (d.rejectsSent !== undefined && typeof d.rejectsSent !== "boolean")) return null;
  if (d.pending !== undefined && !isPending(d.pending)) return null;
  if (d.bundles.length === 0 && !d.groupId && !d.pending) return null;
  return d as PackDraft;
}
