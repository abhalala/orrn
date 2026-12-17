import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createI18n } from "@orrn/i18n";

import { answerWithin, corrected, createLine, EMPTY_SESSION, labelOutcome, MAX_BUNDLES, sameFigures, saveLanded, saveNotLanded, sessionFull, sessionOpen, setLabel, startSave, syncSaved, unsavedCount, type Session } from "../features/pack/each-session";
import { receiptPayload, type DraftBundle } from "../features/pack/pack-math";
import { wholeSave, type PackDraft } from "../features/pack/draft-store";
import { eachSaveText, sendSave } from "../features/pack/pack-submit";
import { RequestTimeoutError } from "../lib/request-timeout";

const bundle = (over: Partial<DraftBundle> = {}): DraftBundle => ({ key: "k1", weightG: 52_000, pieces: 20, lengthMm: null, po: null, ...over });
const input = (b: DraftBundle) => receiptPayload({ dieId: "d1", unit: "mm", defaults: { lengthMm: 3658, po: null }, locationId: "y1", bundles: [b] });
const answer = (id: string, serial: string) => ({ groupId: "g1", code: "BG-1", bundles: [{ id, serial, partyNo: null }] });
const send = (s: Session, b: DraftBundle, fresh: string): Session => ({ ...s, pending: startSave(s, b, input(b), fresh) });

