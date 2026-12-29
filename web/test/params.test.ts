import { describe, expect, it } from "vitest";
import { type DeviceDescriptor, typeDescriber } from "../src/catalog";
import type { ControlMessage } from "../src/engine";
import { HeldMoves, key, paramValue, seedParamValues } from "../src/params";
import type { Scene } from "../src/scene-store";

// A device with two params: gain (id 0, default -6) and tone (id 1, default 0).
const DESC: DeviceDescriptor = {
  typeId: "amp",
  name: "Amp",
  formFactor: { kind: "rackmount", rackUnits: 1 },
  params: [
    { id: 0, label: "Gain", unit: "dB", kind: "knob", min: -60, max: 12, default: -6 },
    { id: 1, label: "Tone", unit: "", kind: "knob", min: 0, max: 1, default: 0 },
  ],
  ports: [],
  readouts: [],
  configs: [],
};
const CATALOG = [DESC];

// A scene whose device carries a *saved* value for param 0 (but not param 1).
const scene: Scene = {
  schemaVersion: 99,
  ui: { spaces: [], racks: [], placements: {}, portals: {} },
  patch: {
    devices: [{ id: "amp1", typeId: "amp", params: [{ id: 0, value: 3 }] }],
    connections: [],
    output: { device: "amp1", port: 0 },
  },
};

describe("key", () => {
  it("joins device + param id", () => {
    expect(key("amp1", 0)).toBe("amp1:0");
  });
});

describe("seedParamValues", () => {
  it("prefers a saved value over the descriptor default, else uses the default", () => {
    const values = seedParamValues(scene, typeDescriber(scene, CATALOG));
    expect(values).toEqual({ "amp1:0": 3, "amp1:1": 0 }); // 0 saved (3), 1 defaulted (0)
  });

  it("skips devices whose type isn't in the catalog", () => {
    const orphan: Scene = {
      ...scene,
      patch: { ...scene.patch, devices: [{ id: "x", typeId: "ghost" }] },
    };
    expect(seedParamValues(orphan, typeDescriber(orphan, CATALOG))).toEqual({});
  });
});

describe("paramValue", () => {
  it("returns the live override when present", () => {
    expect(paramValue({ "amp1:0": 9 }, "amp1", DESC, 0)).toBe(9);
  });
  it("falls back to the descriptor default when unset", () => {
    expect(paramValue({}, "amp1", DESC, 0)).toBe(-6);
  });
  it("is 0 for an unknown param id", () => {
    expect(paramValue({}, "amp1", DESC, 99)).toBe(0);
  });
});

describe("HeldMoves", () => {
  // `amp1` holding a saved gain, as a fresh object the test may mutate.
  const sceneWith = (typeId: string, gain: number): Scene => ({
    ...scene,
    patch: {
      ...scene.patch,
      devices: [{ id: "amp1", typeId, params: [{ id: 0, value: gain }] }],
    },
  });
  const settled = (moves: HeldMoves, values: Record<string, number>): ControlMessage[] => {
    const sent: ControlMessage[] = [];
    moves.settle((m) => sent.push(m), values);
    return sent;
  };

  it("carries the latest move onto a scene that replaced the edited one", () => {
    const moves = new HeldMoves();
    moves.record(sceneWith("amp", 3), "amp1", 0, 5);
    moves.record(sceneWith("amp", 3), "amp1", 0, 9);
    const next = sceneWith("amp", 1);
    moves.applyTo(next);

    const values = seedParamValues(next, typeDescriber(next, CATALOG));
    expect(values["amp1:0"]).toBe(9);
    expect(settled(moves, values)).toEqual([
      { type: "param", device: "amp1", paramId: 0, value: 9 },
    ]);
    expect(settled(moves, values)).toEqual([]); // settled once
  });

  it("keeps a move off a different device that took the same id, and restores its value", () => {
    const moves = new HeldMoves();
    moves.record(sceneWith("synth", 3), "amp1", 0, 9);
    const next = sceneWith("amp", 1);
    moves.applyTo(next);

    const values = seedParamValues(next, typeDescriber(next, CATALOG));
    expect(values["amp1:0"]).toBe(1);
    expect(settled(moves, values)).toEqual([
      { type: "param", device: "amp1", paramId: 0, value: 1 },
    ]);
  });

  it("drops a move on a device the edit removed", () => {
    const moves = new HeldMoves();
    moves.record(sceneWith("amp", 3), "amp1", 0, 9);
    const next: Scene = { ...scene, patch: { ...scene.patch, devices: [] } };
    moves.applyTo(next);
    expect(next.patch.devices).toEqual([]);
    expect(settled(moves, {})).toEqual([]);
  });
});
