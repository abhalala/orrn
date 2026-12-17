import type { LengthUnit } from "@orrn/domain";
import { useCallback, useEffect, useRef, useState } from "react";

/**
 * The packing session being entered on `/pack/new`, kept in `sessionStorage`
 * (key `orrn.packDraft`) so a reload, a dropped tab or a quick look at another
 * screen never loses typed bundles. Session storage is per tab, which matches
 * "one packer, one session"; it is cleared after a successful save or a
 * discard. The pure functions below hold all the logic; `usePackDraft` wires
 * them to React state.
 */

export const PACK_DRAFT_KEY = "orrn.packDraft";

/** bundle.createReceipt accepts at most 200 rows. */
export const MAX_BUNDLES = 200;

export type DraftBundle = {
  weightG: number;
  pieces: number;
  /** Only when this bundle's cut length differs from the session default. */
  lengthMm?: number;
  /** Only when this bundle's PO differs from the session PO. */
  po?: string;
  /** Where the weight came from. Left out = typed (the server's default). */
  weightSource?: "scale" | "manual";
  /** The steady scale grams on the screen when the weight was taken or typed over. */
  scaleReadingG?: number;
  /** Why the weight was typed while a scale is connected. */
  weightOverrideReason?: string;
  /** Why this bundle was cut shorter than its trolley line (optional; only kept for a real recut). */
  recutReason?: string;
  /** The bundle as orrn saved it. Left out only on bundles typed before orrn saved each one at once. */
  saved?: SavedAs;
  /** How its label is doing; left out while it waits its turn (a reload sends it again). */
  label?: LabelState;
};

/** `partyNo` only when the customer has its own bundle numbers (the label carries that one). */
export type SavedAs = { id: string; serial: string; partyNo?: string };

/**
 * `sent`: the printer took it; `logId` is kept while the print computer still has to say how it went.
 * `failed`: not printed, the row offers it again (`again` = it had reached the print computer, so it is
 * a new print). `unknown`: the print computer can't say. `none`: saved while no printer was connected.
 */
export type LabelState = { state: "sent" | "printed" | "failed" | "unknown" | "none"; logId?: string; again?: boolean };

/**
 * One bundle on its way to the server. It is written to the draft before it is sent, with the exact
 * request, so a lost reply or a reload sends the same save again and never makes a second bundle.
 */
export type PendingBundle = {
  key: string;
  bundle: DraftBundle;
  /** The row it belongs to; null = a new one at the end. */
  at: number | null;
  /** The session it is added to; null = it opens the session. */
  groupId: string | null;
  input: ReceiptInput;
  /** No answer yet, so it may be saved: only the same save may follow. */
  unsure: boolean;
  /** The save of a draft from before bundles were saved one by one: every row and the rejects in one request. */
  whole?: true;
};

/** Pieces rejected at pack (FP-PK-14): they leave the trolley or the pile and are not a bundle. */
export type DraftReject = {
  pcs: number;
  /** Weighed rejects post kg at plant scrap; left out when the pieces were not weighed. */
  weightG?: number;
  /** A `qc_reject` reason code. `other` needs a note. */
  reasonCode: string;
  note?: string;
};

export type PackStep = 0 | 1 | 2;

export type PackDraft = {
  v: 1;
  /** Guards against a draft from another company in the same tab (impersonation, switching). */
  companyId: string;
  /**
   * The person who typed it. At a shared station another person signing in
   * on the same tab must not see, continue or save it as theirs. Drafts from
   * before this field have none and still open.
   */
  userId?: string;
  step: PackStep;
  dieId: string | null;
  /**
   * Session defaults. `lengthMm` 0 = not entered yet. `locationId` is the yard
   * the bundles go to (required by the server once the company has yards).
   */
  defaults: PackDefaults;
  bundles: DraftBundle[];
  /** Rejects of this session (FP-PK-14). */
  rejects?: DraftReject[];
  /**
   * BACKLOG 50: this session's nonce for `clientRequestId`. A save sent again (the reply was lost on
   * yard Wi-Fi, the packer tapped Save again, the page reloaded) carries the same key for the same
   * bundles, so the server answers with the first result instead of packing them twice.
   */
  sessionKey?: string;
  /** The packing session on the server, once its first bundle is saved. */
  groupId?: string;
  code?: string;
  /** Bundles removed (voided) from this session; they count towards its 200. */
  removed?: number;
  pending?: PendingBundle;
  /** The rejects were sent and no answer came: they may be saved, so they can't change any more. */
  rejectsSent?: boolean;
};

