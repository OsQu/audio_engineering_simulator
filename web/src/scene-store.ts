// The authoritative *scene* the UI owns, and its durable save format.
//
// A scene is the whole studio: UI-only spatial data (spaces, racks, where each device sits) plus the
// runnable `Patch` the engine builds from. This is the layer the architecture put in TS, not Rust:
// the save file is **versioned JSON** owned here; the engine only ever receives the current `patch`
// projection (no spaces, racks, or placement), which it deserializes and builds.
//
// localStorage is disposable (no real scenes are persisted anywhere), so there is **no migration** —
// a save that doesn't match the current schema is left alone and the default scene is used, with a
// message.

import type { Patch } from "./scene";
import { assertSceneBody, SceneFormatError } from "./scene-parse";
import type { Room, Vec3, Wall } from "./spatial";
import studioSpaces from "./studio-spaces.json";

/** Bump when a saved scene can no longer load correctly. That includes a param or port id that comes to mean
 *  something else (test/saved-ids.test.ts). An old save is then reported and replaced by the default scene,
 *  but stays stored until the user saves. */
export const SCHEMA_VERSION = 18;

/** A space (room) in the studio — a UI grouping over the one engine graph (the engine never knows
 *  about rooms). A space is a **rectangular room**: gear stands against one of four walls, each an
 *  elevation view you turn between, over a top-down floor plan. Spaces are authored data (the studio's
 *  rooms are declared in `studio-spaces.json`); the operator moves gear between them but never creates
 *  one. */
export interface Space {
  /** Stable space id, referenced by a device's `Placement.space` and a `Rack.space`. */
  id: string;
  /** Human display name. */
  name: string;
  /** The room's floor extent + wall height (world mm). The four walls (front/back/left/right) are
   *  derived from this rectangle; nothing stores per-wall geometry. */
  room: Room;
}

/** A 19" rack — a container of U-slots that rackmount gear mounts into. UI-only (the engine has no
 *  rooms or racks). Racks can be repositioned. */
export interface Rack {
  /** Stable rack id, referenced by a device's `Placement.rack.id`. */
  id: string;
  /** The space this rack stands in. */
  space: string;
  /** Which wall the rack stands against — the elevation it (and its mounted gear) appears in. */
  wall: Wall;
  /** Which way the rack is turned. A rack is a physical box: turning it around (`"back"`) exposes the
   *  rear I/O of **all** its mounted gear at once. Mounted gear can't be flipped on its own (it's bolted
   *  in) — its shown side follows the rack's `facing` (see `effectiveFacing`); to flip one unit you eject
   *  it from the rack first. */
  facing: DeviceFacing;
  /** Lower-left-front corner of the **U-slot region**, world millimetres (the frame draws around it). */
  position: Vec3;
  /** Number of U-slots. */
  slots: number;
}

/** Which panel faces the operator — the device can be flipped front↔back directly. */
export type DeviceFacing = "front" | "back";

/** Toggle a facing front↔back — the one flip operation, shared by every "turn it around" control (a
 *  free-standing device, a rack, a bench device). */
export const flip = (f: DeviceFacing): DeviceFacing => (f === "back" ? "front" : "back");

/** One device's placement in the spatial world. The **single 3-D coordinate truth** (the spatial
 *  model projects it to a rendered view): free-standing gear lives at `position`; rack-mounted gear's
 *  position is derived from its rack + U-slot instead. UI-only — never sent to the engine. */
export interface Placement {
  /** The id of the space (room) this device sits in. */
  space: string;
  /** Which wall this device stands against — the elevation it appears in. Mounted gear inherits its
   *  rack's wall (kept in sync when it mounts), mirroring how it inherits the rack's `space`. */
  wall: Wall;
  /** Free-standing lower-left-front corner, world mm. Used when not mounted in a rack. */
  position: Vec3;
  /** If mounted: which rack + bottom U-slot. Absent ⇒ free-standing at `position`. */
  rack?: { id: string; uSlot: number };
  /** Which panel faces the operator (front or back). */
  facing: DeviceFacing;
}

/** A manual offset (surface mm) for a cross-view cable's portal chip from its jack anchor — lets the
 *  operator drag a portal out of the way. Keyed per connection + end (see `portalKey` in the app). */
export interface PortalOffset {
  dx: number;
  dy: number;
}

/** One pinned entry on the bench debug watch-list: a device instance's param, structural config, or
 *  readout, addressed by kind + id. `id` is the stringified param/readout id (its position in the
 *  exposed list) or the config key — a uniform string so it round-trips + keys cleanly. Lives in
 *  `scene.ui` so pins survive the `wasm:watch` reload (like the rest of the bench state). */
