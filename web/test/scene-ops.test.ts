import { describe, expect, it } from "vitest";
import { type CableType, type DeviceDescriptor, typeDescriber } from "../src/catalog";
import type { ConnectVerdict } from "../src/connections";
import type { LayoutCtx } from "../src/projection";
import type { Connection } from "../src/scene";
import {
  addBenchDevice,
  addDevice,
  cablesFor,
  commitCable,
  connectionDomain,
  connKey,
  disconnect,
  enumerateComputerUsb,
  moveDeviceToSpace,
  newDeviceId,
  removeDevice,
  removeRack,
  resizeTracks,
  setCableType,
  setSceneTrack,
  toggleFlip,
  toggleRackFlip,
  unmount,
} from "../src/scene-ops";
import type { Placement, Rack, Scene } from "../src/scene-store";
import type { Room, Wall } from "../src/spatial";
import { takeFileName } from "../src/take-store";

const ROOM: Room = { width: 4000, depth: 3000, height: 1400 };

// An amp: analog line I/O. A MIDI source: an events output. A desktop synth for placement.
const AMP: DeviceDescriptor = {
  typeId: "amp",
  name: "Amp",
  formFactor: { kind: "rackmount", rackUnits: 1 },
  params: [],
  ports: [
    {
      id: 0,
      label: "in",
      direction: "input",
      domain: "analog",
      channels: 1,
      kind: "line",
      connector: "quarterInch",
      delayed: false,
    },
    {
      id: 0,
      label: "out",
      direction: "output",
      domain: "analog",
      channels: 1,
      kind: "line",
      connector: "quarterInch",
      delayed: false,
    },
  ],
  readouts: [],
  configs: [],
};
const MIDI: DeviceDescriptor = {
  typeId: "midi",
  name: "MIDI",
  formFactor: { kind: "desktop", widthMm: 200, heightMm: 100, depthMm: 150 },
  params: [],
  ports: [
    {
      id: 0,
      label: "out",
      direction: "output",
      domain: "events",
      channels: 1,
      kind: "midi",
      connector: "din5",
      delayed: false,
    },
  ],
  readouts: [],
  configs: [],
};
// An interface with a single duplex USB-C jack (one connector, both directions), like the 8i6/computer.
const IFACE: DeviceDescriptor = {
  typeId: "iface",
  name: "Interface",
  formFactor: { kind: "rackmount", rackUnits: 1 },
  params: [],
  ports: [
    {
      id: 0,
      label: "USB",
      direction: "output",
      domain: "digital",
      channels: 8,
      kind: "digital",
      connector: "usb",
      delayed: false,
      duplexPartner: 0,
    },
    {
      id: 0,
      label: "USB",
      direction: "input",
      domain: "digital",
      channels: 8,
      kind: "digital",
      connector: "usb",
      delayed: false,
      duplexPartner: 0,
    },
  ],
  readouts: [],
  configs: [],
};
const CATALOG = [AMP, MIDI, IFACE];

const CABLES: CableType[] = [
  {
    typeId: "trs",
    label: "TRS 6 m",
    kind: "line",
    fromConnector: "quarterInch",
    toConnector: "quarterInch",
    lengthM: 6,
    resistanceOhms: 50,
    capacitanceFarads: 1e-9,
  },
  {
    typeId: "long",
    label: "TRS 30 m",
    kind: "line",
    fromConnector: "quarterInch",
    toConnector: "quarterInch",
    lengthM: 30,
    resistanceOhms: 250,
    capacitanceFarads: 5e-9,
  },
];

const place = (space: string, wall: Wall, rack?: { id: string; uSlot: number }): Placement => ({
  space,
  wall,
  position: { x: 0, y: 0, z: 0 },
  facing: "front",
  ...(rack ? { rack } : {}),
});

