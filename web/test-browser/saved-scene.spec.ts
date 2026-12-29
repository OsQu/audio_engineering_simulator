// Recovery from a scene that can't be used: the studio and the bench come up on a working scene with a
// message, the stored save survives until the user saves, and a failed save says so. Real worklet.
import { expect, type Page, test } from "@playwright/test";
import type { Scene } from "../src/scene-store";
import type { TestSceneSession } from "../src/testing/test-session.svelte";
import { crashEngine, engineUsage, setLoadFailure, trackEngines } from "./support/engine-faults";
import { openFixture } from "./support/fixture-page";

const KEY = "aes.scene";
/** A page that never reads the saved scene, for building one and seeding storage. */
const NEUTRAL_PAGE = "/__test__/studio/none";

/** The default scene, built in the page: Node can't load the JSON its module imports. */
async function defaultScene(page: Page): Promise<Scene> {
  await page.goto(NEUTRAL_PAGE);
  return page.evaluate(async () => {
    const path = "/src/scene-store.ts";
    return ((await import(path)) as { defaultScene: () => Scene }).defaultScene();
  });
}

const urlSafeBase64 = (scene: Scene): string =>
  Buffer.from(JSON.stringify(scene)).toString("base64url");

const seedSave = (page: Page, raw: string): Promise<void> =>
  page.evaluate(([key, value]) => localStorage.setItem(key, value), [KEY, raw]);

const stored = (page: Page): Promise<string | null> =>
  page.evaluate((key) => localStorage.getItem(key), KEY);

async function start(page: Page): Promise<void> {
  await page.getByRole("button", { name: /start/i }).click();
  await expect(page.locator("summary", { hasText: "+ Add" })).toBeVisible({ timeout: 15000 });
}

async function sceneMenu(page: Page, item: "save" | "load"): Promise<void> {
  await page.locator("summary", { hasText: "Scene" }).click();
  await page.getByRole("button", { name: item, exact: true }).click();
}

/** The engine still answers: it accepts an edit. */
async function expectEngineAlive(page: Page): Promise<void> {
  const before = await page.locator("[data-stage-object]").count();
  await page.locator("summary", { hasText: "+ Add" }).click();
  await page.locator(".add-chip").first().click();
  await expect(page.locator("[data-stage-object]")).toHaveCount(before + 1, { timeout: 10000 });
}

/** A scene of the right shape whose synth cable has a resistance no cable can have. */
async function badCable(page: Page): Promise<Scene> {
  const scene = await defaultScene(page);
  // A room of its own, so falling back also has to leave it.
  scene.ui.spaces = [{ ...scene.ui.spaces[0], id: "attic", name: "Attic" }];
  for (const placement of Object.values(scene.ui.placements)) placement.space = "attic";
  scene.patch.connections[1].cable = { resistanceOhms: -1, capacitanceFarads: 0 };
  return scene;
}

test("an unreadable save opens the default scene and is kept until the user saves", async ({
  page,
}) => {
  const { schemaVersion } = await defaultScene(page);
  const raw = JSON.stringify({ schemaVersion, ui: {}, patch: {} });
  await seedSave(page, raw);
  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText("scene.ui.spaces");
  await start(page);
  await expect(page.locator("[data-stage-object]")).toHaveCount(5);
  await expectEngineAlive(page);
  expect(await stored(page)).toBe(raw);

  await sceneMenu(page, "save");
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(JSON.parse((await stored(page)) ?? "").patch.devices).toHaveLength(6);
});

test("a save the engine refuses falls back to the default scene", async ({ page }) => {
  const raw = JSON.stringify(await badCable(page));
  await seedSave(page, raw);
  await page.goto("/");
  await start(page);
  await expect(page.getByRole("alert")).toContainText('cable "synth" port 0 -> "if" port 0');
  await expect(page.getByRole("button", { name: "Attic" })).toHaveCount(0);
  await expect(page.locator("[data-stage-object]")).toHaveCount(5);
  await expectEngineAlive(page);
  expect(await stored(page)).toBe(raw);
});

test("a crash after falling back recovers the default scene, not the bad save", async ({
  page,
}) => {
  await trackEngines(page);
  const raw = JSON.stringify(await badCable(page));
  await seedSave(page, raw);
  await page.goto("/");
  await start(page);
  const banner = page.getByRole("alert");
  const notice = page.locator("[data-edit-notice]");
  await expect(banner).toContainText("Your saved scene can't be used");
  await expect(notice).toHaveCount(0); // the fallback worked, so there is nothing to recover from
  await expect
    .poll(() => engineUsage(page))
    .toEqual({ contexts: ["closed", "running"], workersCreated: 2, workersLive: 1 });
  await expectEngineAlive(page);

  await crashEngine(page);
  await expect(notice).toContainText("crashed");
  await expect(banner).toContainText("Your saved scene can't be used");
  await notice.getByRole("button", { name: "Recover" }).click();
  await expect(notice).toHaveCount(0, { timeout: 15000 });
  await expect(page.locator("[data-stage-object]")).toHaveCount(6); // with the edit made since
  await expectEngineAlive(page);
  await expect
    .poll(() => engineUsage(page))
    .toEqual({ contexts: ["closed", "closed", "running"], workersCreated: 3, workersLive: 1 });
  expect(await stored(page)).toBe(raw);
});

