import { describe, expect, it } from "vitest";
import type { DeviceDescriptor, PortDescriptor } from "../src/catalog";
import { DEDICATED_FOCUS_TYPES, focusSurfaceOf, hasFocusSurface, isFocusable } from "../src/focus";

const eventsIn: PortDescriptor = {
  id: 0,
  label: "MIDI In",
  direction: "input",
  domain: "events",
  channels: 1,
  kind: "midi",
  connector: "din5",
  delayed: false,
};
const analogIn: PortDescriptor = {
  id: 0,
  label: "In",
  direction: "input",
  domain: "analog",
  channels: 1,
  kind: "line",
  connector: "quarterInch",
  delayed: false,
};

function device(typeId: string, ports: PortDescriptor[]): DeviceDescriptor {
  return {
    typeId,
    name: typeId,
    formFactor: { kind: "desktop", widthMm: 100, heightMm: 100, depthMm: 100 },
    params: [],
    ports,
    readouts: [],
    configs: [],
  };
}

describe("isFocusable", () => {
  it("is true for any device with an events input (playable/operable) — derived, not listed", () => {
    // Both the synth and the standalone controller have an events input, so both are focusable with no
    // per-type entry needed; even an unknown future events-in device is focusable for free. (Whether a
    // focus surface actually shows a keybed is a per-surface choice now — see MidiControllerFocus.)
    expect(isFocusable(device("synth_voice", [eventsIn]))).toBe(true);
    expect(isFocusable(device("midi_controller", [eventsIn]))).toBe(true);
    expect(isFocusable(device("some_new_synth", [eventsIn]))).toBe(true);
  });

  it("is true for every type with a dedicated focus surface, events input or not", () => {
    for (const typeId of DEDICATED_FOCUS_TYPES) {
      expect(isFocusable(device(typeId, [analogIn])), typeId).toBe(true);
    }
  });

  it("is false for a device with no deep-control surface", () => {
    expect(isFocusable(device("speaker", [analogIn]))).toBe(false);
    expect(isFocusable(device("ad_converter", [analogIn]))).toBe(false);
  });
});

describe("focusSurfaceOf", () => {
  it("names a listed type's surface, shared by both guitars", () => {
    expect(focusSurfaceOf("channel_strip")).toBe("console");
    expect(focusSurfaceOf("electric_guitar")).toBe("guitar");
    expect(focusSurfaceOf("acoustic_guitar")).toBe("guitar");
  });

  it("is undefined for a type that reuses its faceplate, including Object's own property names", () => {
    expect(focusSurfaceOf("synth_voice")).toBeUndefined();
    expect(hasFocusSurface("synth_voice")).toBe(false);
    expect(hasFocusSurface("toString")).toBe(false);
  });
});
