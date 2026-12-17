import AxeBuilder from "@axe-core/playwright";
import { expect, test, type APIResponse, type Locator, type Page } from "@playwright/test";

import { signInViaApi, type LocalRole } from "./helpers/accounts";
import { mockLabelPrinting } from "./helpers/mock-printing";
import { confirmBundle, confirmButton, confirmPopup } from "./helpers/pack-each";
import { API_URL, WEB_ORIGIN } from "./helpers/ports";
import { expectNoClippedText, expectNoHorizontalScroll } from "../helpers/layout-guards";

/**
 * Pack (Task 20): `/pack`, `/pack/new`, `/pack/:id` against the local seed.
 * The demo company is an inch company (the cut length is typed whole in a Feet, Inch or mm box) and has
 * no label printing connected, so the popup's button reads "Save bundle".
 *
 * Die 14701 (PATTI) has the range 2.4 to 2.6 kg/12ft. At 11 ft 6 in
 * (3505 mm), 20 pieces weighing 47.90 kg give 2.50 kg/12ft (in range);
 * 40.00 kg gives 2.09 (below range, amber).
 */

const API = API_URL;
const ORIGIN = WEB_ORIGIN;
const DIE = "14701";
/** A saved session's page (`/pack/<id>`), never `/pack/new` itself. */
const SESSION_URL = (url: URL) => /^\/pack\/[^/]+$/.test(url.pathname) && url.pathname !== "/pack/new";

type Scheme = "light" | "dark";

async function open(page: Page, path: string, opts: { width?: number; scheme?: Scheme; role?: LocalRole } = {}) {
  await page.setViewportSize({ width: opts.width ?? 1280, height: 900 });
  await page.emulateMedia({ colorScheme: opts.scheme ?? "light", reducedMotion: "reduce" });
  await signInViaApi(page, opts.role ?? "operator");
  await page.goto(path);
  // A cold Vite (first test of a run on a loaded machine) can take longer than the 5 s default to paint.
  await expect(page.locator("main#main h1").first()).toBeVisible({ timeout: 20_000 });
}

async function trpcQuery<T>(page: Page, path: string, input: unknown): Promise<T> {
  const res = await page
    .context()
    .request.get(`${API}/trpc/${path}?input=${encodeURIComponent(JSON.stringify(input))}`, {
      headers: { origin: ORIGIN },
    });
  expect(res.ok(), `${path} returned ${res.status()}`).toBe(true);
  return (await res.json()).result.data as T;
}

/**
 * Wait until the page has stopped scrolling: the scroll position (window and every scrolled ancestor
 * that matters here) is the same over several consecutive frames. A focus change scrolls the row into
 * view, smoothly on a loaded machine, and a box read mid-scroll sits under the action bar for a frame.
 */
async function waitForScrollSettle(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        let last = Number.NaN;
        let still = 0;
        const tick = () => {
          const y = window.scrollY + (document.scrollingElement?.scrollTop ?? 0);
          still = y === last ? still + 1 : 0;
          last = y;
          if (still >= 4) done();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
  );
}

/** Press Tab (only the keyboard) until `target` has focus. */
async function tabTo(page: Page, target: Locator, max = 40) {
  for (let i = 0; i < max; i++) {
    if (await target.evaluate((el) => el === document.activeElement).catch(() => false)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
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

const weightField = (page: Page) => page.getByLabel("Weight (kg)", { exact: true });
const piecesField = (page: Page) => page.getByLabel("Pieces", { exact: true });
const savedRows = (page: Page) => page.locator("[data-slot='saved-bundle']");

const yardGroup = (page: Page) => page.getByRole("group", { name: "Yard" });
const yardTile = (page: Page, code: string) => yardGroup(page).getByRole("radio", { name: new RegExp(`^${code}\\b`) });

/** One cut length as the three boxes show it: whole feet, whole inches, stored mm. */
const FT_11_6 = { ft: "11.5", inch: "138", mm: "3505" };
const FT_12 = { ft: "12", inch: "144", mm: "3658" };

/**
 * Step 1 by keyboard: search the die, Enter picks the single match, then the whole length in the Feet box.
 * The Inch and mm boxes must show the same length; Tab goes through them and focus ends in mm.
 */
async function chooseDieAndTypeLength(page: Page, length = FT_11_6) {
  await tabTo(page, page.getByLabel("Search die code or section"));
  await page.keyboard.type(DIE);
  await expect(page.locator("button[data-die]")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Feet", { exact: true })).toBeFocused();
  await page.keyboard.type(length.ft);
  await page.keyboard.press("Tab");
  const boxes = page.getByRole("group", { name: "Cut length" });
  await expect(boxes.getByLabel("Inch")).toBeFocused();
  await expect(boxes.getByLabel("Feet")).toHaveValue(length.ft);
  await expect(boxes.getByLabel("Inch")).toHaveValue(length.inch);
  await expect(boxes.getByLabel("mm")).toHaveValue(length.mm);
  await page.keyboard.press("Tab");
  await expect(boxes.getByLabel("mm")).toBeFocused();
}

/**
 * Step 1 by keyboard, yard included: Tab into the yard tiles (the seed company
 * has yards Y1 to Y6; a fresh browser has no last yard, so the first tile
 * takes focus), arrow keys choose, Enter moves on to Bundles.
 */
async function chooseDieAndLength(page: Page, length = FT_11_6) {
  await chooseDieAndTypeLength(page, length);
  await page.keyboard.press("Tab");
  await expect(yardTile(page, "Y1")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(yardTile(page, "Y2")).toBeChecked();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { level: 2, name: "Bundles" })).toBeVisible();
  await expect(weightField(page)).toBeFocused();
}

/** One bundle by keyboard: weight, Enter, pieces, Enter, and Enter again in the popup. */
async function typeBundle(page: Page, weight: string, pieces: string) {
  await expect(weightField(page)).toBeFocused();
  await page.keyboard.type(weight);
  await page.keyboard.press("Enter");
  await expect(piecesField(page)).toBeFocused();
  await page.keyboard.type(pieces);
  await page.keyboard.press("Enter");
  await confirmBundle(page);
}

type SavedAnswer = { groupId: string; bundles: { id: string }[] };

/** What orrn answered to a save that landed, though the page never sees it. */
async function savedAnswer(res: APIResponse): Promise<SavedAnswer> {
  expect(res.ok()).toBe(true);
  const [first] = (await res.json()) as { result: { data: SavedAnswer } }[];
  return first!.result.data;
}

/**
 * The first save of `procedure` meets a server error for as long as it is sent; other saves go through.
 * `lands` = orrn saved it all the same (`saved` is what it answered).
 */
async function stuckSave(page: Page, procedure: string, lands: boolean) {
  const stuck = { key: "", tries: 0, saved: null as SavedAnswer | null };
  await page.route(`**/trpc/${procedure}*`, async (route) => {
    const key = /"clientRequestId":"([^"]+)"/.exec(route.request().postData() ?? "")?.[1];
    if (!key) return route.continue();
    stuck.key ||= key;
    if (key !== stuck.key) return route.continue();
    stuck.tries += 1;
    if (lands && stuck.tries === 1) stuck.saved = await savedAnswer(await route.fetch());
    return route.fulfill({ status: 500, json: [{ error: { message: "Internal error", code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 } } }] });
  });
  return stuck;
}

