import { expect, test, type Page } from "@playwright/test";

import { signInViaApi, type LocalRole } from "./helpers/accounts";
import { newCustomer, ownerApi } from "./helpers/owner-api";
import { expectNoClippedText, expectNoHorizontalScroll } from "../helpers/layout-guards";

/**
 * The kg/12 ft a customer wants on an order line: typed by the office, then read on the order, by the packer
 * and on the press queue. Its own customer, section and press line.
 */

test.describe.configure({ timeout: 180_000 });

async function open(page: Page, role: LocalRole, width: number, path: string) {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await signInViaApi(page, role);
  await page.goto(path);
  await expect(page.locator("main#main h1").first()).toBeVisible({ timeout: 30_000 });
}

for (const width of [375, 820, 1280]) {
  test(`typed on the order, read on the order, by the packer and on the press, at ${width}`, async ({ page }) => {
    const api = await ownerApi();
    const tag = `${width}${Date.now().toString(36).slice(-5)}`;
    const customer = await newCustomer(api, `Wanted ${tag}`);
    const sectionCode = `WK${tag}`.toUpperCase();
    const die = await api.mutate<{ id: string }>("die.create", { series: "PATTI", sectionCode, name: "E2E wanted patti", weightMinG: 2400, weightMaxG: 2600, thicknessMm: 10, widthMm: 25, status: "active" });
    const copy = await api.mutate<{ id: string }>("dieInstance.create", { sectionId: die.id, status: "available" });
    const line = await api.mutate<{ id: string }>("press.lines.create", { code: `W${tag}`.toUpperCase().slice(0, 12), name: `Wanted ${tag}`, sortOrder: 901 });
    try {
      await open(page, "office", width, "/orders/new");
      await page.getByRole("combobox", { name: "Customer" }).fill(customer.name);
      await page.getByRole("option", { name: new RegExp(customer.name) }).click();
      await page.getByLabel(/PO number/).first().fill(`PO-${tag}`);
      await page.getByRole("combobox", { name: "Die", exact: true }).fill(sectionCode);
      await page.getByRole("option", { name: new RegExp(sectionCode) }).first().click();
      await page.getByLabel("Die copy").selectOption({ label: "Tier 1 or better" });
      await page.getByRole("button", { name: "12 ft" }).click();
      await page.getByRole("textbox", { name: "Pieces" }).fill("30");
      const wanted = page.getByRole("textbox", { name: "Wanted kg/12ft" });
      await wanted.fill("0");
      await page.getByRole("button", { name: "Book order" }).click();
      await expect(page.getByText("Enter the wanted kg/12ft as a number above 0, or leave it blank.")).toBeVisible();
      await wanted.fill("2.45");
      await expectNoHorizontalScroll(page);
      await page.getByRole("button", { name: "Book order" }).click();
      await expect(page).toHaveURL(/\/orders\/(?!new)[^/]+$/);
      await expect(page.locator("[data-wanted='1']")).toHaveText("Wanted 2.450 kg/12ft");
      await expectNoHorizontalScroll(page);
      await expectNoClippedText(page);

      const id = page.url().split("/").pop()!;
      const got = await api.query<{ order: { serverSeq: number }; lines: { lineId: string }[] }>("orders.get", { id });
      await api.mutate("orders.confirm", { id, serverSeq: got.order.serverSeq });

      await open(page, "operator", width, "/pack/new");
      await page.getByLabel("Search die code or section").fill(sectionCode);
      await page.locator("button[data-die]").filter({ hasText: sectionCode }).click();
      await expect(page.locator("[data-slot='order-picker']")).toContainText("Wanted 2.450 kg/12ft");
      await expectNoHorizontalScroll(page);

      const start = Date.now();
      const plan = await api.mutate<{ id: string }>("plans.create", {
        pressLineId: line.id,
        windowStart: start,
        windowEnd: start + 3_600_000,
        dies: [{ sectionId: die.id, lines: [{ salesOrderLineId: got.lines[0]!.lineId }] }],
      });
      const released = await api.mutate<{ runs: { id: string }[] }>("plans.release", { id: plan.id });
      await open(page, "supervisor", width, `/press/lines/${line.id}`);
      await expect(page.locator("[data-slot='wanted']").first()).toHaveText("Wanted 2.450 kg/12ft");
      await expectNoHorizontalScroll(page);
      await page.goto(`/press/runs/${released.runs[0]!.id}`);
      await expect(page.locator("[data-slot='wanted']").first()).toHaveText("Wanted 2.450 kg/12ft");
      await api.mutate("plans.cancel", { id: plan.id });
      await api.mutate("orders.cancel", { id, reason: "e2e cleanup" });
    } finally {
      await api.mutate("dieInstance.update", { id: copy.id, status: "retired" });
      await api.mutate("press.lines.retire", { id: line.id });
      await api.dispose();
    }
  });
}
