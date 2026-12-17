import { describe, expect, test } from "bun:test";

import { createPrintQueue, type PrintItem } from "./print-labels";
import { sendSave } from "./save-error";
import {
  MAX_BUNDLES,
  PACK_DRAFT_KEY,
  correctedBundle,
  emptyDraft,
  reachableStep,
  readDraft,
  resumeWholeSave,
  saveLanded,
  saveNotLanded,
  sessionFull,
  setLabel,
  startSave,
  dropVoid,
  syncSaved,
  writeDraft,
  type DraftBundle,
  type PackDraft,
  type ServerBundle,
} from "./use-pack-draft";

const YARDS = { yardIds: ["y2"] };
const B: DraftBundle = { weightG: 47_900, pieces: 20 };
const draft = (over: Partial<PackDraft> = {}): PackDraft => ({ ...emptyDraft("co-1", "u-1"), step: 1, dieId: "die-1", defaults: { lengthMm: 3505, locationId: "y2" }, ...over });
const start = (d: PackDraft, b: DraftBundle, key: string, at: number | null = null): PackDraft => ({ ...d, pending: startSave(d, b, at, "mm", YARDS, key)! });
const answer = (id: string, serial: string, partyNo?: string) => ({ groupId: "g1", code: "BG-1", bundles: [{ id, serial, partyNo: partyNo ?? serial }] });

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return { get length() { return map.size; }, clear: () => map.clear(), getItem: (k) => map.get(k) ?? null, key: () => null, removeItem: (k) => void map.delete(k), setItem: (k, v) => void map.set(k, v) };
}

describe("one request key per bundle", () => {
  test("a second tap while a save has no answer keeps the first key and the first figures", () => {
    const d = start(draft(), B, "key-1");
    const again = startSave(d, { weightG: 1_000, pieces: 1 }, null, "mm", YARDS, "key-2")!;
    expect(again.key).toBe("key-1");
    expect(again.input.rows[0]!.weightG).toBe(47_900);
  });

  test("a refused save: the same bundle keeps its key, a changed one gets a new key", () => {
    const d = saveNotLanded(start(draft(), B, "key-1"), false);
    expect(startSave(d, B, null, "mm", YARDS, "key-2")!.key).toBe("key-1");
    expect(startSave(d, { ...B, pieces: 21 }, null, "mm", YARDS, "key-2")!.key).toBe("key-2");
  });

  test("two equal bundles one after the other are two saves", () => {
    const one = saveLanded(start(draft(), B, "key-1"), answer("b1", "26J1"), true);
    const p = startSave(one, B, null, "mm", YARDS, "key-2")!;
    expect(p).toMatchObject({ key: "key-2", groupId: "g1" });
  });

  test("the pending save survives a reload with its key, so it can be sent again", () => {
    const s = memoryStorage();
    writeDraft(s, start(draft(), B, "key-1"));
    const back = readDraft(s, "co-1", "u-1")!;
    expect(back.pending).toMatchObject({ key: "key-1", unsure: true, groupId: null });
    expect(reachableStep({ ...back, step: 0 }, { yardIds: [] })).toBe(1);
    s.setItem(PACK_DRAFT_KEY, JSON.stringify({ ...back, pending: { key: 1 } }));
    expect(readDraft(s, "co-1", "u-1")).toBeNull();
  });
});

