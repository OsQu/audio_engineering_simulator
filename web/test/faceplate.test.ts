import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { DeviceDescriptor, ParamDescriptor } from "../src/catalog";
import { focusSurfaceOf } from "../src/focus";
import { rustDescriptor } from "./fixtures/engine-contract";

// Guardrail for bespoke faceplates: a device that authors its own component(s) must place **every**
// exposed param, port and config key (else a control/jack is unreachable) and reference **only** ids
// that exist (a stray id renders nothing). The vitest runner is node-only, so it can't mount the
// Svelte component; instead this statically scans the surface source(s) for the ids their bound widgets
// (Control/Socket/ConfigSwitch…) reference and checks them against the face the Rust catalog exposes.
//
// A param may be placed on the in-world faceplate *or* on the device's focus surface, so coverage is
// checked over both. Crosspoint params aren't literal in any source: a surface that embeds
// `RoutingGrid` places all of them, because the grid derives its cells from the params whose label
// reads "input → output".

/** Param ids a source places via Control with a **literal** id. */
function literalParamIds(src: string): number[] {
  return [...src.matchAll(/<Control\b[^>]*?\bid=\{(\d+)\}/g)]
    .map((m) => Number(m[1]))
    .sort((a, b) => a - b);
}

/** Input / output port ids a source places, by direction. A plain `Socket` places one directed port;
 *  a `DuplexSocket` (USB-C — one connector, both directions) places an output (`outId`) *and* an input
 *  (`inId`) at once, so it counts toward whichever direction is asked. */
function portIds(src: string, dir: "input" | "output"): number[] {
  const re = new RegExp(`<Socket\\b[^>]*?\\bdir="${dir}"[^>]*?\\bid=\\{(\\d+)\\}`, "g");
  const ids = [...src.matchAll(re)].map((m) => Number(m[1]));
  const dupAttr = dir === "output" ? "outId" : "inId";
  const dupRe = new RegExp(`<DuplexSocket\\b[^>]*?\\b${dupAttr}=\\{(\\d+)\\}`, "g");
  ids.push(...[...src.matchAll(dupRe)].map((m) => Number(m[1])));
  return ids.sort((a, b) => a - b);
}

/** Structural config keys a source places via ConfigSwitch/ConfigSelect (focus surfaces) or ConfigButton
 *  (hardware faceplates), sorted. */
function configKeys(src: string): string[] {
  return [...src.matchAll(/<Config(?:Switch|Button|Select)\b[^>]*?\bkey="([^"]+)"/g)]
    .map((m) => m[1])
    .sort();
}

const read = (path: string): string =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
const surfaceSource = (component: string): string => read(`widgets/${component}.svelte`);

/** A component registry in device-ui.ts, which imports Svelte and so can't be loaded here. */
function registry(name: string): Map<string, string> {
  const body = read("device-ui.ts").match(new RegExp(`const ${name}\\b[^{]*\\{([^}]*)\\}`))?.[1];
  if (!body) throw new Error(`device-ui.ts has no ${name} registry`);
  return new Map([...body.matchAll(/"?([\w-]+)"?: (\w+),/g)].map((m) => [m[1], m[2]]));
}
const FACEPLATES = registry("FACEPLATES");
const FOCUS_COMPONENTS = registry("FOCUS_COMPONENTS");

/** Every source a device's own surfaces are drawn from: its faceplate, plus any focus surface. */
function surfacesOf(typeId: string): string[] {
  const focus = FOCUS_COMPONENTS.get(focusSurfaceOf(typeId) ?? "");
  return [FACEPLATES.get(typeId), focus].flatMap((c) => (c ? [surfaceSource(c)] : []));
}

const uniqSorted = <T>(items: T[]): T[] => [...new Set(items)].sort();
const isCrosspoint = (p: ParamDescriptor): boolean => p.label.includes("→");
const inputs = (d: DeviceDescriptor) => d.ports.filter((p) => p.direction === "input");
const outputs = (d: DeviceDescriptor) => d.ports.filter((p) => p.direction === "output");

/** What each of `ids` is called on the device, so an id that now means something else is visible. */
const labels = (items: { id: number; label: string }[], ids: number[]): (string | undefined)[] =>
  ids.map((id) => items.find((item) => item.id === id)?.label);

