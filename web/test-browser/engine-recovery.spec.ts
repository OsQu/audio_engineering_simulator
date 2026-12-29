// The engine that won't start, and the engine that dies: both views say why, and rebuild it in place from
// the scene the user has, leaving nothing of the old engine behind. Drives the production engine.
import { expect, type Page, test } from "@playwright/test";
import type { Scene } from "../src/scene-store";
import type { SceneSession } from "../src/session.svelte";
import { crashEngine, engineUsage, setLoadFailure, trackEngines } from "./support/engine-faults";
import { interceptPatches, setTransport } from "./support/worklet-transport";

const notice = (page: Page) => page.locator("[data-edit-notice]");
const action = (page: Page, name: string) => notice(page).getByRole("button", { name });
const devices = (page: Page) => page.locator("[data-stage-object]");
const startButton = (page: Page) => page.getByRole("button", { name: "▶ start" });

async function addFirstDevice(page: Page): Promise<void> {
  await page.locator("summary", { hasText: "+ Add" }).click();
  await page.locator(".add-chip").first().click();
}

const VIEWS = [
  {
    name: "studio",
    async open(page: Page) {
      await page.goto("/");
      await startButton(page).click();
    },
  },
  {
    name: "workbench",
    async open(page: Page) {
      await page.goto("/devices/speaker");
    },
  },
];

for (const { name, open } of VIEWS) {
  test.describe(name, () => {
    test("a failed start says why, tries once per attempt and can be retried", async ({ page }) => {
      await trackEngines(page, { failLoad: true });
      await open(page);
      await expect(notice(page)).toContainText("forced load failure");
      await page.waitForTimeout(500); // long enough for a start that re-triggers itself to show
      expect(await engineUsage(page)).toEqual({
        contexts: ["closed"],
        workersCreated: 1,
        workersLive: 0,
      });

      await action(page, "Try again").click();
      await expect.poll(async () => (await engineUsage(page)).workersCreated).toBe(2);
      await expect(notice(page)).toContainText("forced load failure");
      expect((await engineUsage(page)).workersLive).toBe(0);

      await setLoadFailure(page, false);
      await action(page, "Try again").click();
      await expect(devices(page).first()).toBeVisible({ timeout: 30_000 });
      await expect(notice(page)).toHaveCount(0);
      await expect
        .poll(() => engineUsage(page))
        .toEqual({
          contexts: ["closed", "closed", "running"],
          workersCreated: 3,
          workersLive: 1,
        });
    });

    test("a crash keeps the scene on screen and recovers in place", async ({ page }) => {
      await trackEngines(page);
      await open(page);
      await expect(devices(page).first()).toBeVisible({ timeout: 30_000 });
      const before = await devices(page).count();
      await addFirstDevice(page);
      await expect(devices(page)).toHaveCount(before + 1);

      await crashEngine(page);
      await expect(notice(page)).toContainText("crashed");
      await expect(devices(page)).toHaveCount(before + 1);
      await expect
        .poll(() => engineUsage(page))
        .toEqual({ contexts: ["closed"], workersCreated: 1, workersLive: 0 });

      await action(page, "Recover").click();
      await expect(notice(page)).toHaveCount(0, { timeout: 30_000 });
      await expect
        .poll(() => engineUsage(page))
        .toEqual({ contexts: ["closed", "running"], workersCreated: 2, workersLive: 1 });
      await expect(devices(page)).toHaveCount(before + 1);
      await addFirstDevice(page); // the rebuilt engine takes edits
      await expect(devices(page)).toHaveCount(before + 2);
    });

    test("an edit in flight at the crash is applied to the rebuilt engine", async ({ page }) => {
      await trackEngines(page);
      await interceptPatches(page);
      await open(page);
      await expect(devices(page).first()).toBeVisible({ timeout: 30_000 });
      if (name === "workbench") await expect(page).toHaveURL(/\?s=/); // the bench's own load is done
      const before = await devices(page).count();
      await setTransport(page, "hold");
      await addFirstDevice(page);
      await crashEngine(page);
      await expect(notice(page)).toContainText(/crashed.*add /, { timeout: 3_000 }); // before the 5 s deadline
      await expect(devices(page)).toHaveCount(before);

      await setTransport(page, "deliver");
      await action(page, "Recover").click();
      await expect(devices(page)).toHaveCount(before + 1, { timeout: 30_000 });
      await expect(notice(page)).toHaveCount(0);
    });
  });
}

