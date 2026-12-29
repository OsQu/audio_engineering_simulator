// Structural validation of a saved scene: is this JSON the shape the app reads without checking? A save
// comes from storage or a URL, so it can be hand-edited or corrupt, and one missing array would throw in
// the middle of a render on every load. The first problem is reported with its path.
//
// This checks shape only. Whether the *values* make a buildable patch (known types, ports, ranges) is the
// engine's call, which answers with an error naming the device or connection.

import type { Scene, SceneUi } from "./scene-store";

/** Throws a {@link SceneFormatError} naming `path` unless `value` has the expected shape. */
type Check = (value: unknown, path: string) => void;

export class SceneFormatError extends Error {}

function expected(what: string, path: string): never {
  throw new SceneFormatError(`${path}: expected ${what}`);
}

/** A check from a yes/no test and the words for what it wants. */
const is =
  (what: string, test: (value: unknown) => boolean): Check =>
  (value, path) => {
    if (!test(value)) expected(what, path);
  };

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const text = is("text", (v) => typeof v === "string");
const flag = is("true or false", (v) => typeof v === "boolean");
const number = is("a finite number", isNumber);
const positive = is("a positive number", (v) => isNumber(v) && v > 0);
const index = is("a whole number from 0", (v) => Number.isInteger(v) && (v as number) >= 0);
// The studio draws one row per slot, so a corrupt count would hang the page. Real racks stop near 50U.
const rackSlots = is(
  "a whole number from 1 to 100",
  (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 100,
);
const oneOf = (...values: string[]): Check =>
  is(values.join(" or "), (v) => typeof v === "string" && values.includes(v));

const optional =
  (check: Check): Check =>
  (value, path) => {
    if (value !== undefined) check(value, path);
  };

const object =
  (fields: Record<string, Check>): Check =>
  (value, path) => {
    if (!isRecord(value)) return expected("an object", path);
    for (const [name, check] of Object.entries(fields)) check(value[name], `${path}.${name}`);
  };

const recordOf =
  (check: Check): Check =>
  (value, path) => {
    if (!isRecord(value)) return expected("an object", path);
    for (const [name, entry] of Object.entries(value)) check(entry, `${path}.${name}`);
  };

/** A list of `check`ed entries. With `keyOf`, no two entries may share a key: the views render these
 *  lists keyed, and a duplicate key throws. */
const listOf =
  (check: Check, keyOf?: (entry: never) => unknown): Check =>
  (value, path) => {
    if (!Array.isArray(value)) return expected("a list", path);
    const seen = new Set<string>();
    value.forEach((entry, i) => {
      check(entry, `${path}[${i}]`);
      if (!keyOf) return;
      const key = JSON.stringify(keyOf(entry as never));
      if (seen.has(key)) expected("no duplicates", `${path}[${i}]`);
      seen.add(key);
    });
  };

const byId = (entry: { id: string }): string => entry.id;

const wall = oneOf("front", "back", "left", "right");
const facing = oneOf("front", "back");
const vec3 = object({ x: number, y: number, z: number });
const portRef = object({ device: text, port: index });

const patch = object({
  devices: listOf(
    object({
      id: text,
      typeId: text,
      params: optional(listOf(object({ id: index, value: number }))),
      config: optional(listOf(object({ key: text, value: number }))),
    }),
    byId,
  ),
  connections: listOf(
    object({
      from: portRef,
      to: portRef,
      cable: optional(
        object({ typeId: optional(text), resistanceOhms: number, capacitanceFarads: number }),
      ),
      duplex: optional(flag),
    }),
    ({ from, to }: { from: PortKey; to: PortKey }) => [from.device, from.port, to.device, to.port],
  ),
  output: portRef,
});
type PortKey = { device: string; port: number };

// One entry per `SceneUi` field, so a field added there without a check fails to compile.
const uiFields: Record<keyof SceneUi, Check> = {
  spaces: listOf(
    object({
      id: text,
      name: text,
      room: object({ width: positive, depth: positive, height: positive }),
    }),
    byId,
  ),
  racks: listOf(
    object({ id: text, space: text, wall, facing, position: vec3, slots: rackSlots }),
    byId,
  ),
  placements: recordOf(
    object({
      space: text,
      wall,
      position: vec3,
      rack: optional(object({ id: text, uSlot: index })),
      facing,
    }),
  ),
  portals: optional(recordOf(object({ dx: number, dy: number }))),
  bench: optional(recordOf(object({ x: number, y: number, facing: optional(facing) }))),
  benchWatch: optional(
    listOf(
      object({ device: text, kind: oneOf("param", "config", "readout"), id: text }),
      ({ device, kind, id }: { device: string; kind: string; id: string }) => [device, kind, id],
    ),
  ),
  tracks: optional(
    recordOf(
      listOf(
        object({
          input: index,
          armed: flag,
          monitoring: flag,
          level: number,
          name: optional(text),
        }),
      ),
    ),
  ),
};

const sceneBody = object({ ui: object(uiFields), patch });

/** Check that `value` has a scene's `ui` and `patch` in the shape the app relies on.
 *  @throws {SceneFormatError} naming the first field that doesn't. */
export function assertSceneBody(value: unknown): asserts value is Pick<Scene, "ui" | "patch"> {
  sceneBody(value, "scene");
  const { ui, patch } = value as Pick<Scene, "ui" | "patch">;
  // The stage keys racks and devices together, so an id shared across the two lists throws as well.
  const devices = new Set(patch.devices.map((d) => d.id));
  ui.racks.forEach(({ id }, i) => {
    if (devices.has(id)) expected(`an id no device has, not "${id}"`, `scene.ui.racks[${i}].id`);
  });
}
