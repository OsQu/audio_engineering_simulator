import type { Page } from "@playwright/test";

interface Faults {
  /** Fail the worklet module's load, as a network failure would. */
  failLoad: boolean;
  contexts: AudioContext[];
  workersCreated: number;
  liveWorkers: Set<Worker>;
}
type FaultWindow = Window & { engineFaults: Faults };

/** Appended to the production processor: creating a `crash-switch` node makes `process` throw. */
const CRASH_SWITCH = `
const { process: renderQuantum } = SceneProcessor.prototype;
SceneProcessor.prototype.process = function (...args) {
  if (globalThis.crashEngine) throw new Error("forced crash");
  return renderQuantum.apply(this, args);
};
registerProcessor("crash-switch", class extends AudioWorkletProcessor {
  constructor() {
    super();
    globalThis.crashEngine = true;
  }
  process() { return false; }
});`;

/** Count what each engine holds in the browser, and let the test break it. Call before navigating. */
export async function trackEngines(page: Page, { failLoad = false } = {}): Promise<void> {
  await page.addInitScript(
    ({ fail, crashSwitch }) => {
      const faults: Faults = {
        failLoad: fail,
        contexts: [],
        workersCreated: 0,
        liveWorkers: new Set(),
      };
      (window as unknown as FaultWindow).engineFaults = faults;

      const NativeContext = window.AudioContext;
      window.AudioContext = class extends NativeContext {
        constructor(options?: AudioContextOptions) {
          super(options);
          faults.contexts.push(this);
        }
      };

      const NativeWorker = window.Worker;
      window.Worker = class extends NativeWorker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options);
          faults.workersCreated++;
          faults.liveWorkers.add(this);
        }
        terminate(): void {
          super.terminate();
          faults.liveWorkers.delete(this);
        }
      };

      const addModule = AudioWorklet.prototype.addModule;
      AudioWorklet.prototype.addModule = async function (url, options) {
        if (faults.failLoad) throw new DOMException("forced load failure", "AbortError");
        const source = await fetch(url).then((response) => response.text());
        const blob = new Blob([source, crashSwitch], { type: "text/javascript" });
        await addModule.call(this, URL.createObjectURL(blob), options);
      };
    },
    { fail: failLoad, crashSwitch: CRASH_SWITCH },
  );
}

export const setLoadFailure = (page: Page, fail: boolean): Promise<void> =>
  page.evaluate((f) => {
    (window as unknown as FaultWindow).engineFaults.failLoad = f;
  }, fail);

/** Make the newest engine throw in its next render quantum. */
export const crashEngine = (page: Page): Promise<void> =>
  page.evaluate(() => {
    const context = (window as unknown as FaultWindow).engineFaults.contexts.at(-1);
    if (!context) throw new Error("no engine to crash");
    new AudioWorkletNode(context, "crash-switch");
  });

/** The state of every context created so far, and the storage workers created and still alive. */
export const engineUsage = (page: Page) =>
  page.evaluate(() => {
    const { contexts, workersCreated, liveWorkers } = (window as unknown as FaultWindow)
      .engineFaults;
    return {
      contexts: contexts.map((c) => c.state),
      workersCreated,
      workersLive: liveWorkers.size,
    };
  });
