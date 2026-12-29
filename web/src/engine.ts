// Engine bring-up + control transport — the non-UI half of the harness. The `SceneSession`
// (session.svelte.ts) drives it; the views consume the session.
//
// `startEngine` fetches the wasm bytes (no reliable fetch in the worklet) and hands them plus the
// runnable patch to the AudioWorklet via `processorOptions`; the processor instantiates the module,
// builds `SceneEngine(patch)`, and on `ready` posts back the engine geometry **and the device
// catalog** (`wasm_bindgen.catalog()`, called in the worklet where the wasm instance lives). Control
// is generic, by device id: `send` posts param/note/loadPatch messages the worklet maps onto the
// engine. The keyboard and Web MIDI note-capture surfaces live here too.

import type { CableType, DeviceDescriptor } from "./catalog";
import { DEFAULT_VELOCITY, KeyNotes, octaveShiftFor } from "./notes";
import type { Patch } from "./scene";
import {
  protocolVersionsMatch,
  TOPOLOGY_BUILD_VERSION,
  TOPOLOGY_PROTOCOL_VERSION,
  type TopologyRequestMetadata,
  wireTransaction,
} from "./topology-protocol";

/** The messages the worklet maps onto SceneEngine, all addressed by device id. The DAW variants
 *  (transport / track / feedPlayback) drive a `computer`'s recorder; see {@link TransportState} /
 *  {@link RecordedMessage} for the readback lanes. */
export type ControlMessage =
  | { type: "param"; device: string; paramId: number; value: number }
  | { type: "noteOn"; device: string; note: number; velocity: number }
  | { type: "noteOff"; device: string; note: number }
  | { type: "loadPatch"; requestId?: number; transaction?: TopologyRequestMetadata; patch: Patch }
  // --- DAW transport + tracks (a `computer` device) ---
  | { type: "transport"; device: string; action: "play" | "stop" | "recordOn" | "recordOff" }
  /** Jump the playhead, dropping buffered playback, and refill the rings with `preroll` (the audio from
   *  `pos` on) before another block renders. `cue` comes back in {@link TransportState}. */
  | {
      type: "seek";
      device: string;
      pos: number;
      cue: number;
      preroll: { track: number; bytes: Uint8Array }[];
    }
  | { type: "trackInput"; device: string; track: number; lane: number }
  | { type: "trackArm"; device: string; track: number; armed: boolean }
  | { type: "trackMonitor"; device: string; track: number; on: boolean }
  | { type: "trackLevel"; device: string; track: number; level: number }
  /** Feed a chunk of raw PCM into a track's playback ring, ahead of the playhead (main tops it up). */
  | { type: "feedPlayback"; device: string; track: number; bytes: Uint8Array };

/** The worklet's ready handshake: engine geometry + group delay + the fetched device & cable catalogs,
 *  plus the initial scene's static per-connection loading loss. */
export type ReadyMessage = {
  type: "ready";
  len: number;
  signalPathLatencyMs: number;
  catalog: DeviceDescriptor[];
  cables: CableType[];
  /** Per scene connection (same index as the patch's connection list): loading loss in dB, or `null`
   *  for a digital/event connection (ideal, no resistive loading). */
  losses: (number | null)[];
  deviceDescriptors: Record<string, DeviceDescriptor>;
  topologyProtocolVersion: number;
  topologyBuildVersion: string;
};

/** Live device meter readings, posted ~47×/s: one entry per metering device, `[deviceId, values]`
 *  with values in readout-id order (matching the device descriptor's `readouts`). */
export type ReadoutsMessage = {
  type: "readouts";
  readings: [string, number[]][];
};

/** Refreshed static per-connection loading loss, posted once after a hot-swap installs a new scene. */
export type LossesMessage = {
  type: "losses";
  losses: (number | null)[];
};

/** The throttled real-time-health snapshot (compute-budget overruns + engine queue drops). */
export type HealthMessage = {
  type: "health";
  quanta: number;
  overruns: number;
  maxMs: number;
  budgetMs: number;
  eventDrops: number;
  paramDrops: number;
};

