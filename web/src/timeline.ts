// The DAW arrangement's time axis. The playhead and take lengths count samples of the DAW's own digital
// clock, so everything here that speaks in seconds takes that rate.

/** An arrangement shows at least this much time, so an empty session still has a ruler. */
const MIN_SECONDS = 4;

/** The arrangement's length in samples: enough for the longest take and the playhead. */
export function timelineLength(
  rateHz: number,
  takeSamples: readonly number[],
  playhead: number,
): number {
  return Math.max(rateHz * MIN_SECONDS, playhead, ...takeSamples);
}

/** The whole seconds strictly inside the timeline. The exact end is left out, so its label can't
 *  overflow the right edge. */
export function rulerSeconds(rateHz: number, lengthSamples: number): number[] {
  return Array.from({ length: Math.ceil(lengthSamples / rateHz) }, (_, s) => s);
}

/** A playhead position as `m:ss.cc`. */
export function formatPlayhead(rateHz: number, samples: number): string {
  const total = samples / rateHz;
  const m = Math.floor(total / 60);
  const s = Math.floor(total % 60);
  const cs = Math.floor((total * 100) % 100);
  return `${m}:${s.toString().padStart(2, "0")}.${cs.toString().padStart(2, "0")}`;
}
