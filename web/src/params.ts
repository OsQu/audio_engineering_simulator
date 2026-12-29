// Control-param helpers: the live-value map keying, seeding it from the scene, and holding on to knob
// moves across a structural edit. No Svelte. `SceneSession` owns the `paramValues` $state and
// `onParamInput` (which touches all three param lanes at once); these are the helpers around it. Saved
// values are never pushed: the engine builds every scene already at them.

import type { Describe, DeviceDescriptor } from "./catalog";
import type { ControlMessage } from "./engine";
import { type Scene, setSceneParam } from "./scene-store";

// A device-local param's map key: "device:paramId".
export const key = (device: string, paramId: number): string => `${device}:${paramId}`;

// The current value of a device-local param: the live override in `values` if any, else the descriptor
// default.
export function paramValue(
  values: Record<string, number>,
  deviceId: string,
  desc: DeviceDescriptor,
  id: number,
): number {
  const v = values[key(deviceId, id)];
  return v !== undefined ? v : (desc.params.find((p) => p.id === id)?.default ?? 0);
}

// Build the live param map from the scene: each device's saved value if present, else the descriptor
// default. Returned (not assigned) so the caller owns the reactive state. `describe` resolves each
// device's *per-instance* descriptor, so a config-sized device seeds every param it actually has.
export function seedParamValues(scene: Scene, describe: Describe): Record<string, number> {
  const values: Record<string, number> = {};
  for (const device of scene.patch.devices) {
    const desc = describe(device.id);
    if (!desc) continue;
    for (const p of desc.params) {
      const saved = device.params?.find((s) => s.id === p.id)?.value;
      values[key(device.id, p.id)] = saved ?? p.default;
    }
  }
  return values;
}

interface HeldMove {
  device: string;
  paramId: number;
  value: number;
  /** The type `device` had when its knob moved. */
  typeId: string | undefined;
}

const typeOf = (scene: Scene, device: string): string | undefined =>
  scene.patch.devices.find((d) => d.id === device)?.typeId;

// The knob moves made while a structural edit (or the engine's bring-up) is in flight. The accepted
// edit may replace the whole scene and the values the moves were stored in, so they are kept here and
// settled afterwards: the scene, the knobs and the engine then agree on the user's latest value.
export class HeldMoves {
  #moves = new Map<string, HeldMove>();

  record(scene: Scene, device: string, paramId: number, value: number): void {
    const typeId = typeOf(scene, device);
    this.#moves.set(key(device, paramId), { device, paramId, value, typeId });
  }

  clear(): void {
    this.#moves.clear();
  }

  // Write the moves into the accepted `scene`. A device id can come back as a different device (the
  // bench reuses `dev`), where the same param id is another control, so those moves are skipped.
  applyTo(scene: Scene): void {
    for (const { device, paramId, value, typeId } of this.#moves.values()) {
      if (typeId !== undefined && typeOf(scene, device) === typeId)
        setSceneParam(scene, device, paramId, value);
    }
  }

  // Send the value now shown for every moved param. This covers the skipped ones too: their live message
  // reached the new device under the same ids and has to be undone.
  sendTo(sendFn: (msg: ControlMessage) => void, values: Record<string, number>): void {
    for (const [k, { device, paramId }] of this.#moves) {
      const value = values[k];
      if (value !== undefined) sendFn({ type: "param", device, paramId, value });
    }
  }

  // Send the moves, then forget them: no edit is left that could overwrite them.
  settle(sendFn: (msg: ControlMessage) => void, values: Record<string, number>): void {
    this.sendTo(sendFn, values);
    this.clear();
  }
}