test("a failed download isn't blamed on the save, which is still tried on the retry", async ({
  page,
}) => {
  await trackEngines(page, { failLoad: true });
  const good = await defaultScene(page);
  good.ui.spaces[0].name = "Attic";
  await seedSave(page, JSON.stringify(good));
  await page.goto("/");
  await page.getByRole("button", { name: /start/i }).click();
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);

  await setLoadFailure(page, false);
  await retry.click();
  await expect(page.getByRole("button", { name: "Attic" })).toBeVisible({ timeout: 15000 });
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("loading a bad save leaves the current scene playing", async ({ page }) => {
  const refused = JSON.stringify(await badCable(page));
  await page.goto("/");
  await start(page);
  await seedSave(page, "{oops");
  await sceneMenu(page, "load");
  const banner = page.getByRole("alert");
  await expect(banner).toContainText("isn't valid JSON");
  await expectEngineAlive(page);
  await banner.getByRole("button", { name: "Dismiss" }).click();
  await expect(banner).toHaveCount(0);

  await seedSave(page, refused);
  await sceneMenu(page, "load");
  const rejection = page.locator('[data-edit-notice="rejected"]');
  await expect(rejection).toContainText("resistance (ohms) is -1");
  await expect(banner).toHaveCount(0); // said once
  await rejection.getByRole("button", { name: "Dismiss" }).click();
  await expectEngineAlive(page);
});

test("a failed save tells the user", async ({ page }) => {
  await page.goto("/");
  await start(page);
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
  });
  await sceneMenu(page, "save");
  await expect(page.getByRole("alert")).toContainText("storage is full");
});

test("a bench URL that can't be used opens a fresh bench", async ({ page }) => {
  const { schemaVersion } = await defaultScene(page);
  const bench: Scene = {
    schemaVersion,
    ui: { spaces: [], racks: [], placements: {}, portals: {} },
    patch: {
      devices: [
        { id: "dev", typeId: "computer", config: [{ key: "track_count", value: 1e9 }] },
        { id: "spk", typeId: "speaker" },
      ],
      connections: [],
      output: { device: "spk", port: 0 },
    },
  };
  for (const [query, why] of [
    [urlSafeBase64(bench), 'config "track_count"'],
    ["garbage", "can't be read"],
  ]) {
    await page.goto(`/devices/computer?s=${query}`);
    await expect(page.getByRole("alert")).toContainText(why, { timeout: 15000 });
    await expect(page.getByLabel("monitored output")).toHaveValue("spk:0");
    // The fresh bench did load, so there is nothing left to report or to load by hand.
    await expect(page.locator("[data-edit-notice]")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Load / })).toHaveCount(0);
  }
});

test("a save whose rack shares a device's id opens the default scene", async ({ page }) => {
  const scene = await defaultScene(page);
  const { space, wall, facing, position } = { ...scene.ui.placements.synth };
  scene.ui.racks = [{ id: "synth", space, wall, facing, position, slots: 8 }];
  await seedSave(page, JSON.stringify(scene));
  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText('not "synth"');
  await start(page);
  await expect(page.locator("[data-stage-object]")).toHaveCount(5);
});

test("a save with gear that doesn't fit its rack is refused", async ({ page }) => {
  const scene = await defaultScene(page);
  const { space, wall, facing, position } = { ...scene.ui.placements.synth };
  scene.ui.racks = [{ id: "rack", space, wall, facing, position, slots: 8 }];
  scene.ui.placements.spk.rack = { id: "rack", uSlot: 0 }; // a speaker isn't rack gear
  const raw = JSON.stringify(scene);
  await seedSave(page, raw);
  await page.goto("/");
  await start(page);
  await expect(page.getByRole("alert")).toContainText('device "spk" doesn\'t fit');
  await expect(page.locator("[data-stage-object]")).toHaveCount(5);

  await page.getByRole("alert").getByRole("button", { name: "Dismiss" }).click();
  await sceneMenu(page, "load");
  await expect(page.getByRole("alert")).toContainText('device "spk" doesn\'t fit');
  await expectEngineAlive(page);
  expect(await stored(page)).toBe(raw);
});

test("a load that can't be submitted keeps the banner and the room", async ({ page }) => {
  await seedSave(page, JSON.stringify(await defaultScene(page)));
  await openFixture(page, "patch-matrix");
  const load = (mode: TestSceneSession["engineMode"]) =>
    page.evaluate((engineMode) => {
      const { fixtureSession } = window as unknown as { fixtureSession: TestSceneSession };
      fixtureSession.engineMode = engineMode;
      if (engineMode === "busy") fixtureSession.hotSwap();
      fixtureSession.notice = "something the user hasn't read";
      const submitted = fixtureSession.load();
      return { submitted, notice: fixtureSession.notice };
    }, mode);
  expect(await load("busy")).toEqual({
    submitted: false,
    notice: "something the user hasn't read",
  });
  await expect(page.locator("[data-edit-notice='failed']")).toContainText("load scene");
  await page.evaluate(() =>
    (window as unknown as { fixtureSession: TestSceneSession }).fixtureSession.finishPending(),
  );
  // The fixture's catalog doesn't know the saved gear; only the submission matters here.
  expect(await load("reject")).toEqual({ submitted: true, notice: "" });
});
