import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultScene,
  loadScene,
  openingScene,
  parseScene,
  parseSpaces,
  readScene,
  SCHEMA_VERSION,
  type Scene,
  saveScene,
  serializeScene,
  studioSpaceList,
} from "../src/scene-store";
import studioSpaces from "../src/studio-spaces.json";

describe("scene store", () => {
  it("the default scene places every patch device in the first (control) room", () => {
    const scene = defaultScene();
    const ids = scene.patch.devices.map((d) => d.id);
    for (const id of ids) {
      const placement = scene.ui.placements[id];
      expect(placement).toBeDefined();
      expect(placement.space).toBe(scene.ui.spaces[0].id);
    }
    expect(scene.ui.spaces[0].id).toBe("control-room");
  });

  it("the default scene carries the authored studio spaces from the data file", () => {
    const scene = defaultScene();
    expect(scene.ui.spaces).toEqual(studioSpaces);
    expect(scene.ui.spaces.map((s) => s.name)).toEqual(["Control Room", "Live Room"]);
  });

  it("each scene gets its own copy of the authored spaces", () => {
    const a = defaultScene();
    a.ui.spaces[0].room.width = 1;
    a.ui.spaces[0].name = "edited";
    expect(defaultScene().ui.spaces).toEqual(studioSpaces);
    expect(studioSpaceList()).toEqual(studioSpaces);
  });

  it("the default scene is a rectangular room of front-wall desktop gear (the monitoring loop)", () => {
    const scene = defaultScene();
    const space = scene.ui.spaces[0];
    // A rectangular room, wider than deep → the left/right walls are the shorter sides.
    expect(space.room.width).toBeGreaterThan(space.room.depth);
    // The loop is all desktop gear (8i6 + computer + synth + controller + speaker) — no rack.
    expect(scene.ui.racks).toEqual([]);
    // Every device stands against the front wall (where the window to the live room is).
    for (const place of Object.values(scene.ui.placements)) {
      expect(place.wall).toBe("front");
    }
    // The interface, the computer, and the speaker are all present and placed.
    expect(scene.ui.placements.if.wall).toBe("front");
    expect(scene.ui.placements.computer.wall).toBe("front");
    expect(scene.ui.placements.spk.wall).toBe("front");
  });

  it("the default scene gives the computer one DAW track (monitors send 0 → master at unity)", () => {
    const scene = defaultScene();
    expect(scene.ui.tracks?.computer).toEqual([
      { input: 0, armed: false, monitoring: true, level: 1 },
    ]);
  });

  it("round-trips a scene through serialize/parse, placements included", () => {
    const scene = defaultScene();
    const back = parseScene(serializeScene(scene));
    expect(back).toEqual(scene);
  });

  it("discards a save at a different schema version (no migration)", () => {
    const scene = defaultScene();
    const stale = serializeScene({ ...scene, schemaVersion: SCHEMA_VERSION - 1 });
    expect(parseScene(stale)).toBeNull();
  });

  it("returns null on malformed JSON or a missing patch/ui", () => {
    expect(parseScene("not json")).toBeNull();
    expect(parseScene(JSON.stringify({ schemaVersion: SCHEMA_VERSION, ui: {} }))).toBeNull();
    expect(parseScene(JSON.stringify({ schemaVersion: SCHEMA_VERSION, patch: {} }))).toBeNull();
  });
});

// A scene that uses every field a save can hold.
function fullScene(): Scene {
  const scene = defaultScene();
  scene.patch.connections[1].cable = {
    typeId: "patch_short",
    resistanceOhms: 0.05,
    capacitanceFarads: 5e-11,
  };
  scene.patch.connections[2].duplex = true;
  scene.ui.racks = [
    {
      id: "rack",
      space: "control-room",
      wall: "left",
      facing: "back",
      position: { x: 1, y: 2, z: 3 },
      slots: 8,
    },
  ];
  scene.ui.placements.spk.rack = { id: "rack", uSlot: 2 };
  scene.ui.portals = { "a|b": { dx: 4, dy: 5 } };
  scene.ui.bench = { dev: { x: 6, y: 7, facing: "front" } };
  scene.ui.benchWatch = [{ device: "synth", kind: "param", id: "0" }];
  scene.ui.tracks = {
    computer: [{ input: 0, armed: false, monitoring: true, level: 1, name: "Vox" }],
  };
  return scene;
}

