// The hand-written mirrors in catalog.ts and scene.ts, checked against what Rust serializes. When one
// of these fails after a Rust change, change the TypeScript interface; the shapes below then stop
// compiling until they match it.

import { describe, expect, it } from "vitest";
import {
  type CableType,
  type ConfigDescriptor,
  type ConfigOption,
  type Connector,
  type Crosspoint,
  connectorsCompatible,
  type DeviceDescriptor,
  type FormFactor,
  type LevelRange,
  type MatrixDescriptor,
  type MeterPoint,
  type ParamDescriptor,
  type PortDescriptor,
  type PortDirection,
  type PortKind,
  type ReadoutDescriptor,
  type RecorderDescriptor,
} from "../src/catalog";
import type {
  CableSpec,
  ConfigSetting,
  Connection,
  DeviceInstance,
  ParamSetting,
  Patch,
  PortRef,
} from "../src/scene";
import { defaultScene, defaultTrack } from "../src/scene-store";
import { engineContract, rustDescriptor } from "./fixtures/engine-contract";
import {
  array,
  boolean,
  type Check,
  number,
  object,
  oneOf,
  optional,
  string,
} from "./support/shape";

type Rackmount = Extract<FormFactor, { kind: "rackmount" }>;
type Desktop = Extract<FormFactor, { kind: "desktop" }>;

const portKind = oneOf<PortKind>({
  mic: true,
  line: true,
  instrument: true,
  speaker: true,
  digital: true,
  midi: true,
  acoustic: true,
});
const connector = oneOf<Connector>({
  quarterInch: true,
  xlr: true,
  combo: true,
  speakon: true,
  din5: true,
  digital: true,
  usb: true,
  spdif: true,
  acoustic: true,
});

const rackmount = object<Rackmount>({ kind: oneOf({ rackmount: true }), rackUnits: number });
const desktop = object<Desktop>({
  kind: oneOf({ desktop: true }),
  widthMm: number,
  heightMm: number,
  depthMm: number,
});
const formFactor: Check<FormFactor> = (value, path) =>
  (value as FormFactor | undefined)?.kind === "rackmount"
    ? rackmount(value, path)
    : desktop(value, path);

const crosspoint = object<Crosspoint>({ input: number, output: number });
const param = object<ParamDescriptor>({
  id: number,
  label: string,
  unit: string,
  kind: oneOf({ knob: true, fader: true, switch: true }),
  taper: optional(oneOf({ linear: true, log: true })),
  min: number,
  max: number,
  default: number,
  crosspoint: optional(crosspoint),
});
const port = object<PortDescriptor>({
  id: number,
  label: string,
  direction: oneOf({ input: true, output: true }),
  domain: oneOf({ analog: true, digital: true, events: true, acoustic: true }),
  channels: number,
  kind: portKind,
  connector,
  delayed: boolean,
  duplexPartner: optional(number),
});
const meter = object<MeterPoint>({
  group: oneOf({ send: true, track: true, return: true }),
  lane: number,
  measure: oneOf({ peak: true, rms: true }),
});
const readout = object<ReadoutDescriptor>({
  id: number,
  label: string,
  unit: string,
  meter: optional(meter),
  fullScaleDbu: optional(number),
});
const matrix = object<MatrixDescriptor>({ inputs: array(string), outputs: array(string) });
const levelRange = object<LevelRange>({ min: number, max: number, default: number });
const recorder = object<RecorderDescriptor>({ sampleRateHz: number, trackLevel: levelRange });
const configOption = object<ConfigOption>({ label: string, value: number });
const config = object<ConfigDescriptor>({
  key: string,
  label: string,
  kind: oneOf({ toggle: true, select: true, count: true }),
  min: number,
  max: number,
  default: number,
  options: optional(array(configOption)),
});
const device = object<DeviceDescriptor>({
  typeId: string,
  name: string,
  formFactor,
  params: array(param),
  ports: array(port),
  readouts: array(readout),
  configs: array(config),
  matrix: optional(matrix),
  recorder: optional(recorder),
});
const cable = object<CableType>({
  typeId: string,
  label: string,
  kind: portKind,
  fromConnector: connector,
  toConnector: connector,
  lengthM: number,
  resistanceOhms: number,
  capacitanceFarads: number,
});