describe("one bundle at a time on the phone", () => {
  test("a bundle orrn has not answered for is sent again as it was, with the same key", () => {
    const s = send(EMPTY_SESSION, bundle(), "key-1");
    expect(sessionOpen(s)).toBe(true);
    const again = startSave(s, bundle({ key: "k2", weightG: 99_000 }), input(bundle({ weightG: 99_000 })), "key-2");
    expect(again).toEqual(s.pending!);
  });

  test("after a refusal the same figures keep the key and new figures get a new one", () => {
    const s = saveNotLanded(send(EMPTY_SESSION, bundle(), "key-1"), false);
    expect(sessionOpen(s)).toBe(false);
    expect(startSave(s, bundle({ key: "k9" }), input(bundle()), "key-2").key).toBe("key-1");
    expect(startSave(s, bundle({ weightG: 53_000 }), input(bundle({ weightG: 53_000 })), "key-2").key).toBe("key-2");
  });

  test("saved bundles go in one session, in order; the next of the same figures has its own key", () => {
    let s = saveLanded(send(EMPTY_SESSION, bundle(), "key-1"), answer("b1", "26I1"), true);
    expect(s.pending).toBeUndefined();
    expect(s.bundles[0]).toMatchObject({ saved: { id: "b1", serial: "26I1" } });
    expect(s.bundles[0]!.label).toBeUndefined();
    s = send(s, bundle({ key: "k2" }), "key-2");
    expect(s.pending).toMatchObject({ key: "key-2", groupId: "g1" });
    s = saveLanded(s, answer("b2", "26I2"), false);
    expect(s.bundles.map((b) => b.saved?.serial)).toEqual(["26I1", "26I2"]);
    expect(s.bundles[1]!.label).toEqual({ state: "none" });
  });

  test("a bundle typed before orrn saved each one at once takes its own row", () => {
    const typed: Session = { bundles: [bundle(), bundle({ key: "k2" })], rejects: [] };
    expect(unsavedCount(typed)).toBe(2);
    const s = saveLanded(send(typed, typed.bundles[1]!, "key-1"), answer("b1", "26I1"), true);
    expect(s.bundles.map((b) => b.saved?.serial)).toEqual([undefined, "26I1"]);
    expect(unsavedCount(s)).toBe(1);
  });

  test("new figures keep the number and make the label due again", () => {
    let s = saveLanded(send(EMPTY_SESSION, bundle(), "key-1"), answer("b1", "26I1"), true);
    s = setLabel(s, "b1", { state: "printed" });
    s = corrected(s, "b1", { ...s.bundles[0]!, weightG: 50_000 }, true);
    expect(s.bundles[0]).toMatchObject({ key: "k1", weightG: 50_000, saved: { serial: "26I1" } });
    expect(s.bundles[0]!.label).toBeUndefined();
    expect(sameFigures(bundle(), bundle({ po: "" }))).toBe(true);
    expect(sameFigures(bundle(), bundle({ pieces: 21 }))).toBe(false);
  });

  test("a void bundle leaves but still counts to 200; figures changed elsewhere are taken over", () => {
    const row = (id: string, over = {}) => ({ id, status: "available", weightG: 52_000, quantity: 20, lengthMm: 3658, poNumber: null, stickerStale: false, ...over });
    const saved = (key: string, id: string) => bundle({ key, saved: { id, serial: id, partyNo: null } });
    const s: Session = { groupId: "g1", bundles: [saved("a", "b1"), saved("b", "b2")], rejects: [] };
    const defaults = { lengthMm: 3658, po: "" };
    expect(syncSaved(s, [row("b1"), row("b2")], defaults)).toBe(s);
    const now = syncSaved(s, [row("b1", { status: "void" }), row("b2", { weightG: 40_000, stickerStale: true })], defaults);
    expect(now).toMatchObject({ removed: 1, bundles: [{ key: "b", weightG: 40_000, label: { state: "failed" } }] });
    expect(sessionFull({ ...s, removed: MAX_BUNDLES - 3 })).toBe(false);
    expect(sessionFull({ ...s, removed: MAX_BUNDLES - 2 })).toBe(true);
  });

  test("labels go one after another in the order asked, also past one that fails", async () => {
    const line = createLine();
    const out: string[] = [];
    const job = (name: string, ms: number, fail = false) => line(async () => {
      await new Promise((r) => setTimeout(r, ms));
      out.push(name);
      if (fail) throw new Error(name);
    });
    const all = await Promise.allSettled([job("1", 15), job("2", 5, true), job("3", 0)]);
    expect(out).toEqual(["1", "2", "3"]);
    expect(all.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(["success", "failed", "outcome_unknown", "printing"].map(labelOutcome)).toEqual(["printed", "failed", "unknown", null]);
  });

  test("the wait for an answer ends", async () => {
    await expect(answerWithin(new Promise(() => {}), 5, () => new RequestTimeoutError(5))).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(await answerWithin(Promise.resolve(1), 50, () => new Error("late"))).toBe(1);
  });

  test("a failed save says nothing printed and why, never the server's words", () => {
    const { t } = createI18n("en");
    const refused = (message: string) => eachSaveText(t, { data: { code: "BAD_REQUEST", httpStatus: 400 }, message }, { unsure: false });
    expect(refused("Pick the cast these bundles came from")).toMatchObject({ kind: "cast", title: "The bundle didn't save and no label was printed." });
    expect(refused("Location Y2 is retired").body).toContain("yard is closed");
    expect(refused("Some new sentence").body).not.toContain("Some new sentence");
    expect(eachSaveText(t, null, { unsure: true }).body).toContain("Nothing is saved twice");
  });

  test("the key is in the file before the request leaves, and a label only follows a save", () => {
    const src = readFileSync(join(import.meta.dir, "..", "features/pack/use-pack-each.ts"), "utf8");
    const save = src.slice(src.indexOf("const save = (bundle"), src.indexOf("const refresh ="));
    expect(save.indexOf("await a.persist()")).toBeGreaterThan(-1);
    expect(save.indexOf("await a.persist()")).toBeLessThan(save.indexOf("return send(pending, might)"));
    const send = src.slice(src.indexOf("const send = async"), src.indexOf("/** Saves one bundle"));
    expect(send.indexOf("saveLanded")).toBeLessThan(send.indexOf("sendLabel(b.id)"));
    expect(send.slice(send.indexOf("if (!sent.ok)"), send.indexOf("saveLanded")).includes("sendLabel")).toBe(false);
  });
});

/** A draft as the app before 2026-12-17 (0439b658) left it on the phone. */
const OLD: PackDraft = {
  version: 1,
  owner: "u1:c1",
  die: { id: "d1", label: "PATTI 14701", weightMinG: 0, weightMaxG: 0 },
  unit: "mm",
  lengthFields: { mm: "3658", feet: "", inches: "" },
  po: "PO 7",
  locationId: "y1",
  bundles: [bundle(), bundle({ key: "k2", weightG: 53_000, lengthMm: 3000 })],
  source: { showLogo: true },
  rejects: [{ pcs: 2, reasonCode: "bend" }],
  sessionKey: "0123456789abcdef",
  savedAt: 1,
};

describe("a draft the older app saved whole", () => {
  test("is the request that app sent, under the same key", () => {
    const p = wholeSave(OLD)!;
    expect(p.key).toBe("0123456789abcdef-c7b1b685");
    expect(p).toMatchObject({ groupId: null, unsure: false, whole: true });
    expect(p.input.rows).toHaveLength(2);
    expect(p.input.rejects).toHaveLength(1);
  });

  test("saved: every row has its number and the rejects are gone; refused: all of it stays", () => {
    const s: Session = { bundles: OLD.bundles, rejects: OLD.rejects!, pending: wholeSave(OLD)! };
    const done = saveLanded(s, { groupId: "g1", code: "BG-1", bundles: [{ id: "b1", serial: "26I1" }, { id: "b2", serial: "26I2" }] }, true);
    expect(done.bundles.map((b) => [b.key, b.saved?.serial])).toEqual([["k1", "26I1"], ["k2", "26I2"]]);
    expect(done.rejects).toEqual([]);
    expect(done.pending).toBeUndefined();
    expect(saveNotLanded(s, false)).toEqual({ bundles: OLD.bundles, rejects: OLD.rejects! });
  });

  test("a draft with no session key, or from this app, is not one", () => {
    expect(wholeSave({ ...OLD, sessionKey: undefined })).toBeNull();
    expect(wholeSave({ ...OLD, version: 2 })).toBeNull();
  });
});

describe("what a failed save says about the bundle", () => {
  const no = (code: string, httpStatus: number, message = "No") => Object.assign(new Error(message), { data: { code, httpStatus } });
  const lost = new TypeError("Network request failed");
  const run = async (answers: unknown[], might = false) => {
    let n = 0;
    return sendSave(async () => {
      const a = answers[n++];
      if (a instanceof Error) throw a;
      return a;
    }, might);
  };

  test("no answer or a server error leaves it open; a refusal at the door does not close it", async () => {
    expect(await run([lost, no("INTERNAL_SERVER_ERROR", 500)])).toMatchObject({ ok: false, unsure: true });
    expect(await run([no("INTERNAL_SERVER_ERROR", 500), no("INTERNAL_SERVER_ERROR", 500)])).toMatchObject({ unsure: true });
    expect(await run([lost, no("UNAUTHORIZED", 401)])).toMatchObject({ unsure: true });
    expect(await run([no("FORBIDDEN", 403)])).toMatchObject({ unsure: false });
  });
  test("a key already used for something else means something is saved", async () => {
    expect(await run([no("CONFLICT", 409, "This request id was already used for a different request.")])).toMatchObject({ unsure: true });
    expect(await run([lost, no("CONFLICT", 409)])).toMatchObject({ unsure: false });
  });
  test("a refusal of the pack closes it", async () => {
    expect(await run([lost, no("BAD_REQUEST", 400)])).toMatchObject({ unsure: false });
    expect(await run([no("FORBIDDEN", 403, "This die belongs to Asha")], true)).toMatchObject({ unsure: false });
  });
});
