import { expect, it } from "vitest";
import { meterBanks } from "../src/meter-banks";

it("captions a computer's send, track and return meters as separate banks", () => {
  const labels = ["Send 1 Peak", "Send 1 RMS", "Send 2 Peak", "Track 1 Peak", "Return 1 Peak"];
  const readouts = labels.map((label, id) => ({ id, label, unit: "dBFS" }));
  expect(meterBanks(readouts)).toEqual([
    { caption: "USB Sends", ids: [0, 1, 2] },
    { caption: "Tracks", ids: [3] },
    { caption: "USB Returns", ids: [4] },
  ]);
});
