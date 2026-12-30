//! Browser/WASM bindings for the engine.
//!
//! This crate is the JS-facing surface that hosts the engine in the browser, built to
//! `wasm32-unknown-unknown` with `wasm-bindgen` (via `wasm-pack`). See the crate `README.md` for
//! the build + install commands.
//!
//! **Scope:** [`SceneEngine`] is the real-time surface the AudioWorklet actually drains —
//! [`SceneEngine::render_quantum`] renders exactly one quantum (one engine block) into an
//! engine-owned host buffer, exposed **zero-copy** via [`SceneEngine::out_ptr`] /
//! [`out_len`](SceneEngine::out_len): JS builds one `Float32Array` view over WASM linear memory and
//! reads it every quantum, with no per-quantum marshalling. Returning a pointer is safe Rust
//! (`as_ptr`); the only `unsafe` is JS-side constructing the view — so there is still no `unsafe`
//! in this crate. It is **scene-driven**: built from a serialized [`Patch`] via the `devices` crate,
//! controlled **generically by device id**, and **hot-swapped** to a new scene at a block boundary.

mod swap_fade;

use capture::Capture;
use devices::{
    AssetBuildError, BuildError, BuiltScene, Carry, Patch, SceneHandover, SoundFontBankLibrary,
    TakeInProgress, build_patch_with_assets, cable_types, descriptors,
};
use engine::{
    AnalogRate, DawControl, EventMessage, EventQueue, MultitrackRecorder, ParamHandle, ParamQueue,
    SampleRate, SoundFontBank, SoundFontError, VoltageBuffer,
};
use serde::{
    Deserialize,
    de::{Deserializer, SeqAccess, Visitor},
};
use std::fmt;
use swap_fade::SwapFade;
use wasm_bindgen::prelude::*;

// --- Device catalog + scene ingress: the thin JS-value bridge over the `devices` crate. ----------

/// The device catalog as a structured JS value — what the UI fetches once to populate the gear
/// browser and drive panel rendering. Pure marshalling over [`devices::descriptors`]; the catalog
/// content lives in `devices`. Cold path (UI startup), so the serialize cost is irrelevant.
///
/// # Errors
/// Returns the serializer error as a `JsValue` if serialization fails (it does not in practice — the
/// descriptors are plain data).
#[wasm_bindgen]
pub fn catalog() -> Result<JsValue, JsValue> {
    serde_wasm_bindgen::to_value(&descriptors()).map_err(Into::into)
}

/// The cable catalog as a structured JS value — the realistic cable presets the UI offers when wiring
/// an analog connection. Pure marshalling over [`devices::cable_types`]; the R·C content
/// lives in `devices`. Cold path (UI startup), like [`catalog`].
///
/// # Errors
/// Returns the serializer error as a `JsValue` if serialization fails (it does not in practice — the
/// cable types are plain data).
#[wasm_bindgen]
pub fn cable_catalog() -> Result<JsValue, JsValue> {
    serde_wasm_bindgen::to_value(&cable_types()).map_err(Into::into)
}

// --- WAV codec bridge: the sim owns encode/decode; the host is dumb byte storage. ----------------
//
// The DAW records to / plays back from **WAV files on disk (OPFS)**, but the simulation owns the byte
// format. These thin wrappers over `engine`'s `wav` module let the host: build a streaming
// take file's header up front (`wav_header`, patched with the true length at stop), decode a stored
// take back to samples for playback + the waveform view (`decode_wav`), and one-shot encode
// (`encode_wav`). Byte format authority stays in Rust; JS never hand-rolls a RIFF header.

/// The canonical WAV header length (bytes) this codec writes — the offset at which PCM frames begin,
/// so the host can append raw frames after it and seek past it on read.
#[wasm_bindgen]
#[must_use]
pub fn wav_header_len() -> usize {
    engine::WAV_HEADER_LEN
}

/// Build the WAV header for a mono/`channels`-wide, `sample_rate_hz` take declaring `data_bytes` of PCM
/// to follow. The host writes it at offset 0 when a take file is created (with a placeholder length),
/// then overwrites it with the true `data_bytes` at stop — the streaming-record path.
#[wasm_bindgen]
#[must_use]
pub fn wav_header(sample_rate_hz: u32, channels: u16, data_bytes: u32) -> Vec<u8> {
    let spec = engine::WavSpec {
        sample_rate_hz,
        channels,
    };
    engine::wav_header(spec, data_bytes).to_vec()
}

/// One-shot encode `samples` (interleaved if multi-channel) into a complete WAV byte blob (header +
/// PCM). The whole-buffer counterpart to streaming — handy for export / tests.
#[wasm_bindgen]
#[must_use]
pub fn encode_wav(samples: &[f32], sample_rate_hz: u32, channels: u16) -> Vec<u8> {
    let spec = engine::WavSpec {
        sample_rate_hz,
        channels,
    };
    engine::encode_wav(samples, spec)
}

/// A decoded WAV: its `f32` samples plus the format facts the host needs (rate, channel count).
#[wasm_bindgen]
pub struct DecodedWav {
    samples: Vec<f32>,
    sample_rate_hz: u32,
    channels: u16,
}

#[wasm_bindgen]
impl DecodedWav {
    /// The decoded samples (interleaved if multi-channel) as a `Float32Array` — for playback framing
    /// and the waveform view.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn samples(&self) -> Vec<f32> {
        self.samples.clone()
    }

    /// Sample rate in whole Hz.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn sample_rate_hz(&self) -> u32 {
        self.sample_rate_hz
    }

    /// Interleaved channel count (1 = mono).
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn channels(&self) -> u16 {
        self.channels
    }
}

/// Decode a stored WAV blob into its samples + spec. Total: a malformed/foreign file throws a legible
/// error (the bytes come back from host file storage), never a panic.
///
/// # Errors
/// Throws with the [`engine::WavError`] variant if the bytes aren't a valid 32-bit-float WAV.
#[wasm_bindgen]
pub fn decode_wav(bytes: &[u8]) -> Result<DecodedWav, JsValue> {
    let (samples, spec) =
        engine::decode_wav(bytes).map_err(|e| JsValue::from_str(&format!("invalid WAV: {e:?}")))?;
    Ok(DecodedWav {
        samples,
        sample_rate_hz: spec.sample_rate_hz,
        channels: spec.channels,
    })
}

/// A built scene's per-instance device descriptors as a plain JS object keyed by device id (the
/// `Record<string, DeviceDescriptor>` the UI consumes — maps serialize as objects, not `Map`s).
fn descriptors_to_js(scene: &BuiltScene) -> Result<JsValue, JsValue> {
    let serializer = serde_wasm_bindgen::Serializer::new().serialize_maps_as_objects(true);
    serde::Serialize::serialize(scene.device_descriptors(), &serializer).map_err(Into::into)
}

/// Deserialize a runnable [`Patch`] from the structured JS object the UI posts to the worklet.
///
/// The fallible ingress: a malformed patch returns `Err` rather than panicking on the audio thread.
/// Marshalling only — the IR and the build logic live in `devices`.
pub fn parse_patch(value: JsValue) -> Result<Patch, serde_wasm_bindgen::Error> {
    serde_wasm_bindgen::from_value(value)
}

// --- The pinned scene config (block length / rates / seed the SceneEngine compiles every scene at). --
/// Oversampled analog rate — the "continuous" proxy (8× the host rate).
const ANALOG_RATE_HZ: f64 = 384_000.0;
/// Host / converter sample rate. `M = ANALOG/HOST = 8`.
const HOST_RATE_HZ: f64 = 48_000.0;
/// Samples per `process` block. The **real-time quantum**: 128 host frames × M = 1024 analog
/// samples (deliberately *not* the offline harness's 384 — this is the size the AudioWorklet
/// actually calls with).
const BLOCK_LEN: usize = 1024;
/// Fixed seed (determinism) and monitor full-scale reference (speaker volts → ±1.0).
const SEED: u64 = 0;
const FULL_SCALE_V: f32 = 1.0;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SoundFontAsset {
    id: String,
    // `ArrayBuffer` / `Uint8Array` is not a JS sequence. Ask serde-wasm-bindgen for its byte-buffer
    // path explicitly so processorOptions can transfer the fetched binary without expanding it into a
    // six-million-element number array.
    #[serde(deserialize_with = "deserialize_soundfont_bytes")]
    bytes: Vec<u8>,
}

