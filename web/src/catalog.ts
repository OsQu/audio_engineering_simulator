// Hand-written TS mirror of the Rust device catalog (crates/devices/src/catalog/descriptor.rs, cables.rs).
//
// The catalog is the registry of device *types* the UI can place. The worklet
// exposes it via the wasm `catalog()` export (a structured value, serde-wasm-bindgen); these types
// are what that value deserializes to. Numeric param fields and port domains are engine truth
// (derived from the node on the Rust side); the labels/units/kinds are authored. Field names are
// camelCase to match the Rust `#[serde(rename_all = "camelCase")]`; test/engine-contract.test.ts checks
// these types against real Rust output.

import type { Patch } from "./scene";

/** Full UI descriptor for one device type — everything needed to list it and draw its panel. */
export interface DeviceDescriptor {
  /** Stable catalog type id — the `typeId` a scene's device instance names. */
  typeId: string;
  /** Human display name. */
  name: string;
  /** Physical form factor + size — the device's intrinsic dimensions, for spatial placement. */
  formFactor: FormFactor;
  /** Smoothed control params, in id order. */
  params: ParamDescriptor[];
  /** Ports (inputs then outputs); each id is scoped to its direction. */
  ports: PortDescriptor[];
  /** Scalar readouts (meter values read back over the node→host lane), in id order. Empty for a
   *  device that measures nothing. */
  readouts: ReadoutDescriptor[];
  /** Structural config choices (e.g. a preamp's INST/hi-Z or an instrument preset), whose change
   *  triggers a rebuild. Empty for a device with no structural options. */
  configs: ConfigDescriptor[];
  /** The routing matrix, whose cells are the params carrying a {@link ParamDescriptor.crosspoint}.
   *  Absent for a device without one. */
  matrix?: MatrixDescriptor;
  /** The multitrack recorder. Absent for a device that isn't a DAW. */
  recorder?: RecorderDescriptor;
}

/** A routing matrix's axes: one display name per input and per output, in matrix order. */
export interface MatrixDescriptor {
  inputs: string[];
  outputs: string[];
}

/** The matrix cell a param is the gain of, as indices into the {@link MatrixDescriptor}'s axes. */
export interface Crosspoint {
  input: number;
  output: number;
}

/** What a DAW's recorder runs at. Its track faders are driven over the DAW seam, not as params, so
 *  their range is published here. */
export interface RecorderDescriptor {
  /** The device's own digital rate — what the playhead and take lengths count in. */
  sampleRateHz: number;
  trackLevel: LevelRange;
}

/** The range of a linear gain, and the value it starts at. */
export interface LevelRange {
  min: number;
  max: number;
  default: number;
}

/** One structural config option: a key, a UI label, the control kind, and the value the device builds
 *  with when unset. Unlike a param (a smoothed runtime value), a config selects *how the device is
 *  built* — changing it recompiles the patch. */
export interface ConfigDescriptor {
  /** Structural config key — what a scene's `ConfigSetting` addresses. */
  key: string;
  label: string;
  kind: ConfigKind;
  /** The values a patch may set, inclusive; the build rejects anything outside. */
  min: number;
  max: number;
  /** Value the device builds with when the instance leaves this key unset. */
  default: number;
  /** Authored choices for a structural selector; absent for a two-state toggle. */
  options?: ConfigOption[];
}

/** Suggested control widget for a structural config option. A `count` is a whole-number size the app
 *  writes for the user (USB channels, DAW tracks), so no faceplate draws a control for it. */
export type ConfigKind = "toggle" | "select" | "count";

/** One labeled numeric choice for a structural selector. */
export interface ConfigOption {
  label: string;
  value: number;
}

/** A device's physical form factor and size (content, authored on the Rust catalog). Internally
 *  tagged by `kind`, matching the Rust `#[serde(tag = "kind")]` enum. Rackmount gear occupies U-slots
 *  in a rack; desktop gear has a free-standing footprint box (millimetres). */
export type FormFactor =
  | { kind: "rackmount"; rackUnits: number }
  | { kind: "desktop"; widthMm: number; heightMm: number; depthMm: number };