describe.each([
  ...FACEPLATES,
])("%s surfaces (%s) place its full exposed face", (typeId, component) => {
  const desc = rustDescriptor(typeId);
  const surfaces = surfacesOf(typeId);
  const faceplate = surfaceSource(component);

  it("every param", () => {
    const placed = surfaces.flatMap(literalParamIds);
    const grid = surfaces.some((src) => src.includes("<RoutingGrid"));
    const missing = desc.params.filter((p) => !placed.includes(p.id) && !(grid && isCrosspoint(p)));
    expect(missing.map((p) => p.label)).toEqual([]);
  });

  it("every port, exactly once, on the faceplate", () => {
    expect(portIds(faceplate, "input")).toEqual(inputs(desc).map((p) => p.id));
    expect(portIds(faceplate, "output")).toEqual(outputs(desc).map((p) => p.id));
  });

  // A `count` config is a size the app writes itself (the computer's lanes and tracks), so no surface draws it.
  it("every config key", () => {
    expect(uniqSorted(surfaces.flatMap(configKeys))).toEqual(
      uniqSorted(desc.configs.filter((c) => c.kind !== "count").map((c) => c.key)),
    );
  });

  it("no param that doesn't exist", () => {
    // Devices can share a component that shows some controls for only one of them (the guitars).
    const sharing = [...FACEPLATES].filter(([, c]) => c === component).map(([id]) => id);
    const known = sharing.flatMap((id) => rustDescriptor(id).params.map((p) => p.id));
    expect(surfaces.flatMap(literalParamIds).filter((id) => !known.includes(id))).toEqual([]);
  });
});

// Coverage can't tell two swapped ids apart, so these pin what each literal id is for.
describe("literal ids mean what the surface draws around them", () => {
  const params = (typeId: string, component: string) =>
    labels(rustDescriptor(typeId).params, literalParamIds(surfaceSource(component)));

  it("Scarlett 8i6", () => {
    const desc = rustDescriptor("scarlett_8i6");
    expect(params("scarlett_8i6", "Scarlett8i6")).toEqual([
      "Gain 1",
      "Gain 2",
      "Phones 1",
      "Phones 2",
      "Monitor",
      "Power",
    ]);
    expect(params("scarlett_8i6", "FocusriteControl")).toEqual([
      "Pad 1",
      "Air 1",
      "Pad 2",
      "Air 2",
    ]);
    expect(inputs(desc).map((p) => p.label)).toEqual([
      "In 1",
      "In 2",
      "Line In 3",
      "Line In 4",
      "Line In 5",
      "Line In 6",
      "S/PDIF In",
      "USB In",
      "MIDI In",
    ]);
    expect(outputs(desc).map((p) => p.label)).toEqual([
      "USB Out",
      "S/PDIF Out",
      "Line Out 1",
      "Line Out 2",
      "Line Out 3",
      "Line Out 4",
      "Phones 1",
      "Phones 2",
      "MIDI Out",
    ]);
  });

  it("the rings around the 8i6's gain knobs read the input peaks", () => {
    const ids = [...surfaceSource("Scarlett8i6").matchAll(/handle\.reading\((\d+)\)/g)];
    expect(
      labels(
        rustDescriptor("scarlett_8i6").readouts,
        ids.map((m) => Number(m[1])),
      ),
    ).toEqual(["In 1 Peak", "In 2 Peak"]);
  });

  it("the 8i6's 48V is a front-panel button; INST lives in Focusrite Control", () => {
    expect(configKeys(surfaceSource("Scarlett8i6"))).toEqual(["phantom"]);
    expect(configKeys(surfaceSource("FocusriteControl"))).toEqual(["inst1", "inst2"]);
  });

  it("synth voice", () => {
    expect(params("synth_voice", "SynthVoice")).toEqual([
      "Level",
      "Attack",
      "Decay",
      "Sustain",
      "Release",
      "Power",
    ]);
  });

  it("guitars", () => {
    expect(params("acoustic_guitar", "Guitar")).toEqual(["Power", "Volume"]);
    // The surface draws the volume knob for the acoustic only.
    expect(params("electric_guitar", "Guitar")).toEqual(["Power", undefined]);
    expect(configKeys(surfaceSource("Guitar"))).toEqual(["preset"]);
    expect(configKeys(surfaceSource("GuitarFocus"))).toEqual(["preset"]);
  });

  it("Luma Leveler", () => {
    expect(params("luma_leveler", "LumaLeveler")).toEqual([
      "Peak Reduction",
      "Gain",
      "Limit",
      "Power",
    ]);
  });
});
