import { readFileSync } from "node:fs";

import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import * as XLSX from "xlsx";

import { signInViaApi, type LocalRole } from "./helpers/accounts";
import { closeOrders, confirmedOrder, dispatchNow, m, makeParty, packFor } from "./helpers/orders-api";
import { expectNoClippedText, expectNoHorizontalScroll } from "../helpers/layout-guards";

/**
 * What a packing list prints: a client's defaults (customer page), the popup behind the three dots, and a
 * truck that carries two PO numbers. Every test makes its own client, orders, bundles and dispatch.
 */
test.describe.configure({ timeout: 180_000 });

const list = (page: Page) => page.locator('[data-slot="packing-list"]');
const dialog = (page: Page) => page.getByRole("dialog");
const part = (page: Page, name: string) => dialog(page).getByRole("checkbox", { name, exact: true });

async function start(page: Page, role: LocalRole, width = 1280) {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await signInViaApi(page, role);
}

/** One client, two orders (two POs), a bundle packed for each. */
async function twoPos(page: Page) {
  const party = await makeParty(page, "Parts");
  const first = await confirmedOrder(page, party.id, [{ pcs: 40 }]);
  const second = await confirmedOrder(page, party.id, [{ pcs: 40 }]);
  const serials = [...(await packFor(page, first.lineIds[0]!, [25])), ...(await packFor(page, second.lineIds[0]!, [26]))];
  return { party, first, second, serials };
}

async function openParts(page: Page) {
  await list(page).getByRole("button", { name: "Packing list options" }).click();
  await page.getByRole("menuitem", { name: "What to print" }).click();
  await expect(dialog(page)).toBeVisible();
}

async function excel(page: Page) {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 60_000 }), page.getByRole("button", { name: "Download Excel" }).click()]);
  const book = XLSX.read(readFileSync(await download.path()));
  return XLSX.utils.sheet_to_csv(book.Sheets[book.SheetNames[0]!]!);
}

async function clean(page: Page) {
  await expectNoHorizontalScroll(page);
  await expectNoClippedText(page);
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(" ")}`)).toEqual([]);
}

for (const width of [375, 820, 1280]) {
  test(`a client's defaults apply to new lists only, and one list can differ, at ${width}px`, async ({ page }) => {
    await start(page, "manager", width);
    const { party, first, second, serials } = await twoPos(page);
    const [extra] = await packFor(page, first.lineIds[0]!, [24]);
    try {
      // Sent before there was a default: it stays whole whatever is set later.
      const before = await dispatchNow(page, first.id, [extra!]);

      await page.goto(`/customers/${party.id}`);
      const card = page.locator('[data-slot="packing-list-defaults"]');
      await expect(card.getByTestId("packing-list-defaults")).toHaveText("Everything prints", { timeout: 30_000 });
      await card.getByRole("button", { name: "Change defaults" }).click();
      await part(page, "PO numbers").click();
      await clean(page);
      await dialog(page).getByRole("button", { name: "Save" }).click();
      await expect(card.getByTestId("packing-list-defaults")).toHaveText("Not printed: PO numbers");
      await clean(page);

      await page.goto(`/dispatch/${before.id}`);
      await expect(list(page).locator('[data-fact="po"] dd')).toContainText(first.po, { timeout: 30_000 });
      await expect(page.getByTestId("pl-not-printed")).toHaveCount(0);

      // The load still says which PO is on it; the paper does not.
      const made = await dispatchNow(page, first.id, serials);
      await page.goto(`/dispatch/${made.id}`);
      await expect(page.getByTestId("dispatch-pos")).toContainText(first.po, { timeout: 30_000 });
      await expect(page.getByTestId("dispatch-pos")).toContainText(second.po);
      await expect(page.getByTestId("pl-not-printed")).toHaveText("Not printed: PO numbers");
      await expect(list(page).locator('[data-fact="po"]')).toHaveCount(0);
      await expect(list(page)).not.toContainText(first.po);
      await expect(list(page)).not.toContainText(second.po);
      const without = await excel(page);
      expect(without).not.toContain(first.po);
      expect(without).not.toMatch(/\bPO\b/);
      expect(without).toContain(made.code);

      // The popup starts from what the list was made with; it can still be changed.
      await openParts(page);
      await expect(dialog(page).getByTestId("pl-parts-source")).toHaveText("Chosen for this packing list");
      await expect(part(page, "PO numbers")).not.toBeChecked();
      await part(page, "PO numbers").click();
      await part(page, "Our dispatch number").click();
      await clean(page);
      await dialog(page).getByTestId("pl-parts-save").click();
      await expect(dialog(page)).toHaveCount(0);
      await expect(page.getByTestId("pl-not-printed")).toHaveText("Not printed: Our dispatch number");
      await page.reload();
      await expect(list(page).locator('[data-fact="po"] dd')).toContainText(first.po, { timeout: 30_000 });
      await expect(list(page).locator('[data-fact="po"] dd')).toContainText(second.po);
      await expect(list(page).locator('[data-fact="dispatch"]')).toHaveCount(0);
      const own = await excel(page);
      for (const po of [first.po, second.po]) expect(own).toContain(po);
      expect(own).not.toContain(made.code);

      // Back to the client's defaults, as they are now.
      await openParts(page);
      await dialog(page).getByRole("button", { name: "Use the client's defaults" }).click();
      await expect(part(page, "PO numbers")).not.toBeChecked();
      await dialog(page).getByTestId("pl-parts-save").click();
      await expect(page.getByTestId("pl-not-printed")).toHaveText("Not printed: PO numbers");
      await clean(page);
    } finally {
      await closeOrders(page, [first.id, second.id]);
    }
  });
}