export interface BenchWatch {
  device: string;
  kind: "param" | "config" | "readout";
  id: string;
}

/** One DAW track's UI + control state, persisted per `computer` device. Engine track
 *  state (arm/monitor/input/fader) is **runtime-only** — reset on every recompile — so the durable truth
 *  lives here and the session re-applies it after each build. The index in a device's `tracks` array is
 *  the track number; the fields mirror `MultitrackRecorder::new`'s construction defaults. */
export interface TrackUi {
  /** Assigned record/monitor source — the USB **send** lane this track records and (monitoring) hears. */
  input: number;
  /** Record-armed: only armed tracks capture, and only while the transport is recording. */
  armed: boolean;
  /** Input monitoring: pass the assigned send through the channel (and its fader). */
  monitoring: boolean;
  /** Fader level (linear gain, `0..MAX_GAIN`=4), de-zippered by the recorder's own smoother. */
  level: number;
  /** Optional display name (the UI falls back to "Track N"). */
  name?: string;
}

/** A fresh track's default state — mirrors `MultitrackRecorder::new` (monitor its own send at unity,
 *  disarmed). `sends` clamps the default input to a valid lane (track `t` → send `min(t, sends−1)`). */
export function defaultTrack(index: number, sends: number): TrackUi {
  return {
    input: Math.min(index, Math.max(0, sends - 1)),
    armed: false,
    monitoring: true,
    level: 1,
  };
}

/** UI-only scene data — never sent to the engine. The spatial world: spaces, racks, where each device
 *  sits, and any moved portal chips. Placement keys are device instance ids (matching a patch
 *  `DeviceInstance.id`); `portals` keys are `${connectionKey}|${end}`. */
export interface SceneUi {
  spaces: Space[];
  racks: Rack[];
  placements: Record<string, Placement>;
  /** Manual portal-chip offsets; absent entries fall back to the default placement. */
  portals: Record<string, PortalOffset>;
  /** Per-device bench state on the flat **workbench** — drag offset (surface mm) + which face is turned
   *  toward the operator (the DUT ignores facing; it shows both faces at once). The bench is a 2-D layout,
   *  not a spatial room — no walls/racks/`placements`, so it can't reuse `Placement`. Absent entries sit
   *  at their signal-flow-stack slot, front-facing. Unused by the scene view; round-trips through the
   *  bench's URL persistence like the rest of `ui`. Optional so scene-view saves omit it. */
  bench?: Record<string, { x: number; y: number; facing?: DeviceFacing }>;
  /** Bench debug watch-list: the pinned params/configs/readouts the debug panel monitors live. Optional
   *  (only the bench writes it); round-trips through the bench URL so pins survive a `wasm:watch` reload. */
  benchWatch?: BenchWatch[];
  /** Per-`computer` DAW track state (deviceId → per-track, index = track number), re-applied to the
   *  engine after every build. Absent for a scene with no DAW tracks; the session then defaults from the
   *  recorder. Track *count* lives in the patch (the `track_count` config); this is the per-track state. */
  tracks?: Record<string, TrackUi[]>;
}

/** A whole scene: a version stamp, UI-only spatial data, and the runnable patch. The unit we save/load. */
export interface Scene {
  schemaVersion: number;
  ui: SceneUi;
  patch: Patch;
}

/** Validate a list of authored spaces: at least one, unique non-empty ids, a name, and positive room
 *  dimensions. Returns the typed list, or throws naming the first problem — the studio's rooms are
 *  authored data, so a malformed file is a build-time mistake to surface loudly, not a runtime state. */
export function parseSpaces(raw: unknown): Space[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("studio spaces: expected a non-empty array of spaces");
  }
  const seen = new Set<string>();
  return raw.map((entry, i): Space => {
    const { id, name, room } = (entry ?? {}) as Partial<Space>;
    if (typeof id !== "string" || id === "") throw new Error(`studio spaces[${i}]: missing id`);
    if (seen.has(id)) throw new Error(`studio spaces[${i}]: duplicate id "${id}"`);
    seen.add(id);
    if (typeof name !== "string" || name === "") {
      throw new Error(`studio spaces[${i}] "${id}": missing name`);
    }
    const dims = [room?.width, room?.depth, room?.height];
    if (!room || !dims.every((d) => typeof d === "number" && Number.isFinite(d) && d > 0)) {
      throw new Error(`studio spaces[${i}] "${id}": room needs positive width/depth/height (mm)`);
    }
    return { id, name, room: { width: room.width, depth: room.depth, height: room.height } };
  });
}

/** The studio's authored rooms, from `studio-spaces.json`. The first is the control room, where the
 *  default scene's gear stands. */
const STUDIO_SPACES: readonly Space[] = parseSpaces(studioSpaces);

