import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

import { signInViaApi, type LocalRole } from "./helpers/accounts";
import { dieId, newCustomer, newOrder, ownerApi, packBundles } from "./helpers/owner-api";
import { expectNoClippedText, expectNoHorizontalScroll } from "../helpers/layout-guards";

/**
 * Bundles back from a completed dispatch: a supervisor scans one and ticks one, gives the day and the reason, and
 * every figure drops; the packing list stays; a wrong return is undone. Each test builds its own customer, order,
 * bundles and dispatch, so nothing here depends on the seed's dispatches.
 */

test.describe.configure({ timeout: 180_000 });

/** Three bundles (50, 60 and 70 kg) of one order on one completed dispatch. */
async function sent(tag: string) {
  const api = await ownerApi();
  const customer = await newCustomer(api, `Returns ${tag}`);
  const die = await dieId(api, "14701");
  const order = await newOrder(api, customer.id, die);
  const { bundles } = await packBundles(
    api,
    die,
    [50_000, 60_000, 70_000].map((weightG) => ({ quantity: 20, weightG })),
    { salesOrderLineId: order.lineId },
  );
  const d = await api.mutate<{ id: string; code: string }>("dispatch.create", { customerId: customer.id, vehicleNo: "GJ05AB1234" });
  const serials = bundles.map((b) => b.serial);
  await api.mutate("dispatch.addBundlesBySerial", { id: d.id, serials });
  await api.mutate("dispatch.reserve", { id: d.id });
  await api.mutate("dispatch.complete", { id: d.id });
  return { api, d, serials, order };
}

async function start(page: Page, role: LocalRole, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await signInViaApi(page, role);
}

async function visit(page: Page, path: string) {
  await page.goto(path);
  await expect(page.locator("main h1").first()).toBeAttached({ timeout: 30_000 });
}

async function axeSerious(page: Page) {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .exclude(".TanStackRouterDevtools")
    .exclude("[class*='tsqd-']")
    .exclude("[data-sonner-toaster]")
    .analyze();
  return results.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => ({ id: v.id, help: v.help, targets: v.nodes.slice(0, 5).map((n) => n.target.join(" ")) }));
}

for (const width of [375, 820, 1280] as const) {
  test(`a supervisor records a return by scan and by tick, then undoes one bundle, at ${width}`, async ({ page }) => {
    const { api, d, serials, order } = await sent(`${width}-${Date.now() % 100_000}`);
    await start(page, "supervisor", width);
    await visit(page, `/dispatch/${d.id}`);

    await page.getByTestId("record-return").click();
    const sheet = page.getByRole("dialog", { name: `Record a return on ${d.code}` });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByTestId("return-invoice-note")).toContainText("credit note is made separately");

    // Nothing picked: it says so and sends nothing.
    await sheet.getByTestId("save-return").click();
    await expect(sheet.getByText("Pick at least one bundle.")).toBeVisible();

    await sheet.getByTestId("return-scan").click();
    const field = sheet.getByLabel("Serial or label link");
    await field.fill(serials[0]!);
    await field.press("Enter");
    await expect(sheet.getByTestId("return-scan-line")).toHaveText(`${serials[0]} ticked`);
    await field.fill("NO-SUCH-BUNDLE");
    await field.press("Enter");
    await expect(sheet.getByTestId("return-scan-line")).toHaveText("NO-SUCH-BUNDLE was not found");
    await sheet.getByTestId("return-scan").click();

    await sheet.getByRole("checkbox", { name: new RegExp(serials[1]!) }).click();
    await expect(sheet.getByTestId("return-picked")).toContainText("2 bundles picked, 110.00 kg");
    await sheet.getByTestId("save-return").click();
    await expect(sheet.getByText("Write why, in a few words.")).toBeVisible();
    await expectNoHorizontalScroll(page);
    await expectNoClippedText(page);
    expect(await axeSerious(page)).toEqual([]);

    await sheet.getByLabel("Why did they come back?").fill("Wrong length cut");
    await sheet.getByTestId("save-return").click();
    await expect(sheet).toBeHidden();

    const section = page.getByTestId("dispatch-returns");
    await expect(section.getByTestId("returns-summary")).toContainText("3 bundles, 180.00 kg, left on the truck");
    await expect(section.getByTestId("returns-summary")).toContainText("2 bundles, 110.00 kg, came back");
    await expect(section).toContainText("Wrong length cut");
    await expectNoHorizontalScroll(page);
    expect(await axeSerious(page)).toEqual([]);

    // The order and the dispatch agree; the paper that went with the truck still has all three.
    const line = async () => (await api.query<{ lines: { lineId: string; dispatchedG: number }[] }>("orders.get", { id: order.id })).lines[0]!.dispatchedG;
    expect(await line()).toBe(70_000);
    const pl = await api.query<unknown>("packingList.byDispatch", { dispatchId: d.id });
    for (const s of serials) expect(JSON.stringify(pl)).toContain(s);

    // One of the two never came back.
    await section.getByTestId("undo-return").click();
    const undo = page.getByRole("dialog", { name: "Undo this return?" });
    await undo.getByRole("checkbox", { name: new RegExp(serials[1]!) }).click();
    await undo.getByLabel("Why undo it?").fill("Ticked by mistake");
    await undo.getByTestId("confirm-undo-return").click();
    await expect(undo).toBeHidden();
    await expect(section.getByTestId("returns-summary")).toContainText("1 bundle, 60.00 kg, came back");
    expect(await line()).toBe(120_000);
    await api.dispose();
  });
}

