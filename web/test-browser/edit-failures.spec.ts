// Structural edits that don't go through: refused while the engine is busy, rejected by it, or never
// answered. Nothing the user was holding is lost, and both views say what happened outside any menu.
import { expect, type Page, test } from "@playwright/test";
import type { FixtureEngineMode, TestSceneSession } from "../src/testing/test-session.svelte";
import { jack, objectChrome, openFixture, stageObject } from "./support/fixture-page";
import { interceptPatches, releasePatches, setTransport } from "./support/worklet-transport";

const SOURCE = "matrix-source:output:0";
const SINK = "matrix-sink:input:0";

type FixtureWindow = Window & { fixtureSession: TestSceneSession };

const cables = (page: Page) => page.locator("path.cable-core");
const banner = (page: Page) => page.getByText(/Patching from/);
const notice = (page: Page) => page.locator("[data-edit-notice]");
const action = (page: Page, name: string) => notice(page).getByRole("button", { name });
const setEngine = (page: Page, mode: FixtureEngineMode) =>
  page.evaluate((m) => {
    (window as unknown as FixtureWindow).fixtureSession.engineMode = m;
  }, mode);
const finishPending = (page: Page) =>
  page.evaluate(() => (window as unknown as FixtureWindow).fixtureSession.finishPending());

async function addFirstDevice(page: Page): Promise<void> {
  await page.locator("summary", { hasText: "+ Add" }).click();
  await page.locator(".add-chip").first().click();
}
async function connect(page: Page, how: "click" | "drag"): Promise<void> {
  if (how === "drag") return jack(page, SOURCE).dragTo(jack(page, SINK));
  await jack(page, SOURCE).click();
  await jack(page, SINK).click();
}

test.describe("studio", () => {
  for (const how of ["click", "drag"] as const) {
    test(`a cable finished by ${how} while the engine is busy stays held`, async ({ page }) => {
      await openFixture(page, "patch-matrix");
      const before = await page.locator("[data-stage-object]").count();
      await setEngine(page, "busy");
      await addFirstDevice(page);
      await connect(page, how);

      await expect(cables(page)).toHaveCount(0);
      await expect(banner(page)).toBeVisible();
      await expect(page.locator("[data-patch-reason]")).toHaveText(/still applying/);
      await expect(notice(page).filter({ hasText: "connect cable" })).toContainText("still held");

      await setEngine(page, "accept");
      await finishPending(page);
      await expect(page.locator("[data-stage-object]")).toHaveCount(before + 1);
      await jack(page, SINK).click();
      await expect(cables(page)).toHaveCount(1);
      await expect(banner(page)).toHaveCount(0);
      await expect(notice(page)).toHaveCount(0);
    });
  }

  test("a rejected cable stays held and can be retried", async ({ page }) => {
    await openFixture(page, "patch-matrix");
    await setEngine(page, "reject");
    await connect(page, "click");
    await expect(banner(page)).toBeVisible();
    await expect(notice(page)).toContainText("fixture engine refused the patch");
    await expect(cables(page)).toHaveCount(0);

    await setEngine(page, "accept");
    await action(page, "Retry").click();
    await expect(cables(page)).toHaveCount(1);
    await expect(banner(page)).toHaveCount(0); // connected, so nothing is held any more
    await expect(notice(page)).toHaveCount(0);
  });

  test("a rejected cable can be completed by hand after dismissing the notice", async ({
    page,
  }) => {
    await openFixture(page, "patch-matrix");
    await setEngine(page, "reject");
    await connect(page, "drag");
    await action(page, "Dismiss").click();
    await expect(notice(page)).toHaveCount(0);
    await expect(banner(page)).toBeVisible();

    await setEngine(page, "accept");
    await jack(page, SINK).click();
    await expect(cables(page)).toHaveCount(1);
  });

  test("a rejection doesn't displace a newer pick", async ({ page }) => {
    await openFixture(page, "patch-matrix");
    await setEngine(page, "busy");
    await connect(page, "click");
    await jack(page, "matrix-other:output:0").click();
    const held = await banner(page).textContent();
    await page.evaluate(() => {
      const { fixtureSession } = window as unknown as FixtureWindow;
      const { outcome } = fixtureSession.topology;
      if (outcome.kind !== "submitting") throw new Error("nothing in flight");
      const reply = fixtureSession as unknown as {
        receiveTopology(kind: string, transaction: unknown, rest: { message: string }): void;
      };
      reply.receiveTopology("rejected", outcome.request, { message: "no" });
    });
    await expect(action(page, "Retry")).toBeVisible();
    expect(await banner(page).textContent()).toBe(held);
  });

  test("an unanswered edit offers recovery", async ({ page }) => {
    await openFixture(page, "patch-matrix");
    await setEngine(page, "busy");
    await connect(page, "click");
    await expect(action(page, "Recover")).toBeVisible({ timeout: 8_000 }); // the 5 s deadline
    await setEngine(page, "accept");
    await action(page, "Recover").click();
    await expect(cables(page)).toHaveCount(1);
    await expect(notice(page)).toHaveCount(0);
  });

  test("a failed ejection is reported", async ({ page }) => {
    await openFixture(page, "rack-hover");
    await stageObject(page, "fixture-compressor").hover();
    const eject = objectChrome(page, "fixture-compressor").getByLabel("eject from rack");
    await expect(eject).toBeVisible();
    await page.evaluate(() => {
      const { scene } = (window as unknown as FixtureWindow).fixtureSession;
      scene.ui.spaces[0].room.width = 100; // narrower than the unit: nowhere to put it
    });
    await eject.dispatchEvent("click");
    await expect(notice(page)).toContainText("no free space");
    await action(page, "Dismiss").click();
    await expect(notice(page)).toHaveCount(0);
  });
});

