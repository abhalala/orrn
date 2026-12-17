import { BUNDLE_STATUSES, tolerancePercentText, type BundleStatus } from "@orrn/domain";
import type { MessageKey, Translate, TranslateVars } from "@orrn/i18n";
import type { BundleChoice } from "@orrn/server/lib/codeResolver";
import { SCAN_REFUSALS, type ScanRefusalCode } from "@orrn/server/lib/scanRefusal";

/** When a sold bundle left and who took it, as the server knows it; every part may be unknown. */
export type ScanSale = { beforeOrrn: boolean; soldOn: string | null; customerName: string | null };

/**
 * What `dispatch.addBundlesBySerial` reports, per serial (partial success).
 * Mirrors web features/scan/scan-outcome.ts. `code`/`status`/`heldBy` on an
 * unavailable row come from T22's server change (ruling T22) and are optional
 * so older servers still work through the English `reason`.
 */
export type UnavailableRow = {
  serial: string;
  reason: string;
  /** The server's refusal code (`SCAN_REFUSALS`, D12) or `status` for a bundle in any other state. */
  code?: ScanRefusalCode | "status";
  status?: string;
  heldBy?: string | null;
  /** `held_for_order`: the sales order it is held for. */
  orderNumber?: string | null;
  /** `wrong_customer`: who it was packed for; `owned_die`: the owner; `held_for_order`: the order's customer. */
  customerName?: string | null;
  /** `ambiguous`: a code for each bundle it could be. */
  candidates?: string[];
  /** `ambiguous`: those bundles with what tells them apart (an older server sends none). */
  choices?: BundleChoice[];
  /** `dispatched`: when it left and who took it. */
  sale?: ScanSale | null;
};

/** One refused code as `dispatch.scan` reports it in `refused`. */
export type RefusedRow = {
  serial: string;
  code: ScanRefusalCode;
  reason: string;
  heldBy: string | null;
  customerName: string | null;
  candidates: string[];
  choices?: BundleChoice[];
  orderNumber?: string | null;
  sale?: ScanSale | null;
};

/** Vehicle load against capacity as the server reports it after an add (FP-PK-12; warn only). */
export type CapacityReport = {
  loadedG: number;
  capacityG: number | null;
  state: "none" | "ok" | "near" | "over";
  fillBp: number | null;
  overG: number;
  needsReason: boolean;
};

/** One scanned code as `dispatch.scan` answers it, in the spec's order (not found, ambiguous, void, ...). */
export type ScanResultRow = {
  code: string;
  outcome: ScanRefusalCode | "not_found" | "already_on_dispatch" | "added";
  message: string;
  bundleId: string | null;
  serial: string | null;
  heldBy: string | null;
  customerName: string | null;
  orderNumber?: string | null;
  sale?: ScanSale | null;
  candidates: string[];
  choices?: BundleChoice[];
  /** The office let a bundle with no order line through (`allowUnassigned`). */
  note: "unassigned" | null;
};

export type AddBundlesReport = {
  added: string[];
  alreadyInDispatch: string[];
  notFound: string[];
  unavailable: UnavailableRow[];
  /** Every refused code with names and candidates (only `dispatch.scan` sends it). */
  refused?: RefusedRow[];
  results?: ScanResultRow[];
  capacity?: CapacityReport;
  /** The add was a repeat of an earlier one with the same request id. */
  replayed?: boolean;
  /** The order line each added bundle went to. */
  linked?: { serial: string; salesOrderLineId: string; orderNumber: string; lineNo: number }[];
  /** Q36: added bundles more than 0.1 kg/12ft off their order line (each needs a manager's approval). */
  warnings?: { serial: string; orderNumber: string; lineNo: number; bundleMilli: number; lineMilli: number; diffMilli: number }[];
  /** pl-flow 61: lines this add took past ordered + tolerance (a manager has been asked). */
  overTolerance?: OverToleranceLine[];
};

export type OverToleranceLine = { lineId: string; orderNumber: string; lineNo: number; toleranceBp: number; limitG: number; totalG: number; overG: number };

/** The tolerance as the floor says it: 500 bp is "5" (domain `tolerancePercentText`, same as the web). */
export function tolerancePct(tolerance: number): string {
  return tolerancePercentText(tolerance);
}

/**
 * What an added bundle needs a manager for, said in the floor's words (web parity): off its line's
 * kg/12ft (Q36) and the line past ordered + tolerance (pl-flow 61). Null when neither.
 */
export function addWarningText(t: Translate, report: Pick<AddBundlesReport, "linked" | "overTolerance" | "warnings">, serial: string): string | null {
  const parts: string[] = [];
  const w = report.warnings?.find((x) => x.serial === serial);
  if (w) parts.push(t("scan.continuous.offBand", { kg: (w.bundleMilli / 1000).toFixed(3), line: (w.lineMilli / 1000).toFixed(3), order: w.orderNumber }));
  const lineId = report.linked?.find((l) => l.serial === serial)?.salesOrderLineId;
  const over = lineId ? report.overTolerance?.find((o) => o.lineId === lineId) : undefined;
  if (over) parts.push(t("scan.continuous.overTolerance", { pct: tolerancePct(over.toleranceBp), order: over.orderNumber, line: over.lineNo }));
  return parts.length > 0 ? parts.join(" ") : null;
}