function makeScene(opts: {
  devices?: { id: string; typeId: string }[];
  connections?: Connection[];
  placements?: Record<string, Placement>;
  racks?: Rack[];
  output?: { device: string; port: number };
}): Scene {
  return {
    schemaVersion: 99,
    ui: {
      spaces: [{ id: "s1", name: "Studio", room: ROOM }],
      racks: opts.racks ?? [],
      placements: opts.placements ?? {},
      portals: {},
    },
    patch: {
      devices: opts.devices ?? [],
      connections: opts.connections ?? [],
      output: opts.output ?? { device: "", port: 0 },
    },
  };
}

function ctxOf(scene: Scene, view: Wall | "top" = "front"): LayoutCtx {
  return {
    space: "s1",
    view,
    wall: view === "top" ? null : view,
    room: ROOM,
    scene,
    catalog: CATALOG,
  };
}

describe("connKey", () => {
  it("encodes both endpoints stably", () => {
    expect(connKey({ from: { device: "a", port: 0 }, to: { device: "b", port: 1 } })).toBe(
      "a:0->b:1",
    );
  });
});

describe("commitCable", () => {
  it("gives a fresh analog connection the default (first) cable", () => {
    const scene = makeScene({
      devices: [
        { id: "amp1", typeId: "amp" },
        { id: "amp2", typeId: "amp" },
      ],
    });
    const v: ConnectVerdict = {
      ok: true,
      connection: { from: { device: "amp1", port: 0 }, to: { device: "amp2", port: 0 } },
      replaces: null,
    };
    commitCable(scene, typeDescriber(scene, CATALOG), CABLES, v);
    expect(scene.patch.connections).toHaveLength(1);
    // analog ⇒ carries the first preset's R·C
    expect(scene.patch.connections[0].cable).toEqual({
      typeId: "trs",
      resistanceOhms: 50,
      capacitanceFarads: 1e-9,
    });
  });

  it("leaves an events connection ideal (no cable)", () => {
    const scene = makeScene({
      devices: [
        { id: "m1", typeId: "midi" },
        { id: "amp2", typeId: "amp" },
      ],
    });
    // sanity: the source port is an events domain
    const conn = { from: { device: "m1", port: 0 }, to: { device: "amp2", port: 0 } };
    expect(connectionDomain(typeDescriber(scene, CATALOG), conn)).toBe("events");
    commitCable(scene, typeDescriber(scene, CATALOG), CABLES, {
      ok: true,
      connection: conn,
      replaces: null,
    });
    expect(scene.patch.connections[0].cable).toBeUndefined();
  });

  it("preserves the duplex flag on a USB-C link (and adds no cable — it's digital)", () => {
    // Regression: commitCable rebuilt the connection from from/to alone, dropping `duplex`, so a
    // USB-C cable committed as a one-way link (no return leg → silence). It must survive commit.
    const scene = makeScene({
      devices: [
        { id: "if1", typeId: "iface" },
        { id: "pc1", typeId: "iface" },
      ],
    });
    const v: ConnectVerdict = {
      ok: true,
      connection: {
        from: { device: "if1", port: 0 },
        to: { device: "pc1", port: 0 },
        duplex: true,
      },
      replaces: null,
    };
    commitCable(scene, typeDescriber(scene, CATALOG), CABLES, v);
    expect(scene.patch.connections).toHaveLength(1);
    expect(scene.patch.connections[0].duplex).toBe(true);
    expect(scene.patch.connections[0].cable).toBeUndefined();
  });

  it("replaces the fan-in edge it supersedes", () => {
    const existing: Connection = {
      from: { device: "amp1", port: 0 },
      to: { device: "amp2", port: 0 },
    };
    const scene = makeScene({
      devices: [
        { id: "amp1", typeId: "amp" },
        { id: "amp2", typeId: "amp" },
        { id: "amp3", typeId: "amp" },
      ],
      connections: [existing],
    });
    const v: ConnectVerdict = {
      ok: true,
      connection: { from: { device: "amp3", port: 0 }, to: { device: "amp2", port: 0 } },
      replaces: existing,
    };
    commitCable(scene, typeDescriber(scene, CATALOG), CABLES, v);
    // old amp1→amp2 gone, new amp3→amp2 in
    expect(scene.patch.connections.map(connKey)).toEqual(["amp3:0->amp2:0"]);
  });
});