test.describe("workbench", () => {
  const deviceTitle = (page: Page) => page.locator('[data-stage-object="dev"] .dev-name');
  const devices = (page: Page) => page.locator("[data-stage-object]");
  const route = (page: Page, path: string) =>
    page.evaluate((to) => {
      history.pushState({}, "", to);
      dispatchEvent(new PopStateEvent("popstate"));
    }, path);

  test.beforeEach(async ({ page }) => {
    await interceptPatches(page);
    await page.goto("/devices/scarlett_8i6");
    await expect(deviceTitle(page)).toHaveText("Scarlett 8i6", { timeout: 30_000 });
  });

  test("a device routed to while the engine is busy loads once it is free", async ({ page }) => {
    await setTransport(page, "hold");
    await addFirstDevice(page);
    await route(page, "/devices/speaker");
    await expect(page.locator("header .name")).not.toHaveText("Scarlett 8i6");
    await expect(deviceTitle(page)).toHaveText("Scarlett 8i6");
    await releasePatches(page);
    await expect(deviceTitle(page)).not.toHaveText("Scarlett 8i6");
    await expect(page).toHaveURL(/\/devices\/speaker\?s=/);
  });

  test("a rejected load is reported, and the old bench isn't saved under the new URL", async ({
    page,
  }) => {
    await setTransport(page, "corrupt");
    await route(page, "/devices/speaker");
    await expect(action(page, "Retry")).toBeVisible();
    await page.waitForTimeout(600); // twice the URL write's debounce
    expect(new URL(page.url()).search).toBe("");
    await setTransport(page, "deliver");
    await action(page, "Retry").click();
    await expect(deviceTitle(page)).not.toHaveText("Scarlett 8i6");
    await expect(notice(page)).toHaveCount(0);
  });

  test("an unanswered edit offers recovery", async ({ page }) => {
    const before = await devices(page).count();
    await setTransport(page, "hold");
    await addFirstDevice(page);
    await expect(action(page, "Recover")).toBeVisible({ timeout: 8_000 }); // the 5 s deadline
    await setTransport(page, "deliver");
    await action(page, "Recover").click();
    await expect(devices(page)).toHaveCount(before + 1);
    await expect(notice(page)).toHaveCount(0);
  });
});