/** A fresh copy of the studio's authored spaces — what a new scene's `ui.spaces` starts as. A copy, so
 *  editing one scene's rooms can never reach another scene or the authored list. */
export function studioSpaceList(): Space[] {
  return STUDIO_SPACES.map((s) => ({ ...s, room: { ...s.room } }));
}

/** The control room's id — the default scene places every device here. */
const CONTROL_ROOM_ID = STUDIO_SPACES[0].id;

/** A free-standing placement on the floor against `wall`, at floor position `(x, z)` world mm. */
function free(wall: Wall, x: number, z: number): Placement {
  return {
    space: CONTROL_ROOM_ID,
    wall,
    position: { x, y: 0, z },
    facing: "front",
  };
}

/** The default studio: the classic **interface monitoring loop**, closed through the computer. A MIDI
 * controller plays a synth into the Scarlett 8i6's first combo input; the 8i6 records it over USB to the
 * computer (an 8-lane "send", metered per lane), the computer loops it straight back (send 1 → return 1),
 * and the 8i6 monitors the returning signal out Line Out 1 to the speaker. So the sound travels the full
 * round-trip **through the computer** — the return edge carries one block of latency (the computer's USB
 * output is a round-trip-latency source), which is exactly what lets the loop close without a feedback
 * cycle. The 8i6's routing matrix sits at its identity default (Pre 1 → USB 1 on the record side,
 * DAW 1 → Line Out 1 on the playback side), and the unit is switched on with its monitor open, so you
 * play out of the box by focusing the controller (its events cable also drives the synth's keybed).
 *
 * All five devices are desktop gear standing along the control room's **front** wall (no rack); the
 * scene carries every authored space, so the other rooms start empty. The `typeId`s match the
 * `devices` catalog; device ids are what control messages address. */
export function defaultScene(): Scene {
  const patch: Patch = {
    devices: [
      { id: "ctrl", typeId: "midi_controller" },
      { id: "synth", typeId: "synth_voice" },
      // The interface is switched on with its monitor open (both are device-level param groups; a real
      // 8i6 boots powered-off, so the scene turns it on). The routing matrix stays at its identity
      // default — precisely the record + playback path this loop needs.
      {
        id: "if",
        typeId: "scarlett_8i6",
        params: [
          { id: 204, value: 1.0 }, // Monitor level
          { id: 205, value: 1.0 }, // Power
        ],
      },
      // The computer adopts the attached 8i6's published USB shape (8-lane send / 6-lane return) — a
      // loaded patch never enumerates, so the config is authored here (it's what USB-connect enumeration
      // would write). Without it the computer is the built-in 2×2 card and the 8-lane send wouldn't fit.
      {
        id: "computer",
        typeId: "computer",
        config: [
          { key: "usb_sends", value: 8 },
          { key: "usb_returns", value: 6 },
        ],
      },
      { id: "spk", typeId: "speaker" },
    ],
    connections: [
      // Controller MIDI-OUT → synth MIDI-IN: play out of the box by focusing the controller.
      { from: { device: "ctrl", port: 0 }, to: { device: "synth", port: 0 } },
      // Synth → 8i6 combo input 1 (analog).
      { from: { device: "synth", port: 0 }, to: { device: "if", port: 0 } },
      // 8i6 USB send (8-lane) → computer (records + meters the sends).
      { from: { device: "if", port: 0 }, to: { device: "computer", port: 0 } },
      // Computer USB return (6-lane) → 8i6 USB return. This edge is *delayed* (the computer declares its
      // USB output a round-trip-latency source), which is what breaks the otherwise-cyclic loop.
      { from: { device: "computer", port: 0 }, to: { device: "if", port: 7 } },
      // 8i6 Line Out 1 (the monitored return) → speaker.
      { from: { device: "if", port: 2 }, to: { device: "spk", port: 0 } },
    ],
    output: { device: "spk", port: 0 },
  };

  const frontZ = 2600; // desktop gear stands near the control room's front wall (room depth 3000)
  return {
    schemaVersion: SCHEMA_VERSION,
    ui: {
      spaces: studioSpaceList(),
      racks: [],
      placements: {
        synth: free("front", 300, frontZ),
        ctrl: free("front", 1100, frontZ),
        if: free("front", 2000, frontZ),
        computer: free("front", 2900, frontZ),
        spk: free("front", 3600, frontZ),
      },
      portals: {},
      // One default DAW track: monitors send 0 → master at unity, disarmed — the monitoring loop the
      // default scene sounds through. (The computer's `track_count` config defaults to 1.)
      tracks: { computer: [defaultTrack(0, 8)] },
    },
    patch,
  };
}

const STORAGE_KEY = "aes.scene";

