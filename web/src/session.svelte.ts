// The engine session: the view-agnostic consumer surface over the worklet engine (the UI is a pure
// consumer of the engine API, factored here so a second view root can construct the same interaction
// path). It owns the engine lifecycle, the live readout state streaming from the worklet, the
// authoritative `Scene`, and the param/config control lanes that mutate it. A class with `$state`
// fields (a `.svelte.ts` rune module), constructed once per view root with its initial scene — App
// seeds from `openingScene()`; the workbench seeds from the URL.

import {
  type CableType,
  configDefault,
  type DeviceDescriptor,
  descriptorFor,
  type ParamDescriptor,
} from "./catalog";
import { DawController } from "./daw";
import type { DawUi } from "./device-ui";
import { busyReason, type EditFailure, type EngineState } from "./edit-notice";
import { misfitGear } from "./effective-placement";
import {
  type ControlMessage,
  type EngineControl,
  type EngineHandlers,
  type HealthMessage,
  healthSummary,
  type NoteSink,
  type ReadyMessage,
  type SceneDerived,
  startEngine,
  type TransportState,
  wireMidi,
} from "./engine";
import { DEFAULT_VELOCITY } from "./notes";
import * as params from "./params";
import { deviceById } from "./projection";
import type { Patch } from "./scene";
import { resizeTracks, setSceneTrack } from "./scene-ops";
import {
  loadScene,
  type Scene,
  savedSceneNotice,
  saveScene,
  setSceneConfig,
  setSceneParam,
  type TrackUi,
} from "./scene-store";
import { StorageClient } from "./storage-client";
import type { TopologyRequestMetadata } from "./topology-protocol";
import {
  clearAccepted,
  deadlineElapsed,
  dismissRejection,
  initialTopologyState,
  invalidateGeneration,
  receive,
  recover,
  submit,
  type TopologyProposal,
  type TopologyRequest,
  type TopologyState,
} from "./topology-transaction";
import { type TakeWaveform, takeWaveform } from "./waveform";

// Monitor (listening) volume — a host-side output gain *outside* the simulation, persisted on its own
// (a per-listener setting, not scene/simulation data). Defaults low so it doesn't blast.
const VOLUME_KEY = "aes.volume";
function loadVolume(): number {
  const s = localStorage.getItem(VOLUME_KEY);
  if (s === null) return 0.25;
  const raw = Number(s);
  return Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.25;
}

/** One entry in the bench MIDI monitor: a note event as it was routed through {@link
 *  SceneSession.playNote}. `sent` is false when the engine wasn't up yet (the event went nowhere) — a
 *  debugging signal in itself. `seq` is a monotonic id for a stable list key. */
export interface MidiLogEntry {
  seq: number;
  on: boolean;
  note: number;
  velocity: number;
  device: string;
  sent: boolean;
}

/** The computer's structural config for its DAW track count. */
const TRACK_COUNT_KEY = "track_count";

/** How many recent note events the MIDI monitor keeps (newest-first, older ones drop off). */
const MIDI_LOG_MAX = 32;

/** Buckets in a take's waveform thumbnail — enough resolution for a channel-strip-width display. */
const WAVEFORM_BUCKETS = 120;

/** What a submitted edit came to. An unconfirmed edit (timed out, or in flight when the engine crashed)
 *  reports nothing until the engine is rebuilt and answers it. */
export type EditResult = { kind: "accepted" } | { kind: "rejected"; message: string };

/** A structural edit as it rides the topology channel: replayed on acceptance, and again by a retry or
 *  recovery, so whoever proposed it hears the result however it was finally delivered. */
interface StructuralEdit {
  apply: (scene: Scene) => void;
  settled?: (result: EditResult) => void;
}