const portRef = object<PortRef>({ device: string, port: number });
const paramSetting = object<ParamSetting>({ id: number, value: number });
const configSetting = object<ConfigSetting>({ key: string, value: number });
const deviceInstance = object<DeviceInstance>({
  id: string,
  typeId: string,
  params: optional(array(paramSetting)),
  config: optional(array(configSetting)),
});
const cableSpec = object<CableSpec>({
  typeId: optional(string),
  resistanceOhms: number,
  capacitanceFarads: number,
});
const connection = object<Connection>({
  from: portRef,
  to: portRef,
  cable: optional(cableSpec),
  duplex: optional(boolean),
});
const patch = object<Patch>({
  devices: array(deviceInstance),
  connections: array(connection),
  output: portRef,
});

describe("Rust output matches the TypeScript types", () => {
  it("device catalog", () => {
    expect(array(device)(engineContract.catalog, "catalog")).toEqual([]);
    expect(device(engineContract.sizedComputer.descriptor, "sizedComputer")).toEqual([]);
    // A field TypeScript declares but Rust never sends is a rename too.
    const shapes = {
      device,
      param,
      crosspoint,
      port,
      readout,
      meter,
      config,
      configOption,
      matrix,
      recorder,
      levelRange,
      rackmount,
      desktop,
    };
    for (const [name, shape] of Object.entries(shapes)) expect(shape.unseen(), name).toEqual([]);
  });

  it("cable catalog", () => {
    expect(array(cable)(engineContract.cables, "cables")).toEqual([]);
  });

  it("patch", () => {
    expect(patch(engineContract.patch, "patch")).toEqual([]);
    const shapes = {
      patch,
      deviceInstance,
      paramSetting,
      configSetting,
      connection,
      portRef,
      cableSpec,
    };
    for (const [name, shape] of Object.entries(shapes)) expect(shape.unseen(), name).toEqual([]);
  });

  it("ids are positions, as the interfaces document", () => {
    for (const d of engineContract.catalog) {
      const ids = (items: { id: number }[]) => items.map((item) => item.id);
      const positions = (items: unknown[]) => items.map((_, i) => i);
      const inputs = d.ports.filter((p) => p.direction === "input");
      const outputs = d.ports.filter((p) => p.direction === "output");
      for (const items of [d.params, d.readouts, inputs, outputs]) {
        expect(ids(items), d.typeId).toEqual(positions(items));
      }
    }
  });
});

describe("the default scene names what it means to in the Rust catalog", () => {
  const { sizedComputer } = engineContract;
  const scene = defaultScene();
  const typeOf = (id: string): string => {
    const found = scene.patch.devices.find((d) => d.id === id);
    if (!found) throw new Error(`the default scene has no device "${id}"`);
    return found.typeId;
  };
  const describeInstance = (id: string): DeviceDescriptor =>
    typeOf(id) === "computer" ? sizedComputer.descriptor : rustDescriptor(typeOf(id));
  const portOf = (ref: PortRef, direction: PortDirection): PortDescriptor => {
    const found = describeInstance(ref.device).ports.find(
      (p) => p.id === ref.port && p.direction === direction,
    );
    if (!found) throw new Error(`${ref.device} has no ${direction} ${ref.port}`);
    return found;
  };

  it("params", () => {
    const named = scene.patch.devices.flatMap((d) =>
      (d.params ?? []).map((setting) => {
        const label = describeInstance(d.id).params.find((p) => p.id === setting.id)?.label;
        return `${d.typeId}: ${label} = ${setting.value}`;
      }),
    );
    expect(named).toEqual(["scarlett_8i6: Monitor = 1", "scarlett_8i6: Power = 1"]);
  });

  it("the computer's config, which the fixture describes it at", () => {
    const computer = scene.patch.devices.find((d) => d.typeId === "computer");
    expect(sizedComputer.config).toEqual(expect.arrayContaining(computer?.config ?? []));
  });

  it("a fresh track's fader sits where the recorder starts it", () => {
    expect(defaultTrack(0, 2).level).toBe(sizedComputer.descriptor.recorder?.trackLevel.default);
  });

  it("connections", () => {
    const wires = scene.patch.connections.map(({ from, to }) => {
      const out = portOf(from, "output");
      const input = portOf(to, "input");
      const wire = `${from.device} ${out.label} → ${to.device} ${input.label}`;
      expect(input.domain, wire).toBe(out.domain);
      expect(connectorsCompatible(out.connector, input.connector), wire).toBe(true);
      if (out.domain === "digital") expect(input.channels, wire).toBe(out.channels);
      return wire;
    });
    expect(wires).toEqual([
      "ctrl MIDI Out → synth MIDI",
      "synth Out → if In 1",
      "if USB Out → computer USB In",
      "computer USB Out → if USB In",
      "if Line Out 1 → spk In",
    ]);
  });

  it("the output tap is analog", () => {
    expect(portOf(scene.patch.output, "output").domain).toBe("analog");
  });
});
