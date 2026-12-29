import { expect, it } from "vitest";
import { meterBanks, peakIds } from "../src/meter-banks";
import { engineContract } from "./fixtures/engine-contract";

// 8 sends, 2 tracks and 6 returns, each lane a (peak, RMS) pair.
const { readouts } = engineContract.sizedComputer.descriptor;
const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

it("captions a computer's send, track and return meters as separate banks", () => {
  expect(meterBanks(readouts)).toEqual([
    { group: "send", caption: "USB Sends", ids: range(0, 16) },
    { group: "track", caption: "Tracks", ids: range(16, 4) },
    { group: "return", caption: "USB Returns", ids: range(20, 12) },
  ]);
});

it("finds each lane's peak meter", () => {
  expect(peakIds(readouts, "send")).toEqual([0, 2, 4, 6, 8, 10, 12, 14]);
  expect(peakIds(readouts, "track")).toEqual([16, 18]);
  expect(peakIds(readouts, "return")).toEqual([20, 22, 24, 26, 28, 30]);
});

it("leaves out readouts that belong to no bank", () => {
  expect(meterBanks([{ id: 0, label: "Send 1 Peak", unit: "dBFS" }])).toEqual([]);
});