/** One control param: engine truth (id/min/max/default) + UI labels. */
export interface ParamDescriptor {
  /** Exposed param id — its position in the device's exposed param list, what a scene's `ParamSetting` addresses. */
  id: number;
  label: string;
  /** Unit string for the readout — it governs **display** (see {@link formatParam}), independently of
   *  the {@link taper} (which governs travel). `"dB"` shows the linear voltage-gain value as `20·log₁₀`
   *  dB; `"dB SPL"` shows a linear Pascals value as dB SPL (the vox loudness knob); `"V"`/`"ms"`/`"Hz"`
   *  etc. show the raw number + unit; `""` is unitless. */
  unit: string;
  kind: ParamKind;
  /** How the widget's travel maps onto the value. Absent ⇒ `"linear"` (value linear in travel).
   *  `"log"` maps travel dB-linearly — for voltage-gain knobs, so the low end is usable and the
   *  readout reads in dB. See {@link toNorm}/{@link fromNorm} in `widgets/taper.ts`. */
  taper?: ParamTaper;
  min: number;
  max: number;
  default: number;
  /** The routing-matrix cell this param is the gain of; absent for any other param. */
  crosspoint?: Crosspoint;
}

/** One port: direction + carrier domain (engine truth) + UI label and connector kind. */
export interface PortDescriptor {
  /** Port id within its direction (inputs 0..n_in, outputs 0..n_out). */
  id: number;
  label: string;
  direction: PortDirection;
  domain: PortDomain;
  /** Lane count — digital **channels** (1 mono, N for a multichannel connector), analog conductors
   *  (1/2), 1 for events. Engine truth (the port's `lane_count`). Jacks with `channels > 1` get a badge. */
  channels: number;
  kind: PortKind;
  /** Physical connector shape — the hard constraint on what may plug in (see {@link Connector}). */
  connector: Connector;
  /** A **round-trip-latency** output: an edge from it carries one block of latency (a computer/DAW's
   *  playback trails its input). The build wires such edges delayed, letting a monitoring loop through
   *  the device close without a cycle. `false` for inputs and ordinary outputs. */
  delayed: boolean;
  /** The port on the **other** direction sharing this port's physical connector — a **duplex** jack
   *  (USB-C, Ethernet) carrying both directions. For an output it's the paired input's id; for an
   *  input, the paired output's id. Absent for an ordinary one-way jack. A duplex connection to it
   *  expands to two engine edges; draw it as one jack. */
  duplexPartner?: number;
}

/** One scalar readout: engine truth (id) + UI label/unit. The host reads its live value back by
 *  `(deviceId, id)` and shows it on a meter. */
export interface ReadoutDescriptor {
  /** Device-local readout id — its position in the exposed readout list. */
  id: number;
  label: string;
  /** Unit string for the reading ("VU", "dBu", "dBFS"). */
  unit: string;
  /** Which lane of which meter bank this reads; absent for a reading outside a per-lane bank. */
  meter?: MeterPoint;
  /** For a dBu reading taken ahead of an AD converter: the reading at which that converter reaches
   *  full scale (0 dBFS). Absent for every other reading. */
  fullScaleDbu?: number;
}

/** A readout's place in a device's per-lane metering. */
export interface MeterPoint {
  group: MeterGroup;
  /** Zero-based lane within the group. */
  lane: number;
  measure: MeterMeasure;
}

/** The lanes a meter bank measures: a DAW's inputs from its interface, its tracks (after their
 *  faders), or its outputs back to the interface. */
export type MeterGroup = "send" | "track" | "return";

/** What a level meter measures of its lane. */
export type MeterMeasure = "peak" | "rms";

/** Suggested control widget. */
export type ParamKind = "knob" | "fader" | "switch";

/** How a continuous control's travel maps onto its value (see {@link ParamDescriptor.taper}). */
export type ParamTaper = "linear" | "log";

/** Whether a port is an input or an output. */
export type PortDirection = "input" | "output";

/** A port's carrier domain. */
export type PortDomain = "analog" | "digital" | "events" | "acoustic";

/** Signal-class of a jack, for styling/labelling (mic/line/instrument/…). Distinct from the physical
 *  {@link Connector} shape that governs whether two jacks can actually be joined. `acoustic` is a sound
 *  source's air output / a mic's capsule input. */
export type PortKind = "mic" | "line" | "instrument" | "speaker" | "digital" | "midi" | "acoustic";