/** The output peak (linear, ±1.0 = full scale) posted ~47×/s to drive the master VU meter. */
export type LevelMessage = {
  type: "level";
  peak: number;
};

export type DeviceDescriptorMessage = {
  type: "deviceDescriptors";
  deviceDescriptors: Record<string, DeviceDescriptor>;
};

export type PatchAcceptedMessage = { type: "patchAccepted"; requestId: number };
export type PatchRejectedMessage = { type: "patchRejected"; requestId: number; message: string };
/** What the page shows about a scene that only the engine can compute. Static per scene. */
export type SceneDerived = {
  deviceDescriptors: Record<string, DeviceDescriptor>;
  /** Per connection: loading loss in dB, or `null` for a digital/event connection. */
  losses: (number | null)[];
  signalPathLatencyMs: number;
};
export type TopologyAcceptedMessage = {
  type: "topologyAccepted";
  transaction: TopologyRequestMetadata;
  /** The accepted scene's values, sent before it installs (a suspended context never installs). */
  derived: SceneDerived;
};
export type TopologyInstalledMessage = {
  type: "topologyInstalled";
  transaction: TopologyRequestMetadata;
};
export type TopologyRejectedMessage = {
  type: "topologyRejected";
  transaction: TopologyRequestMetadata;
  message: string;
};
export type ProtocolMismatchMessage = {
  type: "protocolMismatch";
  expected: number;
  actual: number;
};

/** One DAW device's live transport state, posted ~47×/s so the UI can show the playhead + button states. */
export type TransportState = {
  device: string;
  /** Playhead in digital samples (in-sim clock, 128/block while rolling). */
  playhead: number;
  rolling: boolean;
  recording: boolean;
  /** The `cue` of the last seek the engine had applied when it reported this (0 before any), so a report
   *  posted before a seek can be told from one posted after. */
  cue: number;
};

/** Live transport states for every DAW device in the scene, on the readouts cadence. */
export type TransportsMessage = {
  type: "transports";
  states: TransportState[];
};

/** A chunk of freshly-recorded raw PCM drained from a track's record ring — the host appends it to the
 *  track's take file (via the OPFS worker). Posted only while a track is capturing. */
export type RecordedMessage = {
  type: "recorded";
  device: string;
  track: number;
  bytes: Uint8Array;
};

/** A track began capturing (first drained bytes since idle) — the host opens its take file, writing this
 *  placeholder WAV `header` (dataBytes = 0) built by the sim's codec. The worklet owns the take lifecycle
 *  and the WAV format; the host is dumb storage. */
export type RecordStartedMessage = {
  type: "recordStarted";
  device: string;
  track: number;
  header: Uint8Array;
};

/** A track stopped capturing (transport stopped/record-off and its ring drained) — the host overwrites
 *  the take file's header with this finalized one (the sim's `wav_header` for the true data length). */
export type RecordStoppedMessage = {
  type: "recordStopped";
  device: string;
  track: number;
  header: Uint8Array;
};

/** Handle returned by `startEngine` for host-side controls that sit *outside* the simulation. */
export interface EngineControl {
  /** Set the monitor (listening) volume: a Web Audio gain after the engine, before the speakers.
   *  Purely how loud it is in your headphones — it does not touch the modeled signal or the meter. */
  setVolume: (gain: number) => void;
  /** Resume the AudioContext so audio flows. Bring-up leaves the context **suspended** — the worklet
   *  still instantiates and posts `ready`/catalog with no sound (so the catalog is available before any
   *  user gesture, per the browser autoplay policy) — so this must be called from a user gesture to hear
   *  anything. The scene view calls it from its start button; the workbench from the first interaction. */
  resume: () => Promise<void>;
  /** Tear the engine down: stop listening to the worklet, close its port, disconnect the graph and
   *  close the AudioContext. Every view that starts an engine must dispose it when it unmounts, or the
   *  context keeps sounding and counts toward the browser's AudioContext limit. Idempotent. */
  dispose: () => Promise<void>;
}