fn deserialize_soundfont_bytes<'de, D>(deserializer: D) -> Result<Vec<u8>, D::Error>
where
    D: Deserializer<'de>,
{
    struct Bytes;

    impl<'de> Visitor<'de> for Bytes {
        type Value = Vec<u8>;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a SoundFont byte buffer")
        }

        fn visit_bytes<E>(self, value: &[u8]) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(value.to_vec())
        }

        fn visit_byte_buf<E>(self, value: Vec<u8>) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(value)
        }

        fn visit_seq<A>(self, mut sequence: A) -> Result<Self::Value, A::Error>
        where
            A: SeqAccess<'de>,
        {
            let mut bytes = Vec::new();
            while let Some(byte) = sequence.next_element()? {
                bytes.push(byte);
            }
            Ok(bytes)
        }
    }

    deserializer.deserialize_byte_buf(Bytes)
}
/// A4 (440 Hz) — the note the tests strike.
#[cfg(test)]
const NOTE: u8 = 69;

// --- The real-time surface the AudioWorklet drains. ----------------------------------------------

/// Capacity of the latest-wins [`ParamQueue`] — distinct params changed live within one quantum.
/// Generous for human-rate input; saved values never use the queue. A flood past it drops the surplus
/// (counted in `param_drops`).
const PARAM_QUEUE_CAP: usize = 256;
/// Event-queue capacity. Generous for human-rate input within one ~2.7 ms quantum; every queued
/// event drains the very next [`render_quantum`](SceneEngine::render_quantum) so it never fills.
const EVENT_QUEUE_CAP: usize = 64;

/// Why a replacement scene was refused. The live scene keeps running either way.
#[derive(Debug)]
pub enum LoadError {
    /// The patch doesn't build.
    Build(BuildError),
    /// It builds, but swapping to it would cut a take short.
    Recording(TakeInProgress),
}

impl fmt::Display for LoadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Build(e) => write!(f, "build failed: {e}"),
            Self::Recording(e) => e.fmt(f),
        }
    }
}

impl std::error::Error for LoadError {}

/// A scene and the plan by which it follows the live one. Once installed, it holds the scene it
/// replaced (and the spent plan) until a message handler frees them.
struct Swap {
    scene: BuiltScene,
    handover: SceneHandover,
    carry: Carry,
}

/// The real-time engine surface: a scene built from a serialized
/// [`Patch`] (via the `devices` crate) plus the implicit [`Capture`], driven **one AudioWorklet quantum
/// at a time** with its captured host block exposed **zero-copy** to JS, **played and tweaked live**
/// by device id, and **hot-swapped** to a new scene at a block boundary.
///
/// This is the surface the worklet drains every callback:
/// [`render_quantum`](Self::render_quantum) renders exactly one block into an engine-owned host buffer,
/// and [`out_ptr`](Self::out_ptr) / [`out_len`](Self::out_len) let JS build a single `Float32Array`
/// view over WASM linear memory and read it each quantum — no marshalling, no per-quantum allocation.
/// The view stays valid for the session because the hot path is zero-alloc, so linear memory never
/// `grow`s mid-render to detach it.
///
/// **Scene-driven control.** Built from a [`Patch`] by [`new`](Self::new); replaced live by
/// [`load_patch`](Self::load_patch) (compile off-block → install at the next block boundary). It owns a
/// [`ParamQueue`] + [`EventQueue`] and exposes **generic** control: [`set_param`](Self::set_param) by
/// `(device id, param id)` pushes latest-wins target values (the engine's own `Smoother` de-zippers
/// them — so *not* `AudioParam`), and [`note_on`](Self::note_on) / [`note_off`](Self::note_off) by
/// device id push timestamped events. [`render_quantum`](Self::render_quantum) drains both lanes via
/// `process_io` each block. A note is stamped at the **block about to render** (`blocks · BLOCK_LEN`) —
/// "play at the next quantum," ~2.7 ms granularity. (Precise `currentTime`→sample mapping matters only
/// for *sequenced* MIDI, which isn't modeled yet.) Addressing resolves through the live scene's
/// [`BuiltScene`] maps, so
/// it stays correct across a hot-swap.
#[wasm_bindgen]
pub struct SceneEngine {
    /// Parsed banks outlive schedules, so structural rebuilds borrow rather than reparse them.
    soundfonts: SoundFontBankLibrary,
    /// The live scene: compiled schedule + control resolution by device id.
    current: BuiltScene,
    /// A scene built off-block by [`load_patch`](Self::load_patch), installed by
    /// [`render_quantum`](Self::render_quantum) at a block boundary.
    pending: Option<Swap>,
    /// The scene the last install replaced, still allocated. `render_quantum` runs inside the
    /// AudioWorklet's `process()` on the audio thread, so it only *moves* the old scene here; the next
    /// call that arrives from a message handler (`load_patch` or a control setter) frees it.
    retired: Option<Swap>,
    capture: Capture,
    /// Hides the jump in the output when a swap isn't seamless.
    fade: SwapFade,
    /// Pending control input, drained each `render_quantum` via `process_io`. Params are latest-wins
    /// target values; events are note-on/off stamped at the current block.
    params: ParamQueue,
    events: EventQueue,
    /// Per-quantum scratch: the speaker-voltage tap (analog rate) and the captured host samples.
    out: VoltageBuffer,
    host: Vec<f32>,
    /// Pre-sized scratch the record drain copies into ([`drain_record`](Self::drain_record)), so the
    /// worklet's per-quantum drain allocates nothing in Rust. Sized to one track's record ring, so a
    /// drain empties it. JS reads it through [`record_ptr`](Self::record_ptr).
    record: Vec<u8>,
    /// Quanta rendered so far. `blocks * BLOCK_LEN` is the absolute analog-sample time of the next
    /// block's first sample — the timeline [`note_on`](Self::note_on) / [`note_off`](Self::note_off)
    /// stamp against.
    blocks: u64,
    /// Real-time-health counter: control **events dropped** because the queue was full — an
    /// input flood arriving faster than the audio thread drains it. The page polls it via
    /// [`event_drops`](Self::event_drops). The compute-budget side of health (a quantum overrunning its
    /// ~2.7 ms slot) is timed **JS-side** in the worklet, because the engine is deterministic and
    /// clock-free (no ambient `Instant`/`SystemTime`, per the determinism rule).
    event_drops: u32,
    /// Live param changes dropped because the queue was full (latest-wins coalesces per param, so it
    /// takes more than [`PARAM_QUEUE_CAP`] distinct params moved between two quanta).
    param_drops: u32,
}

// Native (Rust-only) construction + scene management — the wasm surface below parses a JS patch and
// then calls these, and the tests use them directly (a `JsValue` needs a JS realm).
impl SceneEngine {
    /// Build the engine for an initial scene, starting at the patch's saved param values so it matches
    /// the scene from the first sample. The fallible, allocating step (build + compile) — off the audio path.
    ///
    /// # Errors
    /// A [`BuildError`] if the patch can't be assembled or compiled.
    pub fn from_patch(patch: &Patch) -> Result<Self, BuildError> {
        Self::from_soundfonts(patch, Vec::new())
    }

    fn from_soundfonts(patch: &Patch, assets: Vec<SoundFontAsset>) -> Result<Self, BuildError> {
        let mut soundfonts = SoundFontBankLibrary::default();
        for asset in assets {
            let bank = SoundFontBank::parse(&asset.bytes).map_err(|error| match error {
                SoundFontError::Parse => AssetBuildError::InvalidSoundFont {
                    asset_id: asset.id.clone(),
                },
                SoundFontError::Build => AssetBuildError::SoundFont(error),
            })?;
            soundfonts.insert(asset.id, bank);
        }
        let analog_rate = AnalogRate::new(ANALOG_RATE_HZ);
        let host_rate = SampleRate::new(HOST_RATE_HZ);
        let current = Self::build_scene(patch, &soundfonts)?;

        let capture = Capture::new(analog_rate, host_rate, FULL_SCALE_V);
        let host = vec![0.0_f32; capture.host_len(BLOCK_LEN)];
        // The capture filter remembers twice its group delay of input.
        let memory = 2.0 * capture.group_delay_samples() / capture.factor() as f64;
        let fade = SwapFade::new(host.len(), memory.ceil() as usize + 1);

        Ok(Self {
            soundfonts,
            current,
            pending: None,
            retired: None,
            capture,
            fade,
            params: ParamQueue::with_capacity(PARAM_QUEUE_CAP),
            events: EventQueue::with_capacity(EVENT_QUEUE_CAP),
            out: VoltageBuffer::zeros(BLOCK_LEN, analog_rate),
            host,
            record: vec![0u8; MultitrackRecorder::STREAM_RING_BYTES],
            blocks: 0,
            event_drops: 0,
            param_drops: 0,
        })
    }