/** Serialize a scene to the durable JSON string (human-readable, debuggable, diffable). */
export function serializeScene(scene: Scene): string {
  return JSON.stringify(scene);
}

/** What reading a saved scene gives: the scene, or why it can't be used. */
export type SceneRead =
  | { scene: Scene; problem?: undefined }
  | { scene?: undefined; problem: string };

/** Read a saved scene string. No migration: a mismatched version is a problem like any other. Pure — no
 *  localStorage, so it's unit-testable. */
export function readScene(raw: string): SceneRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { problem: "it isn't valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null) return { problem: "it isn't a scene" };
  if ((parsed as Partial<Scene>).schemaVersion !== SCHEMA_VERSION) {
    return { problem: "it comes from another version of the app" };
  }
  try {
    assertSceneBody(parsed);
  } catch (err) {
    if (err instanceof SceneFormatError) return { problem: err.message };
    throw err;
  }
  return { scene: { schemaVersion: SCHEMA_VERSION, ui: parsed.ui, patch: parsed.patch } };
}

/** The scene in a saved string, or `null` if it can't be used (see {@link readScene} for why). */
export function parseScene(raw: string): Scene | null {
  return readScene(raw).scene ?? null;
}

/** Persist a scene to localStorage as versioned JSON.
 *  @throws when the browser refuses the write, e.g. a `QuotaExceededError` with storage full. */
export function saveScene(scene: Scene): void {
  localStorage.setItem(STORAGE_KEY, serializeScene(scene));
}

/** The first thing the studio would hide without a word because the place it stands in doesn't exist, or
 *  `undefined`. A mounted device stands where its rack does. Whether it fits its slot needs the catalog
 *  (see `misfitGear`). */
function unplacedGear({ ui, patch }: Scene): string | undefined {
  const spaces = new Set(ui.spaces.map((s) => s.id));
  const racks = new Set(ui.racks.map((r) => r.id));
  const lostRack = ui.racks.find((r) => !spaces.has(r.space));
  if (lostRack) return `rack "${lostRack.id}" is in a room that doesn't exist`;
  for (const { id } of patch.devices) {
    if (!Object.hasOwn(ui.placements, id)) return `device "${id}" isn't placed in any room`;
    const { rack, space } = ui.placements[id];
    if (rack && !racks.has(rack.id)) return `device "${id}" is in a rack that doesn't exist`;
    if (!rack && !spaces.has(space)) return `device "${id}" is in a room that doesn't exist`;
  }
}

/** Read the saved scene, or `null` if nothing is saved. Reading never changes what is stored, so an
 *  unreadable save stays until the user saves over it. */
export function loadScene(): SceneRead | null {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw === null) return null;
  const read = readScene(raw);
  if (!read.scene) return read;
  // Only the bench runs without rooms or placements; the studio shows gear by the room it stands in.
  if (read.scene.ui.spaces.length === 0) return { problem: "it has no rooms" };
  const problem = unplacedGear(read.scene);
  return problem ? { problem } : read;
}

/** What to tell the user when the saved scene is replaced by the default one. */
export function savedSceneNotice(why: string): string {
  return `Your saved scene can't be used, so this is the default one: ${why}. The save is untouched until you save again.`;
}

/** The studio's opening scene: the saved one, or the default one with a `notice` if the save is
 *  unreadable. `fallback` is the scene to use if the engine then refuses the saved one. */
export function openingScene(): { scene: Scene; fallback?: Scene; notice?: string } {
  const saved = loadScene();
  if (!saved) return { scene: defaultScene() };
  if (saved.scene) return { scene: saved.scene, fallback: defaultScene() };
  return { scene: defaultScene(), notice: savedSceneNotice(saved.problem) };
}

/** Set a device's control-param value in the scene (so it persists on save), creating the entry if
 * needed. The live engine is driven separately; this keeps the saved scene in sync with the knobs. */
export function setSceneParam(scene: Scene, device: string, paramId: number, value: number): void {
  const dev = scene.patch.devices.find((d) => d.id === device);
  if (!dev) return;
  dev.params ??= [];
  const existing = dev.params.find((p) => p.id === paramId);
  if (existing) existing.value = value;
  else dev.params.push({ id: paramId, value });
}

/** Set a device's **structural config** value in the scene, creating the entry if needed. Unlike a
 * param, this changes how the device is *built*, so the caller must rebuild the engine (hot-swap). */
export function setSceneConfig(scene: Scene, device: string, key: string, value: number): void {
  const dev = scene.patch.devices.find((d) => d.id === device);
  if (!dev) return;
  dev.config ??= [];
  const existing = dev.config.find((c) => c.key === key);
  if (existing) existing.value = value;
  else dev.config.push({ key, value });
}
