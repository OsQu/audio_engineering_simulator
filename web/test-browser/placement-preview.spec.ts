import { expect, type Page, test } from "@playwright/test";
import { elementCentre, openFixture, stageObject } from "./support/fixture-page";

// Graduated from the known-regression suite by Story 10.3: App owns the rack preview, so every mounted
// occupant resolves through the previewed rack before the drag commits.
test("populated rack drag moves the occupant before release", async ({ page }) => {
  await openFixture(page, "rack-drag");

  const rack = stageObject(page, "fixture-rack");
  const occupant = stageObject(page, "fixture-compressor");
  const rackBox = await rack.boundingBox();
  const before = await occupant.boundingBox();
  if (!rackBox || !before) throw new Error("rack-drag fixture did not render");

  await page.mouse.move(rackBox.x + 2, rackBox.y + 2);
  await page.mouse.down();
  await page.mouse.move(rackBox.x + 160, rackBox.y + 40);
  const during = await occupant.boundingBox();
  await page.mouse.up();

  expect(during?.x).toBeGreaterThan(before.x + 100);
});

/** Press, wobble within the click threshold, release. */
async function wobblyClick(page: Page, at: { x: number; y: number }): Promise<void> {
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x + 2, at.y + 1);
  await page.mouse.up();
}

test("clicking racked or off-grid gear leaves it where it stands", async ({ page }) => {
  await openFixture(page, "rear-rack");
  for (const id of ["fixture-compressor", "off-grid-source"]) {
    const device = stageObject(page, id);
    const before = await device.boundingBox();
    const centre = await elementCentre(device);
    await page.mouse.click(centre.x, centre.y);
    await wobblyClick(page, centre);
    await expect(device).not.toHaveClass(/dragging/);
    expect(await device.boundingBox()).toEqual(before);
  }
});

test("a unit dragged out of a rear-facing rack keeps showing its rear", async ({ page }) => {
  await openFixture(page, "rear-rack");
  const unit = stageObject(page, "fixture-compressor");
  const face = unit.locator("[data-face-side]");
  await expect(face).toHaveAttribute("data-face-side", "back");

  const rackBox = await stageObject(page, "fixture-rack").boundingBox();
  const start = await elementCentre(unit);
  if (!rackBox) throw new Error("rear-rack fixture did not render");
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x - rackBox.width * 1.2, start.y, { steps: 5 });
  await expect(unit).toHaveClass(/dragging/);
  await expect(face).toHaveAttribute("data-face-side", "back");
  await page.mouse.up();

  await expect(unit).not.toHaveClass(/dragging/);
  await expect(face).toHaveAttribute("data-face-side", "back");
  const after = await unit.boundingBox();
  expect((after?.x ?? Infinity) + (after?.width ?? 0)).toBeLessThan(rackBox.x);
});

test("clicking a workbench device leaves it where it stands", async ({ page }) => {
  await page.goto("/devices/synth_voice");
  await expect(page.locator('[data-geometry="current"]').first()).toBeAttached({ timeout: 15000 });
  const dut = stageObject(page, "dev");
  const before = await dut.boundingBox();
  if (!before) throw new Error("bench DUT did not render");

  // The group's top-left corner is bare chassis: no control or socket claims the press.
  const corner = { x: before.x + 6, y: before.y + 6 };
  await wobblyClick(page, corner);
  expect(await dut.boundingBox()).toEqual(before);

  // The same press does move the device once it travels, so the click above was a device press.
  await page.mouse.move(corner.x, corner.y);
  await page.mouse.down();
  await page.mouse.move(corner.x + 60, corner.y + 30, { steps: 3 });
  await page.mouse.up();
  const moved = await dut.boundingBox();
  expect(moved?.x).toBeCloseTo(before.x + 60, 0);
});