/** A refusal as a dictionary key with its values. There is no raw-text variant: the server's English is never shown or spoken. `status` fills `{status}` with that status' word, `day` (YYYY-MM-DD) fills `{date}`. */
export type ScanMessage = { key: MessageKey; vars?: TranslateVars; status?: BundleStatus; day?: string };

/** The message in the current language; `day` writes a calendar day the way the phone shows days. */
export function renderScanMessage(t: Translate, message: ScanMessage, day?: (ymd: string) => string | null): string {
  return t(message.key, {
    ...message.vars,
    ...(message.status ? { status: t(`status.bundle.${message.status}`) } : {}),
    ...(message.day ? { date: day?.(message.day) || message.day } : {}),
  });
}

export type AddOutcome =
  | { kind: "added"; serial: string; /** The office let it on with no order line. */ noOrder?: boolean }
  | { kind: "already"; serial: string }
  | { kind: "rejected"; serial: string; message: ScanMessage; code?: ScanRefusalCode; candidates?: string[]; choices?: BundleChoice[] }
  | { kind: "notFound"; serial: string };

/**
 * Every refusal code the server can send, with the floor key that says it in all three languages.
 * `Record<ScanRefusalCode, ...>` fails the type check when the server adds a code (and the test in
 * __tests__/refusal-codes.test.ts fails when a key is missing from en, hi or gu).
 */
export const REFUSAL_KEYS: Record<ScanRefusalCode, readonly MessageKey[]> = {
  ambiguous: ["scan.continuous.ambiguous", "scan.continuous.ambiguousPlain"],
  void: ["scan.continuous.void"],
  dispatched: [
    "scan.continuous.dispatched",
    "scan.continuous.dispatchedOnTo",
    "scan.continuous.soldBefore",
    "scan.continuous.soldBeforeOn",
    "scan.continuous.soldBeforeTo",
    "scan.continuous.soldBeforeOnTo",
  ],
  held: ["scan.continuous.heldBy", "scan.continuous.heldElsewhere"],
  held_for_order: ["scan.continuous.heldForOrder", "scan.continuous.heldForOrderPlain"],
  outside_order: ["scan.continuous.outsideOrder", "scan.continuous.outsideOrderPlain"],
  reallocation_pending: ["scan.continuous.reallocationPending"],
  unassigned: ["scan.continuous.unassigned"],
  wrong_customer: ["scan.continuous.wrongCustomer", "scan.continuous.wrongCustomerOther"],
  owned_die: ["scan.continuous.dieOwned", "scan.continuous.dieOwnedOther"],
};

const isBundleStatus = (s: string | undefined | null): s is BundleStatus => !!s && (BUNDLE_STATUSES as readonly string[]).includes(s);

/** A sold bundle says so, with the day and the buyer where they are known. */
export function soldMessage(sale: ScanSale | null | undefined): ScanMessage {
  const name = sale?.customerName ?? null;
  const day = sale?.soldOn ?? null;
  if (sale?.beforeOrrn) {
    if (day && name) return { key: "scan.continuous.soldBeforeOnTo", vars: { name }, day };
    if (day) return { key: "scan.continuous.soldBeforeOn", day };
    if (name) return { key: "scan.continuous.soldBeforeTo", vars: { name } };
    return { key: "scan.continuous.soldBefore" };
  }
  return day && name ? { key: "scan.continuous.dispatchedOnTo", vars: { name }, day } : { key: "scan.continuous.dispatched" };
}

/** Why a bundle could not be added, in the person's language, from the structured code the server sends. */
export function unavailableMessage(row: UnavailableRow): ScanMessage {
  const code = row.code;
  if (code === "status") {
    if (isBundleStatus(row.status)) return { key: "scan.continuous.wrongStatus", status: row.status };
    return rejectionMessage(row.reason);
  }
  if (code === undefined) return rejectionMessage(row.reason);
  switch (code) {
    case "held":
      return row.heldBy ? { key: "scan.continuous.heldBy", vars: { code: row.heldBy } } : { key: "scan.continuous.heldElsewhere" };
    case "dispatched":
      return soldMessage(row.sale);
    case "void":
      return { key: "scan.continuous.void" };
    case "reallocation_pending":
      return { key: "scan.continuous.reallocationPending" };
    case "unassigned":
      return { key: "scan.continuous.unassigned" };
    case "wrong_customer":
      return row.customerName
        ? { key: "scan.continuous.wrongCustomer", vars: { name: row.customerName } }
        : { key: "scan.continuous.wrongCustomerOther" };
    case "owned_die":
      return row.customerName
        ? { key: "scan.continuous.dieOwned", vars: { name: row.customerName } }
        : { key: "scan.continuous.dieOwnedOther" };
    case "ambiguous": {
      // The printed numbers: two bundles with one number say it once, never the code that opens each.
      const numbers = row.choices?.length ? [...new Set(row.choices.map((c) => c.serial))] : (row.candidates ?? []);
      return numbers.length > 0
        ? { key: "scan.continuous.ambiguous", vars: { numbers: numbers.join(", ") } }
        : { key: "scan.continuous.ambiguousPlain" };
    }
    case "held_for_order":
      return row.orderNumber
        ? { key: "scan.continuous.heldForOrder", vars: { order: row.orderNumber, customer: row.customerName ?? "" } }
        : { key: "scan.continuous.heldForOrderPlain" };
    // Q37 one_so: the packing list is for one sales order and this bundle has no room on it.
    case "outside_order":
      return row.orderNumber ? { key: "scan.continuous.outsideOrder", vars: { order: row.orderNumber } } : { key: "scan.continuous.outsideOrderPlain" };
    default: {
      // A refusal code the server gained without a floor key stops compiling here.
      const unmapped: never = code;
      return rejectionMessage(String(unmapped));
    }
  }
}

