import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { createRequire } from "node:module";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";

/**
 * The phone's New session screen, run for real in a simulated page (react-native-web) with a pretend
 * server and printer: popup, save, label, correct, remove, a lost reply, a closed app, Finish.
 * Run by `pack-each-screen.test.ts` in a process of its own: react-dom must load with the page in place.
 * The Source step is replaced by one button. It does not prove how a real phone looks or handles focus.
 */
const { Window } = createRequire(join(import.meta.dir, "../../../web/package.json"))("happy-dom") as { Window: new (o: object) => Record<string, unknown> };
const h = React.createElement;
type Call = { proc: string; input: Record<string, any> };

const server = {
  calls: [] as Call[],
  /** What the next call of a procedure does instead of answering; "lost" = it lands, the reply does not come. */
  next: {} as Record<string, ("lost" | "refuse" | "fail" | "hold" | "stuck" | "signedOut" | "noAccess" | "void")[]>,
  /** Keys told "stuck": the save lands, and every try of it meets a server error. */
  stuck: new Set<string>(),
  /** Lets go of the calls that were told to "hold", each with a server error. */
  held: [] as (() => void)[],
  byKey: new Map<string, unknown>(),
  bundles: [] as { id: string; serial: string; status: string; weightG: number; quantity: number; lengthMm: number; poNumber: string | null; stickerStale: boolean }[],
  printer: "active" as string,
  /** orrn takes the read of a session and never answers it. */
  readHangs: false,
};
/**
 * The phone's storage, as slow as a real one: a write empties the file first and fills it later. The real
 * `lib/pack-draft-file.ts` runs on it.
 */
const DRAFT = "file:///doc/pack-draft.json";
const disk = { files: new Map<string, string>(), ms: 2, writeMs: 2, locked: false, writes: 0 };
const slow = (ms = disk.ms) => new Promise((r) => setTimeout(r, ms));
const storage = {
  documentDirectory: "file:///doc/",
  getInfoAsync: async (f: string) => { await slow(); if (disk.locked) throw new Error("locked"); return { exists: disk.files.has(f) }; },
  readAsStringAsync: async (f: string) => { await slow(); if (!disk.files.has(f)) throw new Error("no file"); return disk.files.get(f)!; },
  writeAsStringAsync: async (f: string, s: string) => { disk.writes += 1; disk.files.set(f, ""); await slow(disk.writeMs); disk.files.set(f, s); },
  moveAsync: async ({ from, to }: { from: string; to: string }) => { disk.files.delete(to); await slow(); disk.files.set(to, disk.files.get(from)!); disk.files.delete(from); },
  deleteAsync: async (f: string) => { await slow(); disk.files.delete(f); },
};

