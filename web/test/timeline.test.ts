import { describe, expect, it } from "vitest";
import { formatPlayhead, rulerSeconds, timelineLength } from "../src/timeline";

describe.each([44_100, 48_000, 96_000])("a DAW clocked at %i Hz", (rate) => {
  it("shows one second of samples as one second", () => {
    expect(formatPlayhead(rate, rate)).toBe("0:01.00");
    expect(formatPlayhead(rate, rate * 61.5)).toBe("1:01.50");
  });

  it("shows four seconds when empty, without a tick at the very end", () => {
    const length = timelineLength(rate, [], 0);
    expect(length).toBe(rate * 4);
    expect(rulerSeconds(rate, length)).toEqual([0, 1, 2, 3]);
  });

  it("grows to the longest take or the playhead", () => {
    expect(timelineLength(rate, [rate * 5, rate * 7], 0)).toBe(rate * 7);
    expect(timelineLength(rate, [rate * 5], rate * 9)).toBe(rate * 9);
    expect(rulerSeconds(rate, rate * 4 + 1)).toEqual([0, 1, 2, 3, 4]);
  });
});