/** A new session on an empty screen, also after a reload, and one bundle packed in it. */
async function packsAfresh(page: Page) {
  await expect(page.getByLabel("Search die code or section")).toBeVisible();
  await page.reload();
  await expect(page.locator("[data-slot='draft-restored']")).toHaveCount(0);
  await chooseDieAndLength(page);
  await typeBundle(page, "48.30", "20");
  await expect(savedRows(page)).toHaveCount(1);
}

test.describe("pack", () => {
  test("a 40-bundle session by keyboard only: amber chip, reload keeps the draft, 11 ft 6 in stores 3505 mm", async ({
    page,
  }) => {
    test.setTimeout(300_000);
    await open(page, "/pack/new");
    await chooseDieAndTypeLength(page);
    // Enter without a yard: the yard is asked for and focus goes to the first tile.
    await page.keyboard.press("Enter");
    await expect(yardGroup(page)).toContainText("Choose the yard these bundles go to.");
    await expect(yardTile(page, "Y1")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(yardTile(page, "Y2")).toBeChecked();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 2, name: "Bundles" })).toBeVisible();
    await expect(weightField(page)).toBeFocused();
    await expect(page.getByTestId("session-yard")).toHaveText("Y2");

    // In range, then one below range: the live readout turns amber before saving, the row keeps an amber chip.
    for (let i = 1; i <= 6; i++) await typeBundle(page, `47.${90 + (i % 5)}`, "20");
    await expect(savedRows(page)).toHaveCount(6);
    await expect(savedRows(page).nth(0).locator("[data-verdict='in']")).toBeVisible();

    await expect(weightField(page)).toBeFocused();
    await page.keyboard.type("40");
    await page.keyboard.press("Enter");
    await page.keyboard.type("20");
    await expect(page.locator("[data-slot='live-k12']")).toHaveAttribute("data-tone", "amber");
    await expect(page.locator("[data-slot='live-k12']")).toContainText("Below range");
    await page.keyboard.press("Enter");
    // The popup says it in words, before anything is saved.
    await expect(confirmPopup(page)).toContainText("Below range. The die's range is 2.4 to 2.6.");
    await confirmBundle(page);
    await expect(savedRows(page)).toHaveCount(7);
    const amberRow = savedRows(page).nth(6);
    await expect(amberRow.locator("[data-verdict='below']")).toBeVisible();
    await expect(amberRow.locator("[data-verdict='below']")).toHaveText("Below range");
    // The save is announced politely.
    await expect(page.locator("[role='status'][aria-live='polite']").first()).toContainText(/Bundle \S+ saved/);

    for (let i = 8; i <= 20; i++) await typeBundle(page, `47.${90 + (i % 5)}`, "20");
    await expect(savedRows(page)).toHaveCount(20);

    // Reload mid-session: the 20 saved bundles come back, focus is on the next weight.
    await page.reload();
    await expect(page.getByRole("heading", { level: 2, name: "Bundles" })).toBeVisible();
    await expect(savedRows(page)).toHaveCount(20);
    // The same words are also read out politely 300 ms later, so look at the visible notice.
    const restored = page.locator("[data-slot='draft-restored']");
    await expect(restored).toBeVisible();
    await expect(restored).toContainText("is still open. Its bundles are saved.");
    await expect(weightField(page)).toBeFocused();

    for (let i = 21; i <= 40; i++) await typeBundle(page, `47.${90 + (i % 5)}`, "20");
    await expect(savedRows(page)).toHaveCount(40);
    await expect(page.getByTestId("pack-total-bundles")).toHaveText("40 bundles");

    // Review and finish, still keyboard only.
    await tabTo(page, page.getByRole("button", { name: "Review", exact: true }));
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 2, name: "Review" })).toBeFocused();
    await expect(page.locator("[data-slot='pack-totals']")).toContainText("40");
    await expect(page.getByText("1 bundle is outside the die's range. To change one, go back and tap it.")).toBeVisible();
    await tabTo(page, page.getByRole("button", { name: "Finish session" }));
    await page.keyboard.press("Enter");

    await page.waitForURL(SESSION_URL);
    const groupId = new URL(page.url()).pathname.split("/").pop()!;
    expect(groupId).not.toBe("new");
    await expect(page.getByRole("heading", { level: 1, name: /^Session / })).toBeVisible();
    await expect(page.getByTestId("session-cut-length")).toHaveText("11 ft 6 in");
    await expect(page.getByTestId("session-yard")).toHaveText("Y2");
    await expect(page.locator("[data-slot='session-totals']")).toContainText("40");

    const group = await trpcQuery<{
      bundles: { lengthMm: number; quantity: number; locationId: string | null }[];
      group: { unit: string };
    }>(page, "bundle.getGroup", { id: groupId });
    expect(group.bundles).toHaveLength(40);
    expect(new Set(group.bundles.map((b) => b.lengthMm))).toEqual(new Set([3505]));
    expect(group.group.unit).toBe("inch");
    const locations = await trpcQuery<{ items: { id: string; code: string }[] }>(page, "stock.locations.list", {});
    const y2 = locations.items.find((l) => l.code === "Y2")!.id;
    expect(new Set(group.bundles.map((b) => b.locationId))).toEqual(new Set([y2]));

    // The draft is gone after finishing.
    const stored = await page.evaluate(() => sessionStorage.getItem("orrn.packDraft"));
    expect(stored).toBeNull();

    // The next session on this device starts on the same yard; Enter in the cut length goes straight on.
    await page.goto("/pack/new");
    await chooseDieAndTypeLength(page);
    await expect(yardTile(page, "Y2")).toBeChecked();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 2, name: "Bundles" })).toBeVisible();
    await expect(page.getByTestId("session-yard")).toHaveText("Y2");
  });

  test("one bundle with a different length and PO; the list shows who packed it", async ({ page }) => {
    await open(page, "/pack/new");
    await chooseDieAndLength(page, FT_12);
    await typeBundle(page, "50.10", "20");

    await page.getByRole("button", { name: "Different length or PO" }).click();
    await page.getByRole("textbox", { name: "Feet" }).last().fill("10");
    await page.getByLabel("PO for this bundle").fill("PO-ODD-7");
    await weightField(page).fill("41.75");
    await piecesField(page).fill("20");
    await page.getByRole("button", { name: "Check bundle" }).click();
    await expect(confirmPopup(page)).toContainText("PO-ODD-7");
    await expect(confirmPopup(page)).toContainText("10 ft");
    await confirmBundle(page);
    await expect(savedRows(page)).toHaveCount(2);
    await expect(savedRows(page).nth(1)).toContainText("10 ft");
    await expect(savedRows(page).nth(1)).toContainText("PO PO-ODD-7");

    // Edit the first bundle from its row.
    await savedRows(page).nth(0).click();
    await expect(page.getByRole("heading", { name: /^Change bundle / })).toBeVisible();
    await expect(weightField(page)).toHaveValue("50.1");
    // BACKLOG 64: Weight takes focus with its text selected, so keystrokes replace it and never
    // land in front of it ("21" + "50.1" read 2,150.1 kg); then the person moves to Pieces and
    // the deferred focus leaves them there.
    await expect(weightField(page)).toBeFocused();
    await page.keyboard.type("50.25");
    await expect(weightField(page)).toHaveValue("50.25");
    await piecesField(page).fill("21");
    await expect(piecesField(page)).toBeFocused();
    await expect(weightField(page)).toHaveValue("50.25");
    await page.getByRole("button", { name: "Check bundle" }).click();
    await confirmBundle(page);
    await expect(savedRows(page).nth(0)).toContainText("21");

    await page.getByRole("button", { name: "Review", exact: true }).click();
    await page.getByRole("button", { name: "Finish session" }).click();
    await page.waitForURL(SESSION_URL);
    const groupId = new URL(page.url()).pathname.split("/").pop()!;
    await expect(page.getByTestId("session-cut-length")).toHaveText("Mixed");

    const group = await trpcQuery<{ bundles: { lengthMm: number; poNumber: string | null; quantity: number }[] }>(
      page,
      "bundle.getGroup",
      { id: groupId },
    );
    const byLength = [...group.bundles].sort((a, b) => a.lengthMm - b.lengthMm);
    expect(byLength.map((b) => b.lengthMm)).toEqual([3048, 3658]);
    expect(byLength[0]!.poNumber).toBe("PO-ODD-7");
    expect(byLength[1]!.quantity).toBe(21);

    await page.getByRole("link", { name: "Pack", exact: true }).first().click();
    await expect(page).toHaveURL(/\/pack$/);
    const row = page
      .getByRole("row")
      .filter({ has: page.getByRole("link") })
      .first();
    await expect(row).toContainText(DIE);
    await expect(row).toContainText(/operator/i);
    await expect(row).toContainText(/Today, \d\d:\d\d/);
  });

  test("a fraction typed in Pieces is refused with its message, never read as a bigger whole number", async ({
    page,
  }) => {
    await open(page, "/pack/new");
    await chooseDieAndLength(page);
    await page.keyboard.type("47.90");
    await page.keyboard.press("Enter");
    await expect(piecesField(page)).toBeFocused();
    // A gloved "20.5" must not become 205 pieces.
    await page.keyboard.type("20.5");
    await expect(piecesField(page)).toHaveValue("20.5");
    await page.keyboard.press("Enter");
    await expect(page.getByText("Enter the pieces as a whole number.")).toBeVisible();
    await expect(piecesField(page)).toBeFocused();
    await expect(savedRows(page)).toHaveCount(0);
  });

  test("Tab through saved bundles on a phone: the focused row is never hidden under the action bar", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await open(page, "/pack/new", { width: 375 });
    await page.setViewportSize({ width: 375, height: 740 });
    const bar = page.locator("[data-slot='pack-bar']:visible");

    // Next without a yard: the error line under the tiles comes into view above the bar, not under it.
    await chooseDieAndTypeLength(page);
    await page.keyboard.press("Enter");
    const yardError = yardGroup(page).getByText("Choose the yard these bundles go to.");
    await expect(yardError).toBeVisible();
    await expect(yardTile(page, "Y1")).toBeFocused();
    await expect
      .poll(async () => {
        const [e, b] = await Promise.all([yardError.boundingBox(), bar.boundingBox()]);
        return e!.y + e!.height <= b!.y + 1;
      }, "yard error above the action bar")
      .toBe(true);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    await expect(weightField(page)).toBeFocused();

    for (let i = 1; i <= 12; i++) await typeBundle(page, `47.${90 + (i % 5)}`, "20");
    await expect(savedRows(page)).toHaveCount(12);
    // Row 1 is at the top of the page; Tab walks down the list (WCAG 2.4.11 focus not obscured).
    await savedRows(page).first().focus();
    for (let i = 1; i < 12; i++) {
      await page.keyboard.press("Tab");
      const row = savedRows(page).nth(i);
      await expect(row).toBeFocused();
      await waitForScrollSettle(page);
      const [r, b] = await Promise.all([row.boundingBox(), bar.boundingBox()]);
      expect(r!.y + r!.height, `row ${i + 1} bottom vs action bar top`).toBeLessThanOrEqual(b!.y + 1);
    }
  });

  test("an open session shows on /pack and can be continued; its source and its bundles stay", async ({ page }) => {
    await open(page, "/pack/new");
    await chooseDieAndLength(page);
    await typeBundle(page, "47.90", "20");
    await expect(savedRows(page)).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Change", exact: true })).toHaveCount(0);
    await page.getByRole("link", { name: "Pack", exact: true }).first().click();
    await expect(page.locator("[data-slot='pack-draft']")).toContainText("1 bundle saved in session");
    await page.getByRole("link", { name: "Continue session", exact: true }).click();
    await expect(savedRows(page)).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Discard unsaved bundles" })).toHaveCount(0);
  });

  test("bundles typed before each one was saved at once are checked and saved one by one", async ({ page }) => {
    await open(page, "/pack/new");
    await chooseDieAndLength(page);
    await page.evaluate(() => {
      const d = JSON.parse(sessionStorage.getItem("orrn.packDraft")!);
      sessionStorage.setItem("orrn.packDraft", JSON.stringify({ ...d, bundles: [{ weightG: 47_900, pieces: 20 }, { weightG: 48_100, pieces: 20 }] }));
    });
    await page.reload();
    await expect(page.getByText("2 bundles are not saved yet.")).toBeVisible();
    await page.getByRole("button", { name: "Review", exact: true }).click();
    await expect(weightField(page)).toHaveValue("47.9");
    await page.getByRole("button", { name: "Check bundle" }).click();
    await confirmBundle(page);
    // The next one opens by itself.
    await expect(weightField(page)).toHaveValue("48.1");
    await page.getByRole("button", { name: "Check bundle" }).click();
    await confirmBundle(page);
    await expect(savedRows(page).locator("[data-slot='bundle-serial']")).toHaveCount(2);
  });

  test("three bundles, three labels in order: each is checked in the popup, saved and printed; Go back saves nothing", async ({ page }) => {
    const printer = await mockLabelPrinting(page, API);
    const saves: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && /bundle\.(createReceipt|addToReceipt)/.test(r.url())) saves.push(r.url());
    });
    await open(page, "/pack/new");
    await chooseDieAndLength(page);

    // Enter opens the popup. Nothing is saved or printed yet, and a key still held down does not confirm.
    await page.keyboard.type("47.90");
    await page.keyboard.press("Enter");
    await page.keyboard.type("20");
    await page.keyboard.down("Enter");
    await expect(confirmButton(page)).toHaveText("Print label");
    await expect(confirmButton(page)).toBeEnabled();
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    const popup = confirmPopup(page);
    await expect(popup).toContainText("47.90");
    await expect(popup).toContainText("20");
    await expect(popup).toContainText(DIE);
    await expect(popup).toContainText("11 ft 6 in");
    await expect(popup.locator("[data-slot='confirm-verdict']")).toHaveAttribute("data-verdict", "in");
    expect(await axeSerious(page)).toEqual([]);

    // Go back, then Esc: the card is as it was, the cursor is in Weight and nothing was saved.
    await popup.getByRole("button", { name: "Go back" }).click();
    await expect(popup).toHaveCount(0);
    await expect(weightField(page)).toBeFocused();
    await expect(weightField(page)).toHaveValue("47.90");
    await expect(piecesField(page)).toHaveValue("20");
    await page.getByRole("button", { name: "Check bundle" }).click();
    await expect(confirmButton(page)).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(popup).toHaveCount(0);
    await expect(weightField(page)).toBeFocused();
    await expect(savedRows(page)).toHaveCount(0);
    expect(saves).toEqual([]);
    expect(printer.attempts()).toBe(0);

    // A double tap on Print label is one bundle and one label.
    await page.getByRole("button", { name: "Check bundle" }).click();
    await expect(confirmButton(page)).toBeEnabled();
    await confirmButton(page).evaluate((b: HTMLButtonElement) => {
      b.click();
      b.click();
    });
    await expect(savedRows(page)).toHaveCount(1);
    await expect(weightField(page)).toHaveValue("");
    await expect(weightField(page)).toBeFocused();

    await typeBundle(page, "48.10", "20");
    await typeBundle(page, "47.70", "20");
    await expect(savedRows(page)).toHaveCount(3);
    await expect(page.locator("[data-slot='label-state'][data-label='sent']")).toHaveCount(3);
    expect(saves).toHaveLength(3);
    const serials = await savedRows(page).locator("[data-slot='bundle-serial']").allTextContents();

    await page.getByRole("button", { name: "Review", exact: true }).click();
    await page.getByRole("button", { name: "Finish session" }).click();
    await page.waitForURL(SESSION_URL);
    const group = await trpcQuery<{ bundles: { id: string; serial: string; weightG: number }[] }>(page, "bundle.getGroup", { id: new URL(page.url()).pathname.split("/").pop()! });
    expect(group.bundles).toHaveLength(3);
    const bySerial = new Map(group.bundles.map((b) => [b.serial, b]));
    expect(serials.map((s) => bySerial.get(s)!.weightG)).toEqual([47_900, 48_100, 47_700]);
    // Three labels, in the order the bundles were packed. Finishing prints nothing more.
    expect(printer.printed).toEqual(serials.map((s) => bySerial.get(s)!.id));
  });

  test("a printer problem never stops packing, and a changed or removed bundle follows on the server", async ({ page }) => {
    const printer = await mockLabelPrinting(page, API, { fail: (n) => n === 1 });
    await open(page, "/pack/new", { role: "packer" });
    await chooseDieAndLength(page);
    await typeBundle(page, "47.90", "20");
    const labels = page.locator("[data-slot='label-state']");
    await expect(labels.first()).toHaveAttribute("data-label", "failed");
    await expect(labels.first()).toContainText("Not printed");
    await typeBundle(page, "48.10", "20");
    await expect(labels.nth(1)).toHaveAttribute("data-label", "sent");
    await labels.first().getByRole("button", { name: /^Print label for / }).click();
    await expect(labels.first()).toHaveAttribute("data-label", "sent");
    expect(printer.printed).toHaveLength(2);

    // A wrong weight found after printing: the same bundle, a new label.
    await savedRows(page).first().click();
    await expect(weightField(page)).toBeFocused();
    await page.keyboard.type("47.80");
    await page.getByRole("button", { name: "Check bundle" }).click();
    await confirmBundle(page);
    await expect(savedRows(page).first()).toContainText("47.80");
    await expect.poll(() => printer.printed.length).toBe(3);
    expect(printer.printed[2]).toBe(printer.printed[1]);

    // Removing asks why, then voids it.
    await savedRows(page).nth(1).click();
    await page.getByRole("button", { name: "Remove bundle" }).click();
    const ask = page.getByRole("dialog");
    await ask.getByLabel("Reason").fill("Counted twice");
    await ask.getByRole("button", { name: "Remove bundle" }).click();
    await expect(savedRows(page)).toHaveCount(1);
    await page.getByRole("button", { name: "Review", exact: true }).click();
    await page.getByRole("button", { name: "Finish session" }).click();
    await page.waitForURL(SESSION_URL);
    const group = await trpcQuery<{ bundles: { weightG: number; status: string }[] }>(page, "bundle.getGroup", { id: new URL(page.url()).pathname.split("/").pop()! });
    expect(group.bundles.map((b) => [b.weightG, b.status]).sort()).toEqual([[47_800, "available"], [48_100, "void"]]);
  });

  test("a bundle made void before its label printed gets none: Pack says so, prints the others and carries on", async ({ page }) => {
    const printer = await mockLabelPrinting(page, API, { fail: (n) => n === 3 });
    const voidIt = async (id: string) => {
      const res = await page.context().request.post(`${API}/trpc/bundle.transitionStatus`, { headers: { origin: ORIGIN }, data: { id, toStatus: "void", reason: "Counted twice" } });
      expect(res.ok()).toBe(true);
    };
    const saved = () => page.evaluate(() => JSON.parse(sessionStorage.getItem("orrn.packDraft")!).bundles.map((b: { saved: { id: string; serial: string } }) => b.saved)) as Promise<{ id: string; serial: string }[]>;
    await open(page, "/pack/new", { role: "packer" });
    await chooseDieAndLength(page);
    // The app closes before the printer answers.
    await page.route("**/trpc/spool.printBundleLabel*", () => {});
    await typeBundle(page, "47.90", "20");
    await typeBundle(page, "48.10", "20");
    await expect(savedRows(page)).toHaveCount(2);
    const [first, second] = await saved();
    // A page that only moves on hears its request fail; a closed one leaves the draft as it was, no answer in it.
    const closed = await page.evaluate(() => sessionStorage.getItem("orrn.packDraft")!);
    await page.goto("/pack");
    await page.evaluate((d) => sessionStorage.setItem("orrn.packDraft", d), closed);
    await voidIt(first!.id);
    await page.unroute("**/trpc/spool.printBundleLabel*");
    await page.goto("/pack/new");

    const notice = page.locator("[data-slot='pack-voided']");
    await expect(notice).toContainText(`Bundle ${first!.serial} was made void, so no label was printed.`);
    await expect(savedRows(page)).toHaveCount(1);
    await expect.poll(() => printer.printed).toEqual([second!.id]);
    expect(await axeSerious(page)).toEqual([]);
    await notice.getByRole("button", { name: "Close" }).click();
    await expect(notice).toHaveCount(0);
    await weightField(page).click();

    // The third label fails, its bundle is made void, and it is asked for again while the next one is open for changes.
    await typeBundle(page, "47.70", "20");
    const labels = page.locator("[data-slot='label-state']");
    await expect(labels.nth(1)).toHaveAttribute("data-label", "failed");
    await typeBundle(page, "47.60", "20");
    await expect(labels.nth(2)).toHaveAttribute("data-label", "sent");
    const [, third, fourth] = await saved();
    await savedRows(page).nth(2).click();
    await expect(weightField(page)).toBeFocused();
    await page.keyboard.type("47.50");
    await voidIt(third!.id);
    await labels.nth(1).getByRole("button", { name: /^Print label for / }).click();
    await expect(notice).toContainText(third!.serial);
    await expect(savedRows(page)).toHaveCount(2);
    await expect(page.getByRole("heading", { name: `Change bundle ${fourth!.serial}` })).toBeVisible();
    await expect(weightField(page)).toHaveValue("47.50");
    await page.getByRole("button", { name: "Check bundle" }).click();
    await confirmBundle(page);
    await expect.poll(() => printer.printed).toEqual([second!.id, fourth!.id, fourth!.id]);

    await page.getByRole("button", { name: "Review", exact: true }).click();
    await page.getByRole("button", { name: "Finish session" }).click();
    await page.waitForURL(SESSION_URL);
    const group = await trpcQuery<{ bundles: { weightG: number; status: string }[] }>(page, "bundle.getGroup", { id: new URL(page.url()).pathname.split("/").pop()! });
    expect(group.bundles.map((b) => [b.weightG, b.status]).sort()).toEqual([[47_500, "available"], [47_700, "void"], [47_900, "void"], [48_100, "available"]]);
  });

  test("the reply to a save is lost: a reload sends the same save again and there is one bundle and one label", async ({ page }) => {
    const printer = await mockLabelPrinting(page, API);
    await open(page, "/pack/new");
    await chooseDieAndLength(page);
    // The save lands on the server, its answer never comes back.
    let landed = 0;
    await page.route("**/trpc/bundle.createReceipt*", async (route) => {
      if (route.request().method() === "POST") {
        await route.fetch();
        landed += 1;
      }
      await route.abort("failed");
    });
    await page.keyboard.type("47.90");
    await page.keyboard.press("Enter");
    await page.keyboard.type("20");
    await page.keyboard.press("Enter");
    await expect(confirmButton(page)).toBeEnabled();
    await page.keyboard.press("Enter");
    await expect(confirmPopup(page).getByRole("alert")).toContainText("orrn didn't answer");
    await expect(confirmPopup(page).getByRole("button", { name: "Go back" })).toHaveCount(0);
    expect(landed).toBe(2);
    expect(printer.attempts()).toBe(0);

    await page.unroute("**/trpc/bundle.createReceipt*");
    await page.reload();
    await expect(savedRows(page)).toHaveCount(1);
    await expect(page.locator("[data-slot='label-state'][data-label='sent']")).toHaveCount(1);
    await expect(weightField(page)).toHaveValue("");
    expect(printer.printed).toHaveLength(1);
    await page.getByRole("button", { name: "Review", exact: true }).click();
    await page.getByRole("button", { name: "Finish session" }).click();
    await page.waitForURL(SESSION_URL);
    const group = await trpcQuery<{ bundles: unknown[] }>(page, "bundle.getGroup", { id: new URL(page.url()).pathname.split("/").pop()! });
    expect(group.bundles).toHaveLength(1);
  });

  test("a session an older version saved whole, with no reply: it is sent whole again and nothing is packed twice", async ({ page }) => {
    const printer = await mockLabelPrinting(page, API);
    await open(page, "/pack/new");
    await chooseDieAndLength(page);
    await page.evaluate(() => {
      const d = JSON.parse(sessionStorage.getItem("orrn.packDraft")!);
      sessionStorage.setItem(
        "orrn.packDraft",
        JSON.stringify({ ...d, step: 2, sessionKey: crypto.randomUUID(), bundles: [{ weightG: 47_900, pieces: 20 }, { weightG: 48_100, pieces: 20 }], rejects: [{ pcs: 2, reasonCode: "bend" }] }),
      );
    });
    // It lands, its answer is lost, and the next try meets a server error.
    let tries = 0;
    let first: SavedAnswer | null = null;
    await page.route("**/trpc/bundle.createReceipt*", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      tries += 1;
      if (tries === 1) {
        first = await savedAnswer(await route.fetch());
        return route.abort("failed");
      }
      return route.fulfill({ status: 500, json: [{ error: { message: "Internal error", code: -32603, data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500 } } }] });
    });
    await page.reload();
    const panel = page.locator("[data-slot='whole-save']");
    await expect(panel.getByRole("alert")).toContainText("orrn didn't answer");
    await expect(weightField(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Discard unsaved bundles" })).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    expect(printer.attempts()).toBe(0);

    await page.unroute("**/trpc/bundle.createReceipt*");
    await panel.getByRole("button", { name: "Try again" }).click();
    await expect(savedRows(page).locator("[data-slot='bundle-serial']")).toHaveCount(2);
    await expect(page.locator("[data-slot='label-state'][data-label='sent']")).toHaveCount(2);
    const { groupId, bundles } = first as unknown as SavedAnswer;
    expect([...printer.printed].sort()).toEqual(bundles.map((x) => x.id).sort());
    await page.getByRole("button", { name: "Review", exact: true }).click();
    await page.getByRole("button", { name: "Finish session" }).click();
    await page.waitForURL(SESSION_URL);
    expect(new URL(page.url()).pathname).toBe(`/pack/${groupId}`);
    const group = await trpcQuery<{ bundles: unknown[] }>(page, "bundle.getGroup", { id: new URL(page.url()).pathname.split("/").pop()! });
    expect(group.bundles).toHaveLength(2);
  });

  test("an older version's session whose save never clears: the packer looks, leaves it and packs on", async ({ page }) => {
    await open(page, "/pack/new", { width: 375 });
    await chooseDieAndLength(page);
    await page.evaluate(() => {
      const d = JSON.parse(sessionStorage.getItem("orrn.packDraft")!);
      const bundles = [{ weightG: 47_900, pieces: 20 }, { weightG: 48_100, pieces: 20 }];
      sessionStorage.setItem("orrn.packDraft", JSON.stringify({ ...d, step: 2, sessionKey: crypto.randomUUID(), bundles, rejects: [{ pcs: 2, reasonCode: "bend" }] }));
    });
    const stuck = await stuckSave(page, "bundle.createReceipt", false);
    const panel = page.locator("[data-slot='whole-save']");
    for (let i = 0; i < 2; i++) {
      await page.reload();
      await expect(panel.getByRole("alert")).toContainText("orrn didn't answer");
    }
    await panel.getByRole("button", { name: "Try again" }).click();
    await expect.poll(() => stuck.tries).toBe(6);
    await expectNoHorizontalScroll(page);
    expect(await axeSerious(page)).toEqual([]);

    // Looking at the list keeps the draft.
    await panel.getByRole("link", { name: "Check the bundle list" }).click();
    await page.waitForURL("**/pack");
    await open(page, "/pack/new", { width: 375 });
    await panel.getByRole("button", { name: "Start a new session" }).click();
    const warning = page.getByRole("dialog", { name: "Start a new session?" });
    await expect(warning).toContainText("2 bundles may be saved already. Check the bundle list first, and don't pack them twice.");
    await expect(warning).toContainText("The rejects of this session may not be recorded.");
    await warning.getByRole("button", { name: "Cancel" }).click();
    await expect(panel).toBeVisible();
    await panel.getByRole("button", { name: "Start a new session" }).click();
    await warning.getByRole("button", { name: "Start a new session" }).click();
    await expect(panel).toHaveCount(0);
    await packsAfresh(page);
  });

  test("a bundle whose save never clears: the packer leaves it, what orrn saved stays, and packs on", async ({ page }) => {
    await open(page, "/pack/new", { width: 375 });
    await chooseDieAndLength(page);
    const stuck = await stuckSave(page, "bundle.createReceipt", true);
    await page.keyboard.type("47.90");
    await page.keyboard.press("Enter");
    await page.keyboard.type("20");
    await page.keyboard.press("Enter");
    await confirmButton(page).click();
    const popup = confirmPopup(page);
    await expect(popup.getByRole("alert").filter({ hasText: "orrn didn't answer" })).toBeVisible();
    await page.reload();
    await expect(popup.getByRole("alert").filter({ hasText: "orrn didn't answer" })).toBeVisible();
    await confirmButton(page).click();
    await expect.poll(() => stuck.tries).toBe(6);
    await expect(popup.getByRole("link", { name: "Check the bundle list" })).toBeVisible();
    await expect(popup.getByRole("button", { name: "Go back" })).toHaveCount(0);
    await expectNoHorizontalScroll(page);
    await expectNoClippedText(page, "[role='dialog']");
    expect(await axeSerious(page)).toEqual([]);

    await popup.getByRole("button", { name: "Start a new session" }).click();
    const warning = page.getByRole("dialog", { name: "Start a new session?" });
    await expect(warning).toContainText("1 bundle may be saved already. Check the bundle list first, and don't pack it twice.");
    await warning.getByRole("button", { name: "Cancel" }).click();
    await popup.getByRole("button", { name: "Start a new session" }).click();
    await warning.getByRole("button", { name: "Start a new session" }).click();
    await packsAfresh(page);

    const { groupId, bundles } = stuck.saved!;
    const kept = await trpcQuery<{ bundles: { id: string; status: string }[] }>(page, "bundle.getGroup", { id: groupId });
    expect(kept.bundles.map(({ id, status }) => ({ id, status }))).toEqual([{ id: bundles[0]!.id, status: "available" }]);
    // The bundle packed afterwards is in a session of its own.
    const next = await page.evaluate(() => (JSON.parse(sessionStorage.getItem("orrn.packDraft")!) as { groupId: string }).groupId);
    expect(next).not.toBe(groupId);
  });

  test("rejects whose save never clears: the session finishes without them after a warning", async ({ page }) => {
    await open(page, "/pack/new", { width: 375 });
    await chooseDieAndLength(page);
    await typeBundle(page, "47.90", "20");
    await expect(savedRows(page)).toHaveCount(1);
    await page.evaluate(() => {
      const d = JSON.parse(sessionStorage.getItem("orrn.packDraft")!);
      sessionStorage.setItem("orrn.packDraft", JSON.stringify({ ...d, rejects: [{ pcs: 2, reasonCode: "bend" }] }));
    });
    await page.reload();
    await stuckSave(page, "bundle.addToReceipt", false);
    const finish = page.getByRole("button", { name: "Finish session" });
    const skip = page.getByRole("button", { name: "Finish without the rejects" });
    await page.getByRole("button", { name: "Review", exact: true }).click();
    await finish.click();
    await expect(skip).toBeVisible();
    await page.reload();
    await finish.click();
    await expect(page.locator("[data-slot='pack-save-error']")).toContainText("the rejects may be saved already");
    await expectNoHorizontalScroll(page);
    expect(await axeSerious(page)).toEqual([]);
    await skip.click();
    const warning = page.getByRole("dialog", { name: "Finish without the rejects?" });
    await expect(warning).toContainText("the rejects may or may not be recorded");
    await warning.getByRole("button", { name: "Finish without the rejects" }).click();
    await page.waitForURL(SESSION_URL);
    const group = await trpcQuery<{ bundles: unknown[] }>(page, "bundle.getGroup", { id: new URL(page.url()).pathname.split("/").pop()! });
    expect(group.bundles).toHaveLength(1);

    // The next session starts empty and can be packed (the yard is remembered now).
    await open(page, "/pack/new", { width: 375 });
    await expect(page.locator("[data-slot='draft-restored']")).toHaveCount(0);
    await chooseDieAndTypeLength(page);
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await typeBundle(page, "48.30", "20");
    await expect(savedRows(page)).toHaveCount(1);
  });

  test("a failed background refresh keeps the list and the session on screen", async ({ page }) => {
    test.setTimeout(120_000);
    /** React Query refetches stale queries when the tab becomes visible again (it listens on window). */
    const refreshOnFocus = () => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    /** Fail every request that carries `procedure` (batched or not) and count them. */
    const failFrom = async (procedure: string) => {
      const hits = { n: 0 };
      await page.route(
        (url) => url.pathname.startsWith("/trpc/") && url.pathname.includes(procedure),
        (route) => {
          hits.n++;
          return route.abort();
        },
      );
      return hits;
    };

    await open(page, "/pack");
    const rows = page.locator("[data-slot='responsive-list']").getByRole("row").filter({ has: page.getByRole("link") });
    await expect(rows.first()).toBeVisible();
    const sessionCount = await rows.count();
    const list = await failFrom("bundle.listGroups");
    await refreshOnFocus();
    // The first try plus the client's three retries all fail.
    await expect.poll(() => list.n, { timeout: 45_000 }).toBeGreaterThanOrEqual(4);
    await page.waitForTimeout(500);
    await expect(page.getByText("Packing sessions didn't load. Check the connection and try again.")).toHaveCount(0);
    await expect(rows).toHaveCount(sessionCount);
    await page.unrouteAll({ behavior: "ignoreErrors" });

    await rows.first().getByRole("link").click();
    await page.waitForURL(SESSION_URL);
    await expect(page.locator("[data-slot='session-totals']")).toBeVisible();
    const session = await failFrom("bundle.getGroup");
    await refreshOnFocus();
    await expect.poll(() => session.n, { timeout: 45_000 }).toBeGreaterThanOrEqual(4);
    await page.waitForTimeout(500);
    await expect(page.getByText("This session didn't load. Check the connection and try again.")).toHaveCount(0);
    await expect(page.locator("[data-slot='session-totals']")).toBeVisible();
  });

  test("11.5 typed in Feet is kept as 11 ft 6 in, from the keyboard alone", async ({ page }) => {
    await open(page, "/pack/new");
    // Enter right after typing the code, inside the search debounce, still picks the single match.
    await tabTo(page, page.getByLabel("Search die code or section"));
    await page.keyboard.type(DIE);
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Feet", { exact: true })).toBeFocused();
    await page.keyboard.type("11.5");
    await page.keyboard.press("Enter");
    // No yard chosen yet: Enter goes to the question that is missing, not to the next step.
    await expect(page.getByRole("heading", { level: 2, name: "Source" })).toBeVisible();
    await expect(yardTile(page, "Y1")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 2, name: "Bundles" })).toBeVisible();
    await expect(page.getByText("11 ft 6 in").first()).toBeVisible();
  });

  test("a save with no answer says so in the popup on a phone, and nothing typed is lost", async ({ page }) => {
    await open(page, "/pack/new", { width: 375 });
    await chooseDieAndLength(page);
    await page.route("**/trpc/bundle.createReceipt*", (route) => route.abort("failed"));
    await page.keyboard.type("40");
    await page.keyboard.press("Enter");
    await page.keyboard.type("20");
    await page.keyboard.press("Enter");
    await expect(confirmButton(page)).toBeEnabled();
    await expectNoHorizontalScroll(page);
    await expectNoClippedText(page, "[role='dialog']");
    await page.keyboard.press("Enter");
    await expect(confirmPopup(page).getByRole("alert").filter({ hasText: "orrn didn't answer" })).toBeInViewport({ ratio: 1 });
    await expect(confirmButton(page)).toBeInViewport({ ratio: 1 });
    expect(await axeSerious(page)).toEqual([]);
    await page.unroute("**/trpc/bundle.createReceipt*");
    await expect(confirmButton(page)).toHaveText("Try again");
    await confirmButton(page).click();
    await expect(savedRows(page)).toHaveCount(1);
  });

  test("a restored draft in Hindi on a phone keeps its notice readable", async ({ page }) => {
    await open(page, "/pack/new", { width: 375 });
    await chooseDieAndLength(page);
    await typeBundle(page, "47.90", "20");
    await expect(savedRows(page)).toHaveCount(1);
    await page.evaluate(() => localStorage.setItem("orrn.locale", "hi"));
    await page.reload();
    const notice = page.locator("[data-slot='draft-restored']");
    await expect(notice).toBeVisible({ timeout: 20_000 });
    const text = await notice.locator("p").first().boundingBox();
    expect(text?.width ?? 0).toBeGreaterThan(120);
    await expectNoHorizontalScroll(page);
    await expectNoClippedText(page, "main");
    await page.evaluate(() => localStorage.removeItem("orrn.locale"));
  });

  test("a viewer sees sessions but can't start one", async ({ page }) => {
    await open(page, "/pack", { role: "viewer" });
    await expect(page.getByRole("link", { name: /New packing session/ })).toHaveCount(0);
    await expect(page.locator("[data-slot='responsive-list']")).toBeVisible();
    await page.goto("/pack/new");
    await expect(page.getByText("Your role can't pack bundles. Ask an admin if you need it.")).toBeVisible();
  });

  for (const width of [375, 820, 1280]) {
    for (const scheme of ["light", "dark"] as const) {
      test(`layout and a11y at ${width} ${scheme}`, async ({ page }) => {
        test.setTimeout(90_000);
        await open(page, "/pack", { width, scheme });
        await expect(page.locator("[data-slot='responsive-list']")).toBeVisible();
        await expectNoHorizontalScroll(page);
        await expectNoClippedText(page, "main");
        expect(await axeSerious(page)).toEqual([]);

        await page.goto("/pack/new");
        await expect(page.locator("button[data-die]").first()).toBeVisible();
        await expectNoHorizontalScroll(page);
        await expectNoClippedText(page, "main");
        expect(await axeSerious(page)).toEqual([]);

        await chooseDieAndLength(page);
        await typeBundle(page, "47.90", "20");
        await typeBundle(page, "40", "20");
        await expect(weightField(page)).toBeFocused();
        await page.keyboard.type("47.9");
        await expectNoHorizontalScroll(page);
        await expectNoClippedText(page, "main");
        expect(await axeSerious(page)).toEqual([]);

        // A half-typed card blocks Review with its field error (it is never dropped silently), so clear it first.
        await page.getByRole("button", { name: "Review", exact: true }).click();
        await expect(page.getByText("Enter the pieces as a whole number.")).toBeVisible();
        await weightField(page).fill("");
        await page.getByRole("button", { name: "Review", exact: true }).click();
        await expect(page.locator("[data-slot='pack-totals']")).toBeVisible();
        await expectNoHorizontalScroll(page);
        await expectNoClippedText(page, "main");
        expect(await axeSerious(page)).toEqual([]);

        await page.getByRole("button", { name: "Finish session" }).click();
        await page.waitForURL(SESSION_URL);
        await expect(page.locator("[data-slot='session-totals']")).toBeVisible();
        await expect(page.locator("[data-slot='responsive-list']")).toBeVisible();
        await expectNoHorizontalScroll(page);
        await expectNoClippedText(page, "main");
        expect(await axeSerious(page)).toEqual([]);
      });
    }
  }
});