/** The **physical connector shape** a port (or cable end) presents — the hard constraint on what can
 *  plug into what (mirrors the Rust `Connector`; `quarterInch` unifies TS/TRS). `combo` is the XLR+TRS
 *  combo jack on an interface's front input; `usb`/`spdif` are specific digital connectors, `digital`
 *  the generic one. `acoustic` is the ideal-air "connector" between a sound source and a mic capsule —
 *  not a physical plug; it mates only with itself. Two ports may only be joined when their
 *  connectors {@link connectorsCompatible match}; a signal-class/level mismatch is *not* rejected (that
 *  stays emergent from the voltage physics). Authoritatively enforced in `build_patch`; mirrored here
 *  for live patching feedback. */
export type Connector =
  | "quarterInch"
  | "xlr"
  | "combo"
  | "speakon"
  | "din5"
  | "digital"
  | "usb"
  | "spdif"
  | "acoustic";

/** Whether two connectors can be physically joined. Same-connector always fits; the one asymmetric
 *  case is the **combo** jack, which accepts an XLR or a ¼" plug (either direction). Everything else is
 *  equality. Mirrors the Rust `connectors_compatible`. */
export function connectorsCompatible(a: Connector, b: Connector): boolean {
  const comboMates = (x: Connector, y: Connector): boolean =>
    x === "combo" && (y === "xlr" || y === "quarterInch");
  return a === b || comboMates(a, b) || comboMates(b, a);
}

/** A cable type the UI offers when wiring an analog connection — a realistic R·C preset (physical
 *  content authored on the Rust side, `crates/devices/src/cables.rs`) plus physical endpoint connectors.
 *  Fetched via the wasm `cable_catalog()` export. The chosen R·C rides the connection as a `CableSpec`;
 *  the engine's loading loss + treble rolloff emerge from it. Realistic cables into today's low-Z sources
 *  are inaudible by design (the effect is a numeric oracle; it becomes audible with high-Z sources).
 *  Field names are camelCase, matching the Rust `#[serde(rename_all = "camelCase")]`. */
export interface CableType {
  /** Stable catalog id — what a cable picker selects. */
  typeId: string;
  /** Human display name (e.g. "Instrument Cable (6 m)"). */
  label: string;
  /** Connector kind, for cable/jack styling. */
  kind: PortKind;
  /** Physical connector at one end. A passive adapter lead may differ at the other end. */
  fromConnector: Connector;
  /** Physical connector at the other end. */
  toConnector: Connector;
  /** Nominal length in metres the R·C was authored at (display + length-scaling seam). */
  lengthM: number;
  /** Series resistance, ohms (the loading-divider term). */
  resistanceOhms: number;
  /** Shunt capacitance, farads (forms the treble-rolloff one-pole). */
  capacitanceFarads: number;
}

/** Resolves a placed device instance (by id) to the descriptor it is built with. A config-driven
 *  device (the computer, sized by `usb_sends`/`track_count`) has more ports/params than its type's
 *  default face, so helpers that walk a scene's devices take one of these rather than the type catalog.
 *  The session's `descriptorOf` is the live one. */
export type Describe = (deviceId: string) => DeviceDescriptor | undefined;

/** A {@link Describe} over the static *type* descriptors: each instance resolves to its type's default
 *  face. For contexts with no engine-reported per-instance descriptors (tests, catalog-only tools).
 *  Reads `scene` at call time, so it tracks later edits. */
export function typeDescriber(scene: { patch: Patch }, catalog: DeviceDescriptor[]): Describe {
  return (deviceId) => {
    const dev = scene.patch.devices.find((d) => d.id === deviceId);
    return dev ? descriptorFor(catalog, dev.typeId) : undefined;
  };
}

/** The descriptor for a `typeId`, or `undefined` if the catalog has no such type. */
export function descriptorFor(
  catalog: DeviceDescriptor[],
  typeId: string,
): DeviceDescriptor | undefined {
  return catalog.find((d) => d.typeId === typeId);
}

/** Whether a descriptor presents an event (MIDI/note) input — i.e. it's a playable instrument. */
export function isPlayable(desc: DeviceDescriptor): boolean {
  return desc.ports.some((p) => p.domain === "events" && p.direction === "input");
}

/** The build-time default for a structural config key, or `0` if the device has no such config. */
export function configDefault(desc: DeviceDescriptor, key: string): number {
  return desc.configs.find((c) => c.key === key)?.default ?? 0;
}