/** Callbacks the host drives as the worklet reports back. */
export interface EngineHandlers {
  onStatus: (message: string) => void;
  /** The engine is unusable: it couldn't be built after its node was created, or its processor threw (the
   *  browser never calls that processor again). `buildRefused` means the worklet failed to build an engine
   *  from the patch, so another patch may do better. Fired at most once; the caller disposes of it. */
  onFailure: (reason: string, buildRefused: boolean) => void;
  onHealth: (health: HealthMessage) => void;
  /** Output peak for the master meter (linear, ±1.0 = full scale). */
  onLevel: (peak: number) => void;
  /** Fired once the engine is live: hands back the catalog and the `send` channel. */
  onReady: (ready: ReadyMessage, send: (msg: ControlMessage) => void) => void;
  /** Live device meter readings (node→host lane), ~47×/s: `[deviceId, values]` per metering device.
   *  Optional — the UI wires it when it renders meter screens. */
  onReadouts?: (readings: [string, number[]][]) => void;
  /** Refreshed per-connection loading loss (dB, or `null`) after a structural edit. Optional, like
   *  `onReadouts`. The initial losses arrive on `ready`. */
  onLosses?: (losses: (number | null)[]) => void;
  /** Fired when the engine reports updated device descriptors. */
  onDeviceDescriptors?: (deviceDescriptors: Record<string, DeviceDescriptor>) => void;
  onPatchAccepted?: (requestId: number) => void;
  onPatchRejected?: (requestId: number, message: string) => void;
  /** The compiler queued a versioned structural request; installation follows at a render boundary. */
  onTopologyAccepted?: (transaction: TopologyRequestMetadata, derived: SceneDerived) => void;
  onTopologyRejected?: (transaction: TopologyRequestMetadata, message: string) => void;
  /** The queued structural request installed; engine-derived data has been refreshed. */
  onTopologyInstalled?: (transaction: TopologyRequestMetadata) => void;
  /** Live DAW transport states (~47×/s) — playhead + rolling/recording per DAW device. Optional. */
  onTransports?: (states: TransportState[]) => void;
  /** A track began capturing: open its take file with the placeholder `header`. Optional. */
  onRecordStarted?: (device: string, track: number, header: Uint8Array) => void;
  /** A drained chunk of recorded PCM for a track — the host appends it to the take file. Optional. */
  onRecorded?: (device: string, track: number, bytes: Uint8Array) => void;
  /** A track stopped capturing: finalize its take file's `header`. Optional. */
  onRecordStopped?: (device: string, track: number, header: Uint8Array) => void;
}

/** Compose the end-to-end latency line from the engine group delay + the browser's measured latency. */
export function latencySummary(audio: AudioContext, ready: ReadyMessage): string {
  const baseMs = audio.baseLatency * 1000;
  const outputMs = (audio.outputLatency ?? 0) * 1000;
  const engineMs = ready.signalPathLatencyMs;
  const quantumMs = (ready.len / audio.sampleRate) * 1000;
  const outTotal = baseMs + outputMs + engineMs;
  const fmt = (n: number): string => n.toFixed(1);
  return (
    `▶ playing @ ${audio.sampleRate} Hz · ${ready.len} samp/quantum · ` +
    `latency: base ${fmt(baseMs)} + output ${fmt(outputMs)} + engine ${fmt(engineMs)} ` +
    `≈ ${fmt(outTotal)} ms out (+ up to ${fmt(quantumMs)} ms note quantum)`
  );
}

/** Format a health snapshot for the readout line. */
export function healthSummary(h: HealthMessage): string {
  const plural = h.overruns === 1 ? "" : "s";
  return (
    `health: ${h.overruns} overrun${plural} / ${h.quanta} quanta · ` +
    `worst ${h.maxMs.toFixed(2)} / ${h.budgetMs.toFixed(2)} ms budget · ` +
    `drops: ${h.eventDrops} event, ${h.paramDrops} param`
  );
}

type StreamedMessage =
  | HealthMessage
  | LevelMessage
  | ReadoutsMessage
  | LossesMessage
  | TransportsMessage
  | RecordStartedMessage
  | RecordedMessage
  | RecordStoppedMessage
  | PatchAcceptedMessage
  | PatchRejectedMessage
  | TopologyAcceptedMessage
  | TopologyRejectedMessage
  | TopologyInstalledMessage
  | DeviceDescriptorMessage;