/**
 * Session-wide choices of the Source step. `dieInstanceId` is the die copy that made the bundles,
 * `castId` the cast they came from, `salesOrderLineId` the order line they are packed for (none =
 * plant stock), `showLogo` the label branding (default on) and `approvalId` an approved owner override.
 */
export type PackDefaults = {
  lengthMm: number;
  po?: string;
  locationId?: string;
  dieInstanceId?: string;
  castId?: string;
  salesOrderLineId?: string;
  showLogo?: boolean;
  approvalId?: string;
  /** The office packs on another copy than the order line pins (D15; audited on the server). */
  overridePin?: boolean;
  /** W3-AG-W: a released trolley line the pieces come from (`ageing.packSource`); none = packed by hand. */
  ageingRowId?: string;
  /** The picked trolley line's cut length, kept so a shorter bundle can say why. */
  trolleyCutMm?: number;
};

export function emptyDraft(companyId: string, userId?: string): PackDraft {
  return { v: 1, companyId, ...(userId ? { userId } : {}), step: 0, dieId: null, defaults: { lengthMm: 0 }, bundles: [] };
}

export function isDraftEmpty(d: PackDraft): boolean {
  return (
    d.dieId === null &&
    d.bundles.length === 0 &&
    (d.rejects?.length ?? 0) === 0 &&
    !d.groupId &&
    !d.pending &&
    !(d.defaults.lengthMm > 0) &&
    !d.defaults.po
  );
}

const isPosInt = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0;

function isDraftBundle(b: unknown): b is DraftBundle {
  if (!b || typeof b !== "object") return false;
  const r = b as Record<string, unknown>;
  return (
    isPosInt(r.weightG) &&
    isPosInt(r.pieces) &&
    (r.lengthMm === undefined || isPosInt(r.lengthMm)) &&
    (r.po === undefined || typeof r.po === "string") &&
    (r.weightSource === undefined || r.weightSource === "scale" || r.weightSource === "manual") &&
    (r.scaleReadingG === undefined || isPosInt(r.scaleReadingG)) &&
    (r.weightOverrideReason === undefined || typeof r.weightOverrideReason === "string") &&
    (r.recutReason === undefined || typeof r.recutReason === "string") &&
    (r.saved === undefined || isSavedAs(r.saved)) &&
    (r.label === undefined || isLabelState(r.label))
  );
}

function isSavedAs(x: unknown): x is SavedAs {
  const r = x as Record<string, unknown> | null;
  return Boolean(r) && typeof r === "object" && typeof r!.id === "string" && typeof r!.serial === "string";
}

function isLabelState(x: unknown): x is LabelState {
  const r = x as Record<string, unknown> | null;
  return Boolean(r) && typeof r === "object" && ["sent", "printed", "failed", "unknown", "none"].includes(r!.state as string) && optionalString(r!.logId);
}

function isPending(x: unknown): x is PendingBundle {
  const r = x as Record<string, unknown> | null;
  if (!r || typeof r !== "object") return false;
  return (
    typeof r.key === "string" &&
    isDraftBundle(r.bundle) &&
    (r.at === null || (typeof r.at === "number" && r.at >= 0)) &&
    (r.groupId === null || typeof r.groupId === "string") &&
    Boolean(r.input) &&
    typeof r.input === "object" &&
    typeof r.unsure === "boolean" &&
    (r.whole === undefined || r.whole === true)
  );
}

const MAX_REJECTS = 50;

function isDraftReject(x: unknown): x is DraftReject {
  if (!x || typeof x !== "object") return false;
  const r = x as Record<string, unknown>;
  return (
    isPosInt(r.pcs) &&
    (r.weightG === undefined || isPosInt(r.weightG)) &&
    typeof r.reasonCode === "string" &&
    r.reasonCode !== "" &&
    (r.note === undefined || typeof r.note === "string")
  );
}

