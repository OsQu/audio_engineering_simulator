// Structural edits while a computer records: the transport keeps rolling, the take stays whole, and an
// edit that would end the take is refused. Drives a production SceneSession, the real worklet and the
// real take storage.
import { expect, test } from "@playwright/test";
import type { Scene } from "../src/scene-store";
import type { SceneSession } from "../src/session.svelte";

/** A tone → mic → 8i6 → computer, with one armed track. The tap is the interface's Line Out 1. */
const scene: Scene = {
  schemaVersion: 99,
  ui: {
    spaces: [],
    racks: [],
    placements: {},
    portals: {},
    tracks: { daw: [{ input: 0, armed: true, monitoring: false, level: 1 }] },
  },
  patch: {
    devices: [
      { id: "voice", typeId: "vox" },
      { id: "mic", typeId: "dynamic_mic" },
      { id: "if", typeId: "scarlett_8i6" },
      {
        id: "daw",
        typeId: "computer",
        config: [
          { key: "usb_sends", value: 8 },
          { key: "usb_returns", value: 6 },
        ],
      },
    ],
    connections: [
      { from: { device: "voice", port: 0 }, to: { device: "mic", port: 0 } },
      { from: { device: "mic", port: 0 }, to: { device: "if", port: 0 } },
      { from: { device: "if", port: 0 }, to: { device: "daw", port: 0 } },
    ],
    output: { device: "if", port: 2 },
  },
};

test("edits leave a rolling take whole, and the one that would end it is refused", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.goto("/__test__/studio/none"); // any page: the test builds its own session
  const result = await page.evaluate(async (initial) => {
    const path = "/src/session.svelte.ts";
    const { SceneSession: Session } = (await import(path)) as {
      SceneSession: new (scene: Scene) => SceneSession;
    };
    const session = new Session(initial);
    const until = async (what: string, done: () => boolean): Promise<void> => {
      for (let i = 0; !done(); i++) {
        if (i > 400) throw new Error(`timed out waiting for ${what}: ${session.status}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    const playhead = () => session.transports.daw?.playhead ?? 0;
    const rollOn = () => {
      const from = playhead();
      return until("the transport to roll on", () => playhead() > from + 9600);
    };

    await session.start(() => {});
    await until("the engine", () => session.ready);
    await session.resume();
    session.setRecordEnabled("daw", true);
    session.play("daw");
    await until("recording", () => session.transports.daw?.recording === true);
    await rollOn();

    const afterEdits: { before: number; after: number; recording: boolean }[] = [];
    const edits: [string, (s: Scene) => void][] = [
      ["add a synth", (s) => s.patch.devices.unshift({ id: "extra", typeId: "synth_voice" })],
      ["unplug the mic", (s) => s.patch.connections.splice(1, 1)],
    ];
    for (const [label, edit] of edits) {
      const before = playhead();
      session.proposeTopology(label, edit);
      await until(label, () => session.status === "topology installed");
      await rollOn();
      const recording = session.transports.daw.recording;
      afterEdits.push({ before, after: playhead(), recording });
    }

    let refusal = "";
    const removeComputer = (s: Scene) => {
      s.patch.devices = s.patch.devices.filter((d) => d.id !== "daw");
      s.patch.connections = s.patch.connections.filter((c) => c.to.device !== "daw");
    };
    session.proposeTopology("remove daw", removeComputer, (r) => {
      refusal = r.kind === "rejected" ? r.message : r.kind;
    });
    await until("the verdict", () => refusal !== "");
    await rollOn();

    const last = playhead();
    session.stop("daw");
    session.setRecordEnabled("daw", false);
    // The thumbnail is read back from the stored file once the take is finalized.
    await until("the take", () => (session.waveforms["daw:0"]?.samples ?? 0) >= last);
    const take = session.waveforms["daw:0"].samples;
    session.dispose();
    return { afterEdits, refusal, last, take };
  }, scene);

  for (const { before, after, recording } of result.afterEdits) {
    expect(after).toBeGreaterThan(before);
    expect(recording).toBe(true);
  }
  expect(result.refusal).toContain("stop recording first");
  // The take began at 0, so it is at least as long as the last playhead reported while it ran.
  expect(result.take).toBeGreaterThanOrEqual(result.last);
});
