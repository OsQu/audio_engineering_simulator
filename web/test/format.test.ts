import { describe, expect, it } from "vitest";
import type { ConfigDescriptor, ParamDescriptor, ParamKind, ParamTaper } from "../src/catalog";
import {
  fmtReading,
  fmtReadingWithUnit,
  formatConfig,
  formatParam,
  formatParamRange,
} from "../src/widgets/format";

// A terse param-descriptor builder — only the fields `formatParam` reads (kind/unit/taper) matter here.
const param = (unit: string, kind: ParamKind = "knob", taper?: ParamTaper): ParamDescriptor => ({
  id: 0,
  label: "x",
  unit,
  kind,
  taper,
  min: 0,
  max: 1,
  default: 0,
});

describe("formatParam", () => {
  it("shows on/off for a switch regardless of unit", () => {
    expect(formatParam(param("", "switch"), 1)).toBe("on");
    expect(formatParam(param("", "switch"), 0)).toBe("off");
  });

  it('formats a "dB" (voltage-gain) unit as 20·log₁₀ dB with a sign, −∞ at zero', () => {
    expect(formatParam(param("dB"), 1)).toBe("+0.0 dB"); // unity gain
    expect(formatParam(param("dB"), 2)).toBe("+6.0 dB"); // 20·log10(2) = 6.02
    expect(formatParam(param("dB"), 0.5)).toBe("-6.0 dB"); // 20·log10(0.5) = −6.02
    expect(formatParam(param("dB"), 0)).toBe("−∞ dB");
  });

  it('formats a "dB SPL" unit as 20·log₁₀(p / 20µPa), so 1 Pa reads 94 dB SPL', () => {
    expect(formatParam(param("dB SPL"), 1)).toBe("94.0 dB SPL"); // 20·log10(1/20e-6) = 93.98
    expect(formatParam(param("dB SPL"), 20)).toBe("120.0 dB SPL"); // 20·log10(20/20e-6) = 120
    expect(formatParam(param("dB SPL"), 0)).toBe("−∞ dB SPL"); // silence
  });

  it("shows the raw number + unit for any other unit — a log-taper Hz knob reads Hz, not dB", () => {
    expect(formatParam(param("Hz", "knob", "log"), 220)).toBe("220 Hz");
    expect(formatParam(param("V"), 1.23)).toBe("1.23 V");
    expect(formatParam(param("ms"), 5)).toBe("5 ms");
  });

  it("formats a range in the value's unit, so linear gains read in dB", () => {
    // 8 dB = 10^(8/20) = 2.5119 linear; 60 dB = 10^(60/20) = 1000 linear.
    const gain = { ...param("dB"), min: 2.5119, max: 1000, default: 2.5119 };
    expect(formatParamRange(gain)).toBe("+8.0 dB – +60.0 dB · default +8.0 dB");
    expect(formatParamRange({ ...param("V"), max: 1.5, default: 1 })).toBe(
      "0 V – 1.50 V · default 1 V",
    );
  });

  it("shows a unitless value with no suffix", () => {
    expect(formatParam(param(""), 5)).toBe("5");
    expect(formatParam(param(""), 0.75)).toBe("0.75");
  });
});

describe("fmtReading", () => {
  it("shows quiet levels down to the floor of the unit's own meter", () => {
    expect(fmtReading(-90, "dBFS")).toBe("-90.0");
    expect(fmtReading(-119.9, "dBFS")).toBe("-119.9");
    expect(fmtReading(-58, "VU")).toBe("-58.0");
    expect(fmtReading(-58, "dBu")).toBe("-58.0");
  });

  it("shows a dash at the floor, where the meter reports silence", () => {
    expect(fmtReading(-120, "dBFS")).toBe("—");
    expect(fmtReading(-60, "VU")).toBe("—");
    expect(fmtReading(-60, "dBu")).toBe("—");
  });

  it("shows a dash in any unit before the first reading arrives", () => {
    for (const unit of ["dBFS", "VU", "dBu", "dB"]) expect(fmtReading(-120, unit)).toBe("—");
  });

  it("adds the unit to a level but not to a dash", () => {
    expect(fmtReadingWithUnit(-90, "dBFS")).toBe("-90.0 dBFS");
    expect(fmtReadingWithUnit(-120, "dBFS")).toBe("—");
  });
});

describe("formatConfig", () => {
  const config = (kind: ConfigDescriptor["kind"]): ConfigDescriptor => ({
    key: "k",
    label: "K",
    kind,
    min: 0,
    max: 64,
    default: 0,
    ...(kind === "select" ? { options: [{ label: "Steel Guitar", value: 25 }] } : {}),
  });

  it("shows a toggle as on/off, a count as its number, a selector as its option", () => {
    expect(formatConfig(config("toggle"), 1)).toBe("on");
    expect(formatConfig(config("toggle"), 0)).toBe("off");
    expect(formatConfig(config("count"), 8)).toBe("8");
    expect(formatConfig(config("select"), 25)).toBe("Steel Guitar");
    expect(formatConfig(config("select"), 99)).toBe("99");
  });
});