describe("connector-aware cable selection", () => {
  const analogConn: Connection = {
    from: { device: "amp1", port: 0 },
    to: { device: "amp2", port: 0 },
  };
  // An XLR cable listed *first*, ahead of the two ¼" presets — it must be skipped for a ¼" connection.
  const mixedCables: CableType[] = [
    {
      typeId: "xlr",
      label: "XLR 3 m",
      kind: "mic",
      fromConnector: "xlr",
      toConnector: "xlr",
      lengthM: 3,
      resistanceOhms: 1,
      capacitanceFarads: 1e-10,
    },
    ...CABLES,
  ];
  const twoAmps = () =>
    makeScene({
      devices: [
        { id: "amp1", typeId: "amp" },
        { id: "amp2", typeId: "amp" },
      ],
    });

  it("cablesFor keeps only presets whose connector matches the connection's ports (¼\")", () => {
    const fit = cablesFor(typeDescriber(twoAmps(), CATALOG), mixedCables, analogConn);
    expect(fit.map((c) => c.typeId)).toEqual(["trs", "long"]); // the XLR cable is excluded
  });

  it("commitCable assigns the first *matching* preset, not the first overall", () => {
    const scene = twoAmps();
    commitCable(scene, typeDescriber(scene, CATALOG), mixedCables, {
      ok: true,
      connection: analogConn,
      replaces: null,
    });
    // trs (first ¼" preset), not the XLR that leads the list.
    expect(scene.patch.connections[0].cable).toEqual({
      typeId: "trs",
      resistanceOhms: 50,
      capacitanceFarads: 1e-9,
    });
  });
});

describe("disconnect", () => {
  it("removes exactly the matching connection", () => {
    const a: Connection = { from: { device: "amp1", port: 0 }, to: { device: "amp2", port: 0 } };
    const b: Connection = { from: { device: "amp2", port: 0 }, to: { device: "amp3", port: 0 } };
    const scene = makeScene({ connections: [a, b] });
    disconnect(scene, a);
    expect(scene.patch.connections.map(connKey)).toEqual(["amp2:0->amp3:0"]);
  });
});

describe("setCableType", () => {
  const base = (): Scene =>
    makeScene({
      connections: [
        {
          from: { device: "amp1", port: 0 },
          to: { device: "amp2", port: 0 },
          cable: { resistanceOhms: 50, capacitanceFarads: 1e-9 },
        },
      ],
    });

  it("swaps in the selected preset's R·C", () => {
    const scene = base();
    setCableType(scene, CABLES, scene.patch.connections[0], "long");
    expect(scene.patch.connections[0].cable).toEqual({
      typeId: "long",
      resistanceOhms: 250,
      capacitanceFarads: 5e-9,
    });
  });

  it("clears to an ideal wire on the empty type id", () => {
    const scene = base();
    setCableType(scene, CABLES, scene.patch.connections[0], "");
    expect(scene.patch.connections[0].cable).toBeUndefined();
  });
});