    /// Compile a patch into a [`BuiltScene`] at the pinned block length / analog rate / seed (so the
    /// same scene reproduces bit-for-bit).
    fn build_scene(
        patch: &Patch,
        soundfonts: &SoundFontBankLibrary,
    ) -> Result<BuiltScene, BuildError> {
        build_patch_with_assets(
            patch,
            BLOCK_LEN,
            AnalogRate::new(ANALOG_RATE_HZ),
            SEED,
            soundfonts,
        )
    }

    /// Build a replacement scene off-block and queue it for install. `carry` says whether it is an edit,
    /// which leaves unchanged devices undisturbed, or another scene.
    ///
    /// # Errors
    /// A [`LoadError`] if the patch can't be assembled or compiled, or would cut a take short (the live
    /// scene keeps running).
    pub fn queue_patch(&mut self, patch: &Patch, carry: Carry) -> Result<(), LoadError> {
        // Free the previously retired scene first (we're off the render call), so at most three
        // scenes are ever alive: live, retired-until-now, and the one being built.
        self.release_retired();
        let mut scene = Self::build_scene(patch, &self.soundfonts).map_err(LoadError::Build)?;
        // An edit made on top of a scene still waiting to start fresh starts fresh with it.
        let carry = match &self.pending {
            Some(waiting) if waiting.carry == Carry::Nothing => Carry::Nothing,
            _ => carry,
        };
        let handover = self
            .current
            .plan_handover(&mut scene, carry)
            .map_err(LoadError::Recording)?;
        self.pending = Some(Swap {
            scene,
            handover,
            carry,
        });
        Ok(())
    }

    /// `scene`'s signal-path group delay plus the capture decimator's, in milliseconds.
    fn latency_ms(&self, scene: &BuiltScene) -> f64 {
        let samples = scene.schedule().group_delay_samples() + self.capture.group_delay_samples();
        samples / ANALOG_RATE_HZ * 1000.0
    }

    /// Free the scene the last install retired, if any. Called from every entry point the worklet
    /// reaches from a message handler — never from `render_quantum` or the getters/drain it calls
    /// from `process()`.
    fn release_retired(&mut self) {
        self.retired = None;
    }

    /// Whether `swap` can go in without a jump that anyone hears: it is seamless, the fade has reached
    /// silence, or nothing has been rendered yet (a context suspended since the start must not let the
    /// outgoing scene sound when it resumes).
    fn can_install(&self, swap: &Swap) -> bool {
        swap.handover.is_seamless() || self.fade.is_silent() || self.blocks == 0
    }

    /// Install the queued scene if the output allows it now; otherwise fade out first. Runs on the
    /// audio thread.
    fn advance_swap(&mut self) {
        let Some(mut swap) = self.pending.take() else {
            return;
        };
        if !self.can_install(&swap) {
            self.fade.close();
            self.pending = Some(swap);
            return;
        }
        swap.scene.take_over(&mut self.current, &swap.handover);
        std::mem::swap(&mut self.current, &mut swap.scene);
        // Knob targets are addressed to the old scene, and the new one already has their values. Notes
        // still have to sound, so they follow their device.
        self.params.clear();
        self.events.follow(swap.handover.schedule());
        self.fade.open();
        // Park the old scene whole. `queue_patch` always empties `retired` before a new `pending`
        // exists, so this assignment never drops a previous retiree here.
        self.retired = Some(swap);
    }

    /// The timestamp of a note played now: the block about to render, or the one after it if that one
    /// only fades the outgoing scene out. The note then reaches the scene that will sound it.
    fn next_note_time(&self) -> u64 {
        let fading_out_first = self
            .pending
            .as_ref()
            .is_some_and(|swap| !self.can_install(swap));
        (self.blocks + u64::from(fading_out_first)) * BLOCK_LEN as u64
    }

    /// The recorder a command for `device` should reach: the live one, or the queued scene's if the
    /// live one won't survive the swap.
    fn daw(&mut self, device: &str) -> Option<&mut dyn DawControl> {
        match &mut self.pending {
            Some(swap) if swap.handover.restarts_recorder(device) => swap.scene.daw(device),
            _ => self.current.daw(device),
        }
    }

    /// Whether a replaced scene is still parked, waiting for a message-handler call to free it.
    #[must_use]
    pub fn has_retired_scene(&self) -> bool {
        self.retired.is_some()
    }

    /// Enqueue a latest-wins param target, counting a drop if the queue was full. The setter routes
    /// through here so the drop accounting lives in one place.
    fn push_param(&mut self, handle: ParamHandle, value: f32) {
        if !self.params.set(handle, value) {
            self.param_drops = self.param_drops.saturating_add(1);
        }
    }

    /// The live scene's meter readings: `(device id, values in readout-id order)` from the last block
    /// rendered. The native form behind the wasm [`readouts`](Self::readouts) getter (a `JsValue`
    /// needs a JS realm), so tests can assert readings without one.
    pub(crate) fn readout_readings(&self) -> Vec<(String, Vec<f32>)> {
        self.current.readout_snapshot()
    }
}

#[wasm_bindgen]
impl SceneEngine {
    /// Build and compile the engine from an initial scene `patch` (a structured JS object). Starts
    /// **silent** — notes arrive via [`note_on`](Self::note_on).
    ///
    /// # Errors
    /// Throws (Err → a JS exception) with a legible message if the patch can't be parsed or built.
    #[wasm_bindgen(constructor)]
    pub fn new(patch: JsValue, soundfonts: JsValue) -> Result<SceneEngine, JsValue> {
        let patch =
            parse_patch(patch).map_err(|e| JsValue::from_str(&format!("invalid patch: {e}")))?;
        let soundfonts = serde_wasm_bindgen::from_value(soundfonts)
            .map_err(|e| JsValue::from_str(&format!("invalid SoundFont bundle: {e}")))?;
        Self::from_soundfonts(&patch, soundfonts)
            .map_err(|e| JsValue::from_str(&format!("build failed: {e}")))
    }