const trouble = {
  lost: () => new TypeError("Network request failed"),
  refuse: () => Object.assign(new Error("Pick the cast these bundles came from"), { data: { code: "BAD_REQUEST", httpStatus: 400 } }),
  signedOut: () => Object.assign(new Error("Authentication required"), { data: { code: "UNAUTHORIZED", httpStatus: 401 } }),
  noAccess: () => Object.assign(new Error("You don't have access to that plant"), { data: { code: "FORBIDDEN", httpStatus: 403 } }),
  void: () => Object.assign(new Error("Bundle is void"), { data: { code: "CONFLICT", httpStatus: 409, meta: { reason: "BUNDLE_VOID" } } }),
  fail: () => Object.assign(new Error("printer"), { data: { code: "BAD_GATEWAY", httpStatus: 502 } }),
};
function answer(proc: string, input: Record<string, any>): unknown {
  if (proc === "bundle.createReceipt" || proc === "bundle.addToReceipt") {
    const kept = server.byKey.get(input.clientRequestId);
    if (kept) return kept;
    const made = input.rows.map((r: any) => {
      const n = server.bundles.length + 1;
      const b = { id: `b${n}`, serial: `26L${n}`, status: "available", weightG: r.weightG, quantity: r.quantity, lengthMm: r.lengthMm, poNumber: r.poNumber, stickerStale: false };
      server.bundles.push(b);
      return { id: b.id, serial: b.serial, partyNo: null };
    });
    const res = { groupId: "g1", code: "BG-1", bundles: made };
    server.byKey.set(input.clientRequestId, res);
    return res;
  }
  const b = server.bundles.find((x) => x.id === (input.id ?? input.bundleId));
  if (proc === "bundle.correct") Object.assign(b!, { weightG: input.weightG, quantity: input.quantity });
  if (proc === "bundle.transitionStatus") b!.status = input.toStatus;
  return { id: "log" };
}
const reads: Record<string, (input: any) => unknown> = {
  "stock.locations.list": () => ({ items: [{ id: "y1", code: "Y1", name: "Yard", kind: "yard", active: true }] }),
  "spool.deploymentStatus": () => ({ status: server.printer }),
  "bundle.previewLine": () => verdict,
  "bundle.previewLines": (i) => ({ lines: i.lines.map(() => verdict) }),
  "bundle.getGroup": () => (server.readHangs ? new Promise(() => {}) : { bundles: server.bundles }),
  "scale.reading": () => ({ stable: false, reason: "off", configured: false, simulated: false, nodeId: null }),
  "press.reasons": () => [],
};
const verdict = { kgPer12ftMilli: 2900, band: { bandId: null, minG: 2400, maxG: 2600, source: "section" }, position: "above", driftTone: "amber", driftPercentTenths: 80, fit: { state: "none", tiers: [], count: 0 } };
const trpc: any = (path: string[] = []): any =>
  new Proxy(() => {}, {
    get: (_t, key: string) => {
      const proc = path.join(".");
      if (key === "queryOptions") return (input: unknown) => ({ queryKey: [proc, input ?? null], queryFn: async () => reads[proc]?.(input) ?? null });
      if (key === "pathFilter") return () => ({ queryKey: [proc] });
      if (key === "mutationOptions")
        return () => ({
          mutationFn: async (input: Record<string, any>) => {
            server.calls.push({ proc, input });
            const now = server.next[proc]?.shift();
            if (now === "lost" || now === "stuck") answer(proc, input);
            if (now === "stuck") server.stuck.add(input.clientRequestId);
            if (server.stuck.has(input.clientRequestId)) throw trouble.fail();
            if (now === "hold") await new Promise<void>((r) => server.held.push(r));
            if (now) throw trouble[now === "hold" || now === "stuck" ? "fail" : now]();
            return answer(proc, input);
          },
        });
      return trpc([...path, key]);
    },
  });

