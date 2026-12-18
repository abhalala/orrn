import type { MessageKey, Translate } from "@orrn/i18n";

import { actionErrorText } from "./errors";

/** `dispatch.returns.create` takes at most this many bundles in one return. */
export const RETURN_MAX = 500;

/** A bundle as the return sheets list it. */
export type ReturnBundle = { bundleId: string; serial: string; weightG: number };

export type Picked = ReadonlyMap<string, ReturnBundle>;

export function togglePicked(picked: Picked, bundle: ReturnBundle): Map<string, ReturnBundle> {
  const next = new Map(picked);
  if (!next.delete(bundle.bundleId)) next.set(bundle.bundleId, bundle);
  return next;
}

export type ReturnForm = { picked: number; returnedOn: string; reason: string };
export type ReturnProblem = { field: "bundles" | "date" | "reason"; key: MessageKey };

/** What the sheet checks before it asks the server, in the order the fields stand. Days are the plant's `YYYY-MM-DD`. */
export function returnProblem(form: ReturnForm, days: { leftOn: string | null; today: string }): ReturnProblem | null {
  if (form.picked === 0) return { field: "bundles", key: "dispatch.returns.errors.pick" };
  if (form.picked > RETURN_MAX) return { field: "bundles", key: "dispatch.returns.errors.tooMany" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(form.returnedOn)) return { field: "date", key: "dispatch.returns.errors.noDate" };
  if (form.returnedOn > days.today) return { field: "date", key: "dispatch.returns.errors.future" };
  if (days.leftOn && form.returnedOn < days.leftOn) return { field: "date", key: "dispatch.returns.errors.beforeLeft" };
  if (form.reason.trim().length < 3) return { field: "reason", key: "dispatch.returns.errors.noReason" };
  return null;
}

export type MatchOutcome = "on_dispatch" | "already_returned" | "not_on_dispatch" | "ambiguous" | "not_found";

export const SCAN_KEY: Record<MatchOutcome, MessageKey> = {
  on_dispatch: "dispatch.returns.scan.picked",
  already_returned: "dispatch.returns.scan.already",
  not_on_dispatch: "dispatch.returns.scan.notHere",
  ambiguous: "dispatch.returns.scan.ambiguous",
  not_found: "dispatch.returns.scan.notFound",
};

/** Why a return cannot be undone: the server's "Cannot undo. {why}: {serials}". */
const BLOCKED: [RegExp, MessageKey][] = [
  [/^Void now/, "dispatch.returns.blocked.void"],
  [/^On another dispatch since/, "dispatch.returns.blocked.onDispatch"],
  [/^Held for an order/, "dispatch.returns.blocked.held"],
  [/^Moved to another order/, "dispatch.returns.blocked.moved"],
  [/^Waiting on a request to move/, "dispatch.returns.blocked.movePending"],
  [/^On quality hold/, "dispatch.returns.blocked.qaHold"],
  [/^On an ageing trolley/, "dispatch.returns.blocked.ageing"],
];

const REFUSED: [RegExp, MessageKey][] = [
  [/^Already returned/, "dispatch.returns.errors.already"],
  [/^Pick the yard:/, "dispatch.returns.errors.yard"],
  [/^Pick a yard that is in use/, "dispatch.returns.errors.yardRetired"],
  [/^The return day cannot be in the future/, "dispatch.returns.errors.future"],
  [/^Pick the day the bundles came back/, "dispatch.returns.errors.noDate"],
  [/^Only bundles of a completed dispatch/, "dispatch.returns.errors.notCompleted"],
  [/^This return was already undone/, "dispatch.returns.errors.undoneAlready"],
  [/^Some of these bundles are not on this dispatch/, "dispatch.returns.errors.changed"],
  [/^These bundles changed meanwhile/, "dispatch.returns.errors.changed"],
];

/** A refused return or undo in the reader's language; the server's English is only matched, never shown. */
export function returnErrorText(t: Translate, error: unknown, dayText: (ymd: string) => string): string {
  const e = (error && typeof error === "object" ? error : {}) as { message?: unknown; data?: { code?: unknown } | null };
  const message = typeof e.message === "string" ? e.message : "";
  const blocked = /^Cannot undo\. (.+?): (.+)$/.exec(message);
  if (blocked) {
    const key = BLOCKED.find(([re]) => re.test(blocked[1]!))?.[1];
    if (key) return t(key, { serials: blocked[2]!.replace(/ and (\d+) more$/, " +$1") });
  }
  const left = /^This dispatch left on (\d{4}-\d{2}-\d{2});/.exec(message);
  if (left) return t("dispatch.returns.errors.beforeLeft", { date: dayText(left[1]!) });
  const key = REFUSED.find(([re]) => re.test(message))?.[1];
  return key ? t(key) : actionErrorText(t, error);
}
