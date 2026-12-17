import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

import { addPlantMember, freshPlant, signInPlant, type FreshPlant } from "./helpers/fresh-plant";
import { API_URL, WEB_ORIGIN } from "./helpers/ports";
import { expectNoClippedText, expectNoHorizontalScroll } from "../helpers/layout-guards";

/**
 * Adding a die from the press when orrn has no record of it (`settings.dieRoom.floorOnboarding`). Each
 * width runs in a plant of its own: the setting is plant-wide and the demo plant is shared. The press
 * operator's taps are counted through `tap`: two from the locked station to a run that can start.
 */

const WIDTHS = [375, 820, 1280] as const;

async function call<T>(page: Page, kind: "query" | "mutation", path: string, input: unknown): Promise<T> {
  const req = page.context().request;
  const headers = { origin: WEB_ORIGIN };
  const res = kind === "query" ? await req.get(`${API_URL}/trpc/${path}?input=${encodeURIComponent(JSON.stringify(input))}`, { headers }) : await req.post(`${API_URL}/trpc/${path}`, { headers, data: input });
  expect(res.ok(), `${path} returned ${res.status()}: ${await res.text()}`).toBe(true);
  return (await res.json()).result.data as T;
}

/** A section nobody has a die for, one press and `n` released runs, made by the plant's owner. */
async function plantWithRuns(page: Page, plant: FreshPlant, n: number) {
  await signInPlant(page, plant, "owner");
  const code = `7${Date.now().toString().slice(-5)}`;
  const section = await call<{ id: string }>(page, "mutation", "die.create", {
    series: "PATTI",
    sectionCode: code,
    name: "Test patti",
    weightMinG: 2400,
    weightMaxG: 2600,
    thicknessMm: 1.2,
    widthMm: 25,
    status: "active",
  });
  const line = await call<{ id: string }>(page, "mutation", "press.lines.create", { code: "P1", name: "Press 1", sortOrder: 1 });
  const runs: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const start = Date.now();
    const plan = await call<{ id: string }>(page, "mutation", "plans.create", { pressLineId: line.id, windowStart: start, windowEnd: start + 3_600_000, purpose: "sample", dies: [{ sectionId: section.id, lines: [] }] });
    runs.push((await call<{ runs: { id: string }[] }>(page, "mutation", "plans.release", { id: plan.id })).runs[0]!.id);
  }
  return { code, sectionId: section.id, runs };
}

async function expectClean(page: Page, tag: string, scope = "main#main") {
  await page.evaluate(async () => {
    const finite = document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.all(finite.map((a) => a.finished.catch(() => undefined)));
  });
  if (process.env.DR_SHOTS) await page.screenshot({ path: `${process.env.DR_SHOTS}/floor__${page.viewportSize()?.width}__${tag}.png`, animations: "disabled" });
  await expectNoHorizontalScroll(page);
  await expectNoClippedText(page, scope);
  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).exclude(".TanStackRouterDevtools").exclude("[class*='tsqd-']").exclude("[data-sonner-toaster]").analyze();
  expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => ({ id: v.id, at: v.nodes.slice(0, 4).map((x) => x.target.join(" ")) }))).toEqual([]);
}

async function open(page: Page, path: string) {
  await page.goto(path);
  await expect(page.locator("main#main h1")).toBeVisible({ timeout: 30_000 });
}

test.setTimeout(180_000);

for (const width of WIDTHS) {
  test(`at ${width}: the press adds a missing die in two taps and the run can start; the die room checks it later`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    const plant = await freshPlant("Floor");
    await addPlantMember(plant, "press");
    const made = await plantWithRuns(page, plant, 1);
    const run = `/press/runs/${made.runs[0]}`;

    // Off (the default): the station waits for the die room as before.
    await signInPlant(page, plant, "press");
    await open(page, run);
    await expect(page.getByTestId("floor-add-open")).toHaveCount(0);

    // The owner switches it on, on the die room page.
    await signInPlant(page, plant, "owner");
    await open(page, "/dies");
    const setting = page.getByTestId("floor-add-setting");
    await setting.getByRole("checkbox").click();
    await expect(setting.getByRole("checkbox")).toBeChecked();
    await expect.poll(async () => (await call<{ dieRoom: { floorOnboarding: boolean } }>(page, "query", "company.getSettings", null)).dieRoom.floorOnboarding).toBe(true);
    await expectClean(page, "setting");

    // The press operator.
    await signInPlant(page, plant, "press");
    await open(page, run);
    let taps = 0;
    const tap = async (what: Locator) => {
      taps += 1;
      await what.click();
    };
    await expect(page.getByTestId("floor-add-open")).toBeVisible();
    await expectClean(page, "station-locked");
    await tap(page.getByTestId("floor-add-open"));
    const confirm = page.getByTestId("floor-add-confirm");
    await expect(confirm).toContainText(`${made.code}-1`);
    await expect(page.getByTestId("floor-ideal")).toBeVisible();
    await expectClean(page, "sheet", "[role='dialog']");
    await tap(confirm);
    await expect(page.getByTestId("floor-add-sheet")).toHaveCount(0);
    expect(taps).toBe(2);
    await expect(page.getByTestId("floor-add-open")).toHaveCount(0);
    const start = page.getByRole("button", { name: "Start", exact: true });
    await expect(start).toBeEnabled();
    await start.click();
    await expect.poll(async () => (await call<{ run: { status: string } }>(page, "query", "press.runs.get", { id: made.runs[0] })).run.status).toBe("running");

    // The die manager's list, later. Nothing waited for it.
    await signInPlant(page, plant, "owner");
    await open(page, "/dies");
    const list = page.getByTestId("floor-to-check");
    await expect(list).toContainText(`${made.code}-1`);
    await expectClean(page, "to-check");
    await list.getByRole("button", { name: `Mark checked: ${made.code}-1` }).click();
    await expect(list).toHaveCount(0);
  });
}
