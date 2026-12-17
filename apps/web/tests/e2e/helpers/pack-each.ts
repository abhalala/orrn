import { expect, type Page } from "@playwright/test";

/** The popup every bundle goes through before it is saved. */
export const confirmPopup = (page: Page) => page.getByRole("dialog").filter({ has: page.locator("[data-slot='confirm-bundle']") });
export const confirmButton = (page: Page) => confirmPopup(page).getByTestId("confirm-bundle");

/** Presses the popup's main button with Enter (it has focus) and waits until the next card is ready. */
export async function confirmBundle(page: Page) {
  await expect(confirmButton(page)).toBeEnabled();
  await expect(confirmButton(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(confirmPopup(page)).toHaveCount(0);
}