    /// Replace the running scene. Compiles the new `patch` **off-block** (here, between quanta) and
    /// queues it; [`render_quantum`](Self::render_quantum) installs it at a block boundary and retires
    /// the old scene for the next call like this one to free. This is the structural-edit path —
    /// value-only knob changes go through [`set_param`](Self::set_param) with no recompile.
    ///
    /// Devices the edit leaves alone go on undisturbed: held notes, transport, takes. With `fresh`, for
    /// loading another scene or restarting this one, nothing carries over.
    ///
    /// # Errors
    /// Throws with a legible message if the patch can't be parsed or built, or if the swap would cut a
    /// take short; the live scene keeps running.
    pub fn load_patch(&mut self, patch: JsValue, fresh: bool) -> Result<(), JsValue> {
        let patch =
            parse_patch(patch).map_err(|e| JsValue::from_str(&format!("invalid patch: {e}")))?;
        let carry = if fresh {
            Carry::Nothing
        } else {
            Carry::Unchanged
        };
        self.queue_patch(&patch, carry)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Render exactly one AudioWorklet quantum — one engine block (`BLOCK_LEN` analog samples) →
    /// `BLOCK_LEN / M` host samples — into the engine-owned host buffer.
    ///
    /// First gives a queued scene the chance to install. One that continues the output seamlessly goes in
    /// at once; for any other this block fades to silence and the next one installs it and fades back
    /// in. Devices the edit left alone continue, as do the clock and any undelivered notes. The new
    /// scene already sits at its param values, including changes made while it waited (see
    /// [`set_param`](Self::set_param)). The old scene is not dropped here — this runs on the audio
    /// thread — but parked in `retired` for the next message-handler call to free. Then drains both
    /// control lanes and renders one block. Zero-alloc and zero-free on every call, including the
    /// installing one; read the result via [`out_ptr`](Self::out_ptr) / [`out_len`](Self::out_len).
    pub fn render_quantum(&mut self) {
        self.advance_swap();
        self.current
            .schedule_mut()
            .process_io(&mut self.out, &mut self.params, &mut self.events);
        self.capture.process(self.out.as_slice(), &mut self.host);
        self.fade.apply(&mut self.host);
        self.blocks += 1;
    }

    /// Whether a queued scene is still waiting to be installed.
    #[must_use]
    pub fn has_pending_scene(&self) -> bool {
        self.pending.is_some()
    }

    // --- Live control: generic, by device id — resolved through the live scene. --------------------

    /// Set a smoothed control param by **device id + device-level param id** to `value` (latest-wins;
    /// the engine's `Smoother` de-zippers it — so *not* `AudioParam`). A no-op if the device/param is
    /// unknown, or if `value` isn't finite. Off the hot path — JS calls it on slider input.
    ///
    /// While a replacement scene waits to install, the change goes to **that** scene: the live one has
    /// at most a fade-out left. A device that carries over glides to the value once installed; a fresh
    /// one starts at it. With the audio context suspended this window lasts until the user resumes.
    pub fn set_param(&mut self, device: &str, param_id: u32, value: f32) {
        self.release_retired();
        if let Some(pending) = &mut self.pending {
            pending.scene.reset_param(device, param_id, value);
            return;
        }
        // A param id may resolve to several handles — a device-level param group (e.g. the 8i6's
        // single power switch driving every stage's `powered`). Fan the one value out to all of them.
        // Copy the (few, Copy) handles first so the immutable scene borrow is dropped before the
        // mutable `push_param`; off the hot path, so the small alloc is fine.
        let handles = self.current.param(device, param_id).to_vec();
        for handle in handles {
            self.push_param(handle, value);
        }
    }

    /// Strike `note` (MIDI 0..=127) at `velocity` on `device`'s event input. Stamped at the **block
    /// about to render** (`blocks · BLOCK_LEN`) so it fires on that quantum's first sample — "play at
    /// the next quantum," ~2.7 ms granularity. A no-op if the device has no event input; an overflow of
    /// a full queue is dropped and counted in [`event_drops`](Self::event_drops). Off the hot path.
    pub fn note_on(&mut self, device: &str, note: u8, velocity: u8) {
        self.release_retired();
        if let Some(ev) = self.current.event_input(device) {
            let when = self.next_note_time();
            if !self
                .events
                .push(when, ev, EventMessage::NoteOn { note, velocity })
            {
                self.event_drops = self.event_drops.saturating_add(1);
            }
        }
    }

    /// Release `note` on `device`. Stamped at the block about to render, like [`note_on`](Self::note_on);
    /// a no-op if the device has no event input.
    pub fn note_off(&mut self, device: &str, note: u8) {
        self.release_retired();
        if let Some(ev) = self.current.event_input(device) {
            let when = self.next_note_time();
            if !self.events.push(when, ev, EventMessage::NoteOff { note }) {
                self.event_drops = self.event_drops.saturating_add(1);
            }
        }
    }

    /// Control **events dropped** because the queue was full, since construction — a real-time-health
    /// counter the page polls each report. Zero under normal play; climbs only under an input flood
    /// the audio thread can't drain in time (exactly the case a lock-free SAB ring buffer would
    /// address if it ever bites — this counter is the evidence that would justify building one).
    #[must_use]
    pub fn event_drops(&self) -> u32 {
        self.event_drops
    }

    /// Param updates dropped because the queue was full. ~Always 0 (latest-wins coalesces to one slot
    /// per knob); exposed for symmetry with [`event_drops`](Self::event_drops).
    #[must_use]
    pub fn param_drops(&self) -> u32 {
        self.param_drops
    }

    /// The live scene's meter readings as a structured JS value — an array of `[deviceId, values]`
    /// pairs (values in readout-id order), from the last block rendered. The worklet polls this on a
    /// throttle and posts it to the page to drive device meter screens. Off the hot path; tiny (a few
    /// scalars), so the per-poll serialize is negligible.
    ///
    /// # Errors
    /// Returns the serializer error as a `JsValue` if serialization fails (it does not in practice).
    pub fn readouts(&self) -> Result<JsValue, JsValue> {
        serde_wasm_bindgen::to_value(&self.readout_readings()).map_err(Into::into)
    }

    /// The live scene's per-connection **loading loss** in dB as a JS value — an array indexed by
    /// scene connection order, each entry a number or `null` (digital/event connections have no
    /// resistive loading). Static (changes only on a structural edit), so the worklet ships it in
    /// `ready` and again after a hot-swap, not per frame.
    ///
    /// # Errors
    /// Returns the serializer error as a `JsValue` if serialization fails (it does not in practice).
    pub fn connection_losses(&self) -> Result<JsValue, JsValue> {
        serde_wasm_bindgen::to_value(self.current.connection_losses()).map_err(Into::into)
    }

    /// The live scene's **per-instance** device descriptors, keyed by device id — each sized to its
    /// own config (the computer's `usb_sends`/`usb_returns`), built once with the scene. The worklet
    /// ships these in `ready`. Static per scene, so not polled.
    ///
    /// # Errors
    /// Returns the serializer error as a `JsValue` if serialization fails (it does not in practice).
    pub fn device_descriptors(&self) -> Result<JsValue, JsValue> {
        descriptors_to_js(&self.current)
    }

    /// The per-instance device descriptors of the scene queued by [`load_patch`](Self::load_patch)
    /// (not yet installed), or `null` if none is pending. The worklet reads them right after
    /// `load_patch`, off the render callback, and posts them with the acceptance: a suspended context
    /// never renders, so the page can't wait for the install to learn what it is showing.
    ///
    /// # Errors
    /// Returns the serializer error as a `JsValue` if serialization fails (it does not in practice).
    pub fn pending_device_descriptors(&self) -> Result<JsValue, JsValue> {
        match &self.pending {
            Some(pending) => descriptors_to_js(&pending.scene),
            None => Ok(JsValue::NULL),
        }
    }

    /// The queued scene's [`connection_losses`](Self::connection_losses), or `null` if none is
    /// pending. Read alongside [`pending_device_descriptors`](Self::pending_device_descriptors).
    ///
    /// # Errors
    /// Returns the serializer error as a `JsValue` if serialization fails (it does not in practice).
    pub fn pending_connection_losses(&self) -> Result<JsValue, JsValue> {
        match &self.pending {
            Some(pending) => {
                serde_wasm_bindgen::to_value(pending.scene.connection_losses()).map_err(Into::into)
            }
            None => Ok(JsValue::NULL),
        }
    }

    // --- DAW control: transport, tracks, and file-byte streams by device id (+ track). ------------
    //
    // These reach a recorder node's internal state (transport / faders / byte rings) — the state the
    // param/event/readout stores can't hold — through the live scene's `device → node → daw()`
    // resolver. Each is off the hot path (a host gesture between quanta); a device that isn't a DAW,
    // or an out-of-range track, is a silent no-op (or a zero/empty read). While a queued scene waits,
    // they reach the recorder that will still be there after it installs. Positions cross as `f64`
    // (exact to 2^53 samples — millennia at 48 kHz), converted to the transport's `u64` internally.

    /// Start (or resume) `device`'s transport rolling. No-op if `device` isn't a DAW.
    pub fn transport_play(&mut self, device: &str) {
        self.release_retired();
        if let Some(daw) = self.daw(device) {
            daw.play();
        }
    }

    /// Stop `device`'s transport (the playhead holds — no rewind) and drop its
    /// buffered playback. No-op if `device` isn't a DAW.
    pub fn transport_stop(&mut self, device: &str) {
        self.release_retired();
        if let Some(daw) = self.daw(device) {
            daw.stop();
        }
    }

    /// Enable or disable recording on `device`, independently of rolling (armed tracks capture only
    /// when both hold — the overdub gate). No-op if `device` isn't a DAW.
    pub fn transport_record_enable(&mut self, device: &str, on: bool) {
        self.release_retired();
        if let Some(daw) = self.daw(device) {
            daw.set_record_enabled(on);
        }
    }

    /// Jump `device`'s playhead to digital-sample position `pos` (negative clamps to 0) and drop
    /// its buffered playback, so feed the new position's audio after this. No-op if `device` isn't a
    /// DAW.
    pub fn transport_seek(&mut self, device: &str, pos: f64) {
        self.release_retired();
        if let Some(daw) = self.daw(device) {
            daw.seek(pos.max(0.0) as u64);
        }
    }

    /// `device`'s playhead in digital samples (0.0 if `device` isn't a DAW). The worklet polls this to
    /// drive the transport display.
    #[must_use]
    pub fn playhead(&mut self, device: &str) -> f64 {
        self.daw(device)
            .map_or(0.0, |daw| daw.transport().playhead() as f64)
    }

    /// Whether `device`'s transport is rolling (`false` if `device` isn't a DAW).
    #[must_use]
    pub fn is_rolling(&mut self, device: &str) -> bool {
        self.daw(device)
            .is_some_and(|daw| daw.transport().is_rolling())
    }

    /// Whether `device` is capturing this block — rolling **and** record-enabled (`false` if `device`
    /// isn't a DAW).
    #[must_use]
    pub fn is_recording(&mut self, device: &str) -> bool {
        self.daw(device)
            .is_some_and(|daw| daw.transport().is_recording())
    }

    /// The recorders, by device id, that the queued scene removes or starts over, or an empty list if none
    /// is pending. Every other recorder keeps its transport, tracks and buffered audio.
    #[must_use]
    pub fn pending_restarted_recorders(&self) -> Vec<String> {
        self.pending
            .as_ref()
            .map_or_else(Vec::new, |p| p.handover.restarted_recorders().to_vec())
    }

    /// `device`'s DAW track count — the valid `track` index range is `0..track_count` (0 if `device`
    /// isn't a DAW). The host reads it to lay out the mixer's track strips; it changes only on a
    /// structural edit (the `track_count` config → recompile).
    #[must_use]
    pub fn track_count(&mut self, device: &str) -> u32 {
        self.daw(device).map_or(0, |daw| daw.track_count() as u32)
    }

    /// Assign track `track`'s record/monitor source to send lane `lane`. No-op if `device` isn't a
    /// DAW or the track is out of range.
    pub fn set_track_input(&mut self, device: &str, track: u32, lane: u32) {
        self.release_retired();
        if let Some(daw) = self.daw(device) {
            daw.set_track_input(track as usize, lane as usize);
        }
    }

    /// Arm or disarm track `track` for recording. No-op if `device` isn't a DAW or the track is out
    /// of range.
    pub fn set_track_armed(&mut self, device: &str, track: u32, armed: bool) {
        self.release_retired();
        if let Some(daw) = self.daw(device) {
            daw.set_track_armed(track as usize, armed);
        }
    }

    /// Enable or disable input monitoring for track `track`. No-op if `device` isn't a DAW or the
    /// track is out of range.
    pub fn set_track_monitoring(&mut self, device: &str, track: u32, on: bool) {
        self.release_retired();
        if let Some(daw) = self.daw(device) {
            daw.set_track_monitoring(track as usize, on);
        }
    }

    /// Set track `track`'s fader to `level` (de-zippered, clamped to the recorder's gain range). No-op
    /// if `device` isn't a DAW or the track is out of range.
    pub fn set_track_level(&mut self, device: &str, track: u32, level: f32) {
        self.release_retired();
        if let Some(daw) = self.daw(device) {
            daw.set_track_level(track as usize, level);
        }
    }

    /// Feed `bytes` of raw PCM into track `track`'s **playback** stream, ahead of the playhead.
    /// Returns `true` if stored, `false` if it didn't fit whole (retry next block), the track is out
    /// of range, or `device` isn't a DAW. The worklet calls this per block from OPFS read-ahead.
    pub fn feed_playback(&mut self, device: &str, track: u32, bytes: &[u8]) -> bool {
        self.release_retired();
        self.daw(device)
            .is_some_and(|daw| daw.feed_playback(track as usize, bytes))
    }

    /// Drain the buffered raw PCM from track `track`'s **record** stream (a whole number of `f32`
    /// frames) into the engine-owned record scratch, for the worklet to append to an OPFS file.
    /// Returns the byte count; JS reads the bytes at [`record_ptr`](Self::record_ptr). 0 if nothing is
    /// buffered, the track is out of range, or `device` isn't a DAW. Called from the worklet's
    /// `process()`, so it allocates nothing (and does not free a retired scene).
    #[must_use]
    pub fn drain_record(&mut self, device: &str, track: u32) -> usize {
        match self.current.daw(device) {
            Some(daw) => daw.drain_record_into(track as usize, &mut self.record),
            None => 0,
        }
    }

    /// Pointer to the record scratch in WASM linear memory — the bytes the last
    /// [`drain_record`](Self::drain_record) wrote, valid until the next drain. JS copies them out
    /// (`new Uint8Array(memory.buffer, record_ptr(), n).slice()`) before posting.
    #[must_use]
    pub fn record_ptr(&self) -> *const u8 {
        self.record.as_ptr()
    }

    /// Pointer to the captured host block in WASM linear memory. JS builds **one**
    /// `new Float32Array(memory.buffer, out_ptr(), out_len())` view after construction and reads it
    /// every quantum — zero-copy. `as_ptr` is safe Rust; the only `unsafe` is JS-side building the
    /// view. (Valid for the session: the zero-alloc hot path never `grow`s memory to detach it.)
    #[must_use]
    pub fn out_ptr(&self) -> *const f32 {
        self.host.as_ptr()
    }

    /// Host samples in the block view (`BLOCK_LEN / M`).
    #[must_use]
    pub fn out_len(&self) -> usize {
        self.host.len()
    }

    /// Host sample rate in Hz. JS pins `AudioContext({ sampleRate })` to this so the worklet's
    /// quantum rate matches the engine's output rate — otherwise every quantum is the wrong rate
    /// (wrong pitch + drift).
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn host_rate_hz(&self) -> f64 {
        HOST_RATE_HZ
    }

    /// The engine's fixed **signal-path group delay** in milliseconds — the longest path to the output
    /// tap (converter FIRs plus one block per delayed edge) and the implicit [`Capture`] decimator.
    /// One component of the round-trip latency the page reports; the dominant terms (the browser's
    /// `baseLatency` / `outputLatency`) are measured JS-side, and the note-stamping quantum (~2.7 ms)
    /// is the input-side granularity. Static per scene (three matched 161-tap FIRs at 384 kHz ≈
    /// 0.625 ms for the canonical chain). Off the hot path.
    #[wasm_bindgen(getter)]
    #[must_use]
    pub fn signal_path_latency_ms(&self) -> f64 {
        self.latency_ms(&self.current)
    }

    /// The queued scene's [`signal_path_latency_ms`](Self::signal_path_latency_ms), or `undefined` if
    /// none is pending. Read alongside
    /// [`pending_device_descriptors`](Self::pending_device_descriptors).
    #[must_use]
    pub fn pending_signal_path_latency_ms(&self) -> Option<f64> {
        self.pending.as_ref().map(|p| self.latency_ms(&p.scene))
    }
}

#[cfg(test)]
mod swap_tests;

#[cfg(test)]
mod tests {
    use super::*;