/** The refusal of `serial` with every detail the server gave: its `unavailable` row merged with its `refused` row. */
export function blockOf(report: AddBundlesReport, serial: string): UnavailableRow | null {
  const refused = report.refused?.find((r) => r.serial === serial);
  const row = report.unavailable.find((u) => u.serial === serial);
  if (!refused && !row) return null;
  return {
    ...(row ?? { serial, reason: refused!.reason }),
    ...(refused
      ? { code: refused.code, reason: refused.reason, heldBy: refused.heldBy, customerName: refused.customerName, candidates: refused.candidates, choices: refused.choices, orderNumber: refused.orderNumber ?? null, sale: refused.sale ?? null }
      : {}),
    serial,
  };
}

/** The outcome of one scan result row (the typed code can be a party number: the result names the bundle). */
export function resultOutcome(r: ScanResultRow): AddOutcome {
  const serial = r.serial ?? r.code;
  switch (r.outcome) {
    case "added":
      return { kind: "added", serial, noOrder: r.note === "unassigned" };
    case "already_on_dispatch":
      return { kind: "already", serial };
    case "not_found":
      return { kind: "notFound", serial: r.code };
    default:
      return {
        kind: "rejected",
        serial,
        code: r.outcome,
        message: unavailableMessage({
          serial,
          reason: r.message,
          code: r.outcome,
          heldBy: r.heldBy,
          customerName: r.customerName,
          orderNumber: r.orderNumber ?? null,
          sale: r.sale ?? null,
          candidates: r.candidates,
          choices: r.choices,
        }),
        ...(r.outcome === "ambiguous" ? { candidates: r.candidates, choices: r.choices } : {}),
      };
  }
}

export function addOutcome(report: AddBundlesReport, serial: string): AddOutcome {
  const result = report.results?.[0];
  if (result && (report.results?.length ?? 0) === 1) return resultOutcome(result);
  if (report.added.includes(serial)) return { kind: "added", serial };
  if (report.alreadyInDispatch.includes(serial)) return { kind: "already", serial };
  const blocked = blockOf(report, serial);
  if (blocked) {
    return {
      kind: "rejected",
      serial,
      message: unavailableMessage(blocked),
      ...(blocked.code && blocked.code !== "status" ? { code: blocked.code } : {}),
      ...(blocked.code === "ambiguous" && blocked.candidates ? { candidates: blocked.candidates, choices: blocked.choices } : {}),
    };
  }
  return { kind: "notFound", serial };
}

/**
 * The server's English reason (`bundleBlockReason`) mapped to translated
 * floor wording; anything else becomes the one generic "Not added", never the server's words
 * (this text is also spoken aloud).
 */
export function rejectionMessage(reason: string): ScanMessage {
  const held = /held by (?!another dispatch)(\S+)\s*$/i.exec(reason);
  if (held?.[1]) return { key: "scan.continuous.heldBy", vars: { code: held[1] } };
  if (/held by another dispatch/i.test(reason)) return { key: "scan.continuous.heldElsewhere" };
  if (/sold before orrn/i.test(reason)) return { key: "scan.continuous.soldBefore" };
  if (/already dispatched/i.test(reason)) return { key: "scan.continuous.dispatched" };
  if (/\bvoid\b/i.test(reason)) return { key: "scan.continuous.void" };
  const status = /bundle is (\w+)\s*$/i.exec(reason)?.[1]?.toLowerCase();
  if (isBundleStatus(status)) return { key: "scan.continuous.wrongStatus", status };
  return { key: "scan.continuous.result.rejected" };
}

type TrpcLike = { data?: { code?: unknown } | null };

/** What to say when the scan request itself failed (not a per-bundle rejection). */
export function scanErrorKey(error: unknown, mode: "lookup" | "dispatch"): MessageKey {
  const code = error && typeof error === "object" ? (error as TrpcLike).data?.code : undefined;
  if (code === "FORBIDDEN") return "errors.forbidden";
  if (code === "UNAUTHORIZED") return "errors.sessionExpired";
  if ((code === "BAD_REQUEST" || code === "NOT_FOUND") && mode === "dispatch") return "scan.continuous.closed";
  if (code === undefined) return "errors.network";
  return "errors.generic";
}
