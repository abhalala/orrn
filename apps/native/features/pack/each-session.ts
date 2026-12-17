import type { DraftBundle, DraftReject, receiptPayload } from "./pack-math";

/**
 * A packing session that is saved one bundle at a time (the same model as the web's `use-pack-draft.ts`).
 * Pure: `use-pack-each.ts` keeps it in state and in the draft file. The bundle being saved keeps one request
 * key until orrn answers, so a second tap, a lost reply or a restart of the app never makes two bundles.
 */

/** One session holds at most this many bundles, void ones included (the server's limit). */
export const MAX_BUNDLES = 200;

type Payload = ReturnType<typeof receiptPayload>;

export type PendingBundle = {
  /** Its `clientRequestId`. */
  key: string;
  bundle: DraftBundle;
  /** The session it is added to; null = it opens one. */
  groupId: string | null;
  /** Exactly what was sent, so a second try is the same request. */
  input: Payload;
  /** Sent, and orrn has not said yes or no. */
  unsure: boolean;
  /** The save of a draft from an older app: every bundle and the rejects in one request (`wholeSave`). */
  whole?: true;
};

export type Session = {
  groupId?: string;
  code?: string;
  bundles: DraftBundle[];
  rejects: DraftReject[];
  /** Bundles voided from this session; they count towards its 200. */
  removed?: number;
  pending?: PendingBundle;
  /** The rejects were sent and may be saved, so they can't change any more. */
  rejectsSent?: boolean;
};

export const EMPTY_SESSION: Session = { bundles: [], rejects: [] };

/** Something is on the server, or may be: its die, yard and order stay as they are. */
export const sessionOpen = (s: Session): boolean => Boolean(s.groupId || s.pending?.unsure);

export const sessionFull = (s: Session): boolean => s.bundles.length + (s.removed ?? 0) >= MAX_BUNDLES;

export const unsavedCount = (s: Session): number => s.bundles.filter((b) => !b.saved).length;

/** The bundle about to be sent. An unsure one is always sent again as it was; the same content keeps its key. */
export function startSave(s: Session, bundle: DraftBundle, input: Payload, fresh: string): PendingBundle {
  const was = s.pending;
  if (was?.unsure) return was;
  const groupId = s.groupId ?? null;
  const same = was && was.groupId === groupId && JSON.stringify(was.input) === JSON.stringify(input);
  return { key: same ? was.key : fresh, bundle, groupId, input, unsure: true };
}

/** orrn saved the pending bundle: it takes its old row (a bundle typed before saving at once) or a new one. */
export function saveLanded(
  s: Session,
  res: { groupId: string; code: string; bundles: readonly { id: string; serial: string; partyNo?: string | null }[] },
  canPrint: boolean,
): Session {
  const { pending, ...rest } = s;
  const b = res.bundles[0];
  if (!pending || !b) return s;
  const savedRow = (bundle: DraftBundle, as: typeof b): DraftBundle => ({
    ...bundle,
    saved: { id: as.id, serial: as.serial, partyNo: as.partyNo ?? null },
    ...(canPrint ? {} : { label: { state: "none" as const } }),
  });
  if (pending.whole) {
    // The numbers come in packing order, and the rejects went with the bundles. Labels stand as not printed until
    // orrn says which bundles still count, so an app closed in between never prints one made void since.
    const bundles = rest.bundles.map((x, i) => (res.bundles[i] ? { ...savedRow(x, res.bundles[i]), ...(canPrint ? { label: { state: "failed" as const } } : {}) } : x));
    return { ...rest, groupId: res.groupId, code: res.code, bundles, rejects: [] };
  }
  const row = savedRow(pending.bundle, b);
  const here = rest.bundles.some((x) => x.key === row.key);
  return { ...rest, groupId: res.groupId, code: res.code, bundles: here ? rest.bundles.map((x) => (x.key === row.key ? row : x)) : [...rest.bundles, row] };
}