export type EngineReadyHook = (r: ReadyMessage, send: (msg: ControlMessage) => void) => void;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class SceneSession {
  // --- Engine lifecycle + status ------------------------------------------------------------------
  status = $state("idle");
  health = $state("");
  // A problem the user must see (a save that couldn't be read or written), shown as a banner by the view
  // root until dismissed. Unlike `status`, which only the debug drawer shows.
  notice = $state("");
  midiStatus = $state("MIDI: requesting access…");
  engine = $state.raw<EngineState>({ kind: "off" });
  // Whether an engine is up or coming up, so there is nothing to start.
  started = $derived(this.engine.kind !== "off" && this.engine.kind !== "failed");
  // An engine has been up, so the catalog and descriptors are here. Stays true across a crash: the views
  // keep showing the scene while there is no engine (`send` is null then).
  ready = $state(false);
  // The fetched device catalog (arrives on `ready`) — controls render from it, not hardcoded ids.
  catalog = $state<DeviceDescriptor[]>([]);
  // Cable presets the picker offers for analog connections (fetched with the device catalog).
  cables = $state<CableType[]>([]);
  // The control-message sink into the worklet, or null while there is no engine to take messages.
  send = $state<((msg: ControlMessage) => void) | null>(null);

  // --- Live readout state (streamed from the worklet) ---------------------------------------------
  // Master output peak (linear, ±1.0 = full scale), from the worklet's throttled level message.
  level = $state(0);
  // Live device meter readings from the node→host lane, keyed by device id (values in readout-id
  // order). Updated ~47×/s from the worklet's `readouts` message.
  readings = $state<Record<string, number[]>>({});
  // Static per-connection loading loss in dB (or null for digital/event connections), by connection
  // index (matching scene.patch.connections order). Seeded on `ready`, refreshed after each hot-swap.
  losses = $state<(number | null)[]>([]);
  // Up-to-date device descriptors built with current configuration
  deviceDescriptors = $state<Record<string, DeviceDescriptor>>({});
  // Signal-path latency in ms (the whole-engine group delay: schedule chain + capture), from the
  // `ready` message and refreshed with each accepted scene. A single engine scalar — held here so a view (the bench debug header) can show it
  // without recomputing. The scene view's status line already renders the fuller `latencySummary`.
  latencyMs = $state(0);

  // --- DAW transport state (streamed from the worklet, per computer device) ------------------------
  // Live transport state keyed by DAW device id (playhead + rolling/recording), updated ~47×/s from the
  // worklet's `transports` message. The mixer surface reads it to animate the playhead + light buttons.
  transports = $state<Record<string, TransportState>>({});
  // Per-track waveform thumbnails (`${device}:${track}` → peaks + sample length), for the mixer's take
  // display + its playhead cursor. Refreshed after a take finishes recording and when a scene loads.
  // Display-only — a filesystem read the host draws, not audio.
  waveforms = $state<Record<string, TakeWaveform>>({});
  // The OPFS storage worker client + the record/playback orchestrator, one set per engine. The
  // orchestrator is created on engine `ready` (it needs the worklet `send`); null before then.
  #storage: StorageClient | null = null;
  #storageWorker: Worker | null = null;
  #daw: DawController | null = null;

  // --- The authoritative scene + its control-param lane -------------------------------------------
  // The page's authoritative scene: the view root constructs the session with it. Held as `$state` so
  // every consumer (App today, a second view root tomorrow) reads it reactively.
  scene = $state<Scene>() as Scene;
  // Live control-param values, keyed `device:paramId`, mirrored into the scene on change so they
  // persist on save. Re-seeded from the scene whenever it's (re)loaded / the engine hot-swaps.
  paramValues = $state<Record<string, number>>({});
  // Knob moves made while there is no engine or a structural edit is in flight.
  #heldMoves = new params.HeldMoves();
  // Notes currently sounding, for the keybed highlight — fed by every source (mouse, QWERTY, MIDI) so
  // the on-screen keys light up whichever way you play. Target selection stays view-side; `playNote`
  // takes the device explicitly.
  heldNotes = $state<number[]>([]);
  // A rolling log (newest first) of the note events funnelled through `playNote` — every source (the
  // on-screen keybed, QWERTY, Web MIDI) routes through there, so this is the one place to see whether a
  // MIDI event was actually emitted and to which device. Drives the bench debug MIDI monitor.
  midiLog = $state<MidiLogEntry[]>([]);
  #midiSeq = 0;
  // Structural edits compile from a detached candidate, but their scoped mutator is applied only after
  // compiler acknowledgement. This preserves placement/param/track/UI changes made while it was pending.
  topology = $state<TopologyState>(initialTopologyState());
  #topologyDeadline: ReturnType<typeof setTimeout> | null = null;
  /** The last edit that never reached the engine, until another one does or the user dismisses it. */
  editFailure = $state<EditFailure | null>(null);

  // --- Monitor volume -----------------------------------------------------------------------------
  volume = $state(loadVolume());

  // --- The running engine and teardown --------------------------------------------------------------
  #control: EngineControl | null = null;
  // Audio has been asked for (see `resume`), so an engine that comes up later must sound by itself.
  #audible = false;
  // The view's own share of bring-up, run for every engine built.
  #onReady: EngineReadyHook | null = null;
  // The Web MIDI unbind, and whether the owning view has gone — a view root can unmount while the engine
  // is still coming up (see `dispose`).
  #unwireMidi: (() => void) | null = null;
  #disposed = false;

  // The scene to start with instead if the engine refuses the initial one. Used at most once.
  #fallback: Scene | null;

  constructor(initialScene: Scene, options: { fallback?: Scene; notice?: string } = {}) {
    this.scene = initialScene;
    this.#fallback = options.fallback ?? null;
    this.notice = options.notice ?? "";
  }

  // A device's current reading for a readout id, or the meter floor if none has arrived yet. An arrow
  // property so it can be passed as a callback (`this` stays bound to the instance).
  readingFor = (device: string, id: number): number => this.readings[device]?.[id] ?? -120;

  onVolume(v: number): void {
    this.volume = v;
    this.#control?.setVolume(v);
    localStorage.setItem(VOLUME_KEY, String(v));
  }

  // Resume the AudioContext so audio flows. `start()` leaves it suspended (the catalog still arrives) —
  // this must be called from a user gesture. The scene view calls it right after start (its start button
  // is the gesture); the workbench calls it on the first interaction. Remembered, so an engine still coming
  // up, or rebuilt later, resumes too.
  async resume(): Promise<void> {
    this.#audible = true;
    await this.#control?.resume();
  }

  /** Request Web MIDI and route every input's notes to `onNote`. The session owns the binding so
   *  {@link dispose} can unbind it — a dead view's handler must not keep receiving notes. Rewiring
   *  replaces the previous binding. */
  wireMidi(onNote: NoteSink): void {
    if (this.#disposed) return;
    this.#unwireMidi?.();
    this.#unwireMidi = wireMidi(onNote, (m) => {
      this.midiStatus = m;
    });
  }

  /** Release everything this session holds in the browser: the AudioContext + worklet, the OPFS
   *  storage worker, the Web MIDI binding and the topology deadline timer. The owning view root calls
   *  it on unmount; each view builds its own session, so without this every view switch leaks a
   *  sounding context. Safe to call before or during `start()` (bring-up is torn down as it lands). */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#unwireMidi?.();
    this.#unwireMidi = null;
    this.#releaseEngine();
    this.engine = { kind: "off" };
    this.ready = false;
  }

  /** Let go of the current engine and everything built for it, and clear what only it could report. The
   *  scene and its descriptors stay, and an edit it hadn't answered waits for the next engine. */
  #releaseEngine(): void {
    this.#clearTopologyDeadline();
    const { outcome } = this.topology;
    if (outcome.kind === "submitting") {
      const { generation, id } = outcome.request;
      const reply = { kind: "processor-failure", generation, id } as const;
      this.topology = receive(this.topology, reply, Date.now());
    }
    this.#daw?.dispose();
    this.#daw = null;
    this.#storageWorker?.terminate();
    this.#storageWorker = null;
    this.#storage = null;
    void this.#control?.dispose();
    this.#control = null;
    this.send = null;
    this.level = 0;
    this.readings = {};
    this.transports = {};
    this.heldNotes = [];
    this.health = "";
  }

  // Route one note-on/off to an explicit target device: update the held set (for the highlight) and
  // post it to the worklet. Target selection (which device a keyboard/MIDI/on-screen note plays) stays
  // view-side — the view resolves it and calls this. A no-op when the engine isn't up yet.
  playNote(device: string, on: boolean, note: number, velocity: number = DEFAULT_VELOCITY): void {
    const send = this.send;
    // Log every attempt (including ones that go nowhere because the engine isn't up) so the bench MIDI
    // monitor shows exactly what was triggered and where — the first thing to check when a note is silent.
    const entry: MidiLogEntry = {
      seq: this.#midiSeq++,
      on,
      note,
      velocity,
      device,
      sent: send !== null,
    };
    this.midiLog = [entry, ...this.midiLog].slice(0, MIDI_LOG_MAX);
    if (!send) return;
    if (on) {
      if (!this.heldNotes.includes(note)) this.heldNotes = [...this.heldNotes, note];
      send({ type: "noteOn", device, note, velocity });
    } else {
      this.heldNotes = this.heldNotes.filter((n) => n !== note);
      send({ type: "noteOff", device, note });
    }
  }

  // A plain (non-proxied) deep copy of the patch for crossing to the worklet: `$state` wraps the scene
  // in a reactive Proxy, which `postMessage` cannot structured-clone (DataCloneError).
  plainPatch(): Patch {
    return $state.snapshot(this.scene.patch);
  }

  /** Report an edit that couldn't be made; both views show it until it is dismissed or superseded. */
  reportFailure(label: string, reason: string): void {
    this.editFailure = { label, reason };
    this.status = `${label} failed: ${reason}`;
  }

  dismissFailure(): void {
    this.editFailure = null;
  }

  dismissRejection(): void {
    this.topology = dismissRejection(this.topology);
  }

  /** Stage one serial structural edit. `edit` is replayed against the latest scene only on acceptance.
   *  Returns false when it couldn't be submitted (reported as {@link editFailure}): the caller still owns
   *  whatever the user was doing. Once submitted, `settled` hears the engine's verdict. */
  proposeTopology(
    label: string,
    edit: (scene: Scene) => void,
    settled?: (result: EditResult) => void,
  ): boolean {
    const send = this.send;
    if (!send) {
      this.reportFailure(label, "the audio engine isn't running");
      return false;
    }
    const candidate = structuredClone($state.snapshot(this.scene));
    edit(candidate);
    const payload: StructuralEdit = { apply: edit, settled };
    const proposal: TopologyProposal = { label, delta: { kind: "scene-topology", payload } };
    const result = submit(this.topology, proposal, Date.now());
    this.topology = result.state;
    if (!result.request) {
      this.reportFailure(label, busyReason(this.topology.outcome));
      return false;
    }
    this.editFailure = null;
    this.#submitPatch(send, result.request, candidate.patch);
    return true;
  }

  #submitPatch(
    send: (msg: ControlMessage) => void,
    transaction: TopologyRequest,
    patch: Patch,
  ): void {
    send({ type: "loadPatch", transaction, patch });
    this.status = `applying ${transaction.label}…`;
    this.#armTopologyDeadline();
  }

  // Compatibility seam for the browser fixture; production paths use proposeTopology.
  submitPatchCandidate(candidate: Scene): boolean {
    return this.proposeTopology("patch change", (scene) => Object.assign(scene, candidate));
  }

  replaceTopology(
    label: string,
    candidate: Scene,
    settled?: (result: EditResult) => void,
  ): boolean {
    return this.proposeTopology(label, (scene) => Object.assign(scene, candidate), settled);
  }

  /** Temporary producer bridge: even legacy callers now use the acknowledged transaction channel. */
  hotSwap(): void {
    this.proposeTopology("rebuild patch", () => {});
  }

  #clearTopologyDeadline(): void {
    if (this.#topologyDeadline) clearTimeout(this.#topologyDeadline);
    this.#topologyDeadline = null;
  }

  #armTopologyDeadline(): void {
    this.#clearTopologyDeadline();
    this.#topologyDeadline = setTimeout(() => {
      this.topology = deadlineElapsed(this.topology, Date.now());
      if (this.topology.outcome.kind === "unknown")
        this.status = "topology acknowledgement timed out — recover";
    }, 5_000);
  }

  /** Settle the edit in flight with the engine's reply. Protected so a fixture can stand in for the engine. */
  protected receiveTopology(
    kind: "accepted" | "rejected",
    transaction: TopologyRequestMetadata,
    { message, derived }: { message?: string; derived?: SceneDerived },
  ): void {
    const before = this.topology;
    const next = receive(
      before,
      kind === "accepted"
        ? { kind, generation: transaction.generation, id: transaction.id }
        : {
            kind,
            generation: transaction.generation,
            id: transaction.id,
            message: message ?? "rejected",
          },
      Date.now(),
    );
    if (next === before) return; // a late reply to an edit that is no longer in flight
    this.topology = next;
    this.#clearTopologyDeadline();
    const { outcome, accepted } = next;
    if (outcome.kind === "rejected") {
      this.#heldMoves.clear(); // the scene stays, and it already has them
      this.status = `topology rejected: ${outcome.message}`;
      const { settled } = outcome.request.delta.payload as StructuralEdit;
      settled?.({ kind: "rejected", message: outcome.message });
    }
    if (!accepted) return;
    const edit = accepted.request.delta.payload as StructuralEdit;
    edit.apply(this.scene);
    this.#heldMoves.applyTo(this.scene);
    // Adopt the engine's view of the new scene in the same step: device ids are reused across scenes
    // (the bench's `dev`), so the outgoing descriptors would describe the wrong device.
    if (derived) {
      this.deviceDescriptors = derived.deviceDescriptors;
      this.losses = derived.losses;
      this.latencyMs = derived.signalPathLatencyMs;
    }
    this.topology = clearAccepted(this.topology);
    this.paramValues = params.seedParamValues(this.scene, this.descriptorOf);
    if (this.send) this.#heldMoves.settle(this.send, this.paramValues);
    this.status = `accepted ${accepted.request.label}; installing…`;
    edit.settled?.({ kind: "accepted" });
  }

  /** Submit the edit the previous engine never confirmed, against the scene as it is now. */
  #replayUnconfirmed(send: (msg: ControlMessage) => void): void {
    const { state, request } = recover(this.topology, Date.now());
    this.topology = state;
    if (!request) return;
    const candidate = structuredClone($state.snapshot(this.scene));
    (request.delta.payload as StructuralEdit).apply(candidate);
    this.#submitPatch(send, request, candidate.patch);
  }

  retryTopology(): void {
    if (this.topology.outcome.kind !== "rejected") return;
    const { label, delta } = this.topology.outcome.request;
    const { apply, settled } = delta.payload as StructuralEdit;
    this.proposeTopology(label, apply, settled);
  }

  // The current value of a device-local param (live override else descriptor default), bound to the map.
  paramValue(deviceId: string, desc: DeviceDescriptor, id: number): number {
    return params.paramValue(this.paramValues, deviceId, desc, id);
  }

  // The descriptor to render a *placed* device with: its per-instance (config-sized) descriptor if the
  // engine has reported one, else the static type descriptor. A config-driven face (the computer's USB
  // shape) resizes with its config; every other device's per-instance descriptor equals its type one.
  // An arrow property so it can be handed to the pure helpers as their `Describe` resolver.
  descriptorOf = (deviceId: string): DeviceDescriptor | undefined => {
    const perInstance = this.deviceDescriptors[deviceId];
    if (perInstance) return perInstance;
    const dev = this.scene.patch.devices.find((d) => d.id === deviceId);
    return dev ? descriptorFor(this.catalog, dev.typeId) : undefined;
  };

  // A knob move touches all three param lanes at once — the live map (UI), the scene (for save), and the
  // engine (live) — so keep them in sync in this one visible place; they mustn't drift apart. While the
  // scene itself is about to change, the move is also held, to be settled once the edit is accepted.
  onParamInput(device: string, p: ParamDescriptor, value: number): void {
    const { kind } = this.topology.outcome;
    if (!this.send || kind === "submitting" || kind === "unknown")
      this.#heldMoves.record(this.scene, device, p.id, value);
    this.paramValues[params.key(device, p.id)] = value;
    setSceneParam(this.scene, device, p.id, value);
    this.send?.({ type: "param", device, paramId: p.id, value });
  }

  // A structural config's current value in the scene, falling back to the descriptor's build default —
  // the mirror of `paramValue` for the (recompile-on-change) config lane.
  configValue(deviceId: string, desc: DeviceDescriptor, key: string): number {
    const set = deviceById(this.scene, deviceId)?.config?.find((c) => c.key === key);
    return set?.value ?? configDefault(desc, key);
  }

  // A structural config toggle (INST/hi-Z): unlike a knob, this changes how the device is *built*, so it
  // edits the scene and rebuilds the engine (the same hot-swap repatching uses) rather than a live param.
  onConfigInput(device: string, key: string, value: number): void {
    this.proposeTopology(`configure ${device}`, (scene) =>
      setSceneConfig(scene, device, key, value),
    );
  }

  // --- DAW: transport, tracks, record/playback ----------------------------------------------------

  /** The DAW control seam for a device's mixer surface — session-backed, with reactive getters so the
   *  surface re-renders as the transport advances / the track model changes. Harmless on a non-DAW
   *  device (its commands no-op in the engine). */
  dawUi(device: string): DawUi {
    // The getters below run with the returned object as `this`, so capture the session.
    const session = this;
    return {
      get transport() {
        return session.transportOf(device);
      },
      get tracks() {
        return session.tracksOf(device);
      },
      get sends() {
        return session.sendsOf(device);
      },
      get maxTracks() {
        return session.maxTracksOf(device);
      },
      waveform: (t) => session.waveformOf(device, t),
      play: () => session.play(device),
      stop: () => session.stop(device),
      setRecordEnabled: (on) => session.setRecordEnabled(device, on),
      seek: (pos) => session.seek(device, pos),
      setTrackInput: (t, l) => session.setTrackInput(device, t, l),
      setTrackArmed: (t, a) => session.setTrackArmed(device, t, a),
      setTrackMonitoring: (t, on) => session.setTrackMonitoring(device, t, on),
      setTrackLevel: (t, v) => session.setTrackLevel(device, t, v),
      setTrackCount: (n) => session.setTrackCount(device, n),
    };
  }

  /** A DAW device's live transport state (playhead + rolling/recording), or undefined if none yet. */
  transportOf(device: string): TransportState | undefined {
    return this.transports[device];
  }

  /** The persisted per-track model for a device (empty if none). */
  tracksOf(device: string): TrackUi[] {
    return this.scene.ui.tracks?.[device] ?? [];
  }

  /** A track's waveform (thumbnail + sample length), or undefined if it has no take. Display-only. */
  waveformOf(device: string, track: number): TakeWaveform | undefined {
    return this.waveforms[`${device}:${track}`];
  }

  /** Reload a track's take from storage and recompute its waveform thumbnail (or drop it if the take is
   *  gone). Off the hot path — called after a take finishes recording and when a scene loads. */
  async #refreshWaveform(device: string, track: number): Promise<void> {
    if (!this.#storage) return;
    const pcm = await this.#storage.load(device, track);
    const key = `${device}:${track}`;
    if (pcm.byteLength === 0) delete this.waveforms[key];
    else this.waveforms[key] = takeWaveform(pcm, WAVEFORM_BUCKETS);
  }

  /** Refresh every persisted track's waveform (on scene load / engine ready), so existing takes show. */
  #refreshAllWaveforms(): void {
    const all = this.scene.ui.tracks;
    if (!all) return;
    for (const [device, tracks] of Object.entries(all)) {
      for (let i = 0; i < tracks.length; i++) void this.#refreshWaveform(device, i);
    }
  }

  /** The USB **send** lane count a computer exposes (its default-input clamp), from its descriptor. */
  sendsOf(device: string): number {
    const port = this.descriptorOf(device)?.ports.find(
      (p) => p.direction === "input" && p.connector === "usb",
    );
    return port?.channels ?? 2;
  }

  /** The most tracks `device` can have, from its descriptor (1 for a device with no track count). */
  maxTracksOf(device: string): number {
    return this.descriptorOf(device)?.configs.find((c) => c.key === TRACK_COUNT_KEY)?.max ?? 1;
  }

  /** Push one track's saved state to the engine — the per-track control seam. Shared by the live track
   *  setters and {@link applyTrackState} (re-apply after a recompile resets the recorder). */
  #sendTrack(device: string, track: number, t: TrackUi): void {
    const send = this.send;
    if (!send) return;
    send({ type: "trackInput", device, track, lane: t.input });
    send({ type: "trackArm", device, track, armed: t.armed });
    send({ type: "trackMonitor", device, track, on: t.monitoring });
    send({ type: "trackLevel", device, track, level: t.level });
  }

  /** Re-apply every device's persisted track model to the engine — called after a build/hot-swap, since
   *  the fresh recorder boots at its construction defaults (engine track state is runtime-only). */
  applyTrackState(): void {
    const all = this.scene.ui.tracks;
    if (!all) return;
    for (const [device, tracks] of Object.entries(all)) {
      for (let i = 0; i < tracks.length; i++) this.#sendTrack(device, i, tracks[i]);
    }
  }

  /** Set a track's assigned send lane (record/monitor source) — persist + push live. */
  setTrackInput(device: string, track: number, lane: number): void {
    setSceneTrack(this.scene, device, track, this.sendsOf(device), { input: lane });
    this.send?.({ type: "trackInput", device, track, lane });
  }

  /** Arm/disarm a track for recording — persist + push live. */
  setTrackArmed(device: string, track: number, armed: boolean): void {
    setSceneTrack(this.scene, device, track, this.sendsOf(device), { armed });
    this.send?.({ type: "trackArm", device, track, armed });
  }

  /** Toggle a track's input monitoring — persist + push live. */
  setTrackMonitoring(device: string, track: number, on: boolean): void {
    setSceneTrack(this.scene, device, track, this.sendsOf(device), { monitoring: on });
    this.send?.({ type: "trackMonitor", device, track, on });
  }

  /** Set a track's fader level (linear gain) — persist + push live. De-zippered by the recorder. */
  setTrackLevel(device: string, track: number, level: number): void {
    setSceneTrack(this.scene, device, track, this.sendsOf(device), { level });
    this.send?.({ type: "trackLevel", device, track, level });
  }

  /** Change a computer's track count: rewrite its `track_count` config, resize the persisted track
   *  model, then hot-swap (a structural rebuild) and re-apply the track state. */
  setTrackCount(device: string, count: number): void {
    const n = Math.max(1, Math.min(this.maxTracksOf(device), Math.round(count)));
    this.proposeTopology(`resize ${device} tracks`, (scene) => {
      setSceneConfig(scene, device, TRACK_COUNT_KEY, n);
      resizeTracks(scene, device, n, this.sendsOf(device));
    });
  }

  /** Play every track that has a take from the playhead. The transport rolls once they're loaded. */
  play(device: string): void {
    const tracks = this.tracksOf(device).map((_, i) => i);
    void this.#daw?.play(device, tracks);
  }

  /** Stop the transport and rewind the playhead to the start. (The engine's `stop` only halts — holding
   *  the playhead; the UI convention is stop = return to zero. Rewind-while-rolling stays available as
   *  its own control.) */
  stop(device: string): void {
    this.#daw?.stop(device);
  }

  /** Enable/disable recording (independent of rolling — the overdub gate). */
  setRecordEnabled(device: string, on: boolean): void {
    this.send?.({ type: "transport", device, action: on ? "recordOn" : "recordOff" });
  }

  /** Jump the playhead to `pos` (digital samples), playing on from there if the transport rolls. */
  seek(device: string, pos: number): void {
    this.#daw?.seek(device, pos);
  }

  save(): void {
    try {
      saveScene(this.scene);
    } catch (err) {
      const full = err instanceof DOMException && err.name === "QuotaExceededError";
      this.notice = `Your scene wasn't saved: ${full ? "the browser's storage is full" : err}.`;
      this.status = "scene not saved";
      return;
    }
    this.notice = "";
    this.status = "scene saved";
  }

  // Load the saved scene (if any) into the session + engine. A save that can't be read leaves the current
  // scene playing and says why in the banner; one the engine refuses is reported by the edit notice, like
  // any other edit. Returns whether a load was submitted, so the view root can resync its own view state
  // (e.g. the current space) to the new scene's spaces.
  load(): boolean {
    const saved = loadScene();
    if (!saved) {
      this.reportFailure("load scene", "there is no saved scene");
      return false;
    }
    const problem = saved.scene ? misfitGear(saved.scene, this.catalog) : saved.problem;
    if (!saved.scene || problem) {
      this.notice = `Your saved scene can't be loaded: ${problem}. The current scene is unchanged.`;
      return false;
    }
    const submitted = this.replaceTopology("load scene", saved.scene);
    if (submitted) this.notice = "";
    return submitted;
  }

  reload(): void {
    this.proposeTopology("reload scene", () => {});
  }

  /** Bring the engine up for the first time, unless one is up or coming up already. `onReady` lets the
   *  view root finish bring-up with its own view-side pieces (e.g. the scene view requests Web MIDI
   *  there); it runs again for every engine built later. Leaves the AudioContext **suspended** — call
   *  `resume()` from a user gesture to hear anything. A failure lands in {@link engine}, never thrown. */
  async start(onReady: EngineReadyHook): Promise<void> {
    if (this.started) return;
    this.#onReady = onReady;
    await this.restartEngine();
  }

  /** Replace the engine — crashed, silent or never started — with a new one built from the current
   *  scene, which holds every accepted edit and the latest knob values. */
  async restartEngine(): Promise<void> {
    const { kind } = this.engine;
    if (this.#disposed || kind === "starting" || kind === "restarting") return;
    this.editFailure = null; // what was refused while the engine was silent can be tried again
    this.#releaseEngine();
    this.engine = { kind: kind === "off" ? "starting" : "restarting" };
    await this.bringUpEngine();
  }

  /** Build an engine. Protected so a fixture can stand in for it. */
  protected async bringUpEngine(): Promise<void> {
    try {
      // The OPFS storage worker owns the take files (sync access handles need a Worker). The
      // record/playback orchestrator that drives it is built on `ready` (it needs `send`).
      this.#storageWorker = new Worker(new URL("./storage-worker.ts", import.meta.url), {
        type: "module",
      });
      this.#storage = new StorageClient(this.#storageWorker);
      const control = await startEngine(this.plainPatch(), this.#engineHandlers(), this.volume);
      // The view unmounted while the engine was coming up: tear it straight down.
      if (this.#disposed) {
        await control.dispose();
        return;
      }
      this.#control = control;
      control.setVolume(this.volume); // it may have moved meanwhile
      if (this.#audible) void control.resume();
    } catch (err) {
      this.#engineFailed(errorText(err));
    }
  }

  /** The engine couldn't start, or died. Nothing of it can be reused, so it is released at once. A saved
   *  scene that may be to blame gives way to the fallback one, within the same start; with nothing left to
   *  try, the user decides what's next. */
  #engineFailed(reason: string, sceneRefused = false): void {
    if (this.#disposed) return;
    const phase = this.engine.kind === "running" ? "crash" : "start";
    this.#releaseEngine();
    if (sceneRefused && this.#fallback) {
      this.notice = savedSceneNotice(reason);
      this.scene = this.#fallback;
      this.#fallback = null;
      this.#heldMoves.clear();
      void this.bringUpEngine();
      return;
    }
    this.engine = { kind: "failed", phase, reason };
    this.status =
      phase === "crash" ? `engine crashed: ${reason}` : `engine start failed: ${reason}`;
  }

  /** Bring a new engine level with the session. It was built from the scene and already sits at its
   *  params, so only knobs moved since then are sent. */
  protected engineReady(send: (msg: ControlMessage) => void): void {
    this.send = send;
    this.ready = true;
    this.engine = { kind: "running" };
    this.paramValues = params.seedParamValues(this.scene, this.descriptorOf);
    this.applyTrackState(); // match the fresh recorder to the scene's track model
    this.#refreshAllWaveforms(); // show any takes already on disk
    if (this.topology.outcome.kind === "unknown") {
      // Keep the moves: the replayed edit may replace the values they were stored in.
      this.#heldMoves.sendTo(send, this.paramValues);
      this.#replayUnconfirmed(send);
    } else {
      this.#heldMoves.settle(send, this.paramValues);
      this.topology = invalidateGeneration(this.topology);
    }
  }

  /** Stream the worklet's callbacks into this session's state. */
  #engineHandlers(): EngineHandlers {
    return {
      onStatus: (m) => {
        this.status = m;
      },
      onFailure: (reason, buildRefused) => this.#engineFailed(reason, buildRefused),
      onHealth: (h: HealthMessage) => {
        this.health = healthSummary(h);
      },
      onLevel: (peak) => {
        this.level = peak;
      },
      onReadouts: (r) => {
        this.readings = Object.fromEntries(r);
      },
      onLosses: (l) => {
        this.losses = l;
        // `losses` is re-sent once from inside the quantum that installs a hot-swapped scene, so this
        // is the "swap landed" signal. Re-apply the track model *here* (not in hotSwap) — the fresh
        // recorder is now live, so arm/monitor/input/level land on it instead of the outgoing one.
        this.applyTrackState();
      },
      onDeviceDescriptors: (deviceDescriptors) => {
        this.deviceDescriptors = deviceDescriptors;
        // Re-sent when a hot-swap installs. Acceptance already seeded from the same descriptors;
        // saved values win, so reseeding is idempotent.
        this.paramValues = params.seedParamValues(this.scene, this.descriptorOf);
      },
      onTopologyAccepted: (transaction, derived) =>
        this.receiveTopology("accepted", transaction, { derived }),
      onTopologyRejected: (transaction, message) =>
        this.receiveTopology("rejected", transaction, { message }),
      onTopologyInstalled: () => {
        this.#daw?.recordersReplaced();
        this.applyTrackState();
        this.#refreshAllWaveforms();
        this.status = "topology installed";
      },
      ...this.#dawHandlers(),
      onReady: (r, send) => {
        // Only a saved scene has a fallback, and this check needs the catalog that just arrived.
        const misfit = this.#fallback && misfitGear(this.scene, r.catalog);
        if (misfit) {
          this.#engineFailed(misfit, true);
          return;
        }
        this.#fallback = null; // the initial scene builds
        this.catalog = r.catalog;
        this.cables = r.cables;
        this.losses = r.losses;
        this.deviceDescriptors = r.deviceDescriptors;
        this.latencyMs = r.signalPathLatencyMs;
        if (this.#storage) this.#daw = new DawController(send, this.#storage);
        this.engineReady(send);
        this.#onReady?.(r, send);
      },
    };
  }

  #dawHandlers(): Partial<EngineHandlers> {
    return {
      // DAW transport ticks: mirror per-device state for the UI and top up each playing ring.
      onTransports: (states) => {
        const map: Record<string, TransportState> = {};
        for (const s of states) {
          map[s.device] = s;
          this.#daw?.pump(s.device, s.playhead, s.cue);
        }
        this.transports = map;
      },
      // Record relay: the worklet brackets each take (started/stopped headers); forward to storage.
      onRecordStarted: (device, track, header) => {
        this.#daw?.recordStarted(device, track, header);
      },
      onRecorded: (device, track, bytes) => {
        this.#daw?.recorded(device, track, bytes);
      },
      onRecordStopped: (device, track, header) => {
        // Finalize the take's header, then recompute its waveform thumbnail from the stored file.
        void this.#daw
          ?.recordStopped(device, track, header)
          .then(() => this.#refreshWaveform(device, track));
      },
    };
  }
}