    // --- SceneEngine: built from a scene, controlled generically, hot-swappable. -------------------
    use devices::{ConfigSetting, Connection, DeviceInstance, ParamSetting, Patch, PortRef};

    fn dev(id: &str, type_id: &str) -> DeviceInstance {
        DeviceInstance {
            id: id.into(),
            type_id: type_id.into(),
            params: vec![],
            config: vec![],
        }
    }

    fn conn(from: &str, from_port: u32, to: &str, to_port: u32) -> Connection {
        Connection {
            from: PortRef {
                device: from.into(),
                port: from_port,
            },
            to: PortRef {
                device: to.into(),
                port: to_port,
            },
            cable: None,
            duplex: false,
        }
    }

    /// The canonical patch (`synth → AD → DA → speaker`) as a scene.
    fn canonical_patch() -> Patch {
        Patch {
            devices: vec![
                dev("synth", "synth_voice"),
                dev("ad", "ad_converter"),
                dev("da", "da_converter"),
                dev("spk", "speaker"),
            ],
            connections: vec![
                conn("synth", 0, "ad", 0),
                conn("ad", 0, "da", 0),
                conn("da", 0, "spk", 0),
            ],
            output: PortRef {
                device: "spk".into(),
                port: 0,
            },
        }
    }

    /// Electric guitar → deliberately overdriven gain stage → voltage-capture speaker. The gain
    /// stage has a fixed ±10 V rail in the catalog, so the raw speaker tap is the physical oracle;
    /// the host capture below deliberately normalizes that rail to its own ±1.0 full scale.
    fn electric_guitar_distortion_patch() -> Patch {
        let mut gain = dev("gain", "gain_stage");
        gain.params = vec![ParamSetting {
            id: 0,
            value: 1_000.0,
        }];
        let mut guitar = dev("guitar", "electric_guitar");
        // GM Distortion Guitar has a sufficiently hot sample for this deliberately overdriven
        // product path; the default clean-guitar preset remains the catalog's normal face.
        guitar.config = vec![ConfigSetting {
            key: "preset".into(),
            value: 30.0,
        }];
        Patch {
            devices: vec![guitar, gain, dev("spk", "speaker")],
            connections: vec![conn("guitar", 0, "gain", 0), conn("gain", 0, "spk", 0)],
            output: PortRef {
                device: "spk".into(),
                port: 0,
            },
        }
    }

    /// Acoustic guitar → dynamic mic → mic preamp → voltage-capture speaker. The guitar only
    /// exposes acoustic pressure, so this cannot sound unless its internal DA/monitor, the air
    /// edge, and the mic transducer all participate in the compiled graph.
    fn acoustic_guitar_micing_patch() -> Patch {
        let mut interface = dev("if", "scarlett_8i6");
        // The interface boots powered down; its device-level Power group drives every relevant
        // preamp/converter/monitor stage, and the Monitor control opens the captured line out.
        interface.params = vec![
            // Route Combo In 1 (matrix input 0) to Monitor L (matrix output 8). The stock matrix
            // identity sends it only to USB Out 1, which is intentionally inaudible at Line Out 1.
            ParamSetting { id: 16, value: 1.0 },
            ParamSetting {
                id: 0,
                value: 100.0,
            },
            ParamSetting {
                id: 204,
                value: 1.0,
            },
            ParamSetting {
                id: 205,
                value: 1.0,
            },
        ];
        Patch {
            devices: vec![
                dev("guitar", "acoustic_guitar"),
                dev("mic", "dynamic_mic"),
                interface,
                dev("spk", "speaker"),
            ],
            connections: vec![
                conn("guitar", 0, "mic", 0),
                conn("mic", 0, "if", 0),
                conn("if", 2, "spk", 0),
            ],
            output: PortRef {
                device: "spk".into(),
                port: 0,
            },
        }
    }

