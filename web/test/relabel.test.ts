// A label is text for the screen and nothing else. These reword every label Rust sends and check that
// what the widgets work out from the descriptor stays the same.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { DeviceDescriptor } from "../src/catalog";
import { meterBanks, peakIds } from "../src/meter-banks";
import { matrixCells } from "../src/routing";
import { scarlettGainHaloState } from "../src/widgets/Scarlett8i6/gain-halo";
import { engineContract, rustDescriptor } from "./fixtures/engine-contract";

/** `desc` with every name and label replaced by text that says nothing about what it labels. */
function reworded(desc: DeviceDescriptor): DeviceDescriptor {
  let n = 0;
  const reword = <T extends { label: string }>(items: T[]): T[] =>
    items.map((item) => ({ ...item, label: `wörd ${n++}` }));
  return {
    ...desc,
    name: "wörd",
    params: reword(desc.params),
    ports: reword(desc.ports),
    readouts: reword(desc.readouts),
    configs: reword(desc.configs),
    matrix: desc.matrix && {
      inputs: desc.matrix.inputs.map(() => "same"),
      outputs: desc.matrix.outputs.map(() => "same"),
    },
  };
}

/** Everything the label-free widgets derive from a descriptor. */
const derived = (desc: DeviceDescriptor) => ({
  cells: matrixCells(desc.params),
  axes: [desc.matrix?.inputs.length, desc.matrix?.outputs.length],
  banks: meterBanks(desc.readouts),
  peaks: (["send", "track", "return"] as const).map((group) => peakIds(desc.readouts, group)),
  recorder: desc.recorder,
  halo: desc.readouts.map((r) => scarlettGainHaloState(0, r.fullScaleDbu)),
});

describe("rewording every label changes nothing but text", () => {
  const computer = engineContract.sizedComputer.descriptor;
  const scarlett = rustDescriptor("scarlett_8i6");

  it.each([computer, scarlett])("$typeId", (desc) => {
    expect(derived(reworded(desc))).toEqual(derived(desc));
  });

  it("and there is something to derive", () => {
    expect(matrixCells(computer.params)).toHaveLength(2 * 6);
    expect(matrixCells(computer.params).at(-1)).toEqual({ id: 11, input: 1, output: 5 });
    expect(matrixCells(scarlett.params)).toHaveLength(14 * 14);
    expect(derived(computer).banks).toHaveLength(3);
    expect(derived(scarlett).halo).toEqual(["off", "amber", "off", "amber"]);
  });

  // The components themselves can't be mounted here, so check that they don't read a label's text.
  it.each([
    "Computer",
    "ComputerMixer",
    "FocusriteControl",
    "RoutingGrid",
    "Scarlett8i6",
  ])("%s.svelte never looks inside a label", (name) => {
    const src = readFileSync(new URL(`../src/widgets/${name}.svelte`, import.meta.url), "utf8");
    expect(src).not.toMatch(/\.label\b/);
  });
});
