// What you hear after a structural edit is what the knobs show, including a knob moved while the edit
// was in flight. Drives a production SceneSession and the real worklet, from a suspended context: no
// quantum runs there, so the edit is accepted but can't install until the resume.
import { expect, test } from "@playwright/test";
import type { Scene } from "../src/scene-store";
import type { SceneSession } from "../src/session.svelte";
import { suspendAudio } from "./support/suspended-audio";

const MONITOR = 204; // the 8i6's Monitor knob, which scales Line Out 1

// A steady tone in the air → dynamic mic → 8i6 combo 1, routed to Line Out 1 and tapped there.
const scene = (monitor: number): Scene => ({
  schemaVersion: 99,
  ui: { spaces: [], racks: [], placements: {}, portals: {} },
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
          { id: MONITOR, value: monitor },
        ],
      },
    ],
    connections: [
      { from: { device: "voice", port: 0 }, to: { device: "mic", port: 0 } },
      { from: { device: "mic", port: 0 }, to: { device: "if", port: 0 } },
    ],
    output: { device: "if", port: 2 },
  },
});

for (const [moment, afterAcceptance] of [
  ["before the edit is accepted", false],
  ["after it is accepted, before it installs", true],
] as const) {
  test(`a knob moved ${moment} is what plays`, async ({ page }) => {
    await suspendAudio(page);
    await page.goto("/__test__/studio/none"); // any page: the test builds its own session
    const result = await page.evaluate(
      async ({ initial, replacement, monitorId, afterAcceptance }) => {
        const path = "/src/session.svelte.ts";
        const { SceneSession: Session } = (await import(path)) as {
          SceneSession: new (scene: Scene) => SceneSession;
        };
        const session = new Session(initial);
        const until = async (done: () => boolean): Promise<void> => {
          for (let i = 0; !done(); i++) {
            if (i > 1500) throw new Error(`timed out: ${session.status}`);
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

        await session.start(() => {});
        await until(() => session.ready);
        session.replaceTopology("load scene", replacement);
        if (afterAcceptance) await until(() => session.topology.outcome.kind === "idle");
        turn(0);
        await until(() => session.topology.outcome.kind === "idle");
        const shown = session.paramValues[`if:${monitorId}`];
        const statusWhileSuspended = session.status;

        await session.resume();
        await until(() => session.status === "topology installed");
        const muted = await loudest(500);
        turn(1);
        const opened = await loudest(500);
        session.dispose();
        return { shown, statusWhileSuspended, muted, opened };
      },
      { initial: scene(1), replacement: scene(1), monitorId: MONITOR, afterAcceptance },
    );

    expect(result.statusWhileSuspended).toContain("installing");
    expect(result.shown).toBe(0);
    expect(result.muted).toBeLessThan(1e-3);
    expect(result.opened).toBeGreaterThan(0.05); // the chain does sound, so the silence was the knob
  });
}
