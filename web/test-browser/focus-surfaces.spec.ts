// Every focus surface, opened in the real app: a surface that throws while mounting (a bound widget with
// no DeviceHandle, say) leaves the click doing nothing, which no source-scanning unit test can see. The
// sweeps walk the live catalog, so a new device or surface is covered without editing this file.
import { expect, type Locator, type Page, test } from "@playwright/test";
import { DEDICATED_FOCUS_TYPES } from "../src/focus";
import { cameraSettled, objectChrome, stageObject } from "./support/fixture-page";

const GUITARS = ["electric_guitar", "acoustic_guitar"];

function collectPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

/** Hover a device and open its focus surface; `null` when the device offers none. */
async function openFocus(page: Page, id: string): Promise<Locator | null> {
  await stageObject(page, id).hover();
  const open = objectChrome(page, id).getByRole("button", { name: /^open / });
  if ((await open.count()) === 0) return null;
  await open.click();
  return page.getByRole("dialog");
}

/** The surface mounted: its slot holds the component's own elements, not just the view's wrappers. */
async function expectRendered(surface: Locator, typeId: string): Promise<void> {
  const control = surface.locator("[data-face-instance]").locator("button, input, select, [role]");
  await expect(control.first(), `${typeId} drew nothing`).toBeAttached({ timeout: 5000 });
}

async function openBench(page: Page, typeId: string): Promise<void> {
  await page.goto(`/devices/${typeId}`);
  await expect(page.locator(".head .muted")).toHaveText(typeId, { timeout: 30_000 });
  await expect(stageObject(page, "dev")).toBeVisible();
}

async function startStudio(page: Page): Promise<void> {
  await page.addInitScript(() => localStorage.clear());
  await page.goto("/");
  await page.getByRole("button", { name: /start/i }).click();
  await expect(page.locator("summary", { hasText: "+ Add" })).toBeVisible({ timeout: 30_000 });
}

const paletteChips = (page: Page): Locator => page.locator(".palette .add-chip:not(.rack)");

/** Add the palette's `index`th device to the studio and return its new stage-object id. */
async function addToStudio(page: Page, index: number): Promise<string> {
  const ids = () =>
    page
      .locator("[data-stage-object]")
      .evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.stageObject ?? ""));
  const before = await ids();
  await page.locator("summary", { hasText: "+ Add" }).click();
  await paletteChips(page).nth(index).click();
  const added = async () => (await ids()).filter((id) => !before.includes(id));
  await expect.poll(added, { timeout: 10_000 }).toHaveLength(1);
  await cameraSettled(page);
  return (await added())[0];
}

test("every focus surface opens on the workbench without a page error", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectPageErrors(page);
  await page.goto("/devices");
  await expect(page.locator(".index .dev").first()).toBeVisible({ timeout: 30_000 });
  const typeIds = await page.locator(".index .dev .muted").allTextContents();

  const opened: string[] = [];
  for (const typeId of typeIds) {
    await test.step(typeId, async () => {
      await openBench(page, typeId);
      const surface = await openFocus(page, "dev");
      if (surface) {
        opened.push(typeId);
        expect(errors, typeId).toEqual([]);
        await expectRendered(surface, typeId);
      }
      expect(errors, typeId).toEqual([]);
    });
  }
  expect(opened).toEqual(expect.arrayContaining([...DEDICATED_FOCUS_TYPES]));
});

test("every focus surface opens in the studio without a page error", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = collectPageErrors(page);
  await startStudio(page);
  const count = await paletteChips(page).count();

  const opened: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = await addToStudio(page, i);
    const typeId = id.replace(/-[a-z0-9]+$/, ""); // drop the instance suffix
    await test.step(typeId, async () => {
      const surface = await openFocus(page, id);
      if (surface) {
        opened.push(typeId);
        expect(errors, typeId).toEqual([]);
        await expectRendered(surface, typeId);
        await surface.getByRole("button", { name: /^close / }).click();
      }
      await stageObject(page, id).hover();
      await objectChrome(page, id).getByRole("button", { name: "remove device" }).click();
      await expect(stageObject(page, id)).toHaveCount(0);
      expect(errors, typeId).toEqual([]);
    });
  }
  expect(opened).toEqual(expect.arrayContaining([...DEDICATED_FOCUS_TYPES]));
});

