// Deterministic browser fixtures deliberately use plain scene/catalog records. They are unsaved, never
// start the engine, and live beside the browser adapter rather than becoming a second view-model source.

import type { CableType, DeviceDescriptor, PortDescriptor } from "../catalog";
import type { Placement, Scene } from "../scene-store";

export type BrowserFixtureId =
  | "rack-hover"
  | "cable-hover"
  | "cable-portal"
  | "patch-gestures"
  | "patch-matrix"
  | "rack-drag"
  | "rear-rack";

export interface BrowserFixture {
  id: BrowserFixtureId;
  scene: Scene;
  catalog: DeviceDescriptor[];
  cables: CableType[];
}

const room = { width: 4000, depth: 3000, height: 1400 };

const analogOutput: PortDescriptor = {
  id: 0,
  label: "Out",
  direction: "output",
  domain: "analog",
  channels: 1,
  kind: "line",
  connector: "quarterInch",
  delayed: false,
};
const analogInput: PortDescriptor = { ...analogOutput, label: "In", direction: "input" };

const fixtureCompressor: DeviceDescriptor = {
  typeId: "fixture_compressor",
  name: "Fixture Compressor",
  formFactor: { kind: "rackmount", rackUnits: 2 },
  params: [],
  ports: [],
  readouts: [],
  configs: [],
};
const fixtureSource: DeviceDescriptor = {
  typeId: "fixture_source",
  name: "Fixture Source",
  formFactor: { kind: "desktop", widthMm: 220, heightMm: 120, depthMm: 160 },
  params: [],
  ports: [analogOutput],
  readouts: [],
  configs: [],
};
const fixtureSink: DeviceDescriptor = {
  typeId: "fixture_sink",
  name: "Fixture Sink",
  formFactor: { kind: "desktop", widthMm: 220, heightMm: 120, depthMm: 160 },
  params: [],
  ports: [analogInput],
  readouts: [],
  configs: [],
};

const free = (
  x: number,
  facing: "front" | "back" = "front",
  wall: "front" | "back" = "front",
): Placement => ({
  space: "fixture-room",
  wall,
  position: { x, y: 0, z: 2600 },
  facing,
});

function scene(
  devices: Scene["patch"]["devices"],
  placements: Scene["ui"]["placements"],
  connections: Scene["patch"]["connections"] = [],
  racks: Scene["ui"]["racks"] = [],
): Scene {
  return {
    schemaVersion: 18,
    ui: {
      spaces: [{ id: "fixture-room", name: "Fixture Room", room }],
      racks,
      placements,
      portals: {},
    },
    patch: { devices, connections, output: { device: devices[0]?.id ?? "", port: 0 } },
  };
}

const rackScene = (): Scene =>
  scene(
    [{ id: "fixture-compressor", typeId: "fixture_compressor" }],
    {
      "fixture-compressor": {
        ...free(0),
        rack: { id: "fixture-rack", uSlot: 2 },
      },
    },
    [],
    [
      {
        id: "fixture-rack",
        space: "fixture-room",
        wall: "front",
        facing: "front",
        position: { x: 900, y: 0, z: 2600 },
        slots: 8,
      },
    ],
  );

const rackHover: BrowserFixture = {
  id: "rack-hover",
  catalog: [fixtureCompressor],
  cables: [],
  scene: rackScene(),
};

const rackDrag: BrowserFixture = {
  id: "rack-drag",
  catalog: [fixtureCompressor],
  cables: [],
  scene: rackScene(),
};

// A rear-facing rack whose unit still stores a stale front facing, beside free gear standing off the
// placement grid.
const rearRack = (): BrowserFixture => {
  const base = rackScene();
  base.ui.racks[0].facing = "back";
  base.patch.devices.push({ id: "off-grid-source", typeId: "fixture_source" });
  base.ui.placements["off-grid-source"] = free(2013);
  return {
    id: "rear-rack",
    catalog: [fixtureCompressor, fixtureSource],
    cables: [],
    scene: base,
  };
};

const cableHover: BrowserFixture = {
  id: "cable-hover",
  catalog: [fixtureSource, fixtureSink],
  cables: [],
  scene: scene(
    [
      { id: "rear-source", typeId: "fixture_source" },
      { id: "rear-sink", typeId: "fixture_sink" },
      { id: "front-source", typeId: "fixture_source" },
      { id: "front-sink", typeId: "fixture_sink" },
    ],
    {
      "rear-source": free(450, "back"),
      "rear-sink": free(900, "back"),
      "front-source": free(2100, "front"),
      "front-sink": free(2550, "front"),
    },
    [
      { from: { device: "rear-source", port: 0 }, to: { device: "rear-sink", port: 0 } },
      { from: { device: "front-source", port: 0 }, to: { device: "front-sink", port: 0 } },
    ],
  ),
};

// Two portals from the front wall to sinks on the back wall — one from a visible rear socket
// (back-shown source), one from a hidden-face socket (front-shown source; generic jacks are on the back).
const cablePortal: BrowserFixture = {
  id: "cable-portal",
  catalog: [fixtureSource, fixtureSink],
  cables: [],
  scene: scene(
    [
      { id: "rear-source", typeId: "fixture_source" },
      { id: "front-source", typeId: "fixture_source" },
      { id: "far-sink-a", typeId: "fixture_sink" },
      { id: "far-sink-b", typeId: "fixture_sink" },
    ],
    {
      "rear-source": free(600, "back"),
      "front-source": free(2100, "front"),
      "far-sink-a": free(600, "front", "back"),
      "far-sink-b": free(1600, "front", "back"),
    },
    [
      { from: { device: "rear-source", port: 0 }, to: { device: "far-sink-a", port: 0 } },
      { from: { device: "front-source", port: 0 }, to: { device: "far-sink-b", port: 0 } },
    ],
  ),
};

const patchGestures: BrowserFixture = {
  id: "patch-gestures",
  catalog: [fixtureSource, fixtureSink],
  cables: [],
  scene: scene(
    [
      { id: "gesture-source", typeId: "fixture_source" },
      { id: "gesture-sink", typeId: "fixture_sink" },
    ],
    {
      "gesture-source": free(900, "back"),
      "gesture-sink": free(1700, "back"),
    },
  ),
};

// The gesture matrix — two back-shown sources (so output → output is an illegal target that
// still has a presented socket) and one sink.
const patchMatrix: BrowserFixture = {
  id: "patch-matrix",
  catalog: [fixtureSource, fixtureSink],
  cables: [],
  scene: scene(
    [
      { id: "matrix-source", typeId: "fixture_source" },
      { id: "matrix-other", typeId: "fixture_source" },
      { id: "matrix-sink", typeId: "fixture_sink" },
    ],
    {
      "matrix-source": free(900, "back"),
      "matrix-other": free(1300, "back"),
      "matrix-sink": free(1700, "back"),
    },
  ),
};

const fixtures: Readonly<Record<BrowserFixtureId, BrowserFixture>> = {
  "rack-hover": rackHover,
  "cable-hover": cableHover,
  "cable-portal": cablePortal,
  "patch-gestures": patchGestures,
  "patch-matrix": patchMatrix,
  "rack-drag": rackDrag,
  "rear-rack": rearRack(),
};

export function browserFixture(id: string): BrowserFixture | undefined {
  const fixture = fixtures[id as BrowserFixtureId];
  return fixture ? structuredClone(fixture) : undefined;
}