describe("removeDevice", () => {
  it("cascades: drops the device, its connections (either end), and its placement", () => {
    const scene = makeScene({
      devices: [
        { id: "amp1", typeId: "amp" },
        { id: "amp2", typeId: "amp" },
        { id: "amp3", typeId: "amp" },
      ],
      connections: [
        { from: { device: "amp1", port: 0 }, to: { device: "amp2", port: 0 } }, // amp2 as sink
        { from: { device: "amp2", port: 0 }, to: { device: "amp3", port: 0 } }, // amp2 as source
        { from: { device: "amp1", port: 0 }, to: { device: "amp3", port: 0 } }, // unrelated
      ],
      placements: { amp2: place("s1", "front") },
      output: { device: "amp3", port: 0 },
    });
    removeDevice(scene, "amp2");
    expect(scene.patch.devices.map((d) => d.id)).toEqual(["amp1", "amp3"]);
    expect(scene.patch.connections.map(connKey)).toEqual(["amp1:0->amp3:0"]);
    expect(scene.ui.placements.amp2).toBeUndefined();
  });

  it("refuses to remove the output tap", () => {
    const scene = makeScene({
      devices: [{ id: "amp1", typeId: "amp" }],
      output: { device: "amp1", port: 0 },
    });
    removeDevice(scene, "amp1");
    expect(scene.patch.devices.map((d) => d.id)).toEqual(["amp1"]); // untouched
  });

  it("also drops the device's bench offset (workbench cleanup)", () => {
    const scene = makeScene({
      devices: [
        { id: "amp1", typeId: "amp" },
        { id: "amp2", typeId: "amp" },
      ],
      output: { device: "amp1", port: 0 },
    });
    scene.ui.bench = { amp1: { x: 1, y: 2 }, amp2: { x: 3, y: 4 } };
    removeDevice(scene, "amp2");
    expect(scene.ui.bench.amp2).toBeUndefined();
    expect(scene.ui.bench.amp1).toEqual({ x: 1, y: 2 }); // survivor untouched
  });

  it("drops the device's tracks, moved portal chips and pinned watches, keeping other devices'", () => {
    const scene = makeScene({
      devices: [
        { id: "pc", typeId: "computer" },
        { id: "pc2", typeId: "computer" },
        { id: "spk", typeId: "amp" },
      ],
      output: { device: "spk", port: 0 },
    });
    const track = { input: 0, armed: true, monitoring: false, level: 2 };
    scene.ui.tracks = { pc: [track], pc2: [track] };
    scene.ui.portals = {
      "pc:0->spk:0|from": { dx: 1, dy: 1 },
      "spk:0->pc:0|to": { dx: 2, dy: 2 },
      "pc2:0->spk:0|from": { dx: 3, dy: 3 },
    };
    scene.ui.benchWatch = [
      { device: "pc", kind: "param", id: "0" },
      { device: "pc2", kind: "param", id: "0" },
    ];
    removeDevice(scene, "pc");
    expect(scene.ui.tracks).toEqual({ pc2: [track] });
    expect(scene.ui.portals).toEqual({ "pc2:0->spk:0|from": { dx: 3, dy: 3 } });
    expect(scene.ui.benchWatch).toEqual([{ device: "pc2", kind: "param", id: "0" }]);
  });
});

describe("addBenchDevice", () => {
  it("appends an unwired instance under the given id", () => {
    const scene = makeScene({ devices: [{ id: "dev", typeId: "amp" }] });
    addBenchDevice(scene, "amp", "amp-x");
    expect(scene.patch.devices).toEqual([
      { id: "dev", typeId: "amp" },
      { id: "amp-x", typeId: "amp" },
    ]);
    expect(scene.patch.connections).toEqual([]); // unwired
  });
});

describe("removeRack", () => {
  it("ejects its gear to the nearest legal spot (not to a stale stored position) and drops the rack", () => {
    const mounted = place("s1", "front", { id: "r1", uSlot: 3 });
    mounted.position = { x: 111, y: 0, z: 222 };
    const scene = makeScene({
      devices: [{ id: "d1", typeId: "amp" }],
      placements: { d1: mounted },
      racks: [
        {
          id: "r1",
          space: "s1",
          wall: "front",
          facing: "front",
          position: { x: 0, y: 0, z: 0 },
          slots: 8,
        },
      ],
    });
    expect(removeRack(scene, [AMP], "r1").ok).toBe(true);
    expect(scene.ui.racks).toHaveLength(0);
    expect(scene.ui.placements.d1.rack).toBeUndefined(); // un-mounted
    // Effective slot rect: x = 0 + FRAME_MARGIN 14, y = 14 + 3·44.45 = 147.35. The removed frame is no
    // obstacle, so the nearest 50 mm lattice point is (0, 150); depth z comes from the rack (0).
    expect(scene.ui.placements.d1.position).toEqual({ x: 0, y: 150, z: 0 });
  });
});