    fn default_soundfont_asset() -> SoundFontAsset {
        SoundFontAsset {
            id: "tim_gm_6mb".into(),
            bytes: std::fs::read(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../assets/soundfonts/TimGM6mb.sf2"
            ))
            .expect("the vendored TimGM6mb asset"),
        }
    }

    /// Peak `|host sample|` over `n` rendered quanta — the native stand-in for "is it making sound".
    fn peak_over(engine: &mut SceneEngine, n: usize) -> f32 {
        let mut peak = 0.0_f32;
        for _ in 0..n {
            engine.render_quantum();
            peak = engine.host.iter().fold(peak, |p, &s| p.max(s.abs()));
        }
        peak
    }

    /// Peak at the simulation's analog speaker tap, before the host-only capture normalizes it.
    fn speaker_voltage_peak_over(engine: &mut SceneEngine, n: usize) -> f32 {
        let mut peak = 0.0_f32;
        for _ in 0..n {
            engine.render_quantum();
            peak = engine
                .out
                .as_slice()
                .iter()
                .fold(peak, |p, &volts| p.max(volts.abs()));
        }
        peak
    }

    /// Peak `|host sample|` over the **tail** (quanta `skip..n`) — used when a param is gliding to its
    /// target over the first few blocks and only the settled steady state is meaningful.
    fn peak_tail(engine: &mut SceneEngine, n: usize, skip: usize) -> f32 {
        let mut peak = 0.0_f32;
        for block in 0..n {
            engine.render_quantum();
            if block >= skip {
                peak = engine.host.iter().fold(peak, |p, &s| p.max(s.abs()));
            }
        }
        peak
    }

    /// The scene-built engine starts **silent** and sounds only on [`note_on`](SceneEngine::note_on),
    /// addressed by device id. The browser run proves it is *audible*; this asserts silence-then-output
    /// natively.
    #[test]
    fn scene_engine_silent_until_note_on() {
        let mut engine =
            SceneEngine::from_patch(&canonical_patch()).expect("canonical patch builds");
        let idle = peak_over(&mut engine, 8);
        assert!(
            idle < 0.01,
            "expected near-silence before note_on, got {idle}"
        );

        engine.note_on("synth", NOTE, 100);
        let sounding = peak_over(&mut engine, 32);
        assert!(
            sounding > 0.05,
            "expected audible output after note_on, got {sounding}"
        );
    }

    #[test]
    fn electric_guitar_reaches_the_overdriven_gain_rail() {
        let mut engine = SceneEngine::from_soundfonts(
            &electric_guitar_distortion_patch(),
            vec![default_soundfont_asset()],
        )
        .expect("electric guitar product path builds with its bundled bank");
        // A high-velocity low note is the deliberately overdriven product scenario; it also keeps
        // the rendered waveform deterministic across SoundFont voice allocation details.
        engine.note_on("guitar", 48, 127);

        // The SoundFont source, internal DA, high-impedance instrument output, and 1,000× gain
        // clip the gain stage at ±10 V. The speaker's 10 kΩ input loads its 150 Ω output, so the
        // actual capture tap's predicted rail is 10 × 10_000 / (10_000 + 150) = 9.852216 V.
        // Measure over enough blocks for the converter/capture FIRs to settle.
        let rail_peak = speaker_voltage_peak_over(&mut engine, 64);
        assert!(
            (rail_peak - 10.0 * 10_000.0 / 10_150.0).abs() < 0.001,
            "electric guitar should clip at the speaker-loaded 10 V rail, got {rail_peak} V"
        );
        let captured_peak = peak_over(&mut engine, 16);
        assert!(
            captured_peak >= 0.99,
            "the clipped speaker feed should reach host full scale, got {captured_peak}"
        );
    }

    #[test]
    fn acoustic_guitar_is_audible_only_after_its_air_path_is_micd() {
        let mut engine = SceneEngine::from_soundfonts(
            &acoustic_guitar_micing_patch(),
            vec![default_soundfont_asset()],
        )
        .expect("acoustic guitar micing path builds with its bundled bank");
        engine.note_on("guitar", NOTE, 100);

        let speaker_peak = speaker_voltage_peak_over(&mut engine, 64);
        assert!(
            speaker_peak > 0.01,
            "acoustic guitar pressure should cross the mic into the analog speaker path, got {speaker_peak} V"
        );
        let captured_peak = peak_over(&mut engine, 16);
        assert!(
            captured_peak > 0.005,
            "the mic'd acoustic guitar should produce audible host samples, got {captured_peak}"
        );
    }

    /// Generic `set_param(device, id, value)` reaches the right node: a low LEVEL is clearly quieter
    /// than the default for the same note — so `(device id, param id)` addressing lands on the smoother.
    #[test]
    fn scene_engine_param_setter_scales_output() {
        let mut loud = SceneEngine::from_patch(&canonical_patch()).expect("builds");
        loud.note_on("synth", NOTE, 100);
        let loud_peak = peak_over(&mut loud, 64);

        let mut quiet = SceneEngine::from_patch(&canonical_patch()).expect("builds");
        quiet.set_param("synth", 0, 0.2); // LEVEL (device param 0), glides from the 1.0 default
        quiet.note_on("synth", NOTE, 100);
        let quiet_peak = peak_over(&mut quiet, 64);

        assert!(
            quiet_peak < 0.5 * loud_peak,
            "lower LEVEL should be clearly quieter: quiet {quiet_peak} vs loud {loud_peak}"
        );
    }

    /// `load_patch` hot-swaps the running scene: an engine playing patch A, after loading patch B
    /// (the same chain but with the synth's LEVEL saved at 0), goes silent on the next note — proving
    /// the swap installed B *and* applied B's saved param values, resolved through the new scene.
    #[test]
    fn scene_engine_hot_swaps_to_a_loaded_patch() {
        let mut engine = SceneEngine::from_patch(&canonical_patch()).expect("A builds");
        engine.note_on("synth", NOTE, 100);
        assert!(peak_over(&mut engine, 32) > 0.05, "A should be audible");

        // Patch B: canonical, but the synth's LEVEL (device param 0) saved at 0.
        let mut b = canonical_patch();
        b.devices[0].params = vec![ParamSetting { id: 0, value: 0.0 }];
        engine.queue_patch(&b, Carry::Nothing).expect("B builds");

        engine.render_quantum(); // installs B at this boundary, already at LEVEL=0
        engine.note_on("synth", NOTE, 100); // resolves through B
        let peak = peak_over(&mut engine, 64);
        assert!(
            peak < 0.01,
            "after loading B (LEVEL 0) the voice should be silent, got {peak}"
        );
    }

    /// The canonical patch with the synth's LEVEL (device param 0) saved at `level`.
    fn patch_at_level(level: f32) -> Patch {
        let mut patch = canonical_patch();
        patch.devices[0].params = vec![ParamSetting {
            id: 0,
            value: level,
        }];
        patch
    }

    /// A saved LEVEL of 0 (default 1) is silent from the first block. Gliding in from the default
    /// would let the start of the note through: 5 ms is about two quanta.
    #[test]
    fn saved_values_apply_from_the_first_sample() {
        let mut engine = SceneEngine::from_patch(&patch_at_level(0.0)).expect("builds");
        engine.note_on("synth", NOTE, 100);
        let peak = peak_over(&mut engine, 32);
        assert!(
            peak < 0.01,
            "a scene saved at LEVEL 0 stays silent, got {peak}"
        );
    }

    /// A change made after `queue_patch` and before the quantum that installs it is what plays, with
    /// no glide from the saved value. The last change wins, and a NaN doesn't disturb it.
    #[test]
    fn a_change_during_a_swap_reaches_the_new_scene() {
        let mut engine = SceneEngine::from_patch(&canonical_patch()).expect("builds");
        engine
            .queue_patch(&patch_at_level(1.0), Carry::Nothing)
            .expect("replacement builds");
        engine.set_param("synth", 0, 0.7);
        engine.set_param("synth", 0, 0.0);
        engine.set_param("synth", 0, f32::NAN);
        engine.render_quantum(); // installs
        engine.note_on("synth", NOTE, 100);
        let peak = peak_over(&mut engine, 32);
        assert!(peak < 0.01, "LEVEL 0 set mid-swap must hold, got {peak}");
        assert_eq!(engine.param_drops(), 0);
    }