test("the choice can be made while the truck is loaded; people without masters see the client's defaults only", async ({ page }) => {
  await start(page, "packer");
  const { party, first, second, serials } = await twoPos(page);
  try {
    const d = await m<{ id: string }>(page, "dispatch.create", { customerId: party.id });
    await m(page, "dispatch.scan", { id: d.id, serials });
    await page.goto(`/dispatch/${d.id}`);
    await expect(page.getByTestId("dispatch-pos")).toContainText(first.po, { timeout: 30_000 });
    await expect(page.locator(`tr[data-serial="${serials[1]}"]`)).toContainText(second.po);
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "What to print" }).click();
    await part(page, "Notes").click();
    await dialog(page).getByTestId("pl-parts-save").click();
    await expect(dialog(page)).toHaveCount(0);
    await page.reload();
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "What to print" }).click();
    await expect(part(page, "Notes")).not.toBeChecked();
    await expect(dialog(page).getByTestId("pl-parts-source")).toHaveText("Chosen for this packing list");

    await page.goto(`/customers/${party.id}`);
    await expect(page.getByTestId("packing-list-defaults")).toHaveText("Everything prints", { timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Change defaults" })).toHaveCount(0);
  } finally {
    await closeOrders(page, [first.id, second.id]);
  }
});

for (const width of [375, 1280]) {
  test(`a return takes its bundles off the dispatch's PO totals and leaves the packing list as sent, at ${width}px`, async ({ page }) => {
    await start(page, "manager", width);
    const { first, second, serials } = await twoPos(page);
    const [extra] = await packFor(page, first.lineIds[0]!, [24]);
    try {
      const made = await dispatchNow(page, first.id, [...serials, extra!]);
      await page.goto(`/dispatch/${made.id}`);
      const row = (po: string) => page.getByTestId("dispatch-pos").getByRole("listitem").filter({ hasText: po });
      await expect(row(first.po)).toContainText("2 bundles, 49.00 kg", { timeout: 30_000 });
      await page.getByTestId("record-return").click();
      const sheet = dialog(page);
      await sheet.getByRole("checkbox", { name: new RegExp(extra!) }).click();
      await sheet.getByLabel("Why did they come back?").fill("Wrong length cut");
      await sheet.getByTestId("save-return").click();
      await expect(sheet).toHaveCount(0);

      await expect(row(first.po)).toContainText("1 bundle, 25.00 kg");
      await expect(row(second.po)).toContainText("1 bundle, 26.00 kg");
      await expect(list(page)).toContainText(extra!);
      await expect(list(page)).toContainText("75.00");
      const sheetRows = await excel(page);
      for (const s of [...serials, extra!]) expect(sheetRows).toContain(s);
      await clean(page);
    } finally {
      await closeOrders(page, [first.id, second.id]);
    }
  });
}
