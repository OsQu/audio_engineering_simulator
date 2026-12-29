import { describe, expect, it } from "vitest";
import { scarlettGainHaloState } from "../src/widgets/Scarlett8i6/gain-halo";
import { rustDescriptor } from "./fixtures/engine-contract";

describe("Scarlett 8i6 input-gain halo", () => {
  it("places the documented -24 / -6 / 0 dBFS boundaries on the engine's dBu readout", () => {
    // The 8i6's converter is full scale at 1 V peak = 20·log10(1 / 0.7746) = +2.22 dBu, so the
    // boundaries read -21.78 (green), -3.78 (amber) and +2.22 dBu (red). 1 and 3 are the readouts the
    // faceplate's rings follow.
    for (const id of [1, 3]) {
      const fullScale = rustDescriptor("scarlett_8i6").readouts[id].fullScaleDbu;
      const at = (dbu: number) => scarlettGainHaloState(dbu, fullScale);
      expect([at(-21.8), at(-21.77)]).toEqual(["off", "green"]);
      expect([at(-3.8), at(-3.77)]).toEqual(["green", "amber"]);
      expect([at(2.2), at(2.23)]).toEqual(["amber", "red"]);
    }
  });

  it("moves with the converter's full-scale level; each threshold is inclusive", () => {
    const at = (dbu: number) => scarlettGainHaloState(dbu, 20);
    expect([at(-4.5), at(-4)]).toEqual(["off", "green"]);
    expect([at(13.5), at(14)]).toEqual(["green", "amber"]);
    expect([at(19.5), at(20)]).toEqual(["amber", "red"]);
  });

  it("stays dark for silence, invalid readouts and an unknown full scale", () => {
    expect(scarlettGainHaloState(Number.NEGATIVE_INFINITY, 2)).toBe("off");
    expect(scarlettGainHaloState(Number.NaN, 2)).toBe("off");
    expect(scarlettGainHaloState(Number.POSITIVE_INFINITY, 2)).toBe("off");
    expect(scarlettGainHaloState(10, undefined)).toBe("off");
  });
});