/** The questions the phone put up, and where the screen sent the packer. */
const asked: { title: string; body: string; buttons: { text: string; onPress?: () => void }[] }[] = [];
const went: string[] = [];
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const pass = ({ children }: { children?: React.ReactNode }) => h(React.Fragment, null, children);
let Screen: React.ComponentType;
let I18nProvider: React.ComponentType<any>;
let root: { render(n: React.ReactNode): void; unmount(): void } | null = null;
let createRoot: (el: Element) => NonNullable<typeof root>;
const GLOBALS = ["window", "document", "navigator", "ShadowRoot", "Document", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "HTMLIFrameElement", "Element", "Node", "Event", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"] as const;
const before = new Map<string, PropertyDescriptor | undefined>();

beforeAll(async () => {
  const win = new Window({ url: "http://localhost/" }) as any;
  for (const k of GLOBALS) {
    before.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    const v = k === "window" ? win : win[k];
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: typeof v === "function" && /^(get|request|cancel)/.test(k) ? v.bind(win) : v });
  }
  before.set("IS_REACT_ACT_ENVIRONMENT", undefined);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

  mock.module("react-native", () => ({ ...require("react-native-web"), Alert: { alert: (title: string, body: string, buttons: { text: string; onPress?: () => void }[]) => void asked.push({ title, body, buttons }) } }));
  mock.module("@expo/vector-icons/Feather", () => ({ default: () => null }));
  mock.module("expo-router", () => ({ Stack: { Screen: () => null }, useRouter: () => ({ replace() {}, dismissTo: (to: string) => void went.push(to) }) }));
  mock.module("@/components/ui/pressable-scale", () => ({ PressableScale: ({ children, scaleTo: _s, ...props }: any) => h(require("react-native-web").Pressable, props, children) }));
  mock.module("@/lib/theme", () => ({ useThemeColor: () => "#000000" }));
  mock.module("@/components/can", () => ({ Can: pass }));
  mock.module("@/components/ui/screen", () => ({ Screen: pass }));
  mock.module("@/components/ui/sheet", () => ({ Sheet: ({ title, children, onClose }: any) => h("div", { role: "dialog", "aria-label": title }, title, h("button", { "data-testid": "sheet-close", onClick: onClose }), children) }));
  mock.module("@/lib/feedback", () => ({ feedback: { success() {}, error() {} } }));
  mock.module("@/lib/a11y", () => ({ announce() {} }));
  mock.module("@/lib/random-id", () => ({ randomId: () => crypto.randomUUID().replaceAll("-", "") }));
  mock.module("@/utils/length", () => ({ useLengthUnit: () => ({ unit: "mm", formatLength: (mm: number) => `${mm} mm` }) }));
  mock.module("@/utils/me", () => ({ useMe: () => ({ data: { user: { id: "u1" }, company: { id: "c1", settings: {} } } }), can: () => true }));
  mock.module("@/utils/trpc", () => ({ trpc: trpc(), queryClient: client }));
  mock.module("expo-file-system/legacy", () => storage);
  mock.module("@/features/pack/source-panel", () => ({ useSourceGate: () => ({ blockers: [], loading: false, line: null, copies: {}, liveCasts: [] }) }));
  mock.module("@/features/pack/die-step", () => ({
    DieStep: (p: any) =>
      h("div", null,
        h("button", { "data-testid": "pick", onClick: () => { p.onPickDie({ id: "d1", label: "PATTI 14701", weightMinG: 0, weightMaxG: 0 }); p.onLengthFields({ mm: "3658", feet: "", inches: "" }); } }),
        h("button", { "data-testid": "next", onClick: p.onNext })),
  }));
  ({ I18nProvider } = (await import("@orrn/i18n")) as any);
  ({ createRoot } = (require("react-dom/client")) as any);
  Screen = (await import("../../app/(tabs)/pack/new")).default;
});
afterAll(async () => {
  await closeApp();
  for (const [k, d] of before) {
    if (d) Object.defineProperty(globalThis, k, d);
    else delete (globalThis as any)[k];
  }
});
beforeEach(async () => {
  await closeApp();
  Object.assign(server, { calls: [], next: {}, byKey: new Map(), bundles: [], printer: "active", held: [], stuck: new Set(), readHangs: false });
  asked.length = went.length = 0;
  await new Promise((r) => setTimeout(r, disk.writeMs * 4 + 20));
  Object.assign(disk, { ms: 2, writeMs: 2, locked: false, writes: 0 });
  disk.files.clear();
});

const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function openApp() {
  client.clear();
  document.body.innerHTML = "<div id='app'></div>";
  root = createRoot(document.getElementById("app")!);
  await act(async () => root!.render(h(QueryClientProvider, { client }, h(I18nProvider, { locale: "en" }, h(Screen)))));
  await wait(30);
}
async function closeApp() {
  await act(async () => root?.unmount());
  root = null;
}
const text = () => document.body.textContent ?? "";
const byId = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const button = (label: string) => Array.from(document.querySelectorAll("[role=button]")).find((b) => b.textContent === label || b.getAttribute("aria-label") === label) as HTMLElement;
const tap = async (el: HTMLElement | null, ms = 30) => {
  if (!el) throw new Error(`no such button on: ${text()}`);
  await act(async () => el.click());
  await wait(ms);
};
const box = (label: string) => document.querySelector(`input[aria-label^="${label}"]`) as HTMLInputElement;
const type = (label: string, value: string) =>
  act(async () => {
    const el = box(label);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
    el.dispatchEvent(new (window as any).Event("input", { bubbles: true }));
  });
const sent = (proc: string) => server.calls.filter((c) => c.proc === proc).map((c) => c.input);
const prints = () => sent("spool.printBundleLabel").map((i) => i.bundleId);
async function start() {
  await openApp();
  await tap(byId("pick"));
  await tap(byId("next"));
}
async function look(kg: string, pcs = "20") {
  await type("Weight", kg);
  await type("Pieces", pcs);
  await tap(byId("check-bundle"), 340);
}

