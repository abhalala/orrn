import { useT } from "@orrn/i18n";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import type { LengthUnit } from "@orrn/domain";
import { useCallback, useEffect, useRef, useState } from "react";

import { serverRefusal } from "@/features/shared/server-refusal";
import { trpc, trpcClient } from "@/shared/utils/trpc";

import { compareSerials, isVoidBundle } from "./print-labels";
import { knownReason, ownerNameOf, pendingCopyOf, saveErrorKind, sendSave, type SaveErrorKind } from "./save-error";
import {
  correctedBundle,
  dropVoid,
  newSessionKey,
  receiptRequestKey,
  saveLanded,
  saveNotLanded,
  setLabel,
  startSave,
  syncSaved,
  toReceiptInput,
  type DraftBundle,
  type LabelState,
  type PackDraft,
  type PendingBundle,
  type YardContext,
} from "./use-pack-draft";
import { sessionPrintQueue } from "./use-print-labels";

export type SaveProblem = { kind: SaveErrorKind; ownerName?: string | null; text?: string };
export type Outcome = { ok: true; serial: string } | { ok: false; unsure: boolean; problem: SaveProblem };

/** A save waits this long for an answer before the packer is asked to try again. */
const ANSWER_MS = 30_000;
/** How often, and for how many labels at once, the print computer's answer is asked for. */
const LABEL_POLL_MS = 5_000;
const LABEL_POLL_MAX = 10;

type Args = {
  draft: PackDraft;
  update(fn: (d: PackDraft) => PackDraft): void;
  current(): PackDraft;
  unit: LengthUnit;
  yards: YardContext & { loading: boolean };
  canPrint: boolean;
  /** The printer is still being asked about: nothing is saved until it is known whether a label follows. */
  checking: boolean;
};

/**
 * One bundle at a time: saved on the server, then its label sent to the printer. Each save carries one
 * request key, written to the draft before it is sent, so a second tap, a lost reply or a reload answers
 * the same bundle. Labels go through the session's print queue in saving order, and a printer problem
 * only marks the bundle's row.
 */
