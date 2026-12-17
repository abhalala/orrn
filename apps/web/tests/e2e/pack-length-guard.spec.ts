import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

import { expectNoClippedText, expectNoHorizontalScroll } from "../helpers/layout-guards";
import { signInViaApi } from "./helpers/accounts";

/**
 * The cut length guard on /pack/new. Each of the three boxes holds the WHOLE length, while the phone app and the order
 * lines add feet and inches. Someone who types 11 in Feet and 6 in Inch must never pack 6 in, or 11 ft, unseen.
 * Nothing here saves a session, so the spec leaves no rows behind.
 */
const DIE = "14701";

const boxes = (p: Page) => p.getByRole("group", { name: "Cut length", exact: true });
const ft = (p: Page) => boxes(p).getByLabel("Feet");
const inch = (p: Page) => boxes(p).getByLabel("Inch");
const mm = (p: Page) => boxes(p).getByLabel("mm");
const ask = (p: Page) => p.getByRole("dialog");
const full = (p: Page) => p.locator("[data-slot='full-length']").first();
const bundles = (p: Page) => p.getByRole("heading", { level: 2, name: "Bundles" });
const next = (p: Page) => p.getByRole("button", { name: "Next", exact: true });

async function start(page: Page, width = 1280) {
  await page.setViewportSize({ width, height: 812 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await signInViaApi(page, "operator");
  await page.goto("/pack/new");
  await page.getByLabel("Search die code or section").fill(DIE);
  await expect(page.locator("button[data-die]")).toHaveCount(1);
  await page.locator("button[data-die]").first().click();
  await expect(ft(page)).toBeFocused();
}

async function pickYard(page: Page) {
  const tile = page.locator("input[type='radio'][value$='-Y2']");
  await expect(tile).toBeAttached({ timeout: 15_000 });
  await tile.focus();
  await page.keyboard.press("Space");
  await expect(tile).toBeChecked();
}

test.describe("pack: the cut length guard", () => {
  test("Enter goes Feet, Inch, then the yard, with the full length on screen; 11 ft is never packed without a look", async ({ page }) => {
    await start(page);
    await page.keyboard.type("11");
    await page.keyboard.press("Enter");
    await expect(inch(page)).toBeFocused();
    await expect(full(page)).toHaveText("Full length: 11 ft");
    await expect(page.getByRole("heading", { level: 2, name: "Source" })).toBeVisible();
    // Nothing more to type: Enter again moves on to the yard, not to Bundles.
    await page.keyboard.press("Enter");
    await expect(page.getByRole("radio", { name: /^Y1\b/ })).toBeFocused();
    await expect(bundles(page)).toHaveCount(0);
  });

  test("11, Enter, 6, as on the phone app: asks, and one tap takes 11 ft 6 in", async ({ page }) => {
    await start(page);
    await pickYard(page);
    await ft(page).focus();
    await page.keyboard.type("11");
    await page.keyboard.press("Enter");
    await page.keyboard.type("6");
    await expect(inch(page)).toHaveValue("6");
    await next(page).click();
    await expect(ask(page)).toContainText("Is the full length 6 in?");
    await expect(ask(page)).toContainText("You typed 11 ft first, then 6 in. Only one of them is used.");
    await expect(bundles(page)).toHaveCount(0);
    await ask(page).getByRole("button", { name: "Use 11 ft 6 in" }).click();
    await expect(ask(page)).toHaveCount(0);
    await expect(ft(page)).toBeFocused();
    await expect(ft(page)).toHaveValue("11.5");
    await expect(inch(page)).toHaveValue("138");
    await expect(mm(page)).toHaveValue("3505");
    await expect(full(page)).toHaveText("Full length: 11 ft 6 in");
    await next(page).click();
    await expect(bundles(page)).toBeVisible();
    await expect(page.getByText("11 ft 6 in").first()).toBeVisible();
  });

  test("a truly short length: Escape goes back to the box, Enter never says yes by itself, Yes is asked once", async ({ page }) => {
    await start(page);
    await pickYard(page);
    await inch(page).fill("24");
    await next(page).click();
    await expect(ask(page)).toContainText("Is the full length 2 ft?");
    await expect(ask(page)).toContainText("That is very short. Check it before you go on.");
    await page.keyboard.press("Escape");
    await expect(ask(page)).toHaveCount(0);
    await expect(ft(page)).toBeFocused();
    await next(page).click();
    await expect(ask(page).getByRole("button", { name: "Change length" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(ask(page)).toHaveCount(0);
    await expect(bundles(page)).toHaveCount(0);
    await next(page).click();
    await ask(page).getByRole("button", { name: "Yes, 2 ft" }).click();
    await expect(bundles(page)).toBeVisible();
    // Back to Source and on again: the accepted length is not asked about a second time.
    await page.getByRole("button", { name: "Change", exact: true }).click();
    await next(page).click();
    await expect(bundles(page)).toBeVisible();
    await expect(ask(page)).toHaveCount(0);
  });

  test("a whole length in one box is never asked about", async ({ page }) => {
    await start(page);
    await pickYard(page);
    await inch(page).fill("138");
    await next(page).click();
    await expect(bundles(page)).toBeVisible();
    await expect(ask(page)).toHaveCount(0);
  });

  test("a bundle's own length has the same guard, from Save bundle and from Review", async ({ page }) => {
    await start(page);
    await pickYard(page);
    await ft(page).fill("12");
    await next(page).click();
    await expect(bundles(page)).toBeVisible();
    await page.getByRole("button", { name: "Different length or PO" }).click();
    const own = page.getByRole("group", { name: "Cut length for this bundle" });
    await page.getByLabel("Weight (kg)", { exact: true }).fill("47.90");
    await page.getByLabel("Pieces", { exact: true }).fill("20");
    await own.getByLabel("Feet").fill("11");
    await own.getByLabel("Feet").press("Enter");
    await expect(own.getByLabel("Inch")).toBeFocused();
    await page.keyboard.type("6");
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("PO for this bundle")).toBeFocused();
    const rows = page.locator("[data-slot='saved-bundle']");
    await expect(rows).toHaveCount(0);

    await page.getByRole("button", { name: "Save bundle" }).click();
    await expect(ask(page)).toContainText("Is the full length 6 in?");
    await ask(page).getByRole("button", { name: "Use 11 ft 6 in" }).click();
    await page.getByRole("button", { name: "Save bundle" }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("11 ft 6 in");

    // Review saves the open card first: it asks, and Yes goes on to Review.
    await page.getByLabel("Weight (kg)", { exact: true }).fill("4.10");
    await page.getByLabel("Pieces", { exact: true }).fill("20");
    if (!(await own.isVisible())) await page.getByRole("button", { name: "Different length or PO" }).click();
    await own.getByLabel("Feet").fill("1");
    await page.getByRole("button", { name: "Review", exact: true }).click();
    await ask(page).getByRole("button", { name: "Yes, 1 ft" }).click();
    await expect(page.getByRole("heading", { level: 2, name: "Review" })).toBeVisible();
    await expect(page.locator("[data-slot='pack-totals']")).toContainText("2");
  });

  test("on a phone the three boxes show 11.5, 138 and 3505 whole", async ({ page }) => {
    await start(page, 375);
    await ft(page).fill("11.5");
    for (const box of [ft(page), inch(page), mm(page)]) {
      expect(await box.evaluate((el: HTMLInputElement) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
  });

  for (const width of [375, 820, 1280]) {
    test(`the question fits and is readable in en, hi and gu at ${width}`, async ({ page }) => {
      test.setTimeout(90_000);
      await start(page, width);
      await pickYard(page);
      await ft(page).fill("11");
      await inch(page).fill("6");
      await next(page).click();
      for (const locale of ["en", "hi", "gu"] as const) {
        if (locale !== "en") {
          await page.evaluate((l) => localStorage.setItem("orrn.locale", l), locale);
          await page.reload();
          await pickYard(page);
          const length = page.locator("input[inputmode='decimal']");
          await length.first().fill("11");
          await length.nth(1).fill("6");
          await expect(page.locator("[data-slot='full-length']")).toContainText("6 in");
          await page.locator("form button[type='submit']").first().click();
        }
        await expect(ask(page)).toContainText("11 ft 6 in");
        await expect(ask(page).getByRole("button")).toHaveCount(4);
        await expectNoHorizontalScroll(page);
        await expectNoClippedText(page, "[role='dialog']");
        const axe = await new AxeBuilder({ page }).include("[role='dialog']").analyze();
        expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => v.id)).toEqual([]);
      }
    });
  }
});