describe("space + flip furniture", () => {
  it("moveDeviceToSpace re-homes a device to the floor origin, un-mounted", () => {
    const scene = makeScene({
      placements: { d1: place("s1", "front", { id: "r1", uSlot: 0 }) },
    });
    moveDeviceToSpace(scene, "d1", "s2");
    expect(scene.ui.placements.d1.space).toBe("s2");
    expect(scene.ui.placements.d1.rack).toBeUndefined();
    expect(scene.ui.placements.d1.position).toEqual({ x: 0, y: 0, z: 0 });
  });

  it("toggleFlip flips a free-standing device's facing both ways", () => {
    const scene = makeScene({ placements: { d1: place("s1", "front") } });
    toggleFlip(scene, "d1");
    expect(scene.ui.placements.d1.facing).toBe("back");
    toggleFlip(scene, "d1");
    expect(scene.ui.placements.d1.facing).toBe("front");
  });

  it("toggleFlip is a no-op for rack-mounted gear (it's bolted in — turn the rack instead)", () => {
    const scene = makeScene({
      placements: { d1: place("s1", "front", { id: "r1", uSlot: 0 }) },
    });
    toggleFlip(scene, "d1");
    expect(scene.ui.placements.d1.facing).toBe("front"); // unchanged
  });

  it("toggleRackFlip turns the whole rack around both ways", () => {
    const scene = makeScene({
      racks: [
        {
          id: "r1",
          space: "s1",
          wall: "back",
          facing: "front",
          position: { x: 0, y: 0, z: 0 },
          slots: 8,
        },
      ],
    });
    toggleRackFlip(scene, "r1");
    expect(scene.ui.racks[0].facing).toBe("back");
    toggleRackFlip(scene, "r1");
    expect(scene.ui.racks[0].facing).toBe("front");
  });

  it("unmount ejects a mounted device beside its retained rack, taking the rack's facing", () => {
    const mounted = place("s1", "front", { id: "r1", uSlot: 0 });
    mounted.position = { x: 111, y: 0, z: 222 };
    const scene = makeScene({
      devices: [{ id: "d1", typeId: "amp" }],
      placements: { d1: mounted },
      racks: [
        {
          id: "r1",
          space: "s1",
          wall: "front",
          facing: "back",
          position: { x: 0, y: 0, z: 0 },
          slots: 8,
        },
      ],
    });
    expect(unmount(scene, [AMP], "d1").ok).toBe(true);
    expect(scene.ui.placements.d1.rack).toBeUndefined();
    // Origin (14, 14); the retained frame [0, 510.6] × [0, 383.6] blocks. Above it: (0, 400), d² = 14² +
    // 386² = 149 192; right of it: (550, 0), d² = 536² + 14² = 287 492 ⇒ above wins.
    expect(scene.ui.placements.d1).toEqual({
      space: "s1",
      wall: "front",
      facing: "back",
      position: { x: 0, y: 400, z: 0 },
    });
  });

  it("unmount is a no-op for already free-standing gear", () => {
    const scene = makeScene({ placements: { d1: place("s1", "front") } });
    const before = structuredClone(scene);
    expect(unmount(scene, [AMP], "d1")).toMatchObject({ ok: false, reason: "not-mounted" });
    expect(scene).toEqual(before);
  });
});