test("three bundles: each is looked at, saved and labelled in order; Go back saves nothing", async () => {
  await start();
  await look("52.4");
  expect(text()).toContain("Print this label?");
  expect(text()).toContain("Above range. The die's range is 2.4 to 2.6.");
  await tap(byId("confirm-back"));
  expect(box("Weight").value).toBe("52.4");
  expect(server.calls).toEqual([]);

  for (const [i, kg] of ["52.4", "53", "54"].entries()) {
    await look(kg);
    // Two taps in one frame are one save.
    await act(async () => { byId("confirm-bundle")!.click(); byId("confirm-bundle")!.click(); });
    await wait(450);
    expect(byId("confirm-bundle")).toBeNull();
    expect(text()).toContain(`26L${i + 1}`);
    expect(box("Weight").value).toBe("");
    expect(document.activeElement).toBe(box("Weight"));
  }
  expect(server.bundles.map((b) => b.weightG)).toEqual([52_400, 53_000, 54_000]);
  expect(sent("bundle.createReceipt").length).toBe(1);
  expect(sent("bundle.addToReceipt").map((i) => i.groupId)).toEqual(["g1", "g1"]);
  expect(prints()).toEqual(["b1", "b2", "b3"]);
  // Saved bundles fix the source: no way back to it.
  expect(button("Back")).toBeUndefined();

  await tap(button("Review"));
  await tap(byId("pack-review-save"));
  expect(text()).toContain("Session finished");
  expect([...disk.files.keys()]).toEqual([]);
  expect(server.bundles.length).toBe(3);
}, 20_000);

test("the popup does not take a tap in its first moment", async () => {
  await start();
  await type("Weight", "52");
  await type("Pieces", "20");
  await tap(byId("check-bundle"), 0);
  await tap(byId("confirm-bundle"), 0);
  expect(server.calls).toEqual([]);
}, 20_000);

test("a refused save keeps what was typed, says why and prints nothing", async () => {
  await start();
  server.next["bundle.createReceipt"] = ["refuse"];
  await look("52");
  await tap(byId("confirm-bundle"));
  expect(byId("confirm-problem")!.textContent).toContain("no label was printed");
  await tap(byId("confirm-back"));
  expect([box("Weight").value, box("Pieces").value]).toEqual(["52", "20"]);
  expect(prints()).toEqual([]);
  await tap(byId("check-bundle"), 340);
  await tap(byId("confirm-bundle"));
  const keys = sent("bundle.createReceipt").map((i) => i.clientRequestId);
  expect(keys[1]).toBe(keys[0]);
  expect(prints()).toEqual(["b1"]);
}, 20_000);

test("lost replies and a closed app: the same bundle, once, and its label", async () => {
  await start();
  server.next["bundle.createReceipt"] = ["lost", "lost"];
  await look("52");
  await tap(byId("confirm-bundle"), 60);
  expect(text()).toContain("Not sure it saved");
  // It may be saved, so there is no way back from it.
  expect(byId("confirm-back")).toBeNull();
  await tap(byId("sheet-close"));
  expect(byId("confirm-bundle")).not.toBeNull();
  expect(prints()).toEqual([]);

  await closeApp();
  await openApp();
  expect(button("Discard draft")).toBeUndefined();
  await tap(button("Continue with them"), 500);
  expect(new Set(sent("bundle.createReceipt").map((i) => i.clientRequestId)).size).toBe(1);
  expect(server.bundles.length).toBe(1);
  expect(prints()).toEqual(["b1"]);
  expect(text()).toContain("26L1");

  // Opened again with nothing pending: no new save and no second label.
  await closeApp();
  await openApp();
  await tap(button("Continue with them"), 100);
  expect(server.bundles.length).toBe(1);
  expect(prints()).toEqual(["b1"]);
}, 20_000);

test("a printer problem only marks the row; packing goes on and the label can be sent again", async () => {
  await start();
  server.next["spool.printBundleLabel"] = ["fail"];
  await look("52");
  await tap(byId("confirm-bundle"), 450);
  expect(text()).toContain("Not printed");
  await look("53");
  await tap(byId("confirm-bundle"), 450);
  expect(prints()).toEqual(["b1", "b2"]);
  await tap(button("Print label for 26L1"));
  expect(prints()).toEqual(["b1", "b2", "b1"]);
  expect(text()).not.toContain("Not printed");
}, 20_000);

