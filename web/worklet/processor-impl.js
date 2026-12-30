// Appended after the wasm-bindgen `--target no-modules` glue (which defines the global `wasm_bindgen`)
// by build-wasm.sh — the served file is public/processor.js, not this one. Do not load this directly.
//
// The AudioWorklet that drains `SceneEngine` one quantum at a time. The wasm bytes
// AND the runnable patch arrive via `processorOptions` (AudioWorkletGlobalScope has no reliable
// `fetch`); we instantiate the module and build `SceneEngine(patch)` synchronously in the constructor,
// then read its captured host block zero-copy via one Float32Array view over wasm linear memory.
// Control is generic, by device id; a `loadPatch` message hot-swaps the running scene.

// Post a real-time-health snapshot ~4×/second (≈ 96 of the 375 quanta/s at 128 frames /
// 48 kHz). Cheap and responsive; far below any rate where the postMessage itself would matter.
const HEALTH_REPORT_EVERY = 96;

// Post the output peak ~47×/second (every 8 quanta) to drive the master VU meter — smooth enough for
// a moving level, still negligible postMessage traffic. The peak is the max |sample| since the last
// report (the meter widget smooths the rest via a CSS transition).
const LEVEL_REPORT_EVERY = 8;

// Post the device meter readings on the same ~47×/second cadence as the master level — a handful of
// scalars (each meter node's VU/dBu/dBFS), read from the engine's node→host readout lane.
const READOUT_REPORT_EVERY = 8;

// Drain each DAW track's recorded-PCM ring to the host ~every 4 quanta (≈11 ms — well within the ring's
// ~64-block slack, so it never overflows). Bytes flow worklet → main → OPFS worker; the audio thread
// never touches disk. Transport state (playhead/rolling/recording) rides the readout cadence.
const RECORD_DRAIN_EVERY = 4;

// Kept in lockstep with src/topology-protocol.ts. This file is concatenated into a standalone
// worklet bundle, so it cannot import the UI module at runtime.
const TOPOLOGY_PROTOCOL_VERSION = 3;
const TOPOLOGY_BUILD_VERSION = "topology-transactions-v1";

class SceneProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.ready = false;
    // A throw here aborts construction and fires `onprocessorerror` on the main thread (with no
    // detail), so catch and post the message back ourselves for a legible status line.
    try {
      const bytes = options?.processorOptions?.bytes;
      const patch = options?.processorOptions?.patch;
      const soundfonts = options?.processorOptions?.soundfonts;
      const topologyProtocolVersion = options?.processorOptions?.topologyProtocolVersion;
      if (!bytes) throw new Error("no wasm bytes in processorOptions");
      if (!patch) throw new Error("no patch in processorOptions");
      if (!soundfonts) throw new Error("no SoundFont bundle in processorOptions");
      if (topologyProtocolVersion !== TOPOLOGY_PROTOCOL_VERSION) {
        this.port.postMessage({
          type: "protocolMismatch",
          expected: TOPOLOGY_PROTOCOL_VERSION,
          actual: topologyProtocolVersion,
        });
        return;
      }
      // `wasm_bindgen` and `SceneEngine` come from the glue concatenated ahead of this file.
      if (typeof wasm_bindgen === "undefined") {
        throw new Error("wasm_bindgen global missing — glue not concatenated ahead of processor");
      }
      // initSync compiles the bytes synchronously here (allowed off the main thread, any size).
      const wasm = wasm_bindgen.initSync({ module: bytes });
      if (!wasm?.memory) throw new Error("initSync returned no memory export");
      if (typeof wasm_bindgen.SceneEngine !== "function")
        throw new Error("SceneEngine missing from glue");

      this.memory = wasm.memory;
      // The device catalog (descriptors) is fetched here, where the wasm instance lives, and posted
      // to the page in `ready` — the main thread has no wasm instance of its own to call it on.
      if (typeof wasm_bindgen.catalog !== "function") throw new Error("catalog missing from glue");
      const catalog = wasm_bindgen.catalog();
      // The cable catalog (realistic R·C presets) ships alongside the device catalog — same reason:
      // the wasm instance lives here, and the UI's cable picker needs the presets.
      const cables =
        typeof wasm_bindgen.cable_catalog === "function" ? wasm_bindgen.cable_catalog() : [];
      // Build the engine from the scene's patch. Throws (Result→exception) on a bad patch — caught below.
      this.engine = new wasm_bindgen.SceneEngine(patch, soundfonts);
      this.len = this.engine.out_len(); // host samples per quantum (= 128 = the render quantum)
      this.view = new Float32Array(this.memory.buffer, this.engine.out_ptr(), this.len);
      this.ready = true;

      // Real-time health. In the single-threaded in-worklet model there is no render-ahead
      // ring to under/overflow; a glitch is instead a quantum whose compute exceeds its slot. The budget
      // is one quantum of audio (len host frames at the global `sampleRate`, ≈ 2.67 ms). performance.now()
      // is the only sub-quantum clock here; if it's missing we simply don't time (counters stay 0).
      this.budgetMs = (this.len / sampleRate) * 1000;
      this.canTime = typeof performance !== "undefined" && typeof performance.now === "function";
      this.overruns = 0; // quanta whose render exceeded the budget (all-time)
      this.maxMs = 0; // worst single-quantum render time seen (all-time)
      this.quanta = 0; // quanta rendered, for the report throttle
      this.levelPeak = 0; // max |sample| since the last level report, for the VU meter
      this.lossesDirty = false; // re-send connection losses after a hot-swap installs the new scene
      this.pendingPatchInstall = null;
      // Device ids of the current scene, for the DAW drain/report loop. A device is a DAW iff its
      // live `track_count > 0`, so non-DAW devices fall out naturally (no computer-typeId coupling).
      this.deviceIds = patch.devices.map((dev) => dev.id);
      // Per-track record lifecycle: `${device}:${track}` → PCM bytes captured this take. Presence means
      // "currently capturing" — the worklet owns the take lifecycle + WAV headers (it has the codec).
      this.capturing = new Map();
      // Device id → the id of the last seek applied, echoed in transport reports so the page can tell
      // a playhead reported before a seek from one reported after.
      this.cues = new Map();
      // Digital rate stamped into a take's WAV header — the interface's rate (= the AudioContext rate).
      this.wavRate = Math.round(sampleRate);

      // Live control. The main thread posts generic, device-addressed messages; we forward
      // them onto the engine, which only enqueues (latest-wins target / timestamped event), applied by
      // the next render_quantum's process_io drain — so this is off the hot path. A `loadPatch` builds a
      // new scene off-block (the compile happens here, between quanta) and queues it; render_quantum
      // installs it at a block boundary, after a one-quantum fade-out if the output would jump.
      this.port.onmessage = (e) => {
        const d = e.data;
        if (!this.ready || !d) return;
        switch (d.type) {
          case "param":
            this.engine.set_param(d.device, d.paramId, d.value);
            break;
          case "noteOn":
            this.engine.note_on(d.device, d.note, d.velocity);
            break;
          case "noteOff":
            this.engine.note_off(d.device, d.note);
            break;
          // --- DAW transport + tracks (a `computer` device), off the hot path (enqueue/immediate) ---
          case "transport":
            if (d.action === "play") this.engine.transport_play(d.device);
            else if (d.action === "stop") this.engine.transport_stop(d.device);
            else if (d.action === "recordOn") this.engine.transport_record_enable(d.device, true);
            else if (d.action === "recordOff") this.engine.transport_record_enable(d.device, false);
            break;
          case "seek":
            // Seeking empties the playback rings; refill them in this same message, so no quantum
            // renders in between and slips the audio against the playhead.
            this.engine.transport_seek(d.device, d.pos);
            for (const { track, bytes } of d.preroll)
              this.engine.feed_playback(d.device, track, bytes);
            this.cues.set(d.device, d.cue);
            break;
          case "trackInput":
            this.engine.set_track_input(d.device, d.track, d.lane);
            break;
          case "trackArm":
            this.engine.set_track_armed(d.device, d.track, d.armed);
            break;
          case "trackMonitor":
            this.engine.set_track_monitoring(d.device, d.track, d.on);
            break;
          case "trackLevel":
            this.engine.set_track_level(d.device, d.track, d.level);
            break;
          case "feedPlayback":
            // Push a chunk of playback PCM into the track's ring; the engine consumes it in
            // render_quantum. Main tops up by playhead occupancy, so a full-ring reject is not expected.
            this.engine.feed_playback(d.device, d.track, d.bytes);
            break;
          case "loadPatch":
            try {
              const transaction = d.transaction;
              if (
                transaction?.protocolVersion !== undefined &&
                transaction.protocolVersion !== TOPOLOGY_PROTOCOL_VERSION
              ) {
                this.port.postMessage({
                  type: "protocolMismatch",
                  expected: TOPOLOGY_PROTOCOL_VERSION,
                  actual: transaction.protocolVersion,
                });
                break;
              }
              // Save what a take that just ended still has buffered: its recorder may be about to go.
              this.drainRecords();
              // Throws on a bad patch, or one that would cut a take short; the live scene keeps running.
              this.engine.load_patch(d.patch, d.fresh === true);
              this.deviceIds = d.patch.devices.map((dev) => dev.id); // for the DAW drain/report loop
              // The new scene's connection losses go live at the next render_quantum swap; flag a
              // post-swap re-send so the page's static readouts (cable inspector / levels panel) refresh.
              this.lossesDirty = true;
              // The queued scene's per-instance descriptors (by device id), described once at build.
              const deviceDescriptors = this.engine.pending_device_descriptors();
              this.pendingPatchInstall = {
                transaction,
                deviceDescriptors,
                restartedRecorders: this.engine.pending_restarted_recorders(),
              };
              if (transaction) {
                // The page adopts the scene on acceptance, so what it derives from the engine ships
                // here too: the install waits for a render quantum, and a suspended context has none.
                this.port.postMessage({
                  type: "topologyAccepted",
                  transaction,
                  derived: {
                    deviceDescriptors,
                    losses: this.engine.pending_connection_losses(),
                    signalPathLatencyMs: this.engine.pending_signal_path_latency_ms(),
                  },
                });
              } else if (Number.isInteger(d.requestId)) {
                this.port.postMessage({ type: "patchAccepted", requestId: d.requestId });
              }
            } catch (err) {
              const message = String(err?.message || err);
              if (d.transaction) {
                this.port.postMessage({
                  type: "topologyRejected",
                  transaction: d.transaction,
                  message,
                });
              } else if (Number.isInteger(d.requestId)) {
                this.port.postMessage({ type: "patchRejected", requestId: d.requestId, message });
              } else {
                this.port.postMessage({ type: "error", message });
              }
            }
            break;
        }
      };

      // Report the engine's fixed signal-path group delay (AD + DA + capture FIRs) so the page can sum
      // it with the browser's measured base/output latency into an end-to-end figure.
      this.port.postMessage({
        type: "ready",
        len: this.len,
        signalPathLatencyMs: this.engine.signal_path_latency_ms,
        catalog,
        cables,
        // Static per-connection loading loss (dB, or null for digital) for the initial scene.
        losses: this.engine.connection_losses(),
        // Per-instance device descriptors (by scene id), sized to each device's config — described
        // once by the scene build, not re-derived here.
        deviceDescriptors: this.engine.device_descriptors(),
        topologyProtocolVersion: TOPOLOGY_PROTOCOL_VERSION,
        topologyBuildVersion: TOPOLOGY_BUILD_VERSION,
      });
    } catch (err) {
      this.port.postMessage({
        type: "error",
        message: String(err?.message || err),
        stack: err?.stack ? String(err.stack) : null,
      });
    }
  }

  // DAW record drain + take lifecycle: hand each capturing track's freshly-recorded PCM to the host to
  // append to its take file, bracketed by recordStarted/recordStopped so the host opens the file with a
  // placeholder WAV header and finalizes it with the true length — the sim owns the format (the worklet
  // builds the headers via `wav_header`); the host is dumb byte storage. The record rings only hold
  // bytes while a track is capturing, so idle tracks (and non-DAW devices) drain nothing. Bytes and
  // headers are transferred, not copied. A track "is capturing" iff it appears in `this.capturing`.
  drainRecords() {
    for (const device of this.deviceIds) {
      const tracks = this.engine.track_count(device);
      if (tracks === 0) continue; // not a DAW
      const recording = this.engine.is_recording(device);
      for (let t = 0; t < tracks; t++) this.drainTrack(device, t, recording);
    }
  }

  drainTrack(device, track, recording) {
    const key = `${device}:${track}`;
    // The engine drains into its own pre-sized scratch (no Rust allocation on this thread);
    // copy the bytes out of wasm memory only when there are some, to transfer to the page.
    const n = this.engine.drain_record(device, track);
    if (n > 0) {
      const bytes = new Uint8Array(this.memory.buffer, this.engine.record_ptr(), n).slice();
      if (!this.capturing.has(key)) {
        // First bytes since idle → open the take file with a placeholder (length-0) header.
        this.capturing.set(key, 0);
        this.postHeader("recordStarted", device, track, 0);
      }
      this.capturing.set(key, this.capturing.get(key) + bytes.length);
      this.port.postMessage({ type: "recorded", device, track, bytes }, [bytes.buffer]);
    } else if (this.capturing.has(key) && !recording) {
      // Ring drained and the device is no longer recording → finalize with the true-length header.
      const dataBytes = this.capturing.get(key);
      this.capturing.delete(key);
      this.postHeader("recordStopped", device, track, dataBytes);
    }
  }

  postHeader(type, device, track, dataBytes) {
    const header = wasm_bindgen.wav_header(this.wavRate, 1, dataBytes);
    this.port.postMessage({ type, device, track, header }, [header.buffer]);
  }

  process(_inputs, outputs) {
    if (!this.ready) return true; // emit silence until the engine is initialized; stay alive

    // Time the render against its budget — this is the "underrun" of the single-threaded model.
    const t0 = this.canTime ? performance.now() : 0;
    this.engine.render_quantum();
    if (this.canTime) {
      const dt = performance.now() - t0;
      if (dt > this.maxMs) this.maxMs = dt;
      if (dt > this.budgetMs) this.overruns++;
    }
    this.quanta++;

    // Re-acquire the view only if wasm memory grew and detached the backing buffer. The zero-alloc hot
    // path should never trigger this; it's a cheap guard, not an expected path.
    if (this.view.length !== this.len) {
      this.view = new Float32Array(this.memory.buffer, this.engine.out_ptr(), this.len);
    }

    // One engine block == one render quantum (1024 analog ÷ M=8 = 128 host samples = 128 frames), so
    // the captured block maps 1:1 onto the output. Duplicate the mono block to every channel.
    const out = outputs[0];
    for (let ch = 0; ch < out.length; ch++) {
      out[ch].set(this.view);
    }

    // Track the output peak for the VU meter, posting it on a throttle (the widget smooths the decay).
    for (let i = 0; i < this.view.length; i++) {
      const a = Math.abs(this.view[i]);
      if (a > this.levelPeak) this.levelPeak = a;
    }
    if (this.quanta % LEVEL_REPORT_EVERY === 0) {
      this.port.postMessage({ type: "level", peak: this.levelPeak });
      this.levelPeak = 0;
    }

    // Device meter readings (node→host readout lane), same cadence — keyed by device id so the page
    // routes each to its panel's meter screen. Survives hot-swaps: the snapshot reads the live scene.
    if (this.quanta % READOUT_REPORT_EVERY === 0) {
      this.port.postMessage({ type: "readouts", readings: this.engine.readouts() });
    }

    if (this.quanta % RECORD_DRAIN_EVERY === 0) this.drainRecords();

    // DAW transport report: playhead + rolling/recording per DAW device, on the readout cadence, so the
    // UI can animate the playhead and light the transport buttons.
    if (this.quanta % READOUT_REPORT_EVERY === 0) {
      const states = [];
      for (const device of this.deviceIds) {
        if (this.engine.track_count(device) > 0) {
          states.push({
            device,
            playhead: this.engine.playhead(device),
            rolling: this.engine.is_rolling(device),
            recording: this.engine.is_recording(device),
            cue: this.cues.get(device) ?? 0,
          });
        }
      }
      if (states.length > 0) this.port.postMessage({ type: "transports", states });
    }

    // Once render_quantum has installed a queued scene (it may fade out first): re-send its static
    // connection losses once so the cable inspector / levels panel refresh, then clear the flag.
    if (this.lossesDirty && !this.engine.has_pending_scene()) {
      this.port.postMessage({ type: "losses", losses: this.engine.connection_losses() });
      if (this.pendingPatchInstall) {
        this.port.postMessage({
          type: "deviceDescriptors",
          deviceDescriptors: this.pendingPatchInstall.deviceDescriptors,
        });
        if (this.pendingPatchInstall.transaction) {
          this.port.postMessage({
            type: "topologyInstalled",
            transaction: this.pendingPatchInstall.transaction,
            restartedRecorders: this.pendingPatchInstall.restartedRecorders,
          });
        }
        this.pendingPatchInstall = null;
      }
      this.lossesDirty = false;
    }

    // Throttled health snapshot: the compute-budget side (overruns / worst render) plus the engine's
    // input-flood side (queue drops). Both are running totals so the page can show drift over a session.
    if (this.quanta % HEALTH_REPORT_EVERY === 0) {
      this.port.postMessage({
        type: "health",
        quanta: this.quanta,
        overruns: this.overruns,
        maxMs: this.maxMs,
        budgetMs: this.budgetMs,
        eventDrops: this.engine.event_drops(),
        paramDrops: this.engine.param_drops(),
      });
    }
    return true;
  }
}

registerProcessor("scene-processor", SceneProcessor);