test("a scan answered after the sheet was closed and opened again ticks nothing in the new one", async ({ page }) => {
  const { api, d, serials } = await sent(`late-${Date.now() % 100_000}`);
  await api.dispose();
  await start(page, "supervisor", 820);
  await visit(page, `/dispatch/${d.id}`);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let asked = 0;
  await page.route(/dispatch\.returns\.match/, async (route) => {
    asked += 1;
    if (asked === 1) await held;
    await route.continue();
  });
  const sheet = page.getByRole("dialog", { name: `Record a return on ${d.code}` });
  const scan = async (code: string) => {
    await sheet.getByTestId("return-scan").click();
    await sheet.getByLabel("Serial or label link").fill(code);
    await sheet.getByLabel("Serial or label link").press("Enter");
  };
  await page.getByTestId("record-return").click();
  await scan(serials[0]!);
  await expect.poll(() => asked).toBe(1);
  await sheet.getByRole("button", { name: "Cancel" }).click();
  await expect(sheet).toBeHidden();
  await page.getByTestId("record-return").click();
  const late = page.waitForResponse(/dispatch\.returns\.match/);
  release();
  await late;
  // A scan of this sheet still counts, and it alone.
  await scan(serials[1]!);
  await expect(sheet.getByTestId("return-scan-line")).toHaveText(`${serials[1]} ticked`);
  await expect(sheet.getByTestId("return-picked")).toContainText("1 bundle picked, 60.00 kg");
});

test("the office sees the return but has no button; the bundle's history names it", async ({ page }) => {
  const { api, d, serials } = await sent(`office-${Date.now() % 100_000}`);
  const [first] = (await api.query<{ items: { bundleId: string; serial: string }[] }>("dispatch.getDispatch", { id: d.id })).items.filter((i) => i.serial === serials[0]);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  await api.mutate("dispatch.returns.create", { dispatchId: d.id, bundleIds: [first!.bundleId], returnedOn: today, reason: "Scratched on the road" });
  await api.dispose();
  await start(page, "office", 1280);
  await visit(page, `/dispatch/${d.id}`);
  await expect(page.getByTestId("dispatch-returns")).toContainText("Scratched on the road");
  await expect(page.getByTestId("record-return")).toHaveCount(0);
  await expect(page.getByTestId("undo-return")).toHaveCount(0);
  await visit(page, `/b/${serials[0]}`);
  await expect(page.getByText("Scratched on the road")).toBeVisible();
});

for (const locale of ["hi", "gu"] as const) {
  test(`the return sheet in ${locale} at 375: no sideways scroll, nothing cut off, axe clean`, async ({ page }) => {
    const { api, d } = await sent(`${locale}-${Date.now() % 100_000}`);
    await api.dispose();
    await start(page, "supervisor", 375);
    await visit(page, "/today");
    await page.evaluate((l) => localStorage.setItem("orrn.locale", l), locale);
    await visit(page, `/dispatch/${d.id}`);
    await page.getByTestId("record-return").click();
    await expect(page.getByTestId("return-invoice-note")).toBeVisible();
    await expect(page.getByTestId("return-invoice-note")).not.toContainText("made separately");
    // The packing list's button behind the sheet fades in once its revisions load; axe must not read it mid-fade.
    await expect(page.getByTestId("regenerate")).toHaveCSS("opacity", "1");
    await expectNoHorizontalScroll(page);
    await expectNoClippedText(page);
    expect(await axeSerious(page)).toEqual([]);
    await page.evaluate(() => localStorage.removeItem("orrn.locale"));
  });
}