test("a bundle made void before its label printed: its row leaves, the packer is told, and packing goes on", async () => {
  await start();
  await look("52");
  await tap(byId("confirm-bundle"), 450);
  server.next["spool.printBundleLabel"] = ["void"];
  await look("53");
  await tap(byId("confirm-bundle"), 450);
  expect(byId("pack-voided")!.textContent).toContain("26L2");
  expect(button("Print label for 26L2")).toBeUndefined();
  expect(text()).not.toContain("Not printed");
  await look("54");
  await tap(byId("confirm-bundle"), 450);
  expect(prints()).toEqual(["b1", "b2", "b3"]);
  await tap(button("Close"));
  expect(byId("pack-voided")).toBeNull();
  expect(JSON.parse(disk.files.get(DRAFT)!).bundles.map((b: any) => b.saved.serial)).toEqual(["26L1", "26L3"]);
}, 20_000);

test("the bundle open in the card turns out void: the card empties, so its figures are never saved as a new one", async () => {
  await start();
  server.next["spool.printBundleLabel"] = ["fail", "void"];
  await look("52");
  await tap(byId("confirm-bundle"), 450);
  await tap(button("Edit bundle"));
  expect(box("Weight").value).not.toBe("");
  await tap(button("Print label for 26L1"));
  expect(byId("pack-voided")).not.toBeNull();
  expect(box("Weight").value).toBe("");
}, 20_000);

test("changing a saved bundle prints a new label; removing it needs a reason and voids it", async () => {
  await start();
  await look("52");
  await tap(byId("confirm-bundle"), 450);
  await tap(button("Edit bundle"));
  await tap(byId("check-bundle"));
  // Nothing changed: nothing to confirm.
  expect(byId("confirm-bundle")).toBeNull();
  await tap(button("Edit bundle"));
  await look("50");
  expect(text()).toContain("Change bundle 26L1");
  await tap(byId("confirm-bundle"), 450);
  expect(sent("bundle.correct")).toMatchObject([{ id: "b1", weightG: 50_000, quantity: 20 }]);
  expect(prints()).toEqual(["b1", "b1"]);
  expect(server.bundles.length).toBe(1);

  await tap(button("Remove bundle"));
  const inSheet = () => Array.from(document.querySelectorAll("[role=dialog] [role=button]"))[0] as HTMLElement;
  await tap(inSheet());
  expect(sent("bundle.transitionStatus")).toEqual([]);
  await type("Reason", "Dent");
  await tap(inSheet());
  expect(sent("bundle.transitionStatus")).toEqual([{ id: "b1", toStatus: "void", reason: "Dent" }]);
  expect(button("Finish session")).toBeDefined();
}, 20_000);

test("with no printer the button saves, and nothing is printed", async () => {
  server.printer = "revoked";
  await start();
  await look("52");
  expect(text()).toContain("Save this bundle?");
  expect(byId("confirm-bundle")!.textContent).toBe("Save bundle");
  await tap(byId("confirm-bundle"), 450);
  expect(server.bundles.length).toBe(1);
  expect(prints()).toEqual([]);
}, 20_000);

/** What the app before this one left: two bundles and a reject, and the key its Save used. */
const oldDraft = () => ({
  version: 1, owner: "u1:c1", die: { id: "d1", label: "PATTI 14701", weightMinG: 0, weightMaxG: 0 }, unit: "mm", lengthFields: { mm: "3658", feet: "", inches: "" }, po: "", locationId: "y1",
  bundles: [{ key: "k1", weightG: 52_000, pieces: 20, lengthMm: null, po: null }, { key: "k2", weightG: 53_000, pieces: 20, lengthMm: null, po: null }],
  source: { showLogo: true }, rejects: [{ pcs: 2, reasonCode: "bend" }], sessionKey: "0123456789abcdef", savedAt: 1,
});
async function oldSave() {
  const { wholeSave } = await import("../../features/pack/draft-store");
  const p = wholeSave(oldDraft() as never)!;
  return { ...p.input, clientRequestId: p.key };
}