/** Where each message of a running engine goes. The lifecycle ones are {@link watchEngine}'s. */
const ROUTES: {
  [T in StreamedMessage["type"]]: (
    handlers: EngineHandlers,
    message: Extract<StreamedMessage, { type: T }>,
  ) => void;
} = {
  health: (h, m) => h.onHealth(m),
  level: (h, m) => h.onLevel(m.peak),
  readouts: (h, m) => h.onReadouts?.(m.readings),
  losses: (h, m) => h.onLosses?.(m.losses),
  transports: (h, m) => h.onTransports?.(m.states),
  recordStarted: (h, m) => h.onRecordStarted?.(m.device, m.track, m.header),
  recorded: (h, m) => h.onRecorded?.(m.device, m.track, m.bytes),
  recordStopped: (h, m) => h.onRecordStopped?.(m.device, m.track, m.header),
  patchAccepted: (h, m) => h.onPatchAccepted?.(m.requestId),
  patchRejected: (h, m) => h.onPatchRejected?.(m.requestId, m.message),
  topologyAccepted: (h, m) => h.onTopologyAccepted?.(m.transaction, m.derived),
  topologyRejected: (h, m) => h.onTopologyRejected?.(m.transaction, m.message),
  topologyInstalled: (h, m) => h.onTopologyInstalled?.(m.transaction),
  deviceDescriptors: (h, m) => h.onDeviceDescriptors?.(m.deviceDescriptors),
};

function routeMessage(handlers: EngineHandlers, message: StreamedMessage): void {
  const route = ROUTES[message.type] as
    | ((handlers: EngineHandlers, message: StreamedMessage) => void)
    | undefined;
  route?.(handlers, message);
}

/** Follow the node's life: `onReady` once the worklet has built its engine, `handlers.onFailure` at most
 *  once if it can't or if the processor dies, and everything else to its handler. */
function watchEngine(
  node: AudioWorkletNode,
  handlers: EngineHandlers,
  expectedProtocolVersion: number,
  onReady: (ready: ReadyMessage) => void,
): void {
  let state: "building" | "ready" | "failed" = "building";
  const fail = (reason: string, buildRefused = false): void => {
    if (state === "failed") return;
    state = "failed";
    handlers.onStatus(reason);
    handlers.onFailure(reason, buildRefused);
  };
  const mismatch = (ui: number, worklet: number): string =>
    `topology protocol mismatch: UI ${ui}, worklet ${worklet}`;

  node.onprocessorerror = (e) => fail(e.message || "the audio processor stopped (see the console)");
  node.port.onmessage = ({ data }: MessageEvent) => {
    switch (data?.type) {
      case undefined:
        return;
      case "ready": {
        const actual = (data as ReadyMessage).topologyProtocolVersion;
        if (!protocolVersionsMatch(actual, expectedProtocolVersion)) {
          fail(mismatch(expectedProtocolVersion, actual));
          return;
        }
        state = "ready";
        onReady(data as ReadyMessage);
        return;
      }
      case "error":
        console.error("worklet error:", data.message, "\n", data.stack);
        // Before `ready` this is the build failing; after it, one refused message.
        if (state === "ready") handlers.onStatus(`worklet error: ${data.message}`);
        else fail(data.message, true);
        return;
      case "protocolMismatch": {
        const { actual, expected } = data as ProtocolMismatchMessage;
        if (state === "ready") handlers.onStatus(mismatch(actual, expected));
        else fail(mismatch(actual, expected));
        return;
      }
      default:
        routeMessage(handlers, data as StreamedMessage);
    }
  };
}

async function fetchBytes(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`couldn't load ${url} (HTTP ${response.status})`);
  return response.arrayBuffer();
}

/**
 * Bring the engine up in an AudioWorklet from `patch`, wiring the worklet's messages to `handlers`.
 * Resolves once the node is created (audio starts on `ready`); throws on setup failure so the caller
 * can surface it (the AudioContext is closed before rethrowing). The caller owns the returned handle's
 * `dispose()`.
 */
