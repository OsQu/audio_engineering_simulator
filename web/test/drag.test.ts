// The knob/fader drag over a stand-in element and window (no DOM in this runner).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ParamDescriptor } from "../src/catalog";
import { verticalDrag } from "../src/widgets/drag";

const PARAM: ParamDescriptor = {
  id: 0,
  label: "Level",
  unit: "",
  kind: "knob",
  min: 0,
  max: 1,
  default: 0,
};

class FakeElement extends EventTarget {
  setPointerCapture(): void {}
  releasePointerCapture(): void {}
  hasPointerCapture(): boolean {
    return false;
  }
}

const pointer = (type: string, init: Partial<PointerEvent> = {}): PointerEvent =>
  Object.assign(new Event(type), {
    pointerId: 1,
    button: 0,
    isPrimary: true,
    pointerType: "mouse",
    clientX: 0,
    clientY: 100,
    shiftKey: false,
    ...init,
  }) as unknown as PointerEvent;

/** Press on a knob at 0 with 100 px of travel; returns the values it was turned to. */
function press(init: Partial<PointerEvent> = {}): number[] {
  const values: number[] = [];
  const down = pointer("pointerdown", init);
  Object.defineProperty(down, "currentTarget", { value: new FakeElement() });
  verticalDrag(down, { param: PARAM, value: 0, travelPx: 100, onChange: (v) => values.push(v) });
  return values;
}
const send = (type: string, init: Partial<PointerEvent> = {}): boolean =>
  window.dispatchEvent(pointer(type, init));

describe("verticalDrag", () => {
  beforeEach(() => vi.stubGlobal("window", new EventTarget()));
  afterEach(() => vi.unstubAllGlobals());

  it("turns with vertical travel until release", () => {
    const values = press();
    send("pointermove", { clientY: 75 }); // 25 of 100 px up = a quarter turn
    send("pointerup", { clientY: 75 });
    send("pointermove", { clientY: 50 });
    expect(values).toEqual([0.25]);
  });

  it("stops on a pointercancel, keeping the last value", () => {
    const values = press();
    send("pointermove", { clientY: 75 });
    send("pointercancel");
    send("pointermove", { clientY: 50 });
    expect(values).toEqual([0.25]);
  });

  it("ignores other mouse buttons and other pointers", () => {
    const right = press({ button: 2 });
    send("pointermove", { clientY: 50 });
    expect(right).toEqual([]);

    const values = press();
    send("pointermove", { clientY: 50, pointerId: 2 });
    expect(values).toEqual([]);
  });
});
