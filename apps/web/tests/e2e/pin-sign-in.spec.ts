import { expect, test, type Page } from "@playwright/test";

import { expectNoClippedText, expectNoHorizontalScroll } from "../helpers/layout-guards";
import { freshPlant, signInPlant } from "./helpers/fresh-plant";
import { API_URL, WEB_ORIGIN } from "./helpers/ports";

/**
 * Sign-in with a username and PIN, as the plant meets it (docs/PIN_LOGIN.md): the owner turns it on and adds an
 * operator, who signs in on a small phone; ten wrong PINs stop it, a new PIN starts it again, and turning the switch
 * off signs the operator out. The rules themselves are tested in packages/server/test/auth-pin.test.ts.
 */

const PHONE = { width: 375, height: 667 };

async function openPinStep(phone: Page, username: string) {
  await phone.goto("/login");
  const open = phone.getByTestId("sign-in-pin-open");
  await expect(open).toBeInViewport({ ratio: 1, timeout: 20_000 });
  await open.click();
  await expect(phone.getByRole("heading", { level: 1, name: "Sign in with your PIN" })).toBeVisible();
  await expect(phone).toHaveTitle("Sign in with your PIN | orrn");
  await phone.getByLabel("Username").fill(username);
}

/** The sixth digit sends it. */
async function typePin(phone: Page, pin: string) {
  const answered = phone.waitForResponse((r) => r.url().endsWith("/sign-in/pin"));
  await phone.getByLabel("PIN", { exact: true }).fill(pin);
  return (await answered).status();
}

test("an owner sets up an operator, who signs in with a PIN on a phone, is stopped by wrong ones and let back in", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const plant = await freshPlant("Pin");
  const username = `hand-${crypto.randomUUID().slice(0, 8)}`;
  await signInPlant(page, plant, "owner");

  await page.goto("/settings?tab=team");
  await expect(page.getByTestId("invite-open")).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("operator-add")).toHaveCount(0);
  await page.goto("/settings?tab=security");
  const allow = page.getByRole("switch", { name: "Allow PIN sign-in" });
  await allow.click();
  await expect(allow).toBeChecked();

  await page.goto("/settings?tab=team");
  await page.getByTestId("operator-add").click();
  await page.getByTestId("operator-name").fill("Floor hand");
  await page.getByTestId("operator-role").selectOption("packer");
  await page.getByTestId("operator-username").fill(username);
  await page.getByLabel("New 6-digit PIN").fill("123456");
  await page.getByTestId("operator-pin-save").click();
  await expect(page.getByText("That PIN is too easy to guess.")).toBeVisible();
  await page.getByLabel("New 6-digit PIN").fill("480273");
  await page.getByTestId("operator-pin-save").click();
  const row = page.getByRole("row").filter({ hasText: username });
  await expect(row).toBeVisible();

  const context = await browser.newContext({ viewport: PHONE });
  try {
    const phone = await context.newPage();
    await openPinStep(phone, username);
    expect(await typePin(phone, "480274")).toBe(401);
    await expect(phone.getByTestId("pin-error")).toBeVisible();
    await expect(phone.getByLabel("PIN", { exact: true })).toHaveValue("");
    await expectNoHorizontalScroll(phone);
    await expectNoClippedText(phone);
    expect(await typePin(phone, "480273")).toBe(200);
    await expect(phone).toHaveURL(/\/today/, { timeout: 20_000 });

    // Signing out keeps the device's own count of wrong tries, so this run uses up nobody else's on this address.
    const out = await context.request.post(`${API_URL}/api/auth/sign-out`, { headers: { origin: WEB_ORIGIN }, data: {} });
    expect(out.ok()).toBe(true);
    await openPinStep(phone, username);
    for (let i = 0; i < 10; i += 1) expect(await typePin(phone, "480274")).toBe(401);
    expect(await typePin(phone, "480273")).toBe(401);
    await page.reload();
    await expect(row.getByText("PIN stopped")).toBeVisible({ timeout: 20_000 });

    await row.getByTestId("member-set-pin").click();
    await expect(page.getByTestId("operator-username")).toHaveValue(username);
    await page.getByLabel("New 6-digit PIN").fill("905318");
    await page.getByTestId("operator-pin-save").click();
    // The open sheet hides the table, so wait for the save itself first.
    await expect(page.getByText("PIN saved.")).toBeVisible();
    await expect(row).toBeVisible();
    await expect(row.getByText("PIN stopped")).toHaveCount(0);
    expect(await typePin(phone, "905318")).toBe(200);
    await expect(phone).toHaveURL(/\/today/, { timeout: 20_000 });

    await page.goto("/settings?tab=security");
    await allow.click();
    await expect(allow).not.toBeChecked();
    await phone.goto("/pack");
    await expect(phone).toHaveURL(/\/login\?error=PIN_SIGN_IN_OFF/, { timeout: 20_000 });
    await expect(phone.getByText("You can't use a PIN for this plant.")).toBeVisible();
  } finally {
    await context.close();
  }
});
