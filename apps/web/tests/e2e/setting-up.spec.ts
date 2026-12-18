import { expect, test, type Page } from "@playwright/test";

import { freshPlant, signInPlant } from "./helpers/fresh-plant";
import { confirmBundle, confirmPopup } from "./helpers/pack-each";
import { API_URL, WEB_ORIGIN } from "./helpers/ports";
import { expectNoClippedText, expectNoHorizontalScroll } from "../helpers/layout-guards";

/**
 * "Setting up" (Settings > Modules): missing master data is a note, not a stop. In a plant of its own,
 * because the switch is plant-wide. Packs on a die copy that waits for review, then sends a die whose
 * owner has no name through the one-tap question of a dispatch.
 */
test.describe.configure({ timeout: 120_000 });
test.use({ actionTimeout: 15_000 });

const headers = { origin: WEB_ORIGIN };
async function call<T>(page: Page, path: string, input: unknown): Promise<T> {
  const res = await page.context().request.post(`${API_URL}/trpc/${path}`, { headers, data: input });
  expect(res.ok(), `${path} returned ${res.status()}: ${await res.text()}`).toBe(true);
  return (await res.json()).result.data as T;
}
async function query<T>(page: Page, path: string, input: unknown): Promise<T> {
  const res = await page.context().request.get(`${API_URL}/trpc/${path}?input=${encodeURIComponent(JSON.stringify(input))}`, { headers });
  expect(res.ok(), `${path} returned ${res.status()}: ${await res.text()}`).toBe(true);
  return (await res.json()).result.data as T;
}

const MM = 3658;
const bundleRow = { quantity: 10, weightG: 25_000, lengthMm: MM };
const note = (page: Page) => page.locator("[data-slot='setup-note']");
const askUnknown = (page: Page) => page.getByTestId("send-unknown-owner");

