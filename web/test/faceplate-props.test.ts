import { describe, expect, it } from "vitest";
import type { DeviceDescriptor } from "../src/catalog";
import { type FaceplateSession, faceplateProps } from "../src/faceplate-props";
import { rustDescriptor } from "./fixtures/engine-contract";

const desc: DeviceDescriptor = {
  typeId: "speaker",
  name: "Speaker",
  formFactor: { kind: "desktop", widthMm: 1, heightMm: 1, depthMm: 1 },
  params: [],
  ports: [],
  readouts: [],
  configs: [],
};

describe("faceplateProps", () => {
  it("binds every lane to its own device instance and descriptor", () => {
    const calls: unknown[][] = [];
    const lane =
      (name: string, result = 0) =>
      (...args: unknown[]) => {
        calls.push([name, ...args]);
        return result;
      };
    const session = {
      paramValue: lane("paramValue", 1),
      readingFor: lane("readingFor", 2),
      onParamInput: lane("onParamInput"),
      configValue: lane("configValue", 3),
      onConfigInput: lane("onConfigInput"),
    } as unknown as FaceplateSession;
    const param = { id: 7 } as DeviceDescriptor["params"][number];

    const props = faceplateProps(session, "spk-1", desc);
    expect([props.valueFor(7), props.readingFor(8), props.configFor("k")]).toEqual([1, 2, 3]);
    props.onParam(param, 0.5);
    props.onConfig("k", 4);

    expect(props).toMatchObject({ device: "spk-1", typeId: "speaker", name: "Speaker" });
    expect(calls).toEqual([
      ["paramValue", "spk-1", desc, 7],
      ["readingFor", "spk-1", 8],
      ["configValue", "spk-1", desc, "k"],
      ["onParamInput", "spk-1", param, 0.5],
      ["onConfigInput", "spk-1", "k", 4],
    ]);
  });

  // A field a face reads is optional in its props, so leaving one out here would compile and blank the
  // surface that needs it (the DAW mixer, the 8i6's routing).
  it.each([
    "computer",
    "scarlett_8i6",
  ])("hands every descriptor field of %s to its face", (typeId) => {
    const { formFactor: _, ...fields } = rustDescriptor(typeId);
    expect(faceplateProps({} as FaceplateSession, "d", rustDescriptor(typeId))).toMatchObject(
      fields,
    );
  });
});