type Path = (string | number)[];

// Every path in `value` to a leaf or container `pick` selects.
function pathsTo(value: unknown, pick: (v: unknown) => boolean, path: Path = []): Path[] {
  const here = pick(value) ? [path] : [];
  if (typeof value !== "object" || value === null) return here;
  const inner = Object.entries(value).flatMap(([k, v]) =>
    pathsTo(v, pick, [...path, Array.isArray(value) ? Number(k) : k]),
  );
  return [...here, ...inner];
}

// A copy of `scene` as JSON text with the value at `path` replaced by the JSON text `json`.
function withJson(scene: Scene, path: Path, json: string): string {
  const copy = JSON.parse(serializeScene(scene));
  const parent = path.slice(0, -1).reduce((node, key) => node[key], copy);
  parent[path[path.length - 1]] = "@@";
  return JSON.stringify(copy).replace('"@@"', json);
}

const named = (path: Path): string =>
  path.reduce<string>((s, k) => (typeof k === "number" ? `${s}[${k}]` : `${s}.${k}`), "scene");

describe("a malformed save", () => {
  const body: Path[] = pathsTo(fullScene(), () => true).filter(
    ([top, ...rest]) => top === "patch" || (top === "ui" && rest.length > 0),
  );

  it("accepts a scene that uses every field", () => {
    expect(readScene(serializeScene(fullScene()))).toEqual({ scene: fullScene() });
  });

  it("reports the empty ui and patch that used to break every load", () => {
    const raw = JSON.stringify({ schemaVersion: SCHEMA_VERSION, ui: {}, patch: {} });
    expect(readScene(raw).problem).toBe("scene.ui.spaces: expected a list");
  });

  const numbers = pathsTo(fullScene(), (v) => typeof v === "number").filter(
    ([top]) => top !== "schemaVersion",
  );
  // `null` is what JSON makes of NaN; 1e999 parses to Infinity.
  it.each(
    numbers.map((path) => [named(path), path] as const),
  )("rejects a non-finite %s", (name, path) => {
    for (const json of ["null", "1e999", '"1"']) {
      expect(readScene(withJson(fullScene(), path, json)).problem).toContain(`${name}: `);
    }
  });

  it("rejects null in place of any field", () => {
    for (const path of body) {
      expect(readScene(withJson(fullScene(), path, "null")).problem).toContain(named(path));
    }
  });

  it("rejects a rack too tall to draw", () => {
    const raw = withJson(fullScene(), ["ui", "racks", 0, "slots"], "1000000000");
    expect(readScene(raw).problem).toContain("scene.ui.racks[0].slots");
  });

  it("rejects duplicates in the lists the views key by identity", () => {
    const lists = (s: Scene): unknown[][] => [
      s.patch.devices,
      s.patch.connections,
      s.ui.spaces,
      s.ui.racks,
      s.ui.benchWatch ?? [],
    ];
    for (let i = 0; i < lists(fullScene()).length; i++) {
      const scene = fullScene();
      const list = lists(scene)[i];
      list.push(structuredClone(list[0]));
      expect(readScene(serializeScene(scene)).problem).toContain("expected no duplicates");
    }
  });

  it("rejects a rack and a device sharing an id, since the stage lists them together", () => {
    const scene = fullScene();
    scene.ui.racks.push({ ...scene.ui.racks[0], id: "synth" });
    expect(readScene(serializeScene(scene)).problem).toBe(
      'scene.ui.racks[1].id: expected an id no device has, not "synth"',
    );
  });
});