    /// Once the new scene is live, a change glides again: LEVEL 1 → 0 mid-note still sounds in the
    /// first quantum (2.7 ms of a 5 ms glide) and is silent after it.
    #[test]
    fn live_changes_still_glide_after_a_swap() {
        let mut engine = SceneEngine::from_patch(&canonical_patch()).expect("builds");
        engine
            .queue_patch(&canonical_patch(), Carry::Nothing)
            .expect("builds");
        engine.render_quantum();
        engine.note_on("synth", NOTE, 100);
        let _ = peak_over(&mut engine, 32);

        engine.set_param("synth", 0, 0.0);
        let gliding = speaker_voltage_peak_over(&mut engine, 1);
        assert!(gliding > 0.05, "the change must glide, got {gliding}");
        let settled = peak_tail(&mut engine, 32, 8);
        assert!(settled < 0.01, "and reach silence, got {settled}");
    }

    /// Two 8i6s, each with every param saved, listed so that `power` — the last interface's Power,
    /// which defaults to on — is the final saved value in the patch.
    fn two_interface_patch(power: f32) -> Patch {
        let descriptor = descriptors()
            .into_iter()
            .find(|d| d.type_id == "scarlett_8i6")
            .expect("the 8i6 is in the catalog");
        let interface = |id: &str| {
            let mut device = dev(id, "scarlett_8i6");
            device.params = descriptor
                .params
                .iter()
                .map(|p| ParamSetting {
                    id: p.id,
                    value: match p.id {
                        16 => 1.0, // Combo In 1 → Monitor L
                        205 => power,
                        _ => p.default,
                    },
                })
                .collect();
            device
        };
        Patch {
            devices: vec![
                dev("synth", "synth_voice"),
                dev("spk", "speaker"),
                interface("spare"),
                interface("if"),
            ],
            connections: vec![conn("synth", 0, "if", 0), conn("if", 2, "spk", 0)],
            output: PortRef {
                device: "spk".into(),
                port: 0,
            },
        }
    }

    /// Two 8i6s carry more saved values than the live queue holds, and every one applies: switching
    /// the last interface off in the patch silences it.
    #[test]
    fn a_scene_larger_than_the_param_queue_keeps_every_saved_value() {
        let peak_with_power = |power: f32| {
            let patch = two_interface_patch(power);
            let saved: usize = patch.devices.iter().map(|d| d.params.len()).sum();
            assert!(saved > PARAM_QUEUE_CAP, "only {saved} saved values");
            let mut engine = SceneEngine::from_patch(&patch).expect("builds");
            engine.note_on("synth", NOTE, 100);
            let peak = speaker_voltage_peak_over(&mut engine, 64);
            assert_eq!(engine.param_drops(), 0);
            peak
        };
        let on = peak_with_power(1.0);
        assert!(on > 0.05, "a powered interface passes the note, got {on} V");
        let off = peak_with_power(0.0);
        assert!(off < 1e-3, "Power off must not be dropped, got {off} V");
    }

    /// A live flood past the queue's capacity is counted, never silent.
    #[test]
    fn live_param_overflow_is_counted() {
        let mut patch = canonical_patch();
        patch.devices.push(dev("if1", "scarlett_8i6"));
        patch.devices.push(dev("if2", "scarlett_8i6"));
        let mut engine = SceneEngine::from_patch(&patch).expect("builds");
        for device in ["if1", "if2"] {
            for id in 0..204 {
                engine.set_param(device, id, 0.0); // 408 ungrouped params, one handle each
            }
        }
        assert_eq!(engine.param_drops() as usize, 408 - PARAM_QUEUE_CAP);
    }

    /// Regression: after a hot-swap **deep into a session**, a note must fire *promptly* on the fresh
    /// schedule: the note-stamping clock and the schedule's must agree across the swap. Renders
    /// ~50 blocks first, so a clock that restarted would defer the note far past the measured window.
    #[test]
    fn scene_engine_note_fires_promptly_after_deep_swap() {
        let mut engine = SceneEngine::from_patch(&canonical_patch()).expect("builds");
        let _ = peak_over(&mut engine, 50); // advance well past block 0

        engine
            .queue_patch(&canonical_patch(), Carry::Nothing)
            .expect("reload builds");
        engine.render_quantum(); // fades out
        engine.render_quantum(); // installs the fresh scene
        engine.note_on("synth", NOTE, 100);

        // Audible within a handful of blocks (past the FIR latency) — not delayed by the ~50 elapsed.
        let prompt = peak_over(&mut engine, 12);
        assert!(
            prompt > 0.05,
            "note should fire promptly after a deep-session swap, got {prompt}"
        );
    }

    /// Reloading a scene leaves a working engine: after a no-op reload of the same patch (fresh
    /// schedule, zeroed node state), a new note is still audible — the swap doesn't wedge the engine.
    #[test]
    fn scene_engine_reload_keeps_engine_alive() {
        let mut engine = SceneEngine::from_patch(&canonical_patch()).expect("builds");
        engine
            .queue_patch(&canonical_patch(), Carry::Nothing)
            .expect("reload builds");
        engine.render_quantum(); // installs the fresh scene
        engine.note_on("synth", NOTE, 100);
        assert!(
            peak_over(&mut engine, 32) > 0.05,
            "engine still sounds after a reload"
        );
    }

    #[test]
    fn initial_soundfont_bundle_survives_schedule_rebuilds() {
        let mut engine =
            SceneEngine::from_soundfonts(&canonical_patch(), vec![default_soundfont_asset()])
                .expect("the initial asset bundle parses before the first scene builds");
        assert!(engine.soundfonts.get("tim_gm_6mb").is_some());

        engine
            .queue_patch(&canonical_patch(), Carry::Nothing)
            .expect("a rebuild borrows the persistent cache");
        engine.render_quantum();
        assert!(
            engine.soundfonts.get("tim_gm_6mb").is_some(),
            "schedule replacement must not discard the cached parsed bank"
        );
    }

    #[test]
    fn malformed_initial_soundfont_fails_before_a_scene_is_constructed() {
        let err = match SceneEngine::from_soundfonts(
            &canonical_patch(),
            vec![SoundFontAsset {
                id: "tim_gm_6mb".into(),
                bytes: b"not a soundfont".to_vec(),
            }],
        ) {
            Err(err) => err,
            Ok(_) => panic!("malformed asset must reject initial construction"),
        };
        assert!(matches!(
            err,
            BuildError::Asset(AssetBuildError::InvalidSoundFont { .. })
        ));
    }

    /// The event-drop health counter still holds: flooding past the queue capacity drops
    /// and counts the excess — never a panic — and the running total doesn't move once drained.
    #[test]
    fn scene_engine_counts_dropped_events_under_a_flood() {
        let mut engine = SceneEngine::from_patch(&canonical_patch()).expect("builds");
        for _ in 0..(EVENT_QUEUE_CAP + 10) {
            engine.note_on("synth", NOTE, 100);
        }
        assert_eq!(engine.event_drops(), 10);
        assert_eq!(
            engine.param_drops(),
            0,
            "params never overflow (latest-wins)"
        );

        engine.render_quantum();
        engine.note_on("synth", NOTE, 100);
        assert_eq!(
            engine.event_drops(),
            10,
            "no new drop once the queue has drained"
        );
    }

    /// The signal-path latency for the canonical chain is the three matched 161-tap converter FIRs
    /// (AD decimator + DA interpolator + capture decimator). Hand calc: each contributes
    /// (161 − 1)/2 = 80 analog samples ⇒ 240 total / 384 000 Hz = 0.625 ms.
    #[test]
    fn scene_engine_reports_signal_path_latency() {
        let engine = SceneEngine::from_patch(&canonical_patch()).expect("builds");
        assert!(
            (engine.signal_path_latency_ms() - 0.625).abs() < 1e-6,
            "expected 0.625 ms, got {}",
            engine.signal_path_latency_ms()
        );
    }

    /// A queued scene reports its own latency before any render installs it. Hand calc: a lone synth
    /// has only the capture decimator, 80 / 384 000 Hz = 0.208333 ms; the queued canonical chain has
    /// three FIRs = 0.625 ms.
    #[test]
    fn queued_scene_reports_its_latency_before_install() {
        let lone_synth = Patch {
            devices: vec![dev("synth", "synth_voice")],
            connections: vec![],
            output: PortRef {
                device: "synth".into(),
                port: 0,
            },
        };
        let mut engine = SceneEngine::from_patch(&lone_synth).expect("builds");
        assert!(engine.pending_signal_path_latency_ms().is_none());

        engine
            .queue_patch(&canonical_patch(), Carry::Nothing)
            .expect("builds");
        let pending = engine
            .pending_signal_path_latency_ms()
            .expect("a scene is queued");
        assert!((pending - 0.625).abs() < 1e-6, "got {pending}");
        let live = engine.signal_path_latency_ms();
        assert!((live - 0.208_333).abs() < 1e-6, "got {live}");

        engine.render_quantum(); // nothing has sounded yet, so it installs at once
        assert!(engine.pending_signal_path_latency_ms().is_none());
        assert!((engine.signal_path_latency_ms() - 0.625).abs() < 1e-6);
    }

