// What the Rust side really serializes, written by crates/devices/tests/web_contract.rs. The cast is
// backed by engine-contract.test.ts, which checks the JSON against these interfaces.

import type { CableType, DeviceDescriptor } from "../../src/catalog";
import type { ConfigSetting, Patch } from "../../src/scene";
import raw from "./engine-contract.json";

export interface EngineContract {
  catalog: DeviceDescriptor[];
  cables: CableType[];
  /** The computer described at the config an attached 8-send / 6-return interface gives it. */
  sizedComputer: { config: ConfigSetting[]; descriptor: DeviceDescriptor };
  /** A patch with every optional field present. */
  patch: Patch;
  /** The SoundFont banks the catalog's devices need the host to supply. */
  soundfonts: { id: string }[];
}

export const engineContract = raw as unknown as EngineContract;

/** The type descriptor for `typeId`; throws when Rust has no such device. */
export function rustDescriptor(typeId: string): DeviceDescriptor {
  const found = engineContract.catalog.find((d) => d.typeId === typeId);
  if (!found) throw new Error(`the Rust catalog has no device type "${typeId}"`);
  return found;
}