describe("the stored scene", () => {
  const KEY = "aes.scene";
  let stored: Map<string, string>;

  beforeEach(() => {
    stored = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => void stored.set(k, v),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("opens the default scene quietly when nothing is saved", () => {
    expect(loadScene()).toBeNull();
    expect(openingScene()).toEqual({ scene: defaultScene() });
  });

  it("opens a readable save, with the default scene to fall back on", () => {
    saveScene(fullScene());
    expect(openingScene()).toEqual({ scene: fullScene(), fallback: defaultScene() });
  });

  it("opens the default scene with a message, and keeps the save, when it is unreadable", () => {
    const noRooms = fullScene();
    noRooms.ui.spaces = [];
    const old = { ...fullScene(), schemaVersion: SCHEMA_VERSION - 1 };
    for (const raw of ["{oops", "null", serializeScene(noRooms), serializeScene(old)]) {
      stored.set(KEY, raw);
      const { scene, notice } = openingScene();
      expect(scene).toEqual(defaultScene());
      expect(notice).toMatch(/can't be used/);
      expect(stored.get(KEY)).toBe(raw);
    }
  });
});

describe("gear the studio couldn't show", () => {
  const cases: [string, (s: Scene) => void, string][] = [
    ["no placements", (s) => (s.ui.placements = {}), 'device "ctrl" isn\'t placed'],
    // An id that every object inherits a property for.
    ["an inherited key", (s) => (s.patch.devices[0].id = "toString"), 'device "toString"'],
    ["an unknown room", (s) => (s.ui.placements.synth.space = "attic"), 'device "synth"'],
    ["an unknown rack", (s) => (s.ui.racks = []), 'device "spk"'],
    ["a rack in an unknown room", (s) => (s.ui.racks[0].space = "attic"), 'rack "rack"'],
  ];
  it.each(cases)("is reported: %s", (_, edit, problem) => {
    const scene = fullScene();
    edit(scene);
    vi.stubGlobal("localStorage", { getItem: () => serializeScene(scene) });
    expect(loadScene()?.problem).toContain(problem);
    vi.unstubAllGlobals();
    // A bench has no placements, so reading one doesn't ask for them.
    expect(readScene(serializeScene(scene)).problem).toBeUndefined();
  });

  it("allows what a mounted device or a removed one leaves behind", () => {
    const scene = fullScene();
    scene.ui.placements.spk.space = "attic"; // mounted: its rack says where it is
    scene.ui.placements.gone = { ...scene.ui.placements.synth, space: "attic" };
    vi.stubGlobal("localStorage", { getItem: () => serializeScene(scene) });
    expect(loadScene()?.problem).toBeUndefined();
    vi.unstubAllGlobals();
  });
});

describe("authored spaces", () => {
  const room = { width: 4000, depth: 3000, height: 1400 };

  it("accepts a well-formed list", () => {
    const spaces = [{ id: "a", name: "A", room }];
    expect(parseSpaces(spaces)).toEqual(spaces);
  });

  it("rejects an empty or non-array list", () => {
    expect(() => parseSpaces([])).toThrow(/non-empty/);
    expect(() => parseSpaces({})).toThrow(/non-empty/);
  });

  it("rejects duplicate ids", () => {
    const dup = [
      { id: "a", name: "A", room },
      { id: "a", name: "B", room },
    ];
    expect(() => parseSpaces(dup)).toThrow(/duplicate id "a"/);
  });

  it("rejects a missing id or name", () => {
    expect(() => parseSpaces([{ name: "A", room }])).toThrow(/missing id/);
    expect(() => parseSpaces([{ id: "a", room }])).toThrow(/missing name/);
  });

  it("rejects missing or non-positive room dimensions", () => {
    expect(() => parseSpaces([{ id: "a", name: "A" }])).toThrow(/positive/);
    expect(() => parseSpaces([{ id: "a", name: "A", room: { ...room, depth: 0 } }])).toThrow(
      /positive/,
    );
    expect(() => parseSpaces([{ id: "a", name: "A", room: { ...room, height: "1" } }])).toThrow(
      /positive/,
    );
  });
});
