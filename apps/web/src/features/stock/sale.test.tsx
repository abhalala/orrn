/** What a bundle sold before orrn says on its page and at a scan. Every name here is made up. */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { formatterFor, screenPrefs } from "@orrn/domain";
import { createI18n, I18nProvider } from "@orrn/i18n";

import { blockMessage, rejectionMessage, renderScanMessage, resultOutcome } from "@/features/scan/scan-outcome";
import { FmtProvider } from "@/shared/lib/fmt";

import { BundleHero } from "./bundle-hero";
import { BundleTimeline } from "./bundle-timeline";
import { SALE_BLOCK_KEYS, isSettleable, saleLine, soldBeforeErrorKey, type BundleSale } from "./sale";
import { buildTimeline } from "./timeline";

const { t } = createI18n("en");
const fmt = formatterFor(screenPrefs({}), { locale: "en", timeZone: "Asia/Kolkata" });
const KNOWN: BundleSale = { beforeOrrn: true, soldOn: "2025-11-10", customerName: "Example Windows", customerId: null, invoice: "EX-1" };
const UNKNOWN: BundleSale = { beforeOrrn: true, soldOn: null, customerName: null, customerId: null, invoice: null };
const page = (node: React.ReactNode) =>
  renderToStaticMarkup(
    <I18nProvider locale="en">
      <FmtProvider prefs={screenPrefs({})}>{node}</FmtProvider>
    </I18nProvider>,
  );

describe("the scan of a sold bundle", () => {
  const say = (sale: BundleSale | null) => renderScanMessage(t, blockMessage({ reason: "ignored", code: "dispatched", status: "dispatched", sale }), fmt);
  test("sold before orrn: when and to whom, as far as it is known", () => {
    expect(say(KNOWN)).toMatch(/^Sold before orrn, on .*10.* to Example Windows$/);
    expect(say({ ...KNOWN, customerName: null })).toMatch(/^Sold before orrn, on .*10/);
    expect(say({ ...KNOWN, soldOn: null })).toBe("Sold before orrn, to Example Windows");
    expect(say(UNKNOWN)).toBe("Sold before orrn");
  });
  test("left on a dispatch here: still 'Already dispatched', now with the day and the buyer", () => {
    expect(say({ ...KNOWN, beforeOrrn: false })).toMatch(/^Already dispatched on .*10.* to Example Windows$/);
    expect(say(null)).toBe("Already dispatched");
  });
  test("the scan report carries the sale through", () => {
    const outcome = resultOutcome({
      code: "S1",
      serial: "S1",
      outcome: "dispatched",
      reason: "ignored",
      status: "dispatched",
      heldBy: null,
      customerName: null,
      candidates: [],
      note: null,
      sale: KNOWN,
    } as never);
    expect("message" in outcome && renderScanMessage(t, outcome.message, fmt)).toContain("Example Windows");
  });
  test("the plain sentence an older phone reads is worded too", () => {
    expect(renderScanMessage(t, rejectionMessage("Bundle is already dispatched: sold before orrn on 2025-11-10 to Example Windows"))).toBe("Sold before orrn");
  });
});

describe("the history of a bundle sold before orrn", () => {
  const imported = { id: "e1", fromStatus: null, toStatus: "dispatched" as const, reason: "legacy-import", dispatchId: null, at: "2026-12-01T05:00:00.000Z" };
  const bundle = { createdAt: "2025-10-01T05:00:00.000Z", historical: true };
  test("it shows the day in the old book, never the day of the import", () => {
    const entries = buildTimeline([imported], bundle, KNOWN);
    expect(entries.map((e) => e.kind)).toEqual(["soldBefore", "packed"]);
    expect(entries[0]!.soldOn).toBe("2025-11-10");
    const html = page(<BundleTimeline entries={entries} />);
    expect(html).toContain("Sold before orrn");
    expect(html).toContain('dateTime="2025-11-10"');
    expect(html).not.toContain("2026-12-01");
  });
  test("no day in the old book: it says so", () => {
    const html = page(<BundleTimeline entries={buildTimeline([imported], bundle, UNKNOWN)} />);
    expect(html).toContain("Day not recorded");
    expect(html).not.toContain("2026-12-01");
  });
  test("one a person marked keeps its own date and reason", () => {
    const marked = { ...imported, fromStatus: "available" as const, reason: "On an old invoice" };
    expect(buildTimeline([marked], bundle, KNOWN)[0]).toMatchObject({ kind: "markedSold", note: "On an old invoice" });
  });
});

describe("the top of the page", () => {
  const hero = (sale: BundleSale | null) =>
    page(<BundleHero status="dispatched" serial="S1" section="EX-9" dieName={null} dispatch={null} sale={sale} />);
  test("says sold before orrn, when and to whom, in place of Dispatched", () => {
    const html = hero(KNOWN);
    expect(html).toContain("Sold before orrn");
    expect(html).toContain("Example Windows");
    expect(html).not.toContain(">Dispatched<");
  });
  test("a bundle that left on a dispatch here keeps its own word", () => {
    const html = hero({ ...KNOWN, beforeOrrn: false });
    expect(html).toContain(">Dispatched<");
    expect(html).toContain("Example Windows");
  });
  test("the line never makes up a day", () => {
    expect(saleLine(t, UNKNOWN, (d) => d)).toBe("Day not recorded");
    expect(saleLine(t, { ...UNKNOWN, beforeOrrn: false }, (d) => d)).toBeNull();
  });
});

describe("marking a bundle as sold", () => {
  test("only reasons a person can settle are shown; the rest hide the button", () => {
    for (const code of Object.keys(SALE_BLOCK_KEYS)) expect(isSettleable(code)).toBe(true);
    for (const code of ["not_from_old_system", "already_sold", "dispatched", "voided_by_hand"]) expect(isSettleable(code)).toBe(false);
  });
  test("the server's refusals have their own words", () => {
    const bad = (message: string) => ({ data: { code: "BAD_REQUEST" }, message });
    expect(soldBeforeErrorKey(bad("The sold date is in the future"))).toBe("bundle.sale.inFuture");
    expect(soldBeforeErrorKey(bad("The sold date is before the bundle was packed"))).toBe("bundle.sale.beforePacked");
    expect(soldBeforeErrorKey({ data: { code: "CONFLICT" }, message: "x" })).toBe("bundle.changedElsewhere");
    expect(soldBeforeErrorKey({ data: { code: "FORBIDDEN" }, message: "x" })).toBeNull();
    expect(soldBeforeErrorKey(new TypeError("Failed to fetch"))).toBeNull();
  });
});
