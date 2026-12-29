// The device-move gesture on the real pointer session, driven by plain events (node has no DOM).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginMove, type MoveDraggable } from "../src/device-drag";

function pointer(type: string, x: number, y: number): PointerEvent {
  return Object.assign(new Event(type), {
    pointerId: 1,
    button: 0,
    isPrimary: true,
    pointerType: "mouse",
    clientX: x,
    clientY: y,
  }) as unknown as PointerEvent;
}

function stageRoot(): HTMLElement {
  return Object.assign(new EventTarget(), {
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
    hasPointerCapture: () => false,
  }) as unknown as HTMLElement;
}

function begin(overrides: Partial<MoveDraggable> = {}) {
  const calls = { onMove: vi.fn(), onEnd: vi.fn(), onCancel: vi.fn() };
  beginMove(stageRoot(), pointer("pointerdown", 100, 100), {
    origin: () => ({ x: 463, y: 58.45 }),
    scale: () => 0.5,
    invertY: true,
    ...calls,
    ...overrides,
  });
  return calls;
}

describe("beginMove", () => {
  beforeEach(() => vi.stubGlobal("window", new EventTarget()));
  afterEach(() => vi.unstubAllGlobals());

  it("ends a stationary click as a cancel, never a placement", () => {
    const calls = begin();
    window.dispatchEvent(pointer("pointerup", 100, 100));
    expect(calls.onEnd).not.toHaveBeenCalled();
    expect(calls.onCancel).toHaveBeenCalledOnce();
  });

  it("treats jitter within the click threshold as a click, with no preview", () => {
    const calls = begin();
    window.dispatchEvent(pointer("pointermove", 102, 101));
    window.dispatchEvent(pointer("pointerup", 102, 101));
    expect(calls.onMove).not.toHaveBeenCalled();
    expect(calls.onEnd).not.toHaveBeenCalled();
    expect(calls.onCancel).toHaveBeenCalledOnce();
  });

  it("reports the exact dragged position: px over zoom, y up", () => {
    const calls = begin();
    window.dispatchEvent(pointer("pointermove", 110, 95));
    window.dispatchEvent(pointer("pointerup", 110, 95));
    // dx = 10 / 0.5 = 20 → 463 + 20 = 483; dy = −5 / 0.5 = −10, y-up → 58.45 + 10 = 68.45
    for (const report of [calls.onMove, calls.onEnd]) {
      const [x, y, legal] = report.mock.calls[0];
      expect(x).toBeCloseTo(483);
      expect(y).toBeCloseTo(68.45);
      expect(legal).toBe(true);
    }
    expect(calls.onCancel).not.toHaveBeenCalled();
  });

  it("clamps to the floor when asked", () => {
    const calls = begin({ clampFloor: true });
    window.dispatchEvent(pointer("pointermove", 100, 200));
    window.dispatchEvent(pointer("pointerup", 100, 200));
    expect(calls.onEnd).toHaveBeenCalledWith(463, 0, true);
  });
});