/** Pick another preset on the open focus surface; the device's own faceplate must follow it. */
async function changePreset(page: Page, id: string): Promise<void> {
  const surface = await openFocus(page, id);
  if (!surface) throw new Error(`${id} offers no focus surface`);
  const select = surface.getByRole("combobox");
  const before = await select.inputValue();
  const values = await select
    .locator("option")
    .evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value));
  const next = values.find((value) => value !== before);
  if (next === undefined) throw new Error(`${id} has only one preset`);
  await select.selectOption(next);
  // The scene commits only once the engine has accepted the rebuild, and both faces render the scene.
  // The bench may draw the device's front face in more than one pane, so take the first.
  const faceplate = stageObject(page, id).getByRole("combobox", { includeHidden: true }).first();
  await expect(faceplate).toHaveValue(next, { timeout: 15_000 });
  await expect(select).toHaveValue(next);
}

for (const typeId of GUITARS) {
  test(`${typeId} changes preset from its workbench focus surface`, async ({ page }) => {
    const errors = collectPageErrors(page);
    await openBench(page, typeId);
    await changePreset(page, "dev");
    expect(errors).toEqual([]);
  });

  test(`${typeId} changes preset from its studio focus surface`, async ({ page }) => {
    const errors = collectPageErrors(page);
    await startStudio(page);
    const names = await paletteChips(page).allTextContents();
    const name = typeId === "electric_guitar" ? /electric/i : /acoustic/i;
    const id = await addToStudio(
      page,
      names.findIndex((text) => name.test(text)),
    );
    await changePreset(page, id);
    expect(errors).toEqual([]);
  });
}

test("the DAW takes tracks up to the limit in the computer's descriptor", async ({ page }) => {
  // A computer already at 63 tracks, one below the limit.
  const device = { id: "dev", typeId: "computer", config: [{ key: "track_count", value: 63 }] };
  await page.goto("/__test__/studio/none");
  const query = await page.evaluate(async (dev) => {
    const store = "/src/scene-store.ts";
    const url = "/src/url-scene.ts";
    const { SCHEMA_VERSION, defaultTrack } = await import(store);
    const { encodeScene } = await import(url);
    return encodeScene({
      schemaVersion: SCHEMA_VERSION,
      ui: {
        spaces: [],
        racks: [],
        placements: {},
        portals: {},
        tracks: { dev: Array.from({ length: 63 }, (_, i) => defaultTrack(i, 2)) },
      },
      patch: {
        devices: [dev, { id: "spk", typeId: "speaker" }],
        connections: [],
        output: { device: "spk", port: 0 },
      },
    });
  }, device);
  await page.goto(`/devices/computer?s=${query}`);
  await expect(stageObject(page, "dev")).toBeVisible({ timeout: 30_000 });
  const mixer = await openFocus(page, "dev");
  const add = mixer?.getByRole("button", { name: "Add track" });
  if (!add) throw new Error("the computer opened no mixer");
  await expect(add).toBeEnabled();
  await add.click();
  await expect(add).toBeDisabled();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("the 8i6's routes can be removed and added back", async ({ page }) => {
  await openBench(page, "scarlett_8i6");
  const surface = await openFocus(page, "dev");
  if (!surface) throw new Error("the 8i6 opened no focus surface");
  const routes = surface.locator(".route");
  await expect(routes.first()).toBeVisible();
  const before = await routes.count();
  await routes
    .first()
    .getByRole("button", { name: /^Remove route/ })
    .click();
  await expect(routes).toHaveCount(before - 1);
  await surface.getByRole("button", { name: "Add route" }).click();
  await expect(routes).toHaveCount(before);
});
