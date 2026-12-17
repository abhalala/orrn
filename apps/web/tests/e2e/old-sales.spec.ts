import AxeBuilder from "@axe-core/playwright";
import { expect, request, test } from "@playwright/test";

import { freshPlant, signInPlant, type FreshPlant } from "./helpers/fresh-plant";
import { API_URL, WEB_ORIGIN } from "./helpers/ports";
import { expectNoClippedText, expectNoHorizontalScroll } from "../helpers/layout-guards";

/**
 * A bundle that came over from the old system as stock but had already been sold: the owner marks it on its
 * page, and from then on the page and a scan of the label say sold, when and to whom. A plant of its own,
 * because old bundles are imported into it. Every name and number is made up.
 */
test.describe.configure({ timeout: 180_000 });

async function ownerOf(plant: FreshPlant) {
  const api = await request.newContext({ extraHTTPHeaders: { origin: WEB_ORIGIN } });
  const signIn = await api.post(`${API_URL}/api/auth/sign-in/email`, { data: plant.members.owner });
  expect(signIn.ok()).toBe(true);
  return async <T>(path: string, input: unknown): Promise<T> => {
    const res = await api.post(`${API_URL}/trpc/${path}`, { data: input });
    expect(res.ok(), `${path} returned ${res.status()}: ${await res.text()}`).toBe(true);
    return (await res.json()).result.data as T;
  };
}

for (const width of [375, 1280] as const) {
  test(`an owner marks an old bundle as sold; the page and the next scan say when and to whom, at ${width}`, async ({ page }) => {
    const plant = await freshPlant("Old sales");
    const m = await ownerOf(plant);
    await m("die.create", { series: "PATTI", sectionCode: "EX-9", name: "Example patti", weightMinG: 2400, weightMaxG: 2600, thicknessMm: 10, widthMm: 25, status: "active" });
    const day = Date.UTC(2025, 9, 1, 6);
    await m("legacy.importLive", {
      clientRequestId: crypto.randomUUID(),
      rows: ["25J901", "25J902"].map((serial) => ({
        legacyId: `cexample${serial.toLowerCase()}`,
        serial,
        dieSeries: "PATTI",
        dieSectionCode: "EX-9",
        quantity: 10,
        weightG: 30_000,
        lengthMm: 3658,
        createdAt: day,
        updatedAt: day,
        locationCode: null,
      })),
    });

    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });

    // The office sees the bundle but not the action: it belongs to the owner and an admin.
    await signInPlant(page, plant, "office");
    await page.goto("/b/25J901");
    await expect(page.getByTestId("bundle-status")).toHaveText("In stock", { timeout: 30_000 });
    await expect(page.getByTestId("sold-before")).toHaveCount(0);

    await page.context().clearCookies();
    await signInPlant(page, plant, "owner");
    await page.goto("/b/25J901");
    await page.getByTestId("sold-before").click({ timeout: 30_000 });
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Sold before orrn?");

    // A reason is needed, and the day can't be before the bundle was packed.
    await dialog.getByRole("button", { name: "Mark as sold", exact: true }).click();
    await expect(dialog).toContainText("Write how you know it was sold.");
    await dialog.getByTestId("sold-before-reason").fill("On an old invoice, not in the yard");
    await dialog.getByTestId("sold-before-day").fill("2025-09-01");
    await dialog.getByTestId("sold-before-customer").fill("Example Windows");
    await dialog.getByTestId("sold-before-invoice").fill("EX-1");
    await expectNoHorizontalScroll(page);
    const axe = await new AxeBuilder({ page }).include("[role=dialog]").withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
    expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
    await dialog.getByRole("button", { name: "Mark as sold", exact: true }).click();
    await expect(dialog).toContainText("The day can't be before the bundle was packed.");
    await dialog.getByTestId("sold-before-day").fill("2025-11-10");
    await dialog.getByRole("button", { name: "Mark as sold", exact: true }).click();

    await expect(dialog).toHaveCount(0, { timeout: 20_000 });
    await expect(page.getByTestId("bundle-status")).toHaveText("Sold before orrn");
    await expect(page.getByTestId("bundle-sale")).toContainText("Example Windows");
    await expect(page.getByTestId("bundle-sale")).toContainText("2025");
    await expect(page.locator("main")).toContainText("EX-1");
    await expect(page.locator("main")).toContainText("On an old invoice, not in the yard");
    await expect(page.getByTestId("sold-before")).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    await expectNoClippedText(page);

    // Putting the old label on a load is refused in words that say it is sold; the live one still goes on.
    const customer = await m<{ id: string }>("customer.create", { name: "Example Doors" });
    const load = await m<{ id: string }>("dispatch.create", { customerId: customer.id });
    const report = await m<{ results?: unknown; skipped?: unknown }>("dispatch.addBundlesBySerial", {
      id: load.id,
      serials: ["25J901", "25J902"],
      allowUnassigned: true,
      clientRequestId: crypto.randomUUID(),
    });
    expect(JSON.stringify(report)).toContain("sold before orrn on 2025-11-10 to Example Windows");
  });
}
