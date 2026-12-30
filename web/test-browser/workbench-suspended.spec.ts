// The workbench before the first gesture. The browser's autoplay policy keeps the AudioContext
// suspended, so no render quantum runs and a queued scene never installs; the bench must still show the
// requested device. Headless Chromium doesn't enforce that policy, so the context is suspended here.
import { expect, type Page, test } from "@playwright/test";

async function openSuspended(page: Page, path: string): Promise<void> {
  await page.addInitScript(() => {
    const Native = window.AudioContext;
    window.AudioContext = class extends Native {
      constructor(options?: AudioContextOptions) {
        super(options);
        (window as unknown as { benchAudio: AudioContext }).benchAudio = this;
        void this.suspend();
      }
    };
  });
  await page.goto(path);
  await expect(page.locator(".debug-drawer")).toBeVisible({ timeout: 30_000 });
}
const contextState = (page: Page) =>
  page.evaluate(() => (window as unknown as { benchAudio: AudioContext }).benchAudio.state);
const deviceTitle = (page: Page) => page.locator('[data-stage-object="dev"] .dev-name');
const stat = (page: Page, label: string) => page.locator(".debug .stat", { hasText: label });

test("the bench shows the requested device and its pins before any gesture", async ({ page }) => {
  await openSuspended(page, "/devices/scarlett_8i6");
  await expect(deviceTitle(page)).toHaveText("Scarlett 8i6");
  await expect(stat(page, "Monitoring")).toContainText("Scarlett 8i6 · Line Out 1");

  // Typing resumes audio, so pin first, then reload back into the suspended state.
  await page.getByLabel("filter watchable parameters").fill("gain 1");
  await page.locator(".results .pin").first().click();
  const pin = page.locator(".pins li");
  await expect(pin).toContainText("Scarlett 8i6 · Gain 1");
  await expect(pin).toContainText("+8.0 dB – +60.0 dB");
  await page.waitForURL(/\?s=/);
  await page.waitForTimeout(500); // the URL write is debounced by 300 ms

  await page.reload();
  await expect(pin).toContainText("Scarlett 8i6 · Gain 1", { timeout: 30_000 });
  await expect(deviceTitle(page)).toHaveText("Scarlett 8i6");
  expect(await contextState(page)).toBe("suspended");
});

test("signal-path latency follows the patched scene", async ({ page }) => {
  // The bootstrap synth has just the capture FIR: 160 / 384 kHz = 0.42 ms. The 8i6 adds its converters.
  await openSuspended(page, "/devices/scarlett_8i6");
  await expect(deviceTitle(page)).toHaveText("Scarlett 8i6");
  await expect(stat(page, "Signal-path latency")).not.toContainText("0.42");
  expect(await contextState(page)).toBe("suspended");
});