export async function startEngine(
  patch: Patch,
  handlers: EngineHandlers,
  initialVolume: number,
  options: { topologyProtocolVersion?: number; topologyBuildVersion?: string } = {},
): Promise<EngineControl> {
  const expectedTopologyProtocolVersion =
    options.topologyProtocolVersion ?? TOPOLOGY_PROTOCOL_VERSION;
  // Pin the context rate to the engine's host rate (48 kHz); the browser resamples to the device.
  // Without this pin every quantum is the wrong rate ⇒ wrong pitch + drift. latencyHint
  // "interactive" = the smallest output buffer (lowest latency); the single-threaded in-worklet
  // engine can't grow its own render-ahead buffer, so this browser buffer is the only jitter cushion.

  const audio = new AudioContext({
    sampleRate: 48000,
    latencyHint: "interactive",
  });
  handlers.onStatus(`AudioContext @ ${audio.sampleRate} Hz — loading worklet…`);

  let node: AudioWorkletNode;
  try {
    // public/ assets are served from the web root by Vite (dev and build).
    await audio.audioWorklet.addModule("/processor.js");
    handlers.onStatus("worklet module loaded — fetching wasm and SoundFont…");
    const [bytes, soundfont] = await Promise.all([
      fetchBytes("/wasm_bindings_bg.wasm"),
      fetchBytes("/soundfonts/TimGM6mb.sf2"),
    ]);

    // Deliver the wasm bytes *and* the runnable patch at construction; the processor instantiates the
    // module and builds SceneEngine(patch) synchronously in its constructor.
    node = new AudioWorkletNode(audio, "scene-processor", {
      outputChannelCount: [2],
      processorOptions: {
        bytes,
        patch,
        soundfonts: [{ id: "tim_gm_6mb", bytes: soundfont }],
        topologyProtocolVersion: expectedTopologyProtocolVersion,
        topologyBuildVersion: options.topologyBuildVersion ?? TOPOLOGY_BUILD_VERSION,
      },
    });
  } catch (err) {
    // A failed bring-up must not leave a context behind.
    void audio.close();
    throw err;
  }
  // The transport boundary owns the wire shape: a loadPatch carries only its transaction's metadata,
  // however much the caller's request object holds (see `wireTransaction`).
  const send = (msg: ControlMessage): void =>
    node.port.postMessage(
      msg.type === "loadPatch" && msg.transaction
        ? { ...msg, transaction: wireTransaction(msg.transaction) }
        : msg,
    );

  watchEngine(node, handlers, expectedTopologyProtocolVersion, (ready) => {
    handlers.onStatus(latencySummary(audio, ready));
    handlers.onReady(ready, send);
  });
  // A monitor-gain node **outside the simulation**: it scales the final output for comfortable
  // listening (the engine blasts at full scale otherwise) without altering the modeled signal — so the
  // VU meter, which reads the engine's output buffer in the worklet, still shows the true level.
  const monitor = audio.createGain();
  monitor.gain.value = Math.max(0, initialVolume);
  node.connect(monitor);
  monitor.connect(audio.destination);
  // The context is left **suspended** — the worklet still instantiates and posts `ready`/catalog above
  // (the catalog is available before any gesture, per the browser autoplay policy). Audio starts only when
  // the caller `resume()`s from a user gesture. (The scene view resumes right after start; the workbench
  // on first interaction.)
  handlers.onStatus("node created — initializing engine in worklet…");

  return {
    setVolume: (gain: number): void => {
      monitor.gain.value = Math.max(0, gain);
    },
    resume: (): Promise<void> => audio.resume(),
    dispose: async (): Promise<void> => {
      node.port.onmessage = null;
      node.onprocessorerror = null;
      node.port.close();
      node.disconnect();
      monitor.disconnect();
      if (audio.state !== "closed") await audio.close();
    },
  };
}

// --- Keyboard + Web MIDI note capture -------------------------------------------------------------
//
// Both surfaces *detect* note-on/off and hand them to a `NoteSink`; neither knows **which** device
// plays. The caller (the scene view or the workbench) routes each note to the focused instrument, so
// capture follows focus instead of being bolted to one synth at startup. The QWERTY note layout +
// octave logic live in notes.ts.

