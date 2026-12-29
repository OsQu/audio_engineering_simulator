import { describe, expect, it } from "vitest";
import {
  BASE_C,
  clampOctave,
  KeyNotes,
  noteForKey,
  noteName,
  OCTAVE_MAX,
  OCTAVE_MIN,
  octaveShiftFor,
} from "../src/notes";

describe("noteForKey", () => {
  it("maps the home row to a chromatic octave from the base C", () => {
    // A = C (base), then the mapped keys climb by their semitone offsets to K = C an octave up.
    expect(noteForKey("a", 0)).toBe(BASE_C); // C4 = 60
    expect(noteForKey("w", 0)).toBe(BASE_C + 1); // C#4
    expect(noteForKey("k", 0)).toBe(BASE_C + 12); // C5 (octave up)
    expect(noteForKey("h", 0)).toBe(BASE_C + 9); // A4 = 69 (the 440 Hz reference)
  });

  it("is case-insensitive", () => {
    expect(noteForKey("A", 0)).toBe(noteForKey("a", 0));
  });

  it("transposes by whole octaves", () => {
    expect(noteForKey("a", 1)).toBe(BASE_C + 12);
    expect(noteForKey("a", -2)).toBe(BASE_C - 24);
  });

  it("returns null for keys that aren't note keys", () => {
    expect(noteForKey("z", 0)).toBeNull(); // octave-shift key, not a note
    expect(noteForKey("x", 0)).toBeNull();
    expect(noteForKey("1", 0)).toBeNull();
    expect(noteForKey(" ", 0)).toBeNull();
  });
});

describe("octaveShiftFor", () => {
  it("reads Z as down, X as up, and nothing else", () => {
    expect(octaveShiftFor("z")).toBe(-1);
    expect(octaveShiftFor("x")).toBe(1);
    expect(octaveShiftFor("Z")).toBe(-1); // case-insensitive
    expect(octaveShiftFor("a")).toBeNull();
  });
});

describe("clampOctave", () => {
  it("clamps to the playable range", () => {
    expect(clampOctave(0)).toBe(0);
    expect(clampOctave(OCTAVE_MAX + 5)).toBe(OCTAVE_MAX);
    expect(clampOctave(OCTAVE_MIN - 5)).toBe(OCTAVE_MIN);
  });
});

describe("noteName", () => {
  it("formats MIDI numbers as scientific pitch notation (C4 = 60)", () => {
    expect(noteName(BASE_C)).toBe("C4");
    expect(noteName(61)).toBe("C♯4");
    expect(noteName(69)).toBe("A4"); // A440
    expect(noteName(72)).toBe("C5");
    expect(noteName(0)).toBe("C-1"); // lowest MIDI note
  });
});

describe("KeyNotes", () => {
  it("releases the note a key started, even after the octave moved", () => {
    const keys = new KeyNotes();
    expect(keys.press("a")).toBe(60);
    keys.shift(1);
    expect(keys.release("a")).toBe(60);
    expect(keys.press("a")).toBe(72);
    keys.shift(-1);
    expect(keys.release("A")).toBe(72); // Shift pressed in the meantime
  });

  it("starts a note two keys share once, and stops it when the last one is released", () => {
    const keys = new KeyNotes();
    expect(keys.press("k")).toBe(72);
    keys.shift(1);
    expect(keys.press("a")).toBeNull();
    expect(keys.release("k")).toBeNull();
    expect(keys.release("a")).toBe(72);
  });

  it("ignores a key that is already down, isn't a note key, or was never pressed", () => {
    const keys = new KeyNotes();
    keys.press("a");
    keys.shift(1);
    expect(keys.press("a")).toBeNull();
    expect(keys.press("q")).toBeNull();
    expect(keys.release("s")).toBeNull();
  });

  it("lets go of everything held", () => {
    const keys = new KeyNotes();
    keys.press("a");
    keys.press("d");
    expect(keys.releaseAll()).toEqual([60, 64]);
    expect(keys.release("a")).toBeNull();
  });
});