test("a rejected edit can still be retried after a crash", async ({ page }) => {
  await trackEngines(page);
  await interceptPatches(page);
  await page.goto("/");
  await startButton(page).click();
  await expect(devices(page).first()).toBeVisible({ timeout: 30_000 });
  const before = await devices(page).count();
  await setTransport(page, "corrupt");
  await addFirstDevice(page);
  await expect(action(page, "Retry")).toBeVisible();

  await crashEngine(page);
  await expect(notice(page)).toContainText("crashed");
  await setTransport(page, "deliver");
  await action(page, "Recover").click();
  await expect(notice(page)).toContainText("rejected", { timeout: 30_000 });
  await action(page, "Retry").click();
  await expect(devices(page)).toHaveCount(before + 1);
  await expect(notice(page)).toHaveCount(0);
});

test("an engine that can't be built inside the worklet is a failed start too", async ({ page }) => {
  await trackEngines(page);
  await page.route("**/wasm_bindings_bg.wasm", (route) => route.fulfill({ body: "not wasm" }));
  await page.goto("/devices/speaker");
  await expect(notice(page)).toContainText(/couldn't start: .*WebAssembly/);
  await expect
    .poll(() => engineUsage(page))
    .toEqual({ contexts: ["closed"], workersCreated: 1, workersLive: 0 });

  await page.unroute("**/wasm_bindings_bg.wasm");
  await action(page, "Try again").click();
  await expect(devices(page).first()).toBeVisible({ timeout: 30_000 });
  await expect(notice(page)).toHaveCount(0);
});

test("a device routed to while the engine is down loads once it is back", async ({ page }) => {
  const title = page.locator('[data-stage-object="dev"] .dev-name');
  await trackEngines(page);
  await page.goto("/devices/scarlett_8i6");
  await expect(title).toHaveText("Scarlett 8i6", { timeout: 30_000 });
  await page.locator("header .name").click(); // the gesture that lets the engine run
  await crashEngine(page);
  await expect(notice(page)).toContainText("crashed");
  await page.evaluate(() => {
    history.pushState({}, "", "/devices/speaker");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(page.locator("header .name")).not.toHaveText("Scarlett 8i6");
  await expect(title).toHaveText("Scarlett 8i6");
  await action(page, "Recover").click();
  await expect(title).not.toHaveText("Scarlett 8i6", { timeout: 30_000 });
  await expect(notice(page)).toHaveCount(0);
});

// A steady tone in the air → dynamic mic → 8i6 combo 1, routed to Line Out 1 and tapped there. Beside it,
// a computer, for its track model.
const MONITOR = 204; // the 8i6's Monitor knob, which scales Line Out 1
const toneScene: Scene = {
  schemaVersion: 99,
  ui: {
    spaces: [],
    racks: [],
    placements: {},
    portals: {},
    tracks: { daw: [{ input: 1, armed: true, monitoring: true, level: 0.5 }] },
  },
  patch: {
    devices: [
      { id: "voice", typeId: "vox" },
      { id: "mic", typeId: "dynamic_mic" },
      {
        id: "if",
        typeId: "scarlett_8i6",
        params: [
          { id: 0, value: 1000 }, // Gain 1, to lift millivolts to an obvious level
          { id: 16, value: 1 }, // Combo In 1 → Monitor L
          { id: MONITOR, value: 1 },
        ],
      },
      { id: "daw", typeId: "computer" },
    ],
    connections: [
      { from: { device: "voice", port: 0 }, to: { device: "mic", port: 0 } },
      { from: { device: "mic", port: 0 }, to: { device: "if", port: 0 } },
    ],
    output: { device: "if", port: 2 },
  },
};

test("the rebuilt engine plays what the knobs show, with its track state and takes", async ({
  page,
}) => {
  await trackEngines(page);
  await page.goto("/__test__/studio/none"); // any page: the test builds its own session
  const result = await page.evaluate(
    async ({ initial, monitorId }) => {
      const path = "/src/session.svelte.ts";
      const { SceneSession: Session } = (await import(path)) as {
        SceneSession: new (scene: Scene) => SceneSession;
      };
      const { engineFaults } = window as unknown as {
        engineFaults: { contexts: AudioContext[] };
      };
      const sent: Record<string, unknown>[] = [];
      const post = MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage = function (message, ...rest: unknown[]) {
        if (String(message?.type).startsWith("track")) sent.push(message);
        return Reflect.apply(post, this, [message, ...rest]);
      };
      const session = new Session(initial);
      const until = async (what: string, done: () => boolean): Promise<void> => {
        for (let i = 0; !done(); i++) {
          if (i > 400) throw new Error(`timed out waiting for ${what}: ${session.status}`);
          await new Promise((r) => setTimeout(r, 20));
        }
      };
      const loudest = async (ms: number): Promise<number> => {
        let peak = 0;
        for (const end = performance.now() + ms; performance.now() < end; ) {
          await new Promise((r) => setTimeout(r, 10));
          peak = Math.max(peak, session.level);
        }
        return peak;
      };
      const turn = (value: number): void => {
        const monitor = session.descriptorOf("if")?.params.find((p) => p.id === monitorId);
        if (!monitor) throw new Error("no Monitor knob");
        session.onParamInput("if", monitor, value);
      };
      const crash = async (): Promise<void> => {
        const context = engineFaults.contexts.at(-1);
        if (context) new AudioWorkletNode(context, "crash-switch");
        await until("the crash", () => session.engine.kind === "failed");
      };

      await session.start(() => {});
      await session.resume();
      await until("ready", () => session.ready);
      await until("sound", () => session.level > 0.05);

      // Record a take, so the new engine's worker has to open a file the old worker held. Starting at once
      // also overlaps the first read of that file.
      session.setRecordEnabled("daw", true);
      session.play("daw");
      await until("recording", () => session.transports.daw?.recording === true);
      await new Promise((r) => setTimeout(r, 300));
      session.stop("daw");
      await until("the take", () => session.waveforms["daw:0"] !== undefined);
      session.waveforms = {};

      turn(0);
      await crash();
      const levelWhileDown = session.level;
      sent.length = 0;
      await session.restartEngine();
      await until("recovery", () => session.engine.kind === "running");
      const muted = await loudest(500);
      const tracks = [...sent];
      await until("the take's waveform", () => session.waveforms["daw:0"] !== undefined);

      await crash();
      turn(1); // moved while there is no engine
      await session.restartEngine();
      await until("recovery", () => session.engine.kind === "running");
      const opened = await loudest(500);
      session.dispose();
      return { levelWhileDown, muted, tracks, opened };
    },
    { initial: toneScene, monitorId: MONITOR },
  );

  expect(result.levelWhileDown).toBe(0);
  expect(result.muted).toBeLessThan(1e-3);
  expect(result.opened).toBeGreaterThan(0.05);
  expect(result.tracks).toEqual([
    { type: "trackInput", device: "daw", track: 0, lane: 1 },
    { type: "trackArm", device: "daw", track: 0, armed: true },
    { type: "trackMonitor", device: "daw", track: 0, on: true },
    { type: "trackLevel", device: "daw", track: 0, level: 0.5 },
  ]);
  expect((await engineUsage(page)).workersLive).toBe(0);
});
