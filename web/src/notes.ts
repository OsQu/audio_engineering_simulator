// The computer-keyboard → MIDI-note mapping as pure functions — no DOM, no Svelte. Lifted out of the
// old global keyboard listener (engine.ts) so the note layout is unit-testable and can be shared by
// both the physical-key capture and the on-screen keybed surface.
//
// One octave of a piano over the QWERTY home rows: white keys on A–K, black keys on the W/E/T/Y/U row
// above — the de-facto layout (Ableton, many soft synths). Z/X transpose the base octave.

/** Semitone offset (from the base-octave C) for each mapped key. */
const KEY_SEMITONES: Record<string, number> = {
  a: 0, // C
  w: 1, // C#
  s: 2, // D
  e: 3, // D#
  d: 4, // E
  f: 5, // F
  t: 6, // F#
  g: 7, // G
  y: 8, // G#
  h: 9, // A
  u: 10, // A#
  j: 11, // B
  k: 12, // C (octave up)
};

/** MIDI note for the base octave's C (C4 = 60). */
export const BASE_C = 60;
/** The lowest / highest octave transposition Z/X can reach (± this many octaves from the base). */
export const OCTAVE_MIN = -3;
export const OCTAVE_MAX = 3;
/** Fixed velocity for computer-keyboard notes (no aftertouch on a QWERTY key). */
export const DEFAULT_VELOCITY = 100;

/** The MIDI note a key plays at the given octave transposition, or `null` if the key isn't a note key.
 *  Case-insensitive. */
export function noteForKey(key: string, octave: number): number | null {
  const semis = KEY_SEMITONES[key.toLowerCase()];
  return semis === undefined ? null : BASE_C + 12 * octave + semis;
}

/** The octave step a key triggers — `-1` for Z (down), `+1` for X (up), `null` for any other key. */
export function octaveShiftFor(key: string): -1 | 1 | null {
  const k = key.toLowerCase();
  if (k === "z") return -1;
  if (k === "x") return 1;
  return null;
}

/** Clamp an octave transposition into the playable range [{@link OCTAVE_MIN}, {@link OCTAVE_MAX}]. */
export function clampOctave(octave: number): number {
  return Math.max(OCTAVE_MIN, Math.min(OCTAVE_MAX, octave));
}

/** Which note each held key is playing. A key keeps the note it started with, so transposing the octave
 *  while it is down still releases the right one. */
export class KeyNotes {
  #octave = 0;
  readonly #held = new Map<string, number>();

  /** Transpose the notes of later presses by `octaves`, within the playable range. */
  shift(octaves: number): void {
    this.#octave = clampOctave(this.#octave + octaves);
  }

  /** A key went down: the note to start, or `null` if there is none (not a note key, already down, or
   *  another key is already sounding that note). */
  press(key: string): number | null {
    const k = key.toLowerCase();
    const note = noteForKey(k, this.#octave);
    if (note === null || this.#held.has(k)) return null;
    const sounding = this.#sounding(note);
    this.#held.set(k, note);
    return sounding ? null : note;
  }

  /** A key went up: the note to stop, or `null` if there is none (the key held no note, or another key
   *  still holds it). */
  release(key: string): number | null {
    const k = key.toLowerCase();
    const note = this.#held.get(k);
    if (note === undefined) return null;
    this.#held.delete(k);
    return this.#sounding(note) ? null : note;
  }

  /** Let go of every key, returning the notes to stop. */
  releaseAll(): number[] {
    const notes = [...new Set(this.#held.values())];
    this.#held.clear();
    return notes;
  }

  #sounding(note: number): boolean {
    return [...this.#held.values()].includes(note);
  }
}

/** Note names for the twelve semitones (sharps), indexed by pitch class. */
const NOTE_NAMES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];

/** Format a MIDI note number as scientific pitch notation — 60 → "C4" (matching {@link BASE_C}). For the
 *  bench MIDI monitor's human-readable event log. */
export function noteName(note: number): string {
  return `${NOTE_NAMES[((note % 12) + 12) % 12]}${Math.floor(note / 12) - 1}`;
}
