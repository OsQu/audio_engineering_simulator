// Which devices open a focus surface, and which one — as pure data and functions, no DOM and no Svelte, so
// it stays unit-testable (the vitest runner is node-only and can't import components). The component that
// draws each surface lives in device-ui.ts (`focusUi`). Deliberately not a catalog flag — the
// engine/devices layer stays free of UI-presentation vocabulary.

import { type DeviceDescriptor, isPlayable } from "./catalog";

/** The **dedicated** software focus surface of each device type that has one — the only place these types
 *  are listed. device-ui.ts must supply a component for every surface named here, or it doesn't compile.
 *  A device *without* a dedicated surface but with an events input is still focusable (see `isFocusable`)
 *  — it just magnifies its physical faceplate. */
const FOCUS_SURFACES = {
  channel_strip: "console",
  scarlett_8i6: "focusrite-control",
  computer: "computer-mixer",
  midi_controller: "keybed",
  electric_guitar: "guitar",
  acoustic_guitar: "guitar",
} as const satisfies Record<string, string>;

/** A dedicated focus surface, by name. */
export type FocusSurface = (typeof FOCUS_SURFACES)[keyof typeof FOCUS_SURFACES];

/** Every device type with a dedicated focus surface. */
export const DEDICATED_FOCUS_TYPES: readonly string[] = Object.keys(FOCUS_SURFACES);

/** A type's dedicated focus surface, or `undefined` when it has none and reuses its physical faceplate. */
export function focusSurfaceOf(typeId: string): FocusSurface | undefined {
  const surfaces: Readonly<Record<string, FocusSurface>> = FOCUS_SURFACES;
  return Object.hasOwn(surfaces, typeId) ? surfaces[typeId] : undefined;
}

/** Whether a type has a *dedicated* (software) focus surface, vs reusing its physical faceplate. The focus
 *  overlay renders a dedicated surface at its own UI scale, but **magnifies** a physical faceplate (which
 *  is sized in real mm) so it reads large — a zoomed physical view. */
export function hasFocusSurface(typeId: string): boolean {
  return focusSurfaceOf(typeId) !== undefined;
}

/** Whether a device opens a focus surface when clicked: a listed type opens its dedicated surface, and a
 *  playable device (an events input) is focusable to be played/operated — no per-type list needed for it. */
export function isFocusable(desc: DeviceDescriptor): boolean {
  return isPlayable(desc) || hasFocusSurface(desc.typeId);
}