test("a draft of the older app whose save landed: the same two bundles, not four, and their labels", async () => {
  answer("bundle.createReceipt", await oldSave());
  disk.files.set(DRAFT, JSON.stringify(oldDraft()));
  await openApp();
  await tap(button("Continue with them"), 60);
  // Nothing goes out, and nothing can be typed, until the packer says so.
  expect(server.calls).toEqual([]);
  expect(box("Weight")).toBeNull();
  await tap(byId("whole-save-go"), 200);
  expect(server.bundles).toHaveLength(2);
  expect(sent("bundle.createReceipt")).toEqual([await oldSave()]);
  expect(prints()).toEqual(["b1", "b2"]);
  await tap(button("Review"));
  await tap(byId("pack-review-save"), 60);
  expect(text()).toContain("Session finished");
  // The rejects went with the old save.
  expect(sent("bundle.addToReceipt")).toEqual([]);
}, 20_000);

for (const door of ["signedOut", "noAccess"] as const)
  test(`the older app's save landed and the resend meets ${door}: still the same save, never bundles to save again`, async () => {
    answer("bundle.createReceipt", await oldSave());
    disk.files.set(DRAFT, JSON.stringify(oldDraft()));
    server.next["bundle.createReceipt"] = [door];
    await openApp();
    await tap(button("Continue with them"), 60);
    await tap(byId("whole-save-go"), 200);
    expect(text()).toContain("Not sure it saved");
    expect(byId("whole-save")).not.toBeNull();
    expect(box("Weight")).toBeNull();
    await tap(byId("whole-save-go"), 200);
    expect(server.bundles).toHaveLength(2);
    expect(sent("bundle.createReceipt")).toEqual([await oldSave(), await oldSave()]);
    expect(prints()).toEqual(["b1", "b2"]);
  }, 20_000);

test("the older app's save with no reply, then a closed app: still saved once; one made void gets no label", async () => {
  disk.files.set(DRAFT, JSON.stringify(oldDraft()));
  server.next["bundle.createReceipt"] = ["lost", "fail"];
  await openApp();
  await tap(button("Continue with them"), 60);
  await tap(byId("whole-save-go"), 100);
  expect(text()).toContain("Not sure it saved");
  server.bundles[0]!.status = "void";
  await closeApp();
  await openApp();
  expect(button("Discard draft")).toBeUndefined();
  await tap(button("Continue with them"), 200);
  expect(server.bundles).toHaveLength(2);
  expect(prints()).toEqual(["b2"]);
}, 20_000);

test("the app closes before the older session is read back: one made void since is never printed by itself", async () => {
  disk.files.set(DRAFT, JSON.stringify(oldDraft()));
  server.readHangs = true;
  await openApp();
  await tap(button("Continue with them"), 60);
  await tap(byId("whole-save-go"), 100);
  expect(server.bundles).toHaveLength(2);
  await closeApp();
  server.bundles[0]!.status = "void";
  server.readHangs = false;
  await openApp();
  await tap(button("Continue with them"), 200);
  expect(prints()).toEqual([]);
  expect(text()).not.toContain("26L1");
  await tap(button("Print label for 26L2"));
  expect(prints()).toEqual(["b2"]);
}, 20_000);

test("no answer, then a server error: it may be saved, so the figures can't change", async () => {
  await start();
  server.next["bundle.createReceipt"] = ["lost", "fail"];
  await look("52");
  await tap(byId("confirm-bundle"), 60);
  expect(text()).toContain("Not sure it saved");
  expect(byId("confirm-back")).toBeNull();
  await tap(byId("confirm-bundle"), 450);
  expect(server.bundles).toHaveLength(1);
}, 20_000);

/** Says yes to the question on screen, then closes and opens the app: nothing is offered, and a new bundle packs. */
async function leaveAndPackOn(question: string, says: string[]) {
  const q = asked.at(-1)!;
  expect(q.title).toBe(question);
  for (const s of says) expect(q.body).toContain(s);
  await act(async () => q.buttons[1]!.onPress!());
  await wait(60);
  expect(byId("confirm-bundle")).toBeNull();
  expect([...disk.files.keys()]).toEqual([]);
  await closeApp();
  await start();
  expect(button("Continue with them")).toBeUndefined();
  const had = server.bundles.length;
  await look("54");
  await tap(byId("confirm-bundle"), 450);
  expect(server.bundles).toHaveLength(had + 1);
  expect(server.bundles.every((b) => b.status === "available")).toBe(true);
}