describe("saved rows", () => {
  test("a saved bundle takes its number; with no printer its label is marked none, so nothing prints later by surprise", () => {
    const d = saveLanded(start(draft(), B, "k"), answer("b1", "26J1", "7"), false);
    expect(d).toMatchObject({ groupId: "g1", code: "BG-1", bundles: [{ saved: { id: "b1", serial: "26J1", partyNo: "7" }, label: { state: "none" } }] });
    expect(d.pending).toBeUndefined();
  });

  test("a bundle typed before saves were one by one keeps its row", () => {
    const d = start(draft({ bundles: [B, { ...B, pieces: 19 }] }), { ...B, pieces: 18 }, "k", 0);
    const after = saveLanded(d, answer("b1", "26J1"), true);
    expect(after.bundles.map((b) => [b.pieces, b.saved?.serial])).toEqual([[18, "26J1"], [19, undefined]]);
  });

  test("changed figures make the label due again", () => {
    const d = setLabel(saveLanded(start(draft(), B, "k"), answer("b1", "26J1"), true), "b1", { state: "printed" });
    const c = correctedBundle(d, "b1", { ...B, weightG: 48_000 }, true);
    expect(c.bundles[0]).toEqual({ ...B, weightG: 48_000, saved: { id: "b1", serial: "26J1" } });
  });

  test("what orrn holds wins: void rows leave and still count to 200, a change whose answer was lost shows as not printed", () => {
    let d = draft();
    for (const n of [1, 2, 3]) d = setLabel(saveLanded(start(d, B, `k${n}`), answer(`b${n}`, `26J${n}`), true), `b${n}`, { state: "sent" });
    const row = (id: string, over: Partial<ServerBundle> = {}): ServerBundle => ({ id, status: "available", weightG: 47_900, quantity: 20, lengthMm: 3505, poNumber: null, stickerStale: false, ...over });
    const after = syncSaved(d, [row("b1"), row("b2", { status: "void" }), row("b3", { weightG: 48_500, stickerStale: true })]);
    expect(after.bundles.map((b) => [b.saved!.id, b.weightG, b.label?.state])).toEqual([["b1", 47_900, "sent"], ["b3", 48_500, "failed"]]);
    expect(after.removed).toBe(1);
    expect(syncSaved(after, [row("b1")])).toBe(after);
    expect(sessionFull({ ...after, removed: MAX_BUNDLES - 2 })).toBe(true);
  });
});

test("a bundle made void while a row typed earlier is being saved: that row keeps its own place", () => {
  const d = draft({ groupId: "g1", bundles: [{ ...B, saved: { id: "b1", serial: "26J1" } }, { ...B, saved: { id: "b2", serial: "26J2" } }, { weightG: 48_000, pieces: 20 }] });
  const after = saveLanded(dropVoid(start(d, d.bundles[2]!, "key-1", 2), "b1"), answer("b3", "26J3"), true);
  expect(after.bundles.map((b) => [b.saved?.id, b.weightG])).toEqual([["b2", 47_900], ["b3", 48_000]]);
  expect(after.removed).toBe(1);
});

describe("labels one behind the other", () => {
  test("in saving order; a failure does not hold up the next one and prints when asked again", async () => {
    const calls: string[] = [];
    let offline = true;
    const q = createPrintQueue(async (i: PrintItem) => {
      calls.push(`${i.bundleId}${i.reprint ? " again" : ""}`);
      await new Promise((r) => setTimeout(r, 1));
      if (i.bundleId === "b2" && offline) throw new Error("offline");
      return { id: `job-${i.bundleId}` };
    });
    const add = (n: number, reprint = false) => q.add({ bundleId: `b${n}`, serial: `26J${n}`, ...(reprint ? { reprint } : {}) });
    const res = await Promise.all([add(1), add(2), add(3)]);
    expect(calls).toEqual(["b1", "b2", "b3"]);
    expect(res.map((r) => r.ok)).toEqual([true, false, true]);
    expect(q.getState()).toMatchObject({ status: "done", total: 3, done: 3, failed: [{ bundleId: "b2" }] });
    offline = false;
    expect((await add(2)).ok).toBe(true);
    expect(q.getState()).toMatchObject({ status: "done", total: 3, done: 3, failed: [] });
    await add(1, true);
    expect(calls.at(-1)).toBe("b1 again");
  });
});