describe("addDevice", () => {
  it("adds the instance with a placement in the current space", () => {
    const scene = makeScene({ devices: [{ id: "amp-a", typeId: "amp" }] });
    addDevice(ctxOf(scene), [], "amp", "amp-b");
    expect(scene.patch.devices.map((d) => d.id)).toEqual(["amp-a", "amp-b"]);
    expect(scene.ui.placements["amp-b"].space).toBe("s1");
    expect(scene.ui.placements["amp-b"].facing).toBe("front");
  });
});

describe("newDeviceId", () => {
  it("never repeats, so a new computer doesn't pick up a removed one's takes", () => {
    const ids = Array.from({ length: 100 }, () => newDeviceId("computer"));
    expect(new Set(ids.map((id) => takeFileName(id, 0))).size).toBe(100);
    for (const id of ids) expect(id).toMatch(/^computer-[0-9a-z]+$/);
  });
});

// A minimal `computer` (built-in 2×2 default) and an 8i6-shaped interface (8-lane USB send / 6-lane
// USB return), for the USB enumeration tests.
const COMPUTER: DeviceDescriptor = {
  typeId: "computer",
  name: "Computer",
  formFactor: { kind: "desktop", widthMm: 240, heightMm: 28, depthMm: 175 },
  params: [],
  ports: [
    {
      id: 0,
      label: "USB In",
      direction: "input",
      domain: "digital",
      channels: 2,
      kind: "digital",
      connector: "usb",
      delayed: false,
      duplexPartner: 0,
    },
    {
      id: 0,
      label: "USB Out",
      direction: "output",
      domain: "digital",
      channels: 2,
      kind: "digital",
      connector: "usb",
      delayed: true,
      duplexPartner: 0,
    },
  ],
  readouts: [],
  configs: [],
};
// The 8i6's USB face: 8-lane send (output), 6-lane return (input).
const IFACE_8x6: DeviceDescriptor = {
  ...IFACE,
  typeId: "iface86",
  ports: [
    { ...IFACE.ports[0], channels: 8 },
    { ...IFACE.ports[1], channels: 6 },
  ],
};
const USB_CAT = [COMPUTER, IFACE_8x6];

// A single duplex USB cable from `from`'s USB output to `to`'s USB input.
const usbCable = (from: string, to: string): Connection => ({
  from: { device: from, port: 0 },
  to: { device: to, port: 0 },
  duplex: true,
});
const deviceOf = (scene: Scene, id: string) =>
  scene.patch.devices.find((d) => d.id === id) ?? expect.fail(`no device ${id}`);

describe("enumerateComputerUsb", () => {
  it("adopts the attached interface's send/return counts and resets the matrix", () => {
    const conn = usbCable("if", "pc");
    const scene = makeScene({
      devices: [
        { id: "if", typeId: "iface86" },
        { id: "pc", typeId: "computer" },
      ],
      connections: [conn],
    });
    // A stale routing override, to prove re-enumeration resets it.
    deviceOf(scene, "pc").params = [{ id: 0, value: 0.5 }];

    const changed = enumerateComputerUsb(scene, typeDescriber(scene, USB_CAT), conn);

    expect(changed).toBe(true);
    const pc = deviceOf(scene, "pc");
    expect(pc.config).toEqual([
      { key: "usb_sends", value: 8 },
      { key: "usb_returns", value: 6 },
    ]);
    expect(pc.params).toEqual([]); // matrix reset to the loopback default
  });

  it("reverts to the built-in 2×2 when the interface is unplugged", () => {
    const conn = usbCable("if", "pc");
    // The cable is already gone (disconnect removed it); the computer still carries its 8×6 config.
    const scene = makeScene({
      devices: [
        { id: "if", typeId: "iface86" },
        { id: "pc", typeId: "computer" },
      ],
      connections: [],
    });
    deviceOf(scene, "pc").config = [
      { key: "usb_sends", value: 8 },
      { key: "usb_returns", value: 6 },
    ];

    const changed = enumerateComputerUsb(scene, typeDescriber(scene, USB_CAT), conn);

    expect(changed).toBe(true);
    expect(deviceOf(scene, "pc").config).toEqual([
      { key: "usb_sends", value: 2 },
      { key: "usb_returns", value: 2 },
    ]);
  });

  it("is a no-op for a computer↔computer USB link (neither adapts)", () => {
    const conn = usbCable("pc1", "pc2");
    const scene = makeScene({
      devices: [
        { id: "pc1", typeId: "computer" },
        { id: "pc2", typeId: "computer" },
      ],
      connections: [conn],
    });

    const changed = enumerateComputerUsb(scene, typeDescriber(scene, USB_CAT), conn);

    expect(changed).toBe(false); // both keep the default 2×2 — no config written
    expect(deviceOf(scene, "pc1").config).toBeUndefined();
  });
});