const optionalString = (v: unknown) => v === undefined || typeof v === "string";

function parseDraft(raw: string): PackDraft | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const d = data as Record<string, unknown>;
  const defaults = d.defaults as Record<string, unknown> | undefined;
  if (
    d.v !== 1 ||
    typeof d.companyId !== "string" ||
    !(d.userId === undefined || typeof d.userId === "string") ||
    ![0, 1, 2].includes(d.step as number) ||
    !(d.dieId === null || typeof d.dieId === "string") ||
    !defaults ||
    typeof defaults !== "object" ||
    typeof defaults.lengthMm !== "number" ||
    !(defaults.lengthMm >= 0) ||
    !(defaults.po === undefined || typeof defaults.po === "string") ||
    !(defaults.locationId === undefined || typeof defaults.locationId === "string") ||
    !optionalString(defaults.dieInstanceId) ||
    !optionalString(defaults.castId) ||
    !optionalString(defaults.ageingRowId) ||
    !(defaults.trolleyCutMm === undefined || (typeof defaults.trolleyCutMm === "number" && defaults.trolleyCutMm > 0)) ||
    !optionalString(defaults.salesOrderLineId) ||
    !optionalString(defaults.approvalId) ||
    !(defaults.showLogo === undefined || typeof defaults.showLogo === "boolean") ||
    !(defaults.overridePin === undefined || typeof defaults.overridePin === "boolean") ||
    !Array.isArray(d.bundles) ||
    d.bundles.length > MAX_BUNDLES ||
    !d.bundles.every(isDraftBundle) ||
    !(d.rejects === undefined || (Array.isArray(d.rejects) && d.rejects.length <= MAX_REJECTS && d.rejects.every(isDraftReject))) ||
    !optionalString(d.groupId) ||
    !optionalString(d.code) ||
    !(d.removed === undefined || (typeof d.removed === "number" && d.removed >= 0)) ||
    !(d.pending === undefined || isPending(d.pending)) ||
    !(d.rejectsSent === undefined || typeof d.rejectsSent === "boolean") ||
    !(d.sessionKey === undefined || (typeof d.sessionKey === "string" && /^[A-Za-z0-9_-]{8,40}$/.test(d.sessionKey)))
  ) {
    return null;
  }
  return data as PackDraft;
}

/**
 * The stored draft for this company and person, or null (none, corrupt,
 * another company, another person, or storage blocked).
 */
export function readDraft(storage: Storage | null, companyId: string, userId?: string): PackDraft | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(PACK_DRAFT_KEY);
    if (!raw) return null;
    const draft = parseDraft(raw);
    if (!draft || draft.companyId !== companyId) return null;
    return userId && draft.userId && draft.userId !== userId ? null : draft;
  } catch {
    return null;
  }
}

/**
 * The draft shown on the Pack list: keyed by company AND person, exactly like
 * the write, so a shared tab never offers someone else's bundles.
 */
export function readDraftFor(storage: Storage | null, companyId: string, userId: string): PackDraft | null {
  return readDraft(storage, companyId, userId);
}

/**
 * Stores the draft (an empty one is removed instead, unless the stored one
 * belongs to another person on this tab). Never throws: storage is a convenience.
 */
