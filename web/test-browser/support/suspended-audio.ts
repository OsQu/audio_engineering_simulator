import type { Page } from "@playwright/test";

/** Start every AudioContext suspended, as the browser's autoplay policy would before a gesture (headless
 *  Chromium doesn't enforce it). The page's latest context is kept at `window.benchAudio`. */
export async function suspendAudio(page: Page): Promise<void> {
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
}