describe("DAW track model", () => {
  it("resizeTracks grows with defaults and shrinks from the tail", () => {
    const scene = makeScene({ devices: [{ id: "pc", typeId: "computer" }] });

    // Grow from nothing to 3 tracks, 8 sends: each defaults to monitor its own send at unity, disarmed.
    const grown = resizeTracks(scene, "pc", 3, 8);
    expect(grown).toEqual([
      { input: 0, armed: false, monitoring: true, level: 1 },
      { input: 1, armed: false, monitoring: true, level: 1 },
      { input: 2, armed: false, monitoring: true, level: 1 },
    ]);
    expect(scene.ui.tracks?.pc).toBe(grown);

    // A custom edit on track 1 survives a grow (append-only) …
    grown[1].armed = true;
    resizeTracks(scene, "pc", 4, 8);
    expect(scene.ui.tracks?.pc[1].armed).toBe(true);
    expect(scene.ui.tracks?.pc).toHaveLength(4);

    // … and shrinking drops the tail.
    resizeTracks(scene, "pc", 2, 8);
    expect(scene.ui.tracks?.pc).toHaveLength(2);
    expect(scene.ui.tracks?.pc[1].armed).toBe(true);
  });

  it("resizeTracks clamps the default input to the send count", () => {
    const scene = makeScene({ devices: [{ id: "pc", typeId: "computer" }] });
    // 3 tracks but only 2 sends → track 2 defaults to the last valid lane (1), not lane 2.
    expect(resizeTracks(scene, "pc", 3, 2).map((t) => t.input)).toEqual([0, 1, 1]);
  });

  it("setSceneTrack merges a field, creating intervening tracks", () => {
    const scene = makeScene({ devices: [{ id: "pc", typeId: "computer" }] });
    // Set track 2's level before the list exists → tracks 0,1 are defaulted, 2 gets the level.
    setSceneTrack(scene, "pc", 2, 8, { level: 0.5 });
    const tracks = scene.ui.tracks?.pc;
    expect(tracks).toHaveLength(3);
    expect(tracks?.[0]).toEqual({ input: 0, armed: false, monitoring: true, level: 1 });
    expect(tracks?.[2]).toEqual({ input: 2, armed: false, monitoring: true, level: 0.5 });

    // A later edit merges (doesn't clobber other fields).
    setSceneTrack(scene, "pc", 2, 8, { armed: true });
    expect(scene.ui.tracks?.pc[2]).toEqual({ input: 2, armed: true, monitoring: true, level: 0.5 });
  });

  it("keeps two computers' track models independent", () => {
    const scene = makeScene({
      devices: [
        { id: "pcA", typeId: "computer" },
        { id: "pcB", typeId: "computer" },
      ],
    });
    setSceneTrack(scene, "pcA", 0, 8, { armed: true });
    setSceneTrack(scene, "pcB", 0, 8, { level: 0.25 });
    expect(scene.ui.tracks?.pcA[0].armed).toBe(true);
    expect(scene.ui.tracks?.pcB[0].armed).toBe(false);
    expect(scene.ui.tracks?.pcB[0].level).toBe(0.25);
  });
});