export function writeDraft(storage: Storage | null, draft: PackDraft): void {
  if (!storage) return;
  try {
    if (isDraftEmpty(draft)) {
      const raw = storage.getItem(PACK_DRAFT_KEY);
      const stored = raw ? parseDraft(raw) : null;
      const theirs = stored && stored.userId && draft.userId && stored.userId !== draft.userId;
      if (!theirs) storage.removeItem(PACK_DRAFT_KEY);
    } else storage.setItem(PACK_DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // Private mode or quota: the draft still lives in memory for this visit.
  }
}

export function clearDraft(storage: Storage | null): void {
  try {
    storage?.removeItem(PACK_DRAFT_KEY);
  } catch {
    // Nothing stored that we can reach; nothing to clear.
  }
}

export function addBundle(d: PackDraft, b: DraftBundle): PackDraft {
  if (d.bundles.length >= MAX_BUNDLES) return d;
  return { ...d, bundles: [...d.bundles, b] };
}

export function replaceBundle(d: PackDraft, index: number, b: DraftBundle): PackDraft {
  if (index < 0 || index >= d.bundles.length) return d;
  return { ...d, bundles: d.bundles.map((old, i) => (i === index ? b : old)) };
}

export function removeBundle(d: PackDraft, index: number): PackDraft {
  if (index < 0 || index >= d.bundles.length) return d;
  return { ...d, bundles: d.bundles.filter((_, i) => i !== index) };
}

/** A session with something on the server (or on its way): its die, yard and order stay as they are. */
export function sessionOpen(d: PackDraft): boolean {
  return Boolean(d.groupId || d.pending?.unsure);
}

/** The session holds its 200 bundles (void ones count too). */
export function sessionFull(d: PackDraft): boolean {
  return d.bundles.length + (d.removed ?? 0) >= MAX_BUNDLES;
}

/**
 * A bundle about to be sent, with the one key it keeps until orrn answers. The same bundle sent again
 * keeps its key. Null while the session's die or cut length is missing.
 */
export function startSave(d: PackDraft, bundle: DraftBundle, at: number | null, unit: LengthUnit, yards: YardContext, key: string): PendingBundle | null {
  const was = d.pending;
  if (was?.unsure) return was;
  const input = toReceiptInput({ ...d, bundles: [bundle], rejects: [] }, unit, yards);
  if (!input) return null;
  const groupId = d.groupId ?? null;
  const same = was && was.groupId === groupId && JSON.stringify(was.input) === JSON.stringify(input);
  return { key: same ? was.key : key, bundle, at, groupId, input, unsure: true };
}

/**
 * A draft from before bundles were saved one by one, whose Save was tapped (`sessionKey`) and never got a
 * yes. orrn may hold all of it, so the same request goes first, under the same key: every row and the
 * rejects. It is built from the draft as it was kept (no yard or die copy taken out since), or the key
 * would differ and every bundle would be packed twice. Any other draft is returned as it is.
 */
export function resumeWholeSave(d: PackDraft, unit: LengthUnit): PackDraft {
  if (!d.sessionKey || d.groupId || d.pending?.unsure || d.bundles.length === 0) return d;
  const input = toReceiptInput(d, unit);
  if (!input) return d;
  return { ...d, step: 1, pending: { key: receiptRequestKey(d.sessionKey, input), bundle: d.bundles[0]!, at: 0, groupId: null, input, unsure: true, whole: true } };
}

/**
 * The whole save has its answer: every row has its number, and the rejects went with them. Its labels stand as not
 * printed until orrn says which bundles still count, so a reload in between never prints one made void since.
 */
function wholeLanded(d: PackDraft, res: { groupId: string; code: string; bundles: readonly { id: string; serial: string; partyNo?: string | null }[] }, canPrint: boolean): PackDraft {
  const { pending: _done, sessionKey: _key, rejects: _sent, ...rest } = d;
  return { ...rest, groupId: res.groupId, code: res.code, bundles: d.bundles.map((b, i) => (res.bundles[i] ? { ...savedRow(b, res.bundles[i], canPrint), ...(canPrint ? { label: { state: "failed" as const } } : {}) } : b)) };
}

function savedRow(bundle: DraftBundle, b: { id: string; serial: string; partyNo?: string | null }, canPrint: boolean): DraftBundle {
  return { ...bundle, saved: { id: b.id, serial: b.serial, ...(b.partyNo && b.partyNo !== b.serial ? { partyNo: b.partyNo } : {}) }, ...(canPrint ? {} : { label: { state: "none" as const } }) };
}

/** orrn saved the pending bundle: it becomes a row of the session. */
export function saveLanded(d: PackDraft, res: { groupId: string; code: string; bundles: readonly { id: string; serial: string; partyNo?: string | null }[] }, canPrint: boolean): PackDraft {
  const p = d.pending;
  const b = res.bundles[0];
  if (!p || !b) return d;
  if (p.whole) return wholeLanded(d, res, canPrint);
  const { pending: _done, ...rest } = d;
  const row = savedRow(p.bundle, b, canPrint);
  const next: PackDraft = { ...rest, groupId: res.groupId, code: res.code };
  return p.at === null ? { ...next, bundles: [...next.bundles, row] } : replaceBundle(next, p.at, row);
}

/** orrn answered no (`unsure` false) or did not answer (`unsure` true). */
export function saveNotLanded(d: PackDraft, unsure: boolean): PackDraft {
  if (d.pending?.whole && !unsure) {
    // Nothing of the old save is in orrn: its bundles are checked and saved one by one like any other.
    const { pending: _done, sessionKey: _key, ...rest } = d;
    return rest;
  }
  return d.pending ? { ...d, pending: { ...d.pending, unsure } } : d;
}

/** New figures for a saved bundle, after orrn took them. Its label is due again. */
export function correctedBundle(d: PackDraft, id: string, b: DraftBundle, canPrint: boolean): PackDraft {
  return {
    ...d,
    bundles: d.bundles.map((x) => (x.saved?.id === id ? { ...b, saved: x.saved, ...(canPrint ? {} : { label: { state: "none" as const } }) } : x)),
  };
}

export function setLabel(d: PackDraft, id: string, label: LabelState | undefined): PackDraft {
  return {
    ...d,
    bundles: d.bundles.map((x) => {
      if (x.saved?.id !== id) return x;
      const { label: _old, ...rest } = x;
      return label ? { ...rest, label } : rest;
    }),
  };
}

/** A bundle of the session as orrn holds it (`bundle.getGroup`). */
export type ServerBundle = { id: string; status: string; weightG: number; quantity: number; lengthMm: number; poNumber: string | null; stickerStale: boolean };

/**
 * The saved rows brought in line with orrn: void ones leave, figures changed elsewhere (or by a change
 * whose answer was lost) are taken over, and a label that no longer matches is due again.
 */
export function syncSaved(d: PackDraft, server: readonly ServerBundle[]): PackDraft {
  const byId = new Map(server.map((b) => [b.id, b]));
  let gone = 0;
  let changed = false;
  // A row typed earlier and being saved now keeps its place when rows above it go.
  let goneAbove = 0;
  const at = d.pending?.at ?? null;
  const bundles = d.bundles.flatMap((b, i) => {
    const s = b.saved ? byId.get(b.saved.id) : undefined;
    if (!s) return [b];
    if (s.status === "void") {
      gone += 1;
      if (at !== null && i < at) goneAbove += 1;
      return [];
    }
    const po = s.poNumber ?? "";
    const samePo = po === (b.po ?? d.defaults.po ?? "").trim();
    if (s.weightG === b.weightG && s.quantity === b.pieces && s.lengthMm === (b.lengthMm ?? d.defaults.lengthMm) && samePo) return [b];
    changed = true;
    const { lengthMm: _l, po: _p, ...rest } = b;
    return [
      {
        ...rest,
        weightG: s.weightG,
        pieces: s.quantity,
        ...(s.lengthMm !== d.defaults.lengthMm ? { lengthMm: s.lengthMm } : {}),
        ...(samePo ? (b.po !== undefined ? { po: b.po } : {}) : { po }),
        ...(s.stickerStale ? { label: { state: "failed" as const } } : {}),
      },
    ];
  });
  if (gone === 0 && !changed) return d;
  return { ...d, bundles, ...(d.pending && at !== null && goneAbove > 0 ? { pending: { ...d.pending, at: at - goneAbove } } : {}), ...(gone > 0 ? { removed: (d.removed ?? 0) + gone } : {}) };
}

/** A saved bundle was made void: its row goes, and it still counts towards the session's 200. */
export function dropVoid(d: PackDraft, id: string): PackDraft {
  return syncSaved(d, [{ id, status: "void", weightG: 0, quantity: 0, lengthMm: 0, poNumber: null, stickerStale: false }]);
}

export function addReject(d: PackDraft, r: DraftReject): PackDraft {
  const rejects = d.rejects ?? [];
  if (rejects.length >= MAX_REJECTS) return d;
  return { ...d, rejects: [...rejects, r] };
}

export function removeReject(d: PackDraft, index: number): PackDraft {
  const rejects = d.rejects ?? [];
  if (index < 0 || index >= rejects.length) return d;
  const next = rejects.filter((_, i) => i !== index);
  const { rejects: _drop, ...rest } = d;
  return next.length > 0 ? { ...rest, rejects: next } : rest;
}

export type ReceiptRow = {
  quantity: number;
  weightG: number;
  lengthMm: number;
  poNumber: string | null;
  weightSource?: "scale" | "manual";
  scaleReadingG?: number;
  weightOverrideReason?: string;
  recutReason?: string;
};

export type ReceiptInput = {
  dieId: string;
  unit: string;
  purchaseOrderRef: string | null;
  /** The yard; left out for companies without yard locations. */
  locationId?: string;
  dieInstanceId?: string;
  castId?: string;
  salesOrderLineId?: string;
  /** D20: `plant_stock` when no order line is chosen (the "Plant stock" choice). */
  source: "order" | "plant_stock";
  overridePin?: boolean;
  /** A released trolley line the pieces and rejects are drawn from (W3-AG-S). */
  ageingRowId?: string;
  showLogo?: boolean;
  approvalId?: string;
  rows: ReceiptRow[];
  rejects?: { pcs: number; weightG?: number; reasonCode: string; note?: string }[];
};

const cleanPo = (po: string | undefined) => {
  const v = (po ?? "").trim();
  return v === "" ? null : v;
};

/** The company's active yard ids; empty for a company without yard locations. */
export type YardContext = { yardIds: readonly string[] };

/**
 * The yard the session's bundles go to, or undefined when the company has no
 * yards (the server only asks for one once yards exist). A yard that is no
 * longer active counts as not chosen.
 */
function sessionYard(d: PackDraft, yards: YardContext | undefined): string | undefined {
  const id = d.defaults.locationId;
  if (!id) return undefined;
  if (!yards) return id;
  return yards.yardIds.includes(id) ? id : undefined;
}

/**
 * The `bundle.createReceipt` payload, or null while the die, the cut length
 * or every bundle is still missing. A row's `poNumber` is set only for an
 * override; otherwise the server falls back to the session PO. With `yards`
 * given, a yard the company no longer has is left out.
 */
export function toReceiptInput(d: PackDraft, unit: LengthUnit, yards?: YardContext): ReceiptInput | null {
  if (!d.dieId || !(d.defaults.lengthMm > 0) || (d.bundles.length === 0 && !d.rejects?.length)) return null;
  const locationId = sessionYard(d, yards);
  const { dieInstanceId, castId, salesOrderLineId, showLogo, approvalId, overridePin, ageingRowId, trolleyCutMm } = d.defaults;
  const rejects = d.rejects ?? [];
  return {
    dieId: d.dieId,
    unit,
    purchaseOrderRef: cleanPo(d.defaults.po),
    ...(locationId ? { locationId } : {}),
    ...(dieInstanceId ? { dieInstanceId } : {}),
    ...(castId ? { castId } : {}),
    ...(salesOrderLineId ? { salesOrderLineId } : {}),
    // D20: no order line is the deliberate "Plant stock" choice; the server writes it as plant stock.
    source: salesOrderLineId ? "order" : "plant_stock",
    ...(salesOrderLineId && dieInstanceId && overridePin ? { overridePin: true } : {}),
    ...(ageingRowId ? { ageingRowId } : {}),
    ...(showLogo === false ? { showLogo: false } : {}),
    ...(approvalId ? { approvalId } : {}),
    rows: d.bundles.map((b) => {
      const lengthMm = b.lengthMm ?? d.defaults.lengthMm;
      const recut = ageingRowId && trolleyCutMm && lengthMm < trolleyCutMm ? b.recutReason?.trim() : "";
      return {
      quantity: b.pieces,
      weightG: b.weightG,
      lengthMm,
      poNumber: b.po === undefined ? null : cleanPo(b.po),
      ...(b.weightSource ? { weightSource: b.weightSource } : {}),
      ...(b.scaleReadingG ? { scaleReadingG: b.scaleReadingG } : {}),
      ...(b.weightOverrideReason?.trim() ? { weightOverrideReason: b.weightOverrideReason.trim() } : {}),
      ...(recut ? { recutReason: recut } : {}),
      };
    }),
    ...(rejects.length > 0
      ? {
          rejects: rejects.map((r) => ({
            pcs: r.pcs,
            ...(r.weightG ? { weightG: r.weightG } : {}),
            reasonCode: r.reasonCode,
            ...(r.note?.trim() ? { note: r.note.trim() } : {}),
          })),
        }
      : {}),
  };
}

/** A fresh session nonce (letters, digits and dashes; 36 characters). */
export function newSessionKey(): string {
  return crypto.randomUUID();
}

/** FNV-1a over the text, as 8 hex digits (a content tag, not a security hash). */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * BACKLOG 50: the `clientRequestId` of a save. The same session and the same payload give the same
 * key (a retry replays on the server); any change to the bundles, rejects or choices gives a new one.
 */
export function receiptRequestKey(sessionKey: string, input: ReceiptInput): string {
  return `${sessionKey}-${fnv1a(JSON.stringify(input))}`;
}

/**
 * The step the draft can really be on: a reload never lands past a missing
 * die, cut length or (when the company has yards) an active yard, nor on
 * Review without a bundle.
 */
export function reachableStep(d: PackDraft, yards: YardContext): PackStep {
  // Saved bundles fix the source: the session goes on, or is finished.
  if (sessionOpen(d)) return d.step === 2 && d.bundles.length > 0 && !d.pending?.unsure ? 2 : 1;
  if (!d.dieId || !(d.defaults.lengthMm > 0)) return 0;
  if (yards.yardIds.length > 0 && !sessionYard(d, yards)) return 0;
  if (d.step === 2 && d.bundles.length === 0) return 1;
  return d.step;
}

/** A draft from before drafts carried the packer becomes this person's on its next write. */
function owned(d: PackDraft | null, userId: string): PackDraft | null {
  return d && !d.userId ? { ...d, userId } : d;
}

/** `window.sessionStorage`, or null where reading it throws (blocked site data). */
function sessionStore(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * React state for the draft, mirrored into sessionStorage on every change.
 * `restored` is true when the screen opened onto bundles typed earlier (the
 * screen says so and offers to discard them).
 */
export function usePackDraft(companyId: string, userId: string, unit: LengthUnit) {
  const [draft, setDraft] = useState<PackDraft>(() => resumeWholeSave(owned(readDraft(sessionStore(), companyId, userId), userId) ?? emptyDraft(companyId, userId), unit));
  const restored = useRef(!isDraftEmpty(draft) && (draft.bundles.length > 0 || sessionOpen(draft)));
  // Set once the session is finished: storage is cleared and stays cleared while the screen leaves.
  const finished = useRef(false);
  // The newest draft, ahead of React: a save is in storage BEFORE it is sent, so a reload finds it.
  const latest = useRef(draft);
  // A reply that lands after the screen closed writes nothing: the next visit sends the save again and
  // gets the same answer, and an old screen never writes over the new one's draft.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const put = useCallback((next: PackDraft) => {
    latest.current = next;
    if (!finished.current) writeDraft(sessionStore(), next);
    setDraft(next);
  }, []);

  // Another company (impersonation) or person in this tab: start fresh for them.
  useEffect(() => {
    const d = latest.current;
    if (d.companyId === companyId && d.userId === userId) return;
    put(resumeWholeSave(owned(readDraft(sessionStore(), companyId, userId), userId) ?? emptyDraft(companyId, userId), unit));
  }, [companyId, userId, unit, put]);

  const update = useCallback(
    (fn: (d: PackDraft) => PackDraft) => {
      if (mounted.current) put(fn(latest.current));
    },
    [put],
  );

  /** The draft right now, inside handlers that wait on the server. */
  const current = useCallback(() => latest.current, []);

  const discard = useCallback(() => {
    restored.current = false;
    put(emptyDraft(companyId, userId));
    clearDraft(sessionStore());
  }, [companyId, userId, put]);

  /** After a successful save: forget the stored draft but keep the screen as it is while it navigates away. */
  const finish = useCallback(() => {
    finished.current = true;
    clearDraft(sessionStore());
  }, []);

  return { draft, update, current, discard, finish, restored: restored.current };
}