/** A picture for the person reviewing, and the two layout guards. `SHOTS=<dir>` keeps the pictures. */
async function look(page: Page, name: string, width: number) {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}-${width}.png` });
  await expectNoHorizontalScroll(page);
  await expectNoClippedText(page);
}

async function setUp(page: Page) {
  const plant = await freshPlant("Setup");
  await signInPlant(page, plant, "owner");
  await call(page, "stock.locations.seedDefaults", {});
  const customer = await call<{ id: string }>(page, "customer.create", { name: "Anshu Aluminium" });
  const owner = await call<{ id: string }>(page, "customer.create", { name: "KD Extrusion" });
  const section = (sectionCode: string, over: object = {}) =>
    call<{ id: string }>(page, "die.create", {
      series: "PATTI", sectionCode, name: "Test patti", weightMinG: 2400, weightMaxG: 2600, thicknessMm: 10, widthMm: 25, status: "active", ...over,
    });
  await section("SU100");
  await call(page, "legacy.importDieCopies", { clientRequestId: crypto.randomUUID(), rows: [{ dieSeries: "PATTI", dieSectionCode: "SU100", reviewReason: "brochure" }] });
  const unnamed = await section("SU200");
  const unnamedCopy = await call<{ id: string }>(page, "dieInstance.create", { sectionId: unnamed.id, ownerUnknown: true, status: "available" });
  await section("SU300", { ownerCustomerId: owner.id });
  await call(page, "company.updateSettings", { settingUp: true });
  const yard = (await query<{ items: { id: string; code: string }[] }>(page, "stock.locations.list", {})).items.find((l) => l.code === "Y1")!;
  const pack = async (count: number) =>
    (
      await call<{ bundles: { id: string; serial: string }[] }>(page, "bundle.createReceipt", {
        dieId: unnamed.id, dieInstanceId: unnamedCopy.id, unit: "pcs", source: "plant_stock", locationId: yard.id, rows: Array.from({ length: count }, () => bundleRow),
      })
    ).bundles;
  return { customer, unnamed, unnamedCopy, pack, section, yardId: yard.id };
}

async function pickDie(page: Page, code: string) {
  await page.goto("/pack/new");
  await expect(page.getByRole("heading", { level: 2, name: "Source" })).toBeVisible();
  // The page keeps the last unsaved die.
  const change = page.getByRole("button", { name: "Change die" });
  await expect(change.or(page.getByLabel("Search die code or section"))).toBeVisible();
  if (await change.isVisible()) await change.click();
  await page.getByLabel("Search die code or section").fill(code);
  await expect(page.locator("button[data-die]")).toHaveCount(1);
  await page.locator("button[data-die]").first().click();
}

async function pickRadio(page: Page, slot: string, name: RegExp) {
  await page.locator(`[data-slot='${slot}']`).getByRole("radio", { name }).check({ force: true });
}

for (const width of [375, 1280] as const) {
  test(`the notes and the question, at ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    const p = await setUp(page);

    // Pack on the copy that waits for review: offered, never picked by itself, then a note and a saved session.
    await pickDie(page, "SU100");
    await expect(page.locator("[data-slot='copy-picker']")).toBeVisible();
    await expect(note(page)).toHaveCount(0);
    await pickRadio(page, "copy-picker", /SU100-1/);
    await expect(note(page)).toHaveCount(1);
    await note(page).scrollIntoViewIfNeeded();
    await look(page, "pack-pending-copy", width);
    await page.getByLabel("Feet", { exact: true }).fill("12");
    const yard = page.getByRole("group", { name: "Yard" }).getByRole("radio", { name: /^Y1\b/ });
    await yard.check({ force: true });
    await page.getByRole("button", { name: "Next", exact: true }).click();
    // Two bundles: the first opens the session, the second is added to it.
    for (const n of [1, 2]) {
      await page.getByLabel("Weight (kg)", { exact: true }).fill("25");
      await page.getByLabel("Pieces", { exact: true }).fill("10");
      await page.getByRole("button", { name: "Check bundle" }).click();
      await expect(confirmPopup(page).locator("[data-slot='confirm-verdict']")).not.toHaveAttribute("data-verdict", "loading");
      if (n === 1) await look(page, "pack-popup", width);
      await confirmBundle(page);
    }
    await page.getByRole("button", { name: "Review", exact: true }).click();
    await page.getByRole("button", { name: "Finish session" }).click();
    await expect(page.getByRole("heading", { level: 1, name: /^Session / })).toBeVisible();

    // The other notes on the pack page.
    await pickDie(page, "SU300");
    await expect(note(page).filter({ hasText: "it can go only to KD Extrusion" })).toBeVisible();
    await note(page).last().scrollIntoViewIfNeeded();
    await look(page, "pack-no-order", width);
    await pickDie(page, "SU200");
    await pickRadio(page, "copy-picker", /SU200-1/);
    await expect(note(page).filter({ hasText: "whose name isn't filled in" })).toBeVisible();
    await note(page).last().scrollIntoViewIfNeeded();
    await look(page, "pack-owner-unknown", width);

    // Order confirm and hold say it too.
    const order = await call<{ id: string }>(page, "orders.create", {
      customerId: p.customer.id, poNumber: "PO-1",
      lines: [{ sectionId: p.unnamed.id, cutLengthMm: MM, qtyBasis: "pcs", pcs: 100, dieInstanceId: p.unnamedCopy.id }],
    });
    const bundles = await p.pack(4);
    await page.goto(`/orders/${order.id}`);
    await page.getByRole("button", { name: /^Confirm/ }).first().click();
    await expect(page.getByText("You will be asked before it goes out.")).toBeVisible();
    await look(page, "order-confirm", width);

    // A dispatch asks; one tap sends it.
    const d = await call<{ id: string; code: string }>(page, "dispatch.create", { customerId: p.customer.id, vehicleNo: "GJ05AB1234" });
    await page.goto(`/dispatch/${d.id}`);
    await expect(page.locator("main#main h1").first()).toBeVisible();
    await page.evaluate(
      (x) => (window as never as { __orrnScan: { open(m: unknown): void } }).__orrnScan.open({ kind: "dispatch", dispatchId: x.id, dispatchCode: x.code }),
      d,
    );
    const sheet = page.getByRole("dialog", { name: `Scanning into ${d.code}` });
    await sheet.getByRole("textbox").first().fill(bundles[0]!.serial);
    await page.keyboard.press("Enter");
    await expect(sheet.getByText("Send it to Anshu Aluminium?").first()).toBeVisible();
    await look(page, "scan-question", width);
    await askUnknown(page).click();
    await expect(sheet.getByTestId("scan-count")).toContainText("1");
    await expect(askUnknown(page)).toHaveCount(0);
    await look(page, "scan-sent", width);
    await page.keyboard.press("Escape");

    // The same question on a pasted list.
    await page.getByRole("button", { name: "Paste serials" }).click();
    const paste = page.getByRole("dialog", { name: "Paste serials" });
    await paste.getByLabel("Serials").fill(`${bundles[1]!.serial}\n${bundles[2]!.serial}`);
    await paste.getByRole("button", { name: "Add bundles" }).click();
    await expect(askUnknown(page)).toContainText("(2)");
    await look(page, "paste-question", width);
    await askUnknown(page).click();
    await expect(askUnknown(page)).toHaveCount(0);
    await paste.getByRole("button", { name: "Done" }).click();

    // And in search, inside the sheet (a toast's button lies under it).
    await page.getByRole("button", { name: "Search to add" }).click();
    const search = page.getByRole("dialog", { name: "Search to add" });
    await search.getByRole("searchbox").fill(bundles[3]!.serial);
    await search.getByRole("button", { name: /add/i }).first().click();
    await expect(askUnknown(page)).toBeVisible();
    await look(page, "search-question", width);
    await askUnknown(page).click();
    await expect.poll(async () => (await query<{ items: unknown[] }>(page, "dispatch.getDispatch", { id: d.id })).items.length).toBe(4);
    await page.keyboard.press("Escape");

    // Undo after Remove puts it back with no second question.
    await page.getByRole("button", { name: new RegExp(`Remove.*${bundles[0]!.serial}`) }).first().click();
    await expect.poll(async () => (await query<{ items: unknown[] }>(page, "dispatch.getDispatch", { id: d.id })).items.length).toBe(3);
    await page.getByRole("button", { name: "Undo" }).click();
    await expect.poll(async () => (await query<{ items: unknown[] }>(page, "dispatch.getDispatch", { id: d.id })).items.length).toBe(4);

    // The plant's own dies, packed with no copy named: a copy of each turns out to be a customer's with no name.
    const loose = async (code: string) => {
      const die = await p.section(code);
      const made = await call<{ bundles: { serial: string }[] }>(page, "bundle.createReceipt", { dieId: die.id, unit: "pcs", source: "plant_stock", locationId: p.yardId, rows: [bundleRow] });
      return { die, serial: made.bundles[0]!.serial, mark: () => call(page, "dieInstance.create", { sectionId: die.id, ownerUnknown: true, status: "available" }) };
    };
    const [early, late] = [await loose("SU400"), await loose("SU500")];
    const load = await call<{ id: string }>(page, "dispatch.create", { customerId: p.customer.id, vehicleNo: "GJ05AB1234" });
    const added = await call<{ added: string[] }>(page, "dispatch.scan", { id: load.id, serials: [early.serial, late.serial] });
    expect(added.added).toHaveLength(2);
    await early.mark();

    // Edit details: another customer. It asks; one tap saves.
    await page.goto(`/dispatch/${load.id}`);
    await page.getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Edit details" }).click();
    const edit = page.getByRole("dialog", { name: "Edit details" });
    // The menu gives focus back to its button once it has closed; typing before then lands nowhere.
    await expect(page.getByRole("menu")).toHaveCount(0);
    const customerBox = edit.getByRole("combobox", { name: "Customer" });
    await expect(customerBox).not.toHaveValue("");
    // A tap selects the old name, so typing replaces it.
    await customerBox.click();
    await expect(customerBox).toBeFocused();
    await page.keyboard.type("KD Extrusion");
    await expect(customerBox).toHaveValue("KD Extrusion");
    await page.getByRole("option", { name: /KD Extrusion/ }).click();
    await edit.getByRole("button", { name: "Save details" }).click();
    await expect(edit.getByText(`${early.serial}: the die belongs to a customer whose name isn't filled in. Send it to KD Extrusion anyway?`)).toBeVisible();
    await expect(askUnknown(page)).toBeInViewport();
    await look(page, "customer-question", width);
    await askUnknown(page).click();
    await expect(edit).toHaveCount(0);

    // Dispatch: only the bundle nobody was asked about yet.
    await late.mark();
    await page.getByRole("button", { name: "Dispatch", exact: true }).click();
    const send = page.getByRole("dialog").filter({ has: page.getByTestId("confirm-dispatch") });
    await send.getByTestId("confirm-dispatch").click();
    await expect(send.getByText(`${late.serial}: the die belongs to a customer whose name isn't filled in. Send it to KD Extrusion anyway?`)).toBeVisible();
    await expect(askUnknown(page)).toBeInViewport();
    await look(page, "dispatch-question", width);
    await askUnknown(page).click();
    await expect.poll(async () => (await query<{ dispatch: { status: string } }>(page, "dispatch.getDispatch", { id: load.id })).dispatch.status).toBe("completed");

    // The dies to name, in one list.
    await page.goto("/dies?owner=unnamed");
    await expect(page.getByTestId("owner-to-fill")).toHaveCount(3);
    await look(page, "dies-owner-to-fill", width);
  });
}
