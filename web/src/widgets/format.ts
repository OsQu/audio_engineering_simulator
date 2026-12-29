import type { ConfigDescriptor, ParamDescriptor } from "../catalog";

/** 0 dB SPL reference pressure: 20 µPa (the threshold of hearing) — mirrors the engine's `SPL_REF_PA`. */
const SPL_REF_PA = 20e-6;

/** Format a param value for a widget's readout. Display is keyed on the **unit**, not the taper (taper
 *  governs knob *travel*, unit governs *display*): a switch reads on/off; a `"dB"` unit is a linear
 *  voltage-gain shown as `20·log₁₀` dB; a `"dB SPL"` unit is a linear RMS pressure in Pascals shown as
 *  `20·log₁₀(p / 20µPa)` dB SPL (so the vox loudness knob reads in the engineer's unit); everything else
 *  is the raw number + unit (so a log-taper Hz knob reads Hz, not dB). */
export function formatParam(p: ParamDescriptor, value: number): string {
  if (p.kind === "switch") return value >= 0.5 ? "on" : "off";
  if (p.unit === "dB") {
    if (value <= 0) return "−∞ dB";
    const db = 20 * Math.log10(value);
    return `${db >= 0 ? "+" : ""}${db.toFixed(1)} dB`;
  }
  if (p.unit === "dB SPL") {
    if (value <= 0) return "−∞ dB SPL";
    return `${(20 * Math.log10(value / SPL_REF_PA)).toFixed(1)} dB SPL`;
  }
  const text = Number.isInteger(value) ? String(value) : value.toFixed(2);
  return p.unit ? `${text} ${p.unit}` : text;
}

/** Format a param's range and default in the same unit as its value ("+8.0 dB – +60.0 dB · default
 *  +8.0 dB"): the descriptor stores gains and pressures as linear numbers, never dB. */
export function formatParamRange(p: ParamDescriptor): string {
  const [min, max, def] = [p.min, p.max, p.default].map((v) => formatParam(p, v));
  return `${min} – ${max} · default ${def}`;
}

/** Format a structural config's value: a selector's option by name, a count as its number, a toggle as
 *  on/off. */
export function formatConfig(c: ConfigDescriptor, value: number): string {
  if (c.kind === "count") return String(Math.round(value));
  if (c.kind === "select") return c.options?.find((o) => o.value === value)?.label ?? String(value);
  return value >= 0.5 ? "on" : "off";
}

/** What a reading is before the engine has sent one (see `readingFor`), and the lowest floor of any unit. */
const NO_READING = -120;

/** The value the engine's meters report for silence, per readout unit — mirrors their `READING_FLOOR`
 *  constants. A unit without one is only blank before its first reading. */
const READING_FLOORS: Record<string, number> = { dBFS: -120, VU: -60, dBu: -60 };

/** Format a meter reading to one decimal; silence (a reading at or below the unit's floor) shows a dash. */
export function fmtReading(v: number, unit: string): string {
  return v <= (READING_FLOORS[unit] ?? NO_READING) ? "—" : v.toFixed(1);
}

/** Format a meter reading with its unit; silence is a bare dash. */
export function fmtReadingWithUnit(v: number, unit: string): string {
  const text = fmtReading(v, unit);
  return text === "—" || !unit ? text : `${text} ${unit}`;
}