    /// The exposed buffer geometry is the pinned config, and the pointer is real — the contract JS
    /// relies on to size and place its `Float32Array` view.
    #[test]
    fn scene_engine_exposes_block_geometry() {
        let engine = SceneEngine::from_patch(&canonical_patch()).expect("builds");
        assert_eq!(engine.out_len(), 128); // 1024 / 8
        assert_eq!(engine.host_rate_hz(), 48_000.0);
        assert!(!engine.out_ptr().is_null());
    }

    /// The playable loop that closes through a DAW `computer` (8×6 USB, default 1 track): synth → 8i6
    /// → computer (loopback) → 8i6 monitor → speaker. The computer is the scene's DAW; the synth and
    /// interface are not — the fixture for the `SceneEngine` DAW-seam tests.
    fn daw_loop_patch() -> Patch {
        let computer = DeviceInstance {
            id: "computer".into(),
            type_id: "computer".into(),
            params: vec![],
            config: vec![
                ConfigSetting {
                    key: "usb_sends".into(),
                    value: 8.0,
                },
                ConfigSetting {
                    key: "usb_returns".into(),
                    value: 6.0,
                },
            ],
        };
        Patch {
            devices: vec![
                dev("synth", "synth_voice"),
                dev("if", "scarlett_8i6"),
                computer,
                dev("spk", "speaker"),
            ],
            connections: vec![
                conn("synth", 0, "if", 0),
                conn("if", 0, "computer", 0),
                conn("computer", 0, "if", 7),
                conn("if", 2, "spk", 0),
            ],
            output: PortRef {
                device: "spk".into(),
                port: 0,
            },
        }
    }

    /// The DAW control seam by device id: the transport rolls/stops/seeks and gates recording, the
    /// playhead advances one digital block (128 = 1024/8) per rendered quantum, and the byte streams
    /// forward to the recorder — all through `device → node → daw()`.
    #[test]
    fn scene_engine_drives_the_daw_transport_and_streams() {
        let mut engine = SceneEngine::from_patch(&daw_loop_patch()).expect("the DAW loop builds");

        // Boots stopped at 0.
        assert_eq!(engine.playhead("computer"), 0.0);
        assert!(!engine.is_rolling("computer"));
        assert!(!engine.is_recording("computer"));

        // Play, then a rendered quantum advances the playhead one digital block.
        engine.transport_play("computer");
        assert!(engine.is_rolling("computer"));
        engine.render_quantum();
        assert_eq!(
            engine.playhead("computer"),
            128.0,
            "1024 analog / M=8 = 128 digital"
        );

        // Record-enable is independent of rolling (the overdub gate).
        engine.transport_record_enable("computer", true);
        assert!(engine.is_recording("computer"));

        // Seek repositions precisely (stopped, so it holds).
        engine.transport_stop("computer");
        engine.transport_seek("computer", 5000.0);
        assert_eq!(engine.playhead("computer"), 5000.0);

        // The byte streams forward: feeding a playback chunk to a real track is accepted; draining an
        // idle record stream is empty; the track controls are no-ops that don't panic.
        engine.set_track_input("computer", 0, 3);
        engine.set_track_armed("computer", 0, true);
        engine.set_track_monitoring("computer", 0, false);
        engine.set_track_level("computer", 0, 0.5);
        let take: Vec<u8> = [0.1_f32, 0.2, 0.3]
            .iter()
            .flat_map(|s| s.to_le_bytes())
            .collect();
        assert!(
            engine.feed_playback("computer", 0, &take),
            "the chunk fits the playback ring"
        );
        assert_eq!(
            engine.drain_record("computer", 0),
            0,
            "nothing recorded yet"
        );
    }

    /// `track_count` reports the DAW's track count by device id (0 for a non-DAW), and the WAV codec
    /// bridge round-trips samples bit-exactly — the host's byte-storage seam (sim owns the format).
    #[test]
    fn track_count_and_wav_codec_bridge() {
        let mut engine = SceneEngine::from_patch(&daw_loop_patch()).expect("builds");
        assert_eq!(
            engine.track_count("computer"),
            1,
            "default computer = 1 track"
        );
        assert_eq!(engine.track_count("synth"), 0, "a non-DAW has no tracks");

        assert_eq!(wav_header_len(), 44);
        let samples = [0.0_f32, 0.5, -0.5, 1.0];
        let wav = encode_wav(&samples, 48_000, 1);
        assert_eq!(wav.len(), 44 + samples.len() * 4, "header + f32 frames");
        let decoded = decode_wav(&wav).expect("valid WAV");
        assert_eq!(decoded.samples(), samples);
        assert_eq!(decoded.sample_rate_hz(), 48_000);
        assert_eq!(decoded.channels(), 1);

        // A streaming header declares its PCM length; the host patches it at stop.
        let header = wav_header(48_000, 1, (samples.len() * 4) as u32);
        assert_eq!(
            &header[..44],
            &wav[..44],
            "streaming header == one-shot header"
        );
        // (Decode's error path builds a `JsValue`, unavailable off wasm32 — foreign-byte rejection is
        // covered by `engine`'s own `wav` tests and exercised in-browser.)
    }

    /// The DAW seam is total on a non-DAW device (or unknown id): every op is a no-op, getters read
    /// their zero/false, `feed_playback` reports not-stored, and `drain_record` is empty — never a panic.
    #[test]
    fn scene_engine_daw_seam_is_inert_on_non_daw_devices() {
        let mut engine = SceneEngine::from_patch(&daw_loop_patch()).expect("builds");

        for id in ["synth", "if", "nope"] {
            engine.transport_play(id); // no-op
            engine.set_track_level(id, 0, 0.5); // no-op
            assert_eq!(engine.playhead(id), 0.0, "{id} has no playhead");
            assert!(!engine.is_rolling(id), "{id} never rolls");
            assert!(!engine.is_recording(id));
            assert!(
                !engine.feed_playback(id, 0, &[0, 0, 0, 0]),
                "{id} stores nothing"
            );
            assert_eq!(engine.drain_record(id, 0), 0, "{id} drains nothing");
        }
        // The real DAW is unaffected by the inert calls on its neighbours.
        assert!(!engine.is_rolling("computer"));
    }

    /// A canonical patch with a `vu_meter` inline (`synth → vu → ad → da → spk`), tapped at the
    /// speaker.
    fn metered_patch() -> Patch {
        Patch {
            devices: vec![
                dev("synth", "synth_voice"),
                dev("vu", "vu_meter"),
                dev("ad", "ad_converter"),
                dev("da", "da_converter"),
                dev("spk", "speaker"),
            ],
            connections: vec![
                conn("synth", 0, "vu", 0),
                conn("vu", 0, "ad", 0),
                conn("ad", 0, "da", 0),
                conn("da", 0, "spk", 0),
            ],
            output: PortRef {
                device: "spk".into(),
                port: 0,
            },
        }
    }

    /// The VU device's VU reading (readout 0) from the current snapshot.
    fn vu_reading(engine: &SceneEngine) -> f32 {
        engine
            .readout_readings()
            .into_iter()
            .find(|(d, _)| d == "vu")
            .expect("vu device present in the snapshot")
            .1[0]
    }

    /// The node→host lane surfaced through `SceneEngine`: a `VuMeter` reads near its floor while idle,
    /// then climbs well above it once a note has played and the ~300 ms ballistics settle — a live
    /// reading addressed by `(device, id)`, moving with the signal.
    #[test]
    fn scene_engine_reports_meter_readings() {
        let mut engine = SceneEngine::from_patch(&metered_patch()).expect("metered patch builds");

        for _ in 0..8 {
            engine.render_quantum();
        }
        let idle = vu_reading(&engine);
        assert!(idle < -40.0, "idle VU sits near its floor, got {idle}");

        engine.note_on("synth", NOTE, 100);
        for _ in 0..600 {
            // ~1.6 s, well past the 300 ms VU ballistics
            engine.render_quantum();
        }
        let sounding = vu_reading(&engine);
        assert!(
            sounding > -20.0,
            "VU should climb with signal, got {sounding}"
        );
    }
}
