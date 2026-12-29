// Hand-written TS mirror of the Rust patch IR (crates/devices/src/scene.rs).
//
// A *scene* (the whole studio, owned + persisted by this UI as versioned JSON) projects
// down to a runnable `Patch` — the engine-facing subset: devices, their param values, the
// connections, and the output tap. The UI posts a `Patch` to the worklet, where Rust deserializes it
// (serde-wasm-bindgen) to build the graph. These interfaces are the wire contract; the Rust structs
// carry `#[serde(rename_all = "camelCase")]`, so the field names here must match exactly. Keep the two
// in sync (test/engine-contract.test.ts checks these types against a patch Rust serialized).

/** A runnable patch: devices, the connections between them, and the output tap to render. */
export interface Patch {
  devices: DeviceInstance[];
  connections: Connection[];
  output: PortRef;
}

/** One placed device: a catalog `typeId` at a stable instance `id`, with param overrides. */
export interface DeviceInstance {
  /** Stable instance id (UI-assigned); referenced by connections and the output tap. */
  id: string;
  /** Catalog type id — selects the device's descriptor + builder. */
  typeId: string;
  /** Param values to apply after build. Omit for construction defaults. */
  params?: ParamSetting[];
  /** Structural config values (e.g. a preamp's `inst1` hi-Z toggle). Consumed at *build* — a change
   *  recompiles. Omit for the device's catalog defaults. */
  config?: ConfigSetting[];
}

/** A value for one of a device's smoothed control params, by exposed param id (its position in the exposed list). */
export interface ParamSetting {
  /** Exposed param id — its position in the device's exposed param list (matches `ParamDescriptor.id`). */
  id: number;
  /** Target value; clamped to the param's declared range when applied. */
  value: number;
}

/** A value for one of a device's structural config keys (matches `ConfigDescriptor.key`). A scalar —
 *  a toggle is 0/1. Applied at build (selects which node/impedance is constructed), so a change
 *  recompiles. */
export interface ConfigSetting {
  /** Structural config key (matches `ConfigDescriptor.key`). */
  key: string;
  /** Value selecting the structural choice; a toggle is 0 (off) / 1 (on). */
  value: number;
}

/** A connection from one device port to another, optionally through a cable. */
export interface Connection {
  from: PortRef;
  to: PortRef;
  /** Optional cable (series R + shunt C); omit for an ideal wire. */
  cable?: CableSpec;
  /**
   * Duplex link: one physical connector (USB-C, Ethernet) carrying both directions. When true,
   * `from`/`to` name one direction (each half of a duplex jack) and the build adds the reverse leg
   * too — so one stored cable becomes both engine edges. Omit for a one-way wire.
   */
  duplex?: boolean;
}

/** A reference to one device-level port: a device instance id + the port index. */
export interface PortRef {
  /** Target device instance id (matches a `DeviceInstance.id`). */
  device: string;
  /** Device-level port index. */
  port: number;
}

/** A cable's electrical spec, in SI units. */
export interface CableSpec {
  /** Stable cable-catalog id; required for an adapter cable between unlike jack shapes. */
  typeId?: string;
  resistanceOhms: number;
  capacitanceFarads: number;
}
