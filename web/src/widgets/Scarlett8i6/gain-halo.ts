// Scarlett 8i6 input-gain LED rings. The reference device specifies its tri-colour thresholds in dBFS,
// while the engine meters the input ahead of the converter, in dBu. The readout's descriptor says where
// on that scale the converter reaches full scale; the thresholds sit relative to it.

export type ScarlettGainHaloState = "off" | "green" | "amber" | "red";

/** The documented lower bound of each colour, in dBFS. */
const THRESHOLDS_DBFS = { green: -24, amber: -6, red: 0 } as const;

/** Maps an input peak readout (dBu) onto the Scarlett's documented LED-ring state. `fullScaleDbu` is the
 *  reading at 0 dBFS; without it the level can't be placed, so the ring stays dark. */
export function scarlettGainHaloState(
  peakDbu: number,
  fullScaleDbu: number | undefined,
): ScarlettGainHaloState {
  // Treat every non-finite reading as unlit, so silence (-∞) or an invalid value can't create a false
  // signal/clip indication.
  if (fullScaleDbu === undefined || !Number.isFinite(peakDbu)) return "off";
  const dbfs = peakDbu - fullScaleDbu;
  if (dbfs < THRESHOLDS_DBFS.green) return "off";
  if (dbfs < THRESHOLDS_DBFS.amber) return "green";
  if (dbfs < THRESHOLDS_DBFS.red) return "amber";
  return "red";
}
