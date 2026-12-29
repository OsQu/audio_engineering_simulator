import type { Page } from "@playwright/test";

/** What happens to structural edits on their way to the real worklet: delivered, held back (the engine
 *  looks busy, then silent), or corrupted so that the engine rejects them. */
export type TransportMode = "deliver" | "hold" | "corrupt";

interface Transport {
  mode: TransportMode;
  held: (() => void)[];
}
type TransportWindow = Window & { patchTransport: Transport };

/** Intercept `loadPatch` messages. Call before navigating. */
export async function interceptPatches(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const transport: Transport = { mode: "deliver", held: [] };
    (window as unknown as TransportWindow).patchTransport = transport;
    const native = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (message, ...rest: unknown[]) {
      const post = (m: unknown) => Reflect.apply(native, this, [m, ...rest]);
      if (message?.type !== "loadPatch" || transport.mode === "deliver") return post(message);
      if (transport.mode === "hold") {
        transport.held.push(() => post(message));
        return;
      }
      const output = { device: "no-such-device", port: 0 };
      post({ ...message, patch: { ...message.patch, output } });
    };
  });
}

export const setTransport = (page: Page, mode: TransportMode): Promise<void> =>
  page.evaluate((m) => {
    (window as unknown as TransportWindow).patchTransport.mode = m;
  }, mode);

/** Deliver everything held back, and whatever follows. */
export const releasePatches = (page: Page): Promise<void> =>
  page.evaluate(() => {
    const { patchTransport } = window as unknown as TransportWindow;
    patchTransport.mode = "deliver";
    for (const post of patchTransport.held.splice(0)) post();
  });