/** orrn said no (`unsure` false) or did not answer (`unsure` true). */
export function saveNotLanded(s: Session, unsure: boolean): Session {
  if (s.pending?.whole && !unsure) {
    // Nothing of it is in orrn: its bundles are looked at and saved one by one like any other.
    const { pending: _done, ...rest } = s;
    return rest;
  }
  return s.pending ? { ...s, pending: { ...s.pending, unsure } } : s;
}

/** New figures orrn took for a saved bundle; its label is due again. */
export function corrected(s: Session, id: string, b: DraftBundle, canPrint: boolean): Session {
  const { label: _old, ...figures } = b;
  return {
    ...s,
    bundles: s.bundles.map((x) => (x.saved?.id === id ? { ...figures, key: x.key, saved: x.saved, ...(canPrint ? {} : { label: { state: "none" as const } }) } : x)),
  };
}

export function setLabel(s: Session, id: string, label: NonNullable<DraftBundle["label"]>): Session {
  return { ...s, bundles: s.bundles.map((x) => (x.saved?.id === id ? { ...x, label } : x)) };
}

export type ServerBundle = { id: string; status: string; weightG: number; quantity: number; lengthMm: number; poNumber: string | null; stickerStale: boolean };

/** The saved rows as orrn has them: void ones leave, and figures changed elsewhere are taken over. */
export function syncSaved(s: Session, server: readonly ServerBundle[], defaults: { lengthMm: number; po: string }): Session {
  const byId = new Map(server.map((b) => [b.id, b]));
  let gone = 0;
  let changed = false;
  const bundles = s.bundles.flatMap((b): DraftBundle[] => {
    const now = b.saved ? byId.get(b.saved.id) : undefined;
    if (!now) return [b];
    if (now.status === "void") {
      gone += 1;
      return [];
    }
    const po = now.poNumber?.trim() || null;
    const samePo = po === (b.po?.trim() || defaults.po.trim() || null);
    if (now.weightG === b.weightG && now.quantity === b.pieces && now.lengthMm === (b.lengthMm ?? defaults.lengthMm) && samePo) return [b];
    changed = true;
    return [
      {
        ...b,
        weightG: now.weightG,
        pieces: now.quantity,
        lengthMm: now.lengthMm === defaults.lengthMm ? null : now.lengthMm,
        po: samePo ? b.po : po,
        ...(now.stickerStale ? { label: { state: "failed" as const } } : {}),
      },
    ];
  });
  if (gone === 0 && !changed) return s;
  return { ...s, bundles, ...(gone > 0 ? { removed: (s.removed ?? 0) + gone } : {}) };
}

/** A saved bundle that turned out to be void: its row leaves, and its number still counts towards the session's 200. */
export function dropVoid(s: Session, id: string): Session {
  return syncSaved(s, [{ id, status: "void", weightG: 0, quantity: 0, lengthMm: 0, poNumber: null, stickerStale: false }], { lengthMm: 0, po: "" });
}

/** How a label job ended, or null while the print computer still has it. */
export function labelOutcome(status: string | undefined): "printed" | "failed" | "unknown" | null {
  if (status === "success") return "printed";
  if (status === "failed" || status === "cancelled") return "failed";
  if (status === "outcome_unknown") return "unknown";
  return null;
}

/** Same figures: nothing to save and no new label. */
export function sameFigures(a: DraftBundle, b: DraftBundle): boolean {
  return a.weightG === b.weightG && a.pieces === b.pieces && a.lengthMm === b.lengthMm && (a.po ?? "") === (b.po ?? "");
}

/**
 * Runs label jobs one at a time, in the order asked, whatever happens to the one before. One line for the
 * whole app, so labels still come out in packing order when the packer leaves the screen and comes back.
 */
export function createLine() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T,>(job: () => Promise<T>): Promise<T> => {
    const run = tail.then(job, job);
    tail = run.catch(() => undefined);
    return run;
  };
}

/** Gives up waiting after `ms`. The request itself may still land, so the caller treats it as unsure. */
export function answerWithin<T>(work: Promise<T>, ms: number, late: () => Error): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(late()), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