test("the older app's save never clears: look at the list, or leave it and pack on", async () => {
  disk.files.set(DRAFT, JSON.stringify(oldDraft()));
  server.next["bundle.createReceipt"] = ["stuck"];
  await openApp();
  await tap(button("Continue with them"), 60);
  expect(byId("start-new")).toBeNull();
  await tap(byId("whole-save-go"), 100);
  await tap(byId("check-list"));
  expect(went).toEqual(["/pack"]);
  await closeApp();
  await openApp();
  await tap(button("Continue with them"), 200);
  await tap(byId("whole-save-go"), 100);
  await tap(byId("start-new"));
  // Nothing goes until the packer says yes.
  expect(byId("whole-save")).not.toBeNull();
  await leaveAndPackOn("Start a new session?", ["2 bundles may be saved already. Check the bundle list first", "The rejects of this session may not be recorded."]);
}, 20_000);

test("one bundle's save never clears: the packer leaves it, what orrn saved stays, and packs on", async () => {
  await start();
  server.next["bundle.createReceipt"] = ["stuck"];
  await look("52");
  await tap(byId("confirm-bundle"), 60);
  await closeApp();
  await openApp();
  await tap(button("Continue with them"), 500);
  await tap(byId("confirm-bundle"), 100);
  expect(byId("check-list")).not.toBeNull();
  await tap(byId("start-new"));
  await leaveAndPackOn("Start a new session?", ["1 bundle may be saved already.", "don't pack it twice", "Saved bundles stay in stock."]);
  expect(server.bundles.map((b) => b.weightG)).toEqual([52_000, 54_000]);
}, 20_000);

test("the rejects never clear: the session finishes without them after a warning", async () => {
  await start();
  await look("52");
  await tap(byId("confirm-bundle"), 450);
  await closeApp();
  disk.files.set(DRAFT, JSON.stringify({ ...JSON.parse(disk.files.get(DRAFT)!), rejects: [{ pcs: 2, reasonCode: "bend" }] }));
  server.next["bundle.addToReceipt"] = ["stuck"];
  for (let i = 0; i < 2; i++) {
    await closeApp();
    await openApp();
    await tap(button("Continue with them"), 100);
    await tap(button("Review"));
    expect(byId("skip-rejects")).toBeNull();
    await tap(byId("pack-review-save"), 100);
    expect(byId("pack-review-problem")!.textContent).toContain("the rejects may be saved already");
  }
  await tap(byId("skip-rejects"));
  await leaveAndPackOn("Finish without the rejects?", ["may or may not be recorded"]);
}, 20_000);

test("slow storage: Pack closed and opened again at once still finds the bundle and its key", async () => {
  await start();
  disk.writeMs = 150;
  server.next["bundle.createReceipt"] = ["hold"];
  await look("52");
  await tap(byId("confirm-bundle"), 0);
  // The draft is still being written.
  await closeApp();
  await openApp();
  await wait(700);
  await tap(button("Continue with them"), 900);
  expect(new Set(sent("bundle.createReceipt").map((i) => i.clientRequestId)).size).toBe(1);
  expect(server.bundles).toHaveLength(1);
  server.held.forEach((go) => go());
  await wait(300);
}, 20_000);

test("a closed screen's late answer does not write its old draft over the new one", async () => {
  await start();
  server.next["bundle.createReceipt"] = ["hold", "refuse"];
  await look("52");
  await tap(byId("confirm-bundle"), 60);
  await closeApp();
  await openApp();
  await wait(60);
  const before = disk.files.get(DRAFT);
  const writes = disk.writes;
  expect(JSON.parse(before!).pending.unsure).toBe(true);
  // The old screen's first try ends in a server error, its second in a refusal.
  server.held.forEach((go) => go());
  await wait(200);
  expect(sent("bundle.createReceipt")).toHaveLength(2);
  expect(disk.writes).toBe(writes);
  expect(disk.files.get(DRAFT)).toBe(before);
}, 20_000);

test("a draft that can't be read, or was left half renamed, is not thrown away", async () => {
  const kept = JSON.stringify(oldDraft());
  disk.files.set(DRAFT, kept);
  disk.locked = true;
  await openApp();
  await wait(60);
  expect(disk.files.get(DRAFT)).toBe(kept);
  await closeApp();
  disk.locked = false;
  disk.files.clear();
  disk.files.set(`${DRAFT}.new`, kept);
  await openApp();
  expect(button("Continue with them")).toBeDefined();
}, 20_000);