describe("a draft an older version of the screen saved whole", () => {
  const old = () =>
    draft({
      step: 2,
      sessionKey: "old-session-1",
      defaults: { lengthMm: 3505, locationId: "y2", po: "PO 7", dieInstanceId: "c1" },
      bundles: [B, { weightG: 48_100, pieces: 19, lengthMm: 3000, po: "PO 8" }],
      rejects: [{ pcs: 2, reasonCode: "bend" }],
    });
  // What the version before 2026-12-17 (0439b658) sent for this very draft.
  const OLD_KEY = "old-session-1-2dda1612";

  test("goes again as the one request it was, with the same key, before anything else", () => {
    const d = resumeWholeSave(old(), "mm");
    expect(d.pending).toMatchObject({ key: OLD_KEY, groupId: null, unsure: true, whole: true });
    expect(d.pending!.input.rows).toHaveLength(2);
    expect(d.pending!.input.rejects).toHaveLength(1);
    expect(startSave(d, { weightG: 1_000, pieces: 1 }, null, "mm", YARDS, "new")!.key).toBe(OLD_KEY);
    const s = memoryStorage();
    writeDraft(s, d);
    expect(resumeWholeSave(readDraft(s, "co-1", "u-1")!, "mm")).toEqual(d);
  });

  test("saved: every row has its number and the rejects are not sent again", () => {
    const res = { groupId: "g1", code: "BG-1", bundles: [{ id: "b1", serial: "26J1" }, { id: "b2", serial: "26J2" }] };
    const d = saveLanded(resumeWholeSave(old(), "mm"), res, true);
    expect(d.bundles.map((b) => [b.pieces, b.saved?.serial])).toEqual([[20, "26J1"], [19, "26J2"]]);
    expect(d).toMatchObject({ groupId: "g1", code: "BG-1" });
    expect(d.rejects).toBeUndefined();
    expect(d.pending).toBeUndefined();
    expect(resumeWholeSave(d, "mm")).toBe(d);
    // Not printed yet: a reload right now offers each label and never prints one made void since by itself.
    expect(d.bundles.map((b) => b.label)).toEqual([{ state: "failed" }, { state: "failed" }]);
    expect(saveLanded(resumeWholeSave(old(), "mm"), res, false).bundles.map((b) => b.label)).toEqual([{ state: "none" }, { state: "none" }]);
  });

  test("refused: the bundles and rejects stay and are saved one by one", () => {
    const d = saveNotLanded(resumeWholeSave(old(), "mm"), false);
    expect(d.bundles).toEqual(old().bundles);
    expect(d.rejects).toEqual(old().rejects);
    expect(resumeWholeSave(d, "mm")).toBe(d);
  });

  test("a draft whose Save was never tapped, and a session of one by one saves, are left alone", () => {
    const { sessionKey: _k, ...typed } = old();
    expect(resumeWholeSave(typed, "mm")).toBe(typed);
    const open = { ...old(), groupId: "g1" };
    expect(resumeWholeSave(open, "mm")).toBe(open);
  });
});

describe("what a failed save says about the bundle", () => {
  const no = (code: string, httpStatus: number, message = "No") => Object.assign(new Error(message), { data: { code, httpStatus } });
  const lost = new TypeError("Failed to fetch");
  const run = async (answers: unknown[], might = false) => {
    let n = 0;
    const res = await sendSave(async () => {
      const a = answers[n++];
      if (a instanceof Error) throw a;
      return a;
    }, might);
    return { calls: n, ...res };
  };

  test("no answer, then a server error: it may be saved", async () => {
    expect(await run([lost, no("INTERNAL_SERVER_ERROR", 500)])).toMatchObject({ calls: 2, ok: false, unsure: true });
  });
  test("a server error can come after the bundle was written", async () => {
    expect(await run([no("INTERNAL_SERVER_ERROR", 500), no("INTERNAL_SERVER_ERROR", 500)])).toMatchObject({ ok: false, unsure: true });
  });
  test("signed out or no access on the second try says nothing about the first", async () => {
    expect(await run([lost, no("UNAUTHORIZED", 401)])).toMatchObject({ unsure: true });
    expect(await run([no("FORBIDDEN", 403)], true)).toMatchObject({ calls: 1, unsure: true });
    expect(await run([no("FORBIDDEN", 403)])).toMatchObject({ unsure: false });
  });
  test("a key already used for something else means something is saved; any other conflict is a refusal", async () => {
    expect(await run([no("CONFLICT", 409, "This request id was already used for a different request.")])).toMatchObject({ calls: 1, unsure: true });
    expect(await run([lost, no("CONFLICT", 409)])).toMatchObject({ unsure: false });
  });
  test("a refusal of the pack settles it, and an answer ends it", async () => {
    expect(await run([lost, no("BAD_REQUEST", 400)])).toMatchObject({ calls: 2, unsure: false });
    expect(await run([no("FORBIDDEN", 403, "This die belongs to Asha")], true)).toMatchObject({ unsure: false });
    expect(await run([lost, "saved"])).toMatchObject({ calls: 2, ok: true, res: "saved" });
  });
});