/** A note event from a keyboard/controller: on/off, MIDI note, and velocity (0 / ignored for off). */
export type NoteSink = (on: boolean, note: number, velocity: number) => void;

/** Whether keystrokes should be treated as text — a form control (a knob's range input, a select, a
 *  field) has focus — so typing to adjust a control doesn't also play notes. */
function editingText(): boolean {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement)) return false;
  return (
    el.tagName === "INPUT" ||
    el.tagName === "SELECT" ||
    el.tagName === "TEXTAREA" ||
    el.isContentEditable
  );
}

/** Capture the computer keyboard as a keybed: A–K + the black-key row play notes, Z/X transpose the
 *  octave, auto-repeat is suppressed, and keystrokes are ignored while a form control has focus.
 *  Returns a **detach** function — the caller attaches it only while an instrument surface is open,
 *  and detaching releases anything still held so a note can't hang past the surface closing. */
export function wireKeyboard(onNote: NoteSink): () => void {
  const keys = new KeyNotes();

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || editingText()) return;
    const shift = octaveShiftFor(e.key);
    if (shift !== null) {
      keys.shift(shift);
      return;
    }
    const note = keys.press(e.key);
    if (note !== null) onNote(true, note, DEFAULT_VELOCITY);
  };

  const onKeyUp = (e: KeyboardEvent): void => {
    const note = keys.release(e.key);
    if (note !== null) onNote(false, note, 0);
  };

  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);
  return () => {
    for (const note of keys.releaseAll()) onNote(false, note, 0); // release held notes on unfocus
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("keyup", onKeyUp);
  };
}

/** Request Web MIDI access **once** (the permission) and route every input's note-on/off to `onNote`.
 *  The *target* device is the caller's concern (it follows focus), so this only decodes + forwards —
 *  access is not re-requested when focus moves. Returns a **detach** function that unbinds every input
 *  (and the hot-plug listener), or makes a still-pending access request bind nothing. */
export function wireMidi(onNote: NoteSink, onStatus: (message: string) => void): () => void {
  const nav = navigator as Navigator & {
    requestMIDIAccess?: () => Promise<MIDIAccess>;
  };
  if (!nav.requestMIDIAccess) {
    onStatus("MIDI: not supported in this browser");
    return () => {};
  }
  let detached = false;
  let bound: MIDIAccess | null = null;
  // One handler shared by every input, so detach clears only what this wiring bound (inputs can be
  // shared with a newer wiring that has already re-bound them).
  const onMessage = (e: MIDIMessageEvent): void => handleMidi(onNote, e.data);
  let attach: (() => void) | null = null;
  nav.requestMIDIAccess().then(
    (access) => {
      if (detached) return;
      bound = access;
      attach = (): void => {
        const names: string[] = [];
        for (const input of access.inputs.values()) {
          input.onmidimessage = onMessage;
          names.push(input.name ?? "unknown");
        }
        onStatus(names.length ? `MIDI: ${names.join(", ")}` : "MIDI: no inputs connected");
      };
      attach();
      access.onstatechange = attach; // re-attach when a device is plugged/unplugged
    },
    (err) => {
      if (!detached) onStatus(`MIDI: access denied (${err})`);
    },
  );
  return () => {
    detached = true;
    if (!bound) return;
    if (bound.onstatechange === attach) bound.onstatechange = null;
    for (const input of bound.inputs.values())
      if (input.onmidimessage === onMessage) input.onmidimessage = null;
    bound = null;
  };
}

/** Decode a raw MIDI message and forward note-on/off — note-on with velocity 0 means note-off. */
function handleMidi(onNote: NoteSink, data: Uint8Array | null): void {
  if (!data || data.length < 3) return;
  const status = data[0] & 0xf0; // strip the channel nibble
  const note = data[1];
  const velocity = data[2];
  if (status === 0x90 && velocity > 0) onNote(true, note, velocity);
  else if (status === 0x80 || (status === 0x90 && velocity === 0)) onNote(false, note, 0);
}
