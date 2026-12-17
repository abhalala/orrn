import { useT } from "@orrn/i18n";
import { useMutation, useQueries, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

import { ageingRefusalText } from "@/features/ageing/errors";
import { isVoidBundle } from "@/features/bundle/reprint";
import { renderScanMessage } from "@/features/scan/outcome";
import { transitionError } from "@/features/stock/format";
import { randomId } from "@/lib/random-id";
import { RequestTimeoutError, writeFailureKind } from "@/lib/request-timeout";
import { saveErrorText } from "@/lib/save-error";
import { can, useMe } from "@/utils/me";
import { queryClient, trpc } from "@/utils/trpc";

import { answerWithin, corrected, createLine, dropVoid, labelOutcome, saveLanded, saveNotLanded, setLabel, startSave, syncSaved, type PendingBundle, type Session } from "./each-session";
import type { DraftBundle, DraftReject, receiptPayload } from "./pack-math";
import { eachSaveText, newSessionKey, sendSave, withRequestKey } from "./pack-submit";
import type { SaveProblem } from "./review-step";

type Payload = ReturnType<typeof receiptPayload>;
export type Outcome = { ok: true; serial: string } | { ok: false; unsure: boolean; problem: SaveProblem };

/** A save waits this long for an answer before it is sent again, with the same key. */
const ANSWER_MS = 30_000;
const LABEL_POLL_MS = 5_000;
const LABEL_POLL_MAX = 10;

const inLine = createLine();

/** Whether a label follows a save: this person may print and the plant's label printing is connected. */
export function useCanPrintLabels(): { canPrint: boolean; checking: boolean } {
  const { data: me } = useMe();
  const allowed = can(me, "spool.create_jobs");
  const deployment = useQuery({ ...trpc.spool.deploymentStatus.queryOptions(), enabled: allowed, staleTime: 60_000 });
  return { canPrint: allowed && deployment.data?.status === "active", checking: allowed && deployment.isPending && deployment.failureCount === 0 };
}

/**
 * One bundle at a time, as on the web: saved on the server, then its label sent to the printer. The request
 * key is in the draft file before the request leaves, so a lost reply or a killed app answers the same
 * bundle. A printer problem only marks the bundle's row.
 */
export function usePackEach(a: {
  /** The session is on screen (a draft was picked up, or a new one started). */
  ready: boolean;
  session: Session;
  latest: RefObject<Session>;
  update: (fn: (s: Session) => Session) => void;
  /** Writes the draft file and waits until it is there. */
  persist: () => Promise<void>;
  payload: (bundles: DraftBundle[], rejects: DraftReject[]) => Payload | null;
  defaults: { lengthMm: number; po: string };
  sessionKey: string;
}) {
  const { t } = useT();
  const { canPrint, checking } = useCanPrintLabels();
  const create = useMutation(trpc.bundle.createReceipt.mutationOptions()).mutateAsync;
  const add = useMutation(trpc.bundle.addToReceipt.mutationOptions()).mutateAsync;
  const change = useMutation(trpc.bundle.correct.mutationOptions()).mutateAsync;
  const transition = useMutation(trpc.bundle.transitionStatus.mutationOptions()).mutateAsync;
  const print = useMutation(trpc.spool.printBundleLabel.mutationOptions()).mutateAsync;

  const [busy, setBusy] = useState(false);
  // Ahead of React: two taps in one frame are one save.
  const busyRef = useRef(false);
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set());
  /** The newest print asked for per bundle: an older answer never overwrites it. */
  const newest = useRef(new Map<string, number>());
  const { latest, update } = a;

  const locked = async (work: () => Promise<Outcome>): Promise<Outcome | null> => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(true);
    try {
      return await work();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const inTime = <T,>(work: Promise<T>) => answerWithin(work, ANSWER_MS, () => new RequestTimeoutError(ANSWER_MS));

  const listsChanged = () => {
    void queryClient.invalidateQueries(trpc.bundle.pathFilter());
    void queryClient.invalidateQueries(trpc.dashboard.pathFilter());
    void queryClient.invalidateQueries(trpc.stock.pathFilter());
  };

  /** Bundles someone made void before their label could print: said until the packer closes it. */
  const [voided, setVoided] = useState<readonly string[]>([]);

  const sendLabel = useCallback(
    (id: string, reprint = false) => {
      const turn = (newest.current.get(id) ?? 0) + 1;
      newest.current.set(id, turn);
      setSending((s) => new Set(s).add(id));
      const settle = (label: NonNullable<DraftBundle["label"]> | "void") => {
        if (newest.current.get(id) !== turn) return;
        if (label === "void") {
          const serial = latest.current.bundles.find((b) => b.saved?.id === id)?.saved?.serial;
          if (serial) setVoided((v) => [...new Set([...v, serial])]);
          update((s) => dropVoid(s, id));
        } else update((s) => setLabel(s, id, label));
        setSending((s) => {
          const next = new Set(s);
          next.delete(id);
          return next;
        });
      };
      void inLine(() => print({ bundleId: id, ...(reprint ? { reprint: true } : {}) })).then(
        (res) => {
          const job = res as { id?: string; commandId?: string | null } | null;
          // A print computer that only took the job says later how it went: keep the job's id to ask.
          settle({ state: "sent", ...(job?.commandId && job.id ? { logId: job.id } : {}) });
        },
        (error: unknown) => settle(isVoidBundle(error) ? "void" : { state: "failed", ...(reprint ? { again: true } : {}) }),
      );
    },
    [print, update, latest],
  );

  /** Sends the pending save. `might` = an earlier try of it got no answer, so it may be in orrn already. */
  const send = async (p: PendingBundle, might: boolean): Promise<Outcome> => {
    const request = { ...p.input, clientRequestId: p.key };
    const sent = await sendSave(() => inTime(p.groupId ? add({ ...request, groupId: p.groupId }) : create(request)), might);
    if (!sent.ok) {
      update((s) => saveNotLanded(s, sent.unsure));
      await a.persist();
      return { ok: false, unsure: sent.unsure, problem: eachSaveText(t, sent.error, { unsure: sent.unsure }) };
    }
    const b = sent.res.bundles[0]!;
    update((s) => saveLanded(s, sent.res, canPrint));
    listsChanged();
    if (canPrint && !p.whole) sendLabel(b.id);
    return { ok: true, serial: b.serial };
  };

  /** Saves one bundle and prints its label. */
  const save = (bundle: DraftBundle) =>
    locked(async () => {
      const input = a.payload([bundle], []);
      if (!input) return { ok: false, unsure: false, problem: eachSaveText(t, null, { unsure: false }) };
      const might = latest.current.pending?.unsure === true;
      const pending = startSave(latest.current, bundle, input, newSessionKey(randomId));
      update((s) => ({ ...s, pending }));
      await a.persist();
      return send(pending, might);
    });

  const refresh = async () => {
    const groupId = latest.current.groupId;
    if (!groupId) return;
    const group = await inTime(queryClient.fetchQuery({ ...trpc.bundle.getGroup.queryOptions({ id: groupId }), staleTime: 0 }));
    update((s) => (s.groupId === groupId ? syncSaved(s, group.bundles, a.defaults) : s));
  };

  /**
   * The save an older app made of the whole session, sent as it was. Its labels were never asked for;
   * bundles made void since then are left out, so orrn is read before anything prints.
   */
  const [wholeProblem, setWholeProblem] = useState<SaveProblem | null>(null);
  const sendWhole = () =>
    locked(async () => {
      const p = latest.current.pending;
      if (!p?.whole) return { ok: true, serial: "" };
      setWholeProblem(null);
      update((s) => ({ ...s, pending: { ...p, unsure: true } }));
      await a.persist();
      // The older app may have saved it: a refusal at the door (signed out, no access) says nothing about that.
      const res = await send(p, true);
      if (!res.ok) {
        if (res.unsure) setWholeProblem(res.problem);
        return res;
      }
      const read = await refresh().then(
        () => true,
        () => false,
      );
      // Not read: the labels stay "not printed", each with its own print button.
      if (read && canPrint) for (const b of latest.current.bundles) if (b.saved) sendLabel(b.saved.id);
      return res;
    });

  /** New figures for a saved bundle, and a new label with them. The same figures sent twice change nothing. */
  const correct = (bundle: DraftBundle, saved: { id: string; serial: string }) =>
    locked(async () => {
      const row = a.payload([bundle], [])?.rows[0];
      if (!row) return { ok: false, unsure: false, problem: eachSaveText(t, null, { unsure: false }) };
      try {
        const sent = await sendSave(() => inTime(change({ ...row, id: saved.id })), false);
        if (!sent.ok) throw sent.error;
        update((s) => corrected(s, saved.id, bundle, canPrint));
        listsChanged();
        if (canPrint) sendLabel(saved.id);
        return { ok: true, serial: saved.serial };
      } catch (error) {
        void refresh().catch(() => undefined);
        return { ok: false, unsure: false, problem: eachSaveText(t, error, { unsure: writeFailureKind(error) === "unsure" }) };
      }
    });

  /** Voids a saved bundle; its number is not used again. */
  const remove = (saved: { id: string; serial: string }, reason: string) =>
    locked(async () => {
      try {
        await inTime(transition({ id: saved.id, toStatus: "void", reason }));
        update((s) => ({ ...s, bundles: s.bundles.filter((b) => b.saved?.id !== saved.id), removed: (s.removed ?? 0) + 1 }));
        listsChanged();
        return { ok: true, serial: saved.serial };
      } catch (error) {
        // The reply may have been lost after it landed: what orrn holds decides.
        await refresh().catch(() => undefined);
        if (!latest.current.bundles.some((b) => b.saved?.id === saved.id)) return { ok: true, serial: saved.serial };
        const problem = writeFailureKind(error) === "unsure" ? saveErrorText(t, error) : { kind: "failed", title: ageingRefusalText(t, error) ?? renderScanMessage(t, transitionError(error)), body: "" };
        return { ok: false, unsure: false, problem };
      }
    });

  /** The rejects go last, with the bundles already saved. Nothing to send = done. */
  const finishRejects = () =>
    locked(async () => {
      const { groupId, rejects, rejectsSent } = latest.current;
      const input = rejects.length > 0 ? a.payload([], rejects) : null;
      if (!input || !groupId) return { ok: true, serial: "" };
      const request = { ...withRequestKey(a.sessionKey, input), groupId };
      update((s) => ({ ...s, rejectsSent: true }));
      await a.persist();
      const sent = await sendSave(() => inTime(add(request)), rejectsSent === true);
      if (sent.ok) {
        listsChanged();
        return { ok: true, serial: "" };
      }
      if (!sent.unsure) update((s) => ({ ...s, rejectsSent: false }));
      return { ok: false, unsure: sent.unsure, problem: eachSaveText(t, sent.error, { unsure: sent.unsure, rejects: true }) };
    });

  /** Prints a label that did not come out; `another` = one more of a label that did. */
  const printAgain = (b: DraftBundle, another = false) => {
    if (b.saved) sendLabel(b.saved.id, another || b.label?.again === true);
  };

  // Once, when a kept session comes on screen: labels that never got an answer go first, in order (the
  // printer takes the same label once), then a bundle whose save got no answer is sent again.
  const [resent, setResent] = useState<Outcome | null>(null);
  const started = useRef(false);
  const go = a.ready && !checking;
  useEffect(() => {
    if (!go || started.current) return;
    started.current = true;
    const s = latest.current;
    for (const b of s.bundles) {
      if (!b.saved || b.label) continue;
      if (canPrint) sendLabel(b.saved.id);
      else update((x) => setLabel(x, b.saved!.id, { state: "none" }));
    }
    if (s.pending?.unsure) void (s.pending.whole ? sendWhole() : locked(() => send(s.pending!, true)).then(setResent));
    else void refresh().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per session, when ready
  }, [go]);

  const waiting = a.session.bundles.filter((b) => b.saved && b.label?.state === "sent" && b.label.logId && !sending.has(b.saved.id)).slice(0, LABEL_POLL_MAX);
  const jobs = useQueries({
    queries: waiting.map((b) => ({ ...trpc.spool.getJobStatus.queryOptions({ id: b.label!.logId! }), refetchInterval: LABEL_POLL_MS, retry: false })),
  });
  const settledKey = waiting
    .flatMap((b, i) => {
      const state = labelOutcome(jobs[i]?.data?.status);
      return state ? [`${b.saved!.id} ${b.label!.logId!} ${state}`] : [];
    })
    .join("|");
  useEffect(() => {
    if (!settledKey) return;
    for (const line of settledKey.split("|")) {
      const [id, logId, state] = line.split(" ") as [string, string, "printed" | "failed" | "unknown"];
      update((s) => (s.bundles.find((b) => b.saved?.id === id)?.label?.logId === logId ? setLabel(s, id, state === "printed" ? { state } : { state, again: true }) : s));
    }
  }, [settledKey, update]);

  /** A new session starts on this screen: forget what belonged to the last one. */
  const restart = () => {
    started.current = false;
    setResent(null);
    setWholeProblem(null);
    setVoided([]);
  };

  return { busy, canPrint, checking, sending, save, correct, remove, finishRejects, printAgain, sendWhole, wholeProblem, resent, clearResent: () => setResent(null), voided, clearVoided: () => setVoided([]), restart };
}

export type PackEach = ReturnType<typeof usePackEach>;