export function usePackEach({ draft, update, current, unit, yards, canPrint, checking }: Args) {
  const { t } = useT();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  // Ahead of React: two taps in one frame are one save.
  const busyRef = useRef(false);
  /** Bundles whose label is on its way right now. */
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set());
  /** The newest print asked for per bundle: an older answer never overwrites it. */
  const newest = useRef(new Map<string, number>());

  const problemOf = useCallback(
    (error: unknown): SaveProblem => {
      const kind = saveErrorKind(error);
      if (kind === "owned") return { kind, ownerName: ownerNameOf(error) };
      if (kind === "trolley") return { kind, text: serverRefusal(t, error) };
      if (kind === "pending") return { kind, text: t("pack.new.saveCopyPending", { code: pendingCopyOf(error) }) };
      if (kind === "failed") return { kind, text: knownReason(t, error) };
      return { kind };
    },
    [t],
  );

  const locked = async <T,>(work: () => Promise<T>): Promise<T | null> => {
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

  /** Other screens read these lists again when they open; this one works from its own draft. */
  const listsChanged = () => {
    for (const queryKey of [trpc.bundle.pathKey(), trpc.dashboard.pathKey(), trpc.ageing.pathKey()])
      void queryClient.invalidateQueries({ queryKey, refetchType: "none" });
  };

  /** Bundles someone made void before their label could print: said until the packer closes it. */
  const [voided, setVoided] = useState<readonly string[]>([]);

  const sendLabel = useCallback(
    (groupId: string, b: { id: string; serial: string }, reprint = false) => {
      const turn = (newest.current.get(b.id) ?? 0) + 1;
      newest.current.set(b.id, turn);
      setSending((s) => new Set(s).add(b.id));
      void sessionPrintQueue(groupId)
        .add({ bundleId: b.id, serial: b.serial, ...(reprint ? { reprint: true } : {}) })
        .then((res) => {
          if (newest.current.get(b.id) !== turn) return;
          const answer = (res.ok ? res.answer : null) as { id?: string; commandId?: string | null } | null;
          // A print computer that only took the job says later how it went: keep the job's id to ask.
          const label: LabelState = res.ok ? { state: "sent", ...(answer?.commandId && answer.id ? { logId: answer.id } : {}) } : { state: "failed", ...(reprint ? { again: true } : {}) };
          if (!res.ok && isVoidBundle(res.error)) {
            update((d) => dropVoid(d, b.id));
            setVoided((v) => [...new Set([...v, b.serial])]);
          } else update((d) => setLabel(d, b.id, label));
          setSending((s) => {
            const next = new Set(s);
            next.delete(b.id);
            return next;
          });
        });
    },
    [update],
  );

  /** Sends the pending save. `might` = an earlier try of it got no answer, so it may be in orrn already. */
  const send = async (p: PendingBundle, might: boolean): Promise<Outcome> => {
    const request = { ...p.input, clientRequestId: p.key };
    const sent = await sendSave(() => {
      const opts = { signal: AbortSignal.timeout(ANSWER_MS) };
      return p.groupId ? trpcClient.bundle.addToReceipt.mutate({ ...request, groupId: p.groupId }, opts) : trpcClient.bundle.createReceipt.mutate(request, opts);
    }, might);
    if (!sent.ok) {
      update((d) => saveNotLanded(d, sent.unsure));
      return { ok: false, unsure: sent.unsure, problem: sent.unsure ? { kind: "unsure" } : problemOf(sent.error) };
    }
    const b = sent.res.bundles[0]!;
    update((d) => saveLanded(d, sent.res, canPrint));
    listsChanged();
    if (canPrint && !p.whole) sendLabel(sent.res.groupId, b);
    return { ok: true, serial: b.serial };
  };

  /** Saves one bundle and prints its label. `at` = the row of a bundle typed earlier but not saved. */
  const save = (bundle: DraftBundle, at: number | null) =>
    locked(async (): Promise<Outcome> => {
      const might = current().pending?.unsure === true;
      const pending = startSave(current(), bundle, at, unit, yards, newSessionKey());
      if (!pending) return { ok: false, unsure: false, problem: { kind: "failed" } };
      update((d) => ({ ...d, pending }));
      return send(pending, might);
    });

  /** The session's saved rows as orrn has them now (a bundle voided or changed elsewhere). */
  const refresh = useCallback(async () => {
    const groupId = current().groupId;
    if (!groupId) return;
    const group = await trpcClient.bundle.getGroup.query({ id: groupId }, { signal: AbortSignal.timeout(ANSWER_MS) });
    update((d) => (d.groupId === groupId ? syncSaved(d, group.bundles) : d));
  }, [current, update]);

  /**
   * The save an older version of this screen sent whole and never got an answer to. Its labels were never
   * asked for; bundles made void since then are left out, so orrn is read before anything prints.
   */
  const [wholeProblem, setWholeProblem] = useState<SaveProblem | null>(null);
  const sendWhole = () =>
    locked(async () => {
      const p = current().pending;
      if (!p?.whole) return;
      setWholeProblem(null);
      const res = await send(p, true);
      if (!res.ok) {
        if (res.unsure) setWholeProblem(res.problem);
        return;
      }
      const read = await refresh().then(
        () => true,
        () => false,
      );
      const d = current();
      // Not read: the labels stay "not printed", each with its own Print button.
      if (!read || !canPrint || !d.groupId) return;
      for (const b of d.bundles) if (b.saved) sendLabel(d.groupId, b.saved);
    });

  /** New figures for a saved bundle, and a new label with them. */
  const correct = (bundle: DraftBundle, saved: { id: string; serial: string }) =>
    locked(async (): Promise<Outcome> => {
      const d = current();
      const row = toReceiptInput({ ...d, bundles: [bundle], rejects: [] }, unit, yards)?.rows[0];
      if (!row || !d.groupId) return { ok: false, unsure: false, problem: { kind: "failed" } };
      const { recutReason: _note, ...figures } = row;
      try {
        // The same figures sent twice change nothing the second time, so a lost reply is simply sent again.
        const call = () => trpcClient.bundle.correct.mutate({ ...figures, id: saved.id, poNumber: row.poNumber ?? (d.defaults.po?.trim() || null) }, { signal: AbortSignal.timeout(ANSWER_MS) });
        await call().catch((error: unknown) => {
          if (saveErrorKind(error) !== "unsure") throw error;
          return call();
        });
        update((x) => correctedBundle(x, saved.id, bundle, canPrint));
        listsChanged();
        if (canPrint) sendLabel(d.groupId, saved);
        return { ok: true, serial: saved.serial };
      } catch (error) {
        void refresh().catch(() => undefined);
        return { ok: false, unsure: false, problem: problemOf(error) };
      }
    });

  /** Voids a saved bundle; its number is not used again. */
  const remove = (saved: { id: string; serial: string }, reason: string) =>
    locked(async (): Promise<Outcome> => {
      const here = () => current().bundles.some((b) => b.saved?.id === saved.id);
      try {
        await trpcClient.bundle.transitionStatus.mutate({ id: saved.id, toStatus: "void", reason }, { signal: AbortSignal.timeout(ANSWER_MS) });
        update((d) => dropVoid(d, saved.id));
        listsChanged();
        return { ok: true, serial: saved.serial };
      } catch (error) {
        // The reply may have been lost after it landed: what orrn holds decides.
        await refresh().catch(() => undefined);
        if (!here()) return { ok: true, serial: saved.serial };
        return { ok: false, unsure: false, problem: problemOf(error) };
      }
    });

  /** The rejects go last, with the bundles already saved. Nothing to send = done. */
  const finishRejects = () =>
    locked(async (): Promise<Outcome> => {
      const d = current();
      const input = toReceiptInput({ ...d, bundles: [] }, unit, yards);
      if (!input || !d.groupId) return { ok: true, serial: "" };
      const groupId = d.groupId;
      const sessionKey = d.sessionKey ?? newSessionKey();
      if (!d.sessionKey) update((x) => ({ ...x, sessionKey }));
      const request = { ...input, groupId, clientRequestId: receiptRequestKey(sessionKey, input) };
      // Locked before it is sent: the rejects may be saved from here on.
      update((x) => ({ ...x, rejectsSent: true }));
      const sent = await sendSave(() => trpcClient.bundle.addToReceipt.mutate(request, { signal: AbortSignal.timeout(ANSWER_MS) }), d.rejectsSent === true);
      if (sent.ok) {
        listsChanged();
        return { ok: true, serial: "" };
      }
      if (!sent.unsure) update((x) => ({ ...x, rejectsSent: false }));
      return { ok: false, unsure: sent.unsure, problem: sent.unsure ? { kind: "unsure" } : problemOf(sent.error) };
    });

  /** Prints a label that did not come out or was never asked for; `another` = one more of a label that did. */
  const printAgain = (b: DraftBundle, another = false) => {
    const groupId = current().groupId;
    if (groupId && b.saved) sendLabel(groupId, b.saved, another || b.label?.again === true);
  };

  // Once, when the screen opens on a kept session: labels that never got an answer go first, in order
  // (the printer takes the same label once), then a bundle whose save got no answer is sent again.
  const started = useRef(false);
  const ready = !checking && !yards.loading;
  useEffect(() => {
    if (!ready || started.current) return;
    started.current = true;
    const d = current();
    const groupId = d.groupId;
    if (groupId) {
      const due = d.bundles.flatMap((b) => (b.saved && !b.label ? [b.saved] : [])).sort((a, b) => compareSerials(a.serial, b.serial));
      if (canPrint) for (const b of due) sendLabel(groupId, b);
      else for (const b of due) update((x) => setLabel(x, b.id, { state: "none" }));
      if (!d.pending?.unsure) void refresh().catch(() => undefined);
    }
    // `StrictMode` mounts twice; `started` survives it, so the save is sent once.
    if (d.pending?.whole) void sendWhole();
    else if (d.pending?.unsure) void locked(() => send(d.pending!, true)).then((res) => setResent(res));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when ready
  }, [ready]);
  /** How the save left over from before a reload ended. */
  const [resent, setResent] = useState<Outcome | null>(null);

  const waiting = draft.bundles.filter((b) => b.saved && b.label?.state === "sent" && b.label.logId && !sending.has(b.saved.id)).slice(0, LABEL_POLL_MAX);
  const jobs = useQueries({
    queries: waiting.map((b) => ({
      ...trpc.spool.getJobStatus.queryOptions({ id: b.label!.logId! }),
      refetchInterval: LABEL_POLL_MS,
      retry: false,
      meta: { inlineError: true },
    })),
  });
  const settled = waiting.flatMap((b, i) => {
    const state = labelOutcome(jobs[i]?.data?.status);
    return state ? [`${b.saved!.id} ${b.label!.logId!} ${state}`] : [];
  });
  const settledKey = settled.join("|");
  useEffect(() => {
    if (!settledKey) return;
    for (const line of settledKey.split("|")) {
      const [id, logId, state] = line.split(" ") as [string, string, "printed" | "failed" | "unknown"];
      update((d) => (d.bundles.find((b) => b.saved?.id === id)?.label?.logId === logId ? setLabel(d, id, state === "printed" ? { state } : { state, again: true }) : d));
    }
  }, [settledKey, update]);

  return { busy, sending, save, correct, remove, finishRejects, printAgain, sendWhole, wholeProblem, resent, clearResent: () => setResent(null), voided, clearVoided: () => setVoided([]) };
}

export type PackEach = ReturnType<typeof usePackEach>;

/** How a label job ended, or null while the print computer still has it. */
export function labelOutcome(status: string | undefined): "printed" | "failed" | "unknown" | null {
  if (status === "success") return "printed";
  if (status === "failed" || status === "cancelled") return "failed";
  if (status === "outcome_unknown") return "unknown";
  return null;
}
