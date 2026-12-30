//! Compiling a [`Graph`] into a runnable [`Schedule`], and running it.
//!
//! [`compile`] is the one fallible, allocating gate: it validates the graph, topologically
//! orders it, allocates every buffer from a pool, and bakes each connection's local solve
//! into an [`EdgeTransform`]. [`Schedule::process`] is then the hot path — it only reads and
//! writes those pre-allocated buffers, never allocating, panicking, or blocking.
//!
//! ## Buffers: two pools, no aliasing, no `unsafe`
//! Voltage lives in two pools — one buffer per node **output conductor**, one per node **input
//! conductor** (an unbalanced port owns one, a balanced port two: V+ then V−). A node writes its
//! open-circuit output into the output pool; an [`EdgeTransform`] reads an output buffer, applies
//! the connection's gain and cable rolloff, and writes the result into an input buffer; the
//! consuming node reads the input pool. A balanced edge runs one transform per conductor. Because
//! a node's conductors occupy a *contiguous range* of their pool, a step borrows `&input_pool[..]`
//! and `&mut output_pool[..]` — two different `Vec`s — so the disjointness the borrow checker
//! needs is structural, and the whole loop is safe and allocation-free.
//!
//! ## The connection seam
//! An [`EdgeTransform`] is *currently* a constant resistive gain plus an optional cable
//! one-pole — the exact, complete model while there's at most one reactive element on an edge.
//! It's deliberately a struct behind a constructor and a single `process` entry,
//! **not** a contract: a reactive source later makes an edge a 2nd-order transfer function
//! depending on both endpoints, which generalizes the representation without touching callers.
//!
//! ## Unbalanced into balanced (the grounding edge)
//! A **1-conductor** analog output may feed a **2-conductor** balanced input — the honest model of
//! a TS plug seated in a combo/TRS jack, whose sleeve **grounds the cold pin**. The hot leg
//! (conductor 0) gets the normal baked transform, and because the differential divider gain is the
//! same `Zin/(Zout+Rc+Zin)` formula an unbalanced source keeps its *exact* 1→1 gain; the cold leg
//! (conductor 1) is baked to a constant **0 V** (`gain = 0`), yet still fully overwritten every
//! block (the schedule contract — nothing reads stale data). Coupled interference lands on the
//! **hot leg only**: the cold pin is shorted to ground at the receiver, so no wire brings it a
//! matching copy and the downstream difference passes hum/pickup in full. Rejection needs a line
//! that is balanced at both ends, not just a balanced input. The reverse (a 2-conductor output into
//! a 1-conductor input) has no grounding-plug physics and stays a [`CompileError`].
//!
//! *Not modeled:* a lead wired **pseudo-balanced** — two-core cable, with the cold wire tied to
//! ground at the *source* end and run separately to the receiver's cold pin. There the cold wire
//! picks up interference alongside the hot one, so a balanced input rejects much of it.
//!
//! ## Phantom power: the compile-time DC operating point
//! `compile` also resolves the **phantom DC bias network** (the superposition split): where
//! an output port declaring a [`phantom_load`](crate::Node::phantom_load) faces a consumer input
//! declaring an **engaged** [`phantom_supply`](crate::Node::phantom_supply), the DC operating
//! point is solved once — the same local divider as the audio solve, over the supply's common-mode
//! feed, the edge's cable R, and the load — and delivered to the producer via
//! [`resolve_phantom`](crate::Node::resolve_phantom). The network is linear and static
//! (superposition, stationarity), so solving it here rather than per-sample is exact; the hot path
//! carries only the resulting pedestal as ordinary volts. Every load port is resolved explicitly
//! (0 V when unfed); one load fanned into several engaged supplies is rejected
//! ([`CompileError::PhantomFanIn`]).

mod events;
mod handover;
mod hum;
mod latency;
mod topo;

pub use events::{EventInputId, EventQueue};
pub use handover::{Continuity, Handover};

use hum::HumGen;

use crate::electrical::{InputZ, Ohms, OnePole, fan_out_gains};
use crate::graph::{Edge, Graph, NodeId};
use crate::node::{Lifted, Node};
use crate::noise::NoiseDensity;
use crate::param::{ParamHandle, ParamId, ParamQueue, Params, Smoother, smooth_samples};
use crate::port::{AcousticFace, DigitalFace, EventFace};
use crate::readout::{ReadoutHandle, ReadoutId};
use crate::rng::Rng;
use crate::signal::{
    AnalogRate, ClockDomainId, Domain, EventBuffer, Lane, PressureBuffer, SampleBuffer, TimedEvent,
    VoltageBuffer, Volts,
};
use core::fmt;

/// Salt mixed into the compile seed to derive the **edge** pickup root, keeping it independent of
/// the per-node noise streams so adding cable pickup never perturbs a node's noise realization.
const EDGE_SEED_SALT: u64 = 0xED9E_5EED_ED9E_5EED;

/// Why a [`Graph`] could not be compiled. All structural — caught here, never on the hot path.
///
/// (`PartialEq` but not `Eq`: some variants carry `f64` rates, so equality is structural-with-floats
/// — fine for the exact, non-NaN values these errors report.)
#[derive(Debug, Clone, PartialEq)]
pub enum CompileError {
    /// No output tap was designated (see [`Graph::set_output`](crate::Graph::set_output)).
    NoOutput,
    /// A referenced node index does not exist in the graph.
    NodeOutOfRange { node: usize },
    /// An output port index is past the node's output count.
    OutputPortOutOfRange { node: usize, port: usize },
    /// An input port index is past the node's input count.
    InputPortOutOfRange { node: usize, port: usize },
    /// The output tap is a digital, acoustic or event port. The schedule renders the tap as volts, so
    /// it must be an analog output.
    OutputTapNotAnalog { node: usize, port: usize },
    /// Two connections target the same input port — fan-in is modeled by a node with several
    /// input ports, not by two edges into one.
    InputAlreadyConnected { node: usize, port: usize },
    /// An output port and the input port it feeds declare different **lane counts** — either an analog
    /// conductor mismatch (a balanced output into an unbalanced input) or a digital **channel-count**
    /// mismatch (e.g. an 8-channel USB send into a 2-channel return). Lane count unifies conductors
    /// (analog) and channels (digital), so one check covers both. Match the counts, or insert an
    /// adapter/mux (not modeled) — cross-count connections aren't bridged on a wire. The **one**
    /// exception is an analog **1-conductor output into a 2-conductor (balanced) input**, which is
    /// legal (the module docs' grounding edge — a TS plug in a combo jack); the reverse still errors.
    LaneCountMismatch {
        from_node: usize,
        from_port: usize,
        to_node: usize,
        to_port: usize,
    },
    /// An edge connects two ports of different carrier domains (e.g. analog into digital). No
    /// physics bridges domains on a wire — only a converter node does, internally — so the edge
    /// is rejected rather than guessed.
    DomainMismatch {
        from_node: usize,
        from_port: usize,
        to_node: usize,
        to_port: usize,
    },
    /// A converter's digital sample rate does not integer-divide the analog rate, so its
    /// decimation factor `M` isn't a whole number. An integer ratio is required; arbitrary ratios
    /// would need a fractional resampler (not yet modeled).
    RateIndivisible {
        node: usize,
        analog_hz: f64,
        digital_hz: f64,
    },
    /// A digital port runs **at** the analog rate (`M = 1`). A converter's filter cuts off at its own
    /// Nyquist, which must lie below the analog Nyquist, so `M` must be at least 2.
    NotOversampled { node: usize, rate_hz: f64 },
    /// The block length is not a multiple of a converter's decimation factor `M`, so a block
    /// would not hold a whole number of digital samples.
    BlockLenIndivisible {
        node: usize,
        block_len: usize,
        factor: usize,
    },
    /// A digital edge connects two different sample rates — a clock crossing that needs a
    /// sample-rate converter, not yet modeled.
    ClockCrossingUnsupported { from_node: usize, to_node: usize },
    /// An output port's declared phantom **load** fans out into more than one **engaged** supply.
    /// Two feed networks biasing one load in parallel is a real (if weird) circuit, but resolving
    /// it is deferred — rejected legibly rather than solved wrong. One engaged supply among
    /// passive / non-supplying / disengaged consumers resolves fine.
    PhantomFanIn { node: usize, port: usize },
    /// The graph has a cycle the schedule **cannot** break: no **digital or acoustic** edge on the loop
    /// can carry the block of round-trip latency that would cut it (an all-analog feedback loop). The
    /// local-solve engine has no feedback paths to resolve. A cycle containing a digital or acoustic
    /// edge is instead broken automatically at compile (that edge is delayed — the acoustic air hop
    /// preferred, as it physically carries the latency), so it never reaches here.
    Cycle,
}

impl fmt::Display for CompileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoOutput => write!(f, "no output tap was set on the graph"),
            Self::NodeOutOfRange { node } => write!(f, "node {node} does not exist"),
            Self::OutputPortOutOfRange { node, port } => {
                write!(f, "node {node} has no output port {port}")
            }
            Self::InputPortOutOfRange { node, port } => {
                write!(f, "node {node} has no input port {port}")
            }
            Self::OutputTapNotAnalog { node, port } => write!(
                f,
                "the output tap, node {node} output port {port}, is not an analog output"
            ),
            Self::InputAlreadyConnected { node, port } => {
                write!(f, "node {node} input port {port} is already connected")
            }
            Self::LaneCountMismatch {
                from_node,
                from_port,
                to_node,
                to_port,
            } => write!(
                f,
                "node {from_node} output port {from_port} and node {to_node} input port \
                 {to_port} have different lane counts (a balanced-vs-unbalanced analog mismatch, \
                 or mismatched digital channel counts)"
            ),
            Self::DomainMismatch {
                from_node,
                from_port,
                to_node,
                to_port,
            } => write!(
                f,
                "node {from_node} output port {from_port} and node {to_node} input port \
                 {to_port} are different carrier domains (analog vs. digital) — only a converter \
                 bridges domains"
            ),
            Self::RateIndivisible {
                node,
                analog_hz,
                digital_hz,
            } => write!(
                f,
                "node {node}'s digital rate {digital_hz} Hz does not integer-divide the analog \
                 rate {analog_hz} Hz"
            ),
            Self::NotOversampled { node, rate_hz } => write!(
                f,
                "node {node}'s digital rate equals the analog rate, {rate_hz} Hz; the analog rate \
                 must be at least twice the digital rate"
            ),
            Self::BlockLenIndivisible {
                node,
                block_len,
                factor,
            } => write!(
                f,
                "block length {block_len} is not a multiple of node {node}'s decimation factor \
                 {factor}"
            ),
            Self::ClockCrossingUnsupported { from_node, to_node } => write!(
                f,
                "digital edge from node {from_node} to node {to_node} crosses sample rates; \
                 sample-rate conversion is not yet modeled"
            ),
            Self::PhantomFanIn { node, port } => write!(
                f,
                "node {node} output port {port} declares a phantom load fed by more than one \
                 engaged supply; multi-supply resolution is not modeled"
            ),
            Self::Cycle => write!(
                f,
                "the graph has an unbreakable cycle (analog feedback with no digital or acoustic link \
                 to carry latency)"
            ),
        }
    }
}

impl std::error::Error for CompileError {}

/// A connection's baked local solve: scale by a constant gain, then (if cabled) the one-pole
/// treble rolloff, then (if the cable couples it) add interference — broadband pickup and/or
/// ground-loop hum. See the module docs on why this is a struct, not a fixed contract.
struct EdgeTransform {
    gain: f32,
    lowpass: Option<OnePole>,
    /// Per-conductor interference stream + per-sample σ. Every driven conductor of one edge holds an
    /// **identically-seeded** clone, so they draw the *same* sequence: on a balanced line the pickup
    /// is common-mode (equal on V+ and V−) and cancels at the receiver, while an unbalanced line
    /// passes it. `None` on a grounded cold leg.
    pickup: Option<(Rng, f32)>,
    /// Ground-loop hum, identical on every driven conductor of the edge — common-mode, like pickup.
    /// `None` on a grounded cold leg.
    hum: Option<HumGen>,
}

impl EdgeTransform {
    /// Map a source's open-circuit block (`src`) to a receiver's input block (`dst`). Hot
    /// path: no allocation, no panic. `dst` is fully overwritten (each input has ≤1 edge).
    fn process(&mut self, src: &[f32], dst: &mut [f32]) {
        for (d, &s) in dst.iter_mut().zip(src) {
            *d = s * self.gain;
        }
        if let Some(lp) = &mut self.lowpass {
            lp.process_slice(dst);
        }
        if let Some((rng, sigma)) = &mut self.pickup {
            // Coupled onto the wire after the divider; broadband, so one Gaussian draw per sample.
            for d in dst.iter_mut() {
                *d += rng.next_gaussian() * *sigma;
            }
        }
        if let Some(hum) = &mut self.hum {
            for d in dst.iter_mut() {
                *d += hum.step();
            }
        }
    }
}

/// A connection's baked behavior, by domain. Analog edges carry the electrical solve; digital
/// edges are a same-clock-domain sample copy. (A digital edge across *different* clock domains is
/// a resample — not yet modeled; `compile` rejects it.)
enum EdgeKind {
    /// Acoustic: copy sound pressure src → dst. Air is ideal — a unity copy, no divider, no cable
    /// rolloff (the acoustic peer of [`DigitalRoute`](Self::DigitalRoute), at the analog rate).
    AcousticRoute,
    /// Analog: scale by the divider gain, optional cable rolloff, optional coupled interference.
    Analog(EdgeTransform),
    /// Digital audio: copy samples src → dst within one clock domain.
    DigitalRoute,
    /// Control events: copy the sparse event list src → dst (no electrical solve, no clock).
    EventRoute,
}

/// One instruction in the schedule, in execution order.
enum Step {
    /// Run a node: read its contiguous input-pool range, write its output-pool range.
    Node {
        node: usize,
        in_start: usize,
        in_len: usize,
        out_start: usize,
        out_len: usize,
    },
    /// Run a connection: read output-pool lane `src`, write input-pool lane `dst`.
    Edge {
        src: usize,
        dst: usize,
        kind: EdgeKind,
    },
}

/// The solved phantom DC operating point at one output port that declares a load. Kept after `compile`
/// so a node taken over from another schedule can be told its new wiring's truth.
struct PhantomPoint {
    node: usize,
    port: usize,
    volts: Volts,
}

/// An **open** event input — an event-domain input port with no incoming edge, so the external
/// [`EventQueue`] may feed it. Records its `(node, port)` identity (for
/// [`Schedule::event_input`] resolution) and its `lane` in `input_pool` (the delivery target).
struct EventInputSlot {
    node: usize,
    port: usize,
    lane: usize,
}

/// A compiled, runnable patch: nodes, the buffer pools, and the ordered step list.
///
/// Produced by [`compile`]; driven by [`process`](Self::process) one block at a time. Owns its
/// nodes (with their state) and every buffer, so running it touches no shared state and
/// allocates nothing.
pub struct Schedule {
    nodes: Vec<Box<dyn Node>>,
    input_pool: Vec<Lane>,
    output_pool: Vec<Lane>,
    /// Copies for **delayed** edges, run **before** `steps` each block. Because they read the
    /// producer's *persistent* `output_pool` buffer before that producer runs (overwrites it) this
    /// block, they deliver **last block's** value — one block of latency. This is how a round-trip
    /// loop is served without a same-block feedback solve; the delayed edges are cut from the topo
    /// sort, so `steps` stays a strict DAG.
    delayed_steps: Vec<Step>,
    steps: Vec<Step>,
    /// The phantom operating point of every output port that declares a load.
    phantom: Vec<PhantomPoint>,
    /// Index into `output_pool` of the designated output tap.
    out_buf: usize,
    block_len: usize,
    /// Event-domain input ports the host can feed (those without an incoming edge), for resolving
    /// [`event_input`](Self::event_input) and clearing each block.
    event_inputs: Vec<EventInputSlot>,
    /// Absolute sample position of the next block's first sample — the clock external events are
    /// timestamped against. Starts at 0 and advances by `block_len` each processed block.
    sample_pos: u64,
    /// One de-zipper [`Smoother`] per declared control param, flat and contiguous by node;
    /// node `n`'s params are `param_store[param_base[n] .. param_base[n] + param_count[n]]`.
    param_store: Vec<Smoother>,
    /// Start index of each node's param run in `param_store`.
    param_base: Vec<usize>,
    /// Number of params each node declared (its run length in `param_store`).
    param_count: Vec<usize>,
    /// One scalar slot per declared readout, flat and contiguous by node (mirrors `param_store`):
    /// node `n`'s readouts are `readout_store[readout_base[n] .. + readout_count[n]]`. Refreshed
    /// once per block from each node's [`read_readouts`](crate::Node::read_readouts) — the node→host
    /// lane the host polls via [`readout_value`](Self::readout_value).
    readout_store: Vec<f32>,
    /// Start index of each node's readout run in `readout_store`.
    readout_base: Vec<usize>,
    /// Number of readouts each node declared (its run length in `readout_store`).
    readout_count: Vec<usize>,
    /// The baked resistive **loading gain** of each edge, indexed by graph edge order (the order
    /// edges were added to the [`Graph`]); `None` for a digital/event edge, which has no resistive
    /// loading. This is the divider ratio `Zin/(Zout + Zcable + Zin)` (fan-out aware) — the DC part
    /// of the connection's attenuation, i.e. its **loading loss** as a linear gain. Read off the hot
    /// path by [`edge_gain`](Self::edge_gain) (`20·log10` of it is the loss in dB).
    edge_gains: Vec<Option<f32>>,
    /// Latency of the longest path to the output tap, in analog-rate samples (see
    /// [`group_delay_samples`](Self::group_delay_samples)).
    group_delay: f64,
}

impl Schedule {
    /// The fixed block length every buffer is sized to. [`process`](Self::process) fills this
    /// many samples.
    pub fn block_len(&self) -> usize {
        self.block_len
    }

    /// The signal-path latency to the output tap in **analog-rate samples**: the longest path from
    /// where sound enters the graph, adding each node's
    /// [`group_delay_samples`](crate::Node::group_delay_samples) (the converter FIRs; most nodes add
    /// 0) and one block per delayed edge. Parallel branches don't add up, and a path never enters the
    /// same input port twice, so a lap of a feedback loop adds nothing. A cross path does count: with
    /// two miked monitors, one mic's sound also reaches the other mic through a monitor. Off the hot
    /// path: it is worked out once by [`compile`].
    #[must_use]
    pub fn group_delay_samples(&self) -> f64 {
        self.group_delay
    }

    /// Resolve an **open** event input port — an event-domain input with no incoming edge — to a
    /// handle the host can push external events to (see [`EventQueue`]). Returns `None` if the port
    /// isn't an open event input (it's analog/digital, out of range, or fed by an edge — an
    /// edge-driven event input is filled by the graph, not the host). Off the hot path.
    #[must_use]
    pub fn event_input(&self, node: NodeId, port: usize) -> Option<EventInputId> {
        self.event_inputs
            .iter()
            .find(|s| s.node == node.0 && s.port == port)
            .map(|s| EventInputId(s.lane))
    }

    /// Resolve a node's declared control parameter to a handle the host can drive (see
    /// [`ParamQueue`]). Returns `None` if the node or param id is out of range. Off the hot path.
    #[must_use]
    pub fn param(&self, node: NodeId, id: ParamId) -> Option<ParamHandle> {
        let base = *self.param_base.get(node.0)?;
        if (id.0 as usize) < self.param_count[node.0] {
            Some(ParamHandle(base + id.0 as usize))
        } else {
            None
        }
    }

    /// Put a parameter **at** `value` (clamped to its declared range) with no glide, for the value a
    /// scene starts from. A live change goes through a [`ParamQueue`] instead, which de-zippers it.
    /// A non-finite value or a foreign handle is ignored. Off the hot path.
    pub fn reset_param(&mut self, handle: ParamHandle, value: f32) {
        if let Some(smoother) = self.param_store.get_mut(handle.0) {
            smoother.reset(value);
        }
    }

    /// Resolve a node's declared [`readout`](crate::Node::readouts) to a handle the host can poll
    /// (see [`ReadoutHandle`]). Returns `None` if the node or readout id is out of range. Off the hot
    /// path — the mirror of [`param`](Self::param) for the node→host lane.
    #[must_use]
    pub fn readout(&self, node: NodeId, id: ReadoutId) -> Option<ReadoutHandle> {
        let base = *self.readout_base.get(node.0)?;
        if (id.0 as usize) < self.readout_count[node.0] {
            Some(ReadoutHandle(base + id.0 as usize))
        } else {
            None
        }
    }

    /// A node by its [`NodeId`], mutable — the escape hatch to a node's own control surface (e.g. a
    /// DAW recorder's [`daw`](crate::Node::daw)) for state the schedule's param/event/readout stores
    /// don't hold. `None` if the id is out of range. Node ids survive `compile` unchanged (lifting
    /// preserves each node's index), so a [`NodeId`] from graph construction still addresses the same
    /// node here. Off the hot path — a host gesture between blocks, never `process`.
    #[must_use]
    pub fn node_mut(&mut self, node: NodeId) -> Option<&mut (dyn Node + 'static)> {
        self.nodes.get_mut(node.0).map(Box::as_mut)
    }

    /// The latest snapshot value for `handle` — the reading from the most recently processed block —
    /// or `None` if the handle is foreign / out of range. Off the hot path: the host polls it after
    /// [`process_io`](Self::process_io). Total over a stale handle, like the param/event drains.
    #[must_use]
    pub fn readout_value(&self, handle: ReadoutHandle) -> Option<f32> {
        self.readout_store.get(handle.0).copied()
    }

    /// The baked resistive **loading gain** of edge `edge_index` (in graph edge order), or `None` if
    /// the index is out of range or the edge is digital/event (no resistive loading). It's the
    /// divider ratio the connection applies (fan-out aware); `20·log10` of it is the edge's
    /// **loading loss** in dB. Off the hot path — read once after `compile` to report signal-chain
    /// levels; the frequency-dependent cable rolloff is a separate effect, not folded in here.
    #[must_use]
    pub fn edge_gain(&self, edge_index: usize) -> Option<f32> {
        self.edge_gains.get(edge_index).copied().flatten()
    }

    /// Process one block with no external input — the convenience for offline renders and chains
    /// driven entirely from within the graph. See [`process_io`](Self::process_io).
    ///
    /// Writes `min(out.len(), block_len)` samples; size `out` to [`block_len`](Self::block_len).
    pub fn process(&mut self, out: &mut VoltageBuffer) {
        // Zero-capacity queues allocate nothing and drain to nothing — the hot path is identical to
        // the full path with no pending input.
        let mut no_params = ParamQueue::with_capacity(0);
        let mut no_events = EventQueue::with_capacity(0);
        self.process_io(out, &mut no_params, &mut no_events);
    }

    /// Process one block delivering only `events` (no param changes). See [`process_io`](Self::process_io).
    pub fn process_with_events(&mut self, out: &mut VoltageBuffer, events: &mut EventQueue) {
        let mut no_params = ParamQueue::with_capacity(0);
        self.process_io(out, &mut no_params, events);
    }

    /// Process one block applying only `params` (no events). See [`process_io`](Self::process_io).
    pub fn process_with_params(&mut self, out: &mut VoltageBuffer, params: &mut ParamQueue) {
        let mut no_events = EventQueue::with_capacity(0);
        self.process_io(out, params, &mut no_events);
    }

    /// Process one block: apply pending control-param targets and deliver due events, run every
    /// step, advance the param de-zippers, and copy the designated output tap into `out`. Hot path
    /// — zero allocation, no panic, no locks.
    ///
    /// `params` are applied latest-wins as new glide targets; each node then reads its
    /// **within-block-ramped** values during `process`. `events` due in
    /// `[sample_pos, sample_pos + block_len)` land at their block-relative offsets (a late event
    /// clamps to offset 0); later events stay queued. `sample_pos` then advances one block.
    ///
    /// Writes `min(out.len(), block_len)` samples; size `out` to [`block_len`](Self::block_len).
    pub fn process_io(
        &mut self,
        out: &mut VoltageBuffer,
        params: &mut ParamQueue,
        events: &mut EventQueue,
    ) {
        let blk = self.block_len;
        let block_len = blk as u64;
        let pos = self.sample_pos;
        let end = pos + block_len;

        // Apply pending param targets (latest-wins) — each re-aims its smoother's glide. The handle
        // comes from the external queue (the cross-thread seam), so index defensively: a stale or
        // foreign handle is skipped, never a panic — `process` must be total on the audio thread.
        for (handle, target) in params.drain() {
            if let Some(smoother) = self.param_store.get_mut(handle.0) {
                smoother.set_target(target);
            }
        }

        // Refill the open event inputs for this block: clear last block's events (no edge writes
        // them), then deliver the due ones at their block-relative offsets. Disjoint field borrows.
        for slot in &self.event_inputs {
            self.input_pool[slot.lane].events_mut().clear();
        }
        for e in events.drain_due(end) {
            let offset = e.when.saturating_sub(pos).min(block_len.saturating_sub(1)) as u32;
            // `e.target` is host-supplied: guard both bounds *and* variant, so a foreign id that is
            // in range but points at a non-event lane skips rather than hitting `events_mut`'s
            // `unreachable!`. Totality over the cross-thread seam, same as the param drain above.
            if let Some(Lane::Events(buf)) = self.input_pool.get_mut(e.target.0) {
                buf.push(TimedEvent {
                    offset,
                    message: e.message,
                });
            }
        }
        self.sample_pos = end;

        let Self {
            nodes,
            input_pool,
            output_pool,
            delayed_steps,
            steps,
            out_buf,
            param_store,
            param_base,
            param_count,
            readout_store,
            readout_base,
            readout_count,
            ..
        } = self;

        // Delayed edges run first (reading the producers' persistent output buffers = last block's
        // values → one block of latency), then the topo-ordered node/edge steps.
        for step in delayed_steps.iter_mut().chain(steps.iter_mut()) {
            match step {
                Step::Node {
                    node,
                    in_start,
                    in_len,
                    out_start,
                    out_len,
                } => {
                    let ins = &input_pool[*in_start..*in_start + *in_len];
                    let outs = &mut output_pool[*out_start..*out_start + *out_len];
                    // Hand the node a view of its own smoothers' current (ramped) values.
                    let base = param_base[*node];
                    let params = Params::new(&param_store[base..base + param_count[*node]], blk);
                    nodes[*node].process(&params, ins, outs);
                }
                Step::Edge { src, dst, kind } => {
                    // Different pools ⇒ disjoint borrows, no aliasing.
                    match kind {
                        EdgeKind::AcousticRoute => {
                            // Ideal air: a unity pressure copy. Same analog rate ⇒ equal length.
                            let source = output_pool[*src].pressure().as_slice();
                            let dest = input_pool[*dst].pressure_mut().as_mut_slice();
                            dest.copy_from_slice(source);
                        }
                        EdgeKind::Analog(transform) => {
                            let source = output_pool[*src].voltage().as_slice();
                            let dest = input_pool[*dst].voltage_mut().as_mut_slice();
                            transform.process(source, dest);
                        }
                        EdgeKind::DigitalRoute => {
                            // Same clock domain ⇒ equal length (validated at compile): a copy.
                            let source = output_pool[*src].sample().as_slice();
                            let dest = input_pool[*dst].sample_mut().as_mut_slice();
                            dest.copy_from_slice(source);
                        }
                        EdgeKind::EventRoute => {
                            // Copy the sparse event list (bounded, alloc-free; drops any excess
                            // past the destination lane's capacity).
                            let (src_pool, dst_pool) = (&output_pool[*src], &mut input_pool[*dst]);
                            dst_pool.events_mut().copy_from(src_pool.events());
                        }
                    }
                }
            }
        }

        // Snapshot the node→host lane: pull each node's current readings into the store, once per
        // block, now that every node has processed this block (so a reading reflects this block, not
        // the last). Each node writes into its own pre-sized run — zero-alloc, panic-free.
        for (n, node) in nodes.iter().enumerate() {
            let base = readout_base[n];
            let run = base..base + readout_count[n];
            node.read_readouts(&mut readout_store[run]);
        }

        // Advance every de-zipper one block: this block's nodes read the block-start values, so
        // the glide steps forward only now, off the per-sample path.
        for smoother in param_store.iter_mut() {
            smoother.advance(blk);
        }

        let tapped = output_pool[*out_buf].voltage().as_slice();
        let dst = out.as_mut_slice();
        let n = dst.len().min(tapped.len());
        dst[..n].copy_from_slice(&tapped[..n]);
    }
}

/// Compile a [`Graph`] into a runnable [`Schedule`] for blocks of `block_len` samples at
/// `rate`. Consumes the graph (its nodes move into the schedule).
///
/// This is the project's one fallible, allocating gate: it validates wiring, orders the DAG,
/// allocates the buffer pools, and bakes each connection's local solve. Everything that could
/// fail happens here, so [`Schedule::process`] can be total.
///
/// `seed` makes the run reproducible: it builds a root [`Rng`] and splits an independent child
/// stream into each node (via [`Node::seed`]). The same seed reproduces the same run —
/// recompiling or hot-swapping with the same seed gives identical output.
///
/// # Errors
/// Returns [`CompileError`] if no output is set or it isn't analog, a port/node reference is out of
/// range, an input port is connected twice, a digital rate doesn't fit the analog rate, a phantom
/// load fans into several engaged supplies, or the graph has a cycle.
pub fn compile(
    graph: Graph,
    block_len: usize,
    rate: AnalogRate,
    seed: u64,
) -> Result<Schedule, CompileError> {
    let Graph {
        nodes,
        mut edges,
        output,
    } = graph;
    let node_count = nodes.len();

    // --- 1. The output tap must exist and reference a real, analog output port. ---
    let (out_node, out_port) = check_tap(&nodes, output)?;

    // --- 2. Validate every edge's node and port indices up front: both the conductor inference
    //        below and the buffer pool index nodes by them. (Lifting preserves port counts, so a
    //        check here stays valid afterward.) ---
    for e in &edges {
        check_node(&nodes, e.from_node.0)?;
        check_node(&nodes, e.to_node.0)?;
        check_output_port(&nodes, e.from_node.0, e.from_port)?;
        check_input_port(&nodes, e.to_node.0, e.to_port)?;
        // Carriers must match on a wire — only a converter node bridges domains, internally.
        if nodes[e.from_node.0].outputs()[e.from_port].domain()
            != nodes[e.to_node.0].inputs()[e.to_port].domain()
        {
            return Err(CompileError::DomainMismatch {
                from_node: e.from_node.0,
                from_port: e.from_port,
                to_node: e.to_node.0,
                to_port: e.to_port,
            });
        }
    }

    // --- 3. Infer each per-conductor node's conductor multiplicity from the wiring, then lift the
    //        ones with >1 conductor — wrap in `Lifted`, one independent lane per leg. After this
    //        every node's faces report its true conductor count and the rest of compile is
    //        conductor-agnostic. A genuine balanced↔unbalanced clash surfaces here as a mismatch. ---
    let per_c: Vec<bool> = nodes.iter().map(|n| n.per_conductor()).collect();
    let multiplicity = infer_conductors(&nodes, &edges, &per_c)?;
    let mut nodes: Vec<Box<dyn Node>> = nodes
        .into_iter()
        .enumerate()
        .map(|(i, n)| {
            if per_c[i] && multiplicity[i] > 1 {
                Box::new(Lifted::new(n, multiplicity[i])) as Box<dyn Node>
            } else {
                n
            }
        })
        .collect();

    // --- 4. Buffer pools: one buffer per **conductor** (an unbalanced port owns one, a balanced
    //        port two), contiguous by node so each node's conductors form a single sliceable
    //        range. `*_port_base[n][p]` is the pool index of port p's first conductor; `*_count`
    //        is the node's total conductor (buffer) count for the Step::Node slice. ---
    let mut out_offset = vec![0usize; node_count];
    let mut in_offset = vec![0usize; node_count];
    let mut out_count = vec![0usize; node_count];
    let mut in_count = vec![0usize; node_count];
    let mut out_port_base: Vec<Vec<usize>> = Vec::with_capacity(node_count);
    let mut in_port_base: Vec<Vec<usize>> = Vec::with_capacity(node_count);
    let mut output_pool = Vec::new();
    let mut input_pool = Vec::new();
    for n in 0..node_count {
        out_offset[n] = output_pool.len();
        let mut obases = Vec::with_capacity(nodes[n].outputs().len());
        for face in nodes[n].outputs() {
            obases.push(output_pool.len());
            for _ in 0..face.lane_count() {
                output_pool.push(alloc_lane(
                    face.acoustic(),
                    face.digital(),
                    face.events(),
                    block_len,
                    rate,
                    n,
                )?);
            }
        }
        out_count[n] = output_pool.len() - out_offset[n];
        out_port_base.push(obases);

        in_offset[n] = input_pool.len();
        let mut ibases = Vec::with_capacity(nodes[n].inputs().len());
        for face in nodes[n].inputs() {
            ibases.push(input_pool.len());
            for _ in 0..face.lane_count() {
                input_pool.push(alloc_lane(
                    face.acoustic(),
                    face.digital(),
                    face.events(),
                    block_len,
                    rate,
                    n,
                )?);
            }
        }
        in_count[n] = input_pool.len() - in_offset[n];
        in_port_base.push(ibases);
    }

    // --- 5. Reject a second edge into any input port (fan-in is a multi-input node, not two edges
    //        into one), marking the port's first conductor. Port ranges were checked in step 2 and
    //        conductor counts reconciled in step 3. ---
    let mut input_taken = vec![false; input_pool.len()];
    for e in &edges {
        let dst = in_port_base[e.to_node.0][e.to_port];
        if input_taken[dst] {
            return Err(CompileError::InputAlreadyConnected {
                node: e.to_node.0,
                port: e.to_port,
            });
        }
        input_taken[dst] = true;
    }

    // --- 5b. Collect the **open** event inputs: event-domain input ports with no incoming edge,
    //         which the external queue may feed. (An edge-driven event input is filled by an
    //         EventRoute, so it's excluded.) Event ports own one lane, so the port's lane is its
    //         first conductor. ---
    let mut event_inputs = Vec::new();
    for n in 0..node_count {
        for (p, face) in nodes[n].inputs().iter().enumerate() {
            if face.domain() == Domain::Events {
                let lane = in_port_base[n][p];
                if !input_taken[lane] {
                    event_inputs.push(EventInputSlot {
                        node: n,
                        port: p,
                        lane,
                    });
                }
            }
        }
    }

    // --- 5c. Auto-break residual digital/acoustic cycles. A build-declared latent output (a DAW's
    //         playback, wired `delayed` by `build_patch`) is already excluded from the deps below, so
    //         this only breaks a cycle the author didn't pre-break — a **duplex digital link** (whose
    //         two edges form a 2-cycle), or an **acoustic feedback loop** (mic → … → monitor → air →
    //         mic). A delayed edge is an ideal copy carrying one block of round-trip latency, which is
    //         physical only where the medium itself carries delay: a **digital** link (a buffered
    //         transport) or the **air** of an acoustic hop (sound takes time to travel). So a cycle may
    //         be cut only at a digital or acoustic edge — and we **prefer the acoustic** one when the
    //         loop has both, because the air hop is where a howlround loop's latency physically lives.
    //         We delay the lowest-index preferred edge on a cycle (deterministic given the
    //         graph) and repeat until acyclic. A cycle with no delay-eligible edge is analog feedback
    //         with nowhere to carry the latency: it falls through to the `Cycle` rejection in step 6. ---
    loop {
        let deps: Vec<(usize, usize)> = edges
            .iter()
            .filter(|e| !e.delayed)
            .map(|e| (e.from_node.0, e.to_node.0))
            .collect();
        if topo::topo_sort(node_count, &deps).is_some() {
            break; // acyclic (given the delayed edges cut so far) — nothing left to break
        }
        // A non-delayed edge `from → to` closes a cycle iff `from` is reachable from `to`. Cut the
        // lowest-index such edge carrying latency — an acoustic (air) edge first, else digital; if
        // neither exists the remaining loop is all-analog and cannot be broken.
        let breakable_in = |dom: Domain| {
            edges.iter().position(|e| {
                !e.delayed
                    && nodes[e.from_node.0].outputs()[e.from_port].domain() == dom
                    && topo::reaches(node_count, &deps, e.to_node.0, e.from_node.0)
            })
        };
        match breakable_in(Domain::Acoustic).or_else(|| breakable_in(Domain::DigitalAudio)) {
            Some(ei) => edges[ei].delayed = true,
            None => break, // no digital/acoustic edge to carry latency — step 6 rejects it as `Cycle`
        }
    }

    // --- 6. Topological order. **Delayed** edges are excluded from the deps: they carry one block of
    //        latency (served from the persistent pool, below), so they may close a loop without making
    //        the *schedule* cyclic. After step 5c the only cycle that can survive is all-analog (no
    //        digital or acoustic edge to break), which is a genuine wiring error rejected here. ---
    let deps: Vec<(usize, usize)> = edges
        .iter()
        .filter(|e| !e.delayed)
        .map(|e| (e.from_node.0, e.to_node.0))
        .collect();
    let order = topo::topo_sort(node_count, &deps).ok_or(CompileError::Cycle)?;

    // --- 7. Bake each edge's local solve. Edges sharing an output port are one fan-out node:
    //        solve them together so the parallel loading is right. A balanced edge bakes **one
    //        transform per conductor** — the same differential divider gain on each, but an
    //        independent cable one-pole (each wire has its own filter state). ---
    let mut edge_kinds: Vec<Option<Vec<EdgeKind>>> = (0..edges.len()).map(|_| None).collect();
    // The resistive loading gain per edge, captured as it's baked (analog only; None otherwise), so
    // the host can report each connection's loading loss after compile.
    let mut edge_gains: Vec<Option<f32>> = vec![None; edges.len()];
    let mut by_port: Vec<usize> = (0..edges.len()).collect();
    by_port.sort_by_key(|&ei| (edges[ei].from_node.0, edges[ei].from_port));
    let mut i = 0;
    while i < by_port.len() {
        let key = (edges[by_port[i]].from_node.0, edges[by_port[i]].from_port);
        let mut j = i;
        while j < by_port.len()
            && (edges[by_port[j]].from_node.0, edges[by_port[j]].from_port) == key
        {
            j += 1;
        }
        let (from_node, from_port) = key;
        let group = &by_port[i..j];
        let out_face = nodes[from_node].outputs()[from_port];
        match out_face.domain() {
            Domain::Acoustic => {
                // No electrical solve and no clock on an acoustic wire: ideal air is a unity
                // pressure copy. An acoustic port owns exactly one lane (mono), so one route per
                // edge — a fan-out (one source into several mics) is just several unity copies.
                for &ei in group {
                    edge_kinds[ei] = Some(vec![EdgeKind::AcousticRoute]);
                }
            }
            Domain::Analog => {
                // Fan-out: solve the parallel loading across the whole group so the divider gains
                // are right, then one transform per conductor (same gain, independent one-pole).
                let z_out: Ohms = out_face.analog().expect("analog output face").z_out();
                let branches: Vec<(Ohms, InputZ)> = group
                    .iter()
                    .map(|&ei| {
                        let e = &edges[ei];
                        let r = e.cable.map_or(Ohms::ZERO, |c| c.r());
                        let load = nodes[e.to_node.0].inputs()[e.to_port]
                            .analog()
                            .expect("analog input face");
                        (r, load)
                    })
                    .collect();
                let gains = fan_out_gains(z_out, &branches);
                // The output's own conductor count. When it's below the load's (a 1-conductor output
                // into a 2-conductor balanced input — the grounding edge), the extra input legs have
                // no source conductor: they are **grounded** (the cold pin a TS plug shorts).
                let src_conductors = out_face.lane_count();
                for (k, &ei) in group.iter().enumerate() {
                    let e = &edges[ei];
                    let load = nodes[e.to_node.0].inputs()[e.to_port]
                        .analog()
                        .expect("analog input face");
                    let conductors = load.conductors();
                    let mut kinds = Vec::with_capacity(conductors);
                    for cond in 0..conductors {
                        // A conductor past the source's own count is a grounded cold leg: constant
                        // 0 V (gain 0, no cable rolloff — there's no signal to roll off), still fully
                        // overwritten each block. The interference pass below skips it too, so the
                        // leg stays at ground. For a matched edge (equal conductor counts)
                        // `grounded` is never true.
                        let grounded = cond >= src_conductors;
                        kinds.push(EdgeKind::Analog(EdgeTransform {
                            gain: if grounded { 0.0 } else { gains[k] },
                            lowpass: if grounded {
                                None
                            } else {
                                e.cable.map(|c| c.lowpass(z_out, load, rate))
                            },
                            pickup: None, // pickup/hum are installed below, after the gains are baked
                            hum: None,
                        }));
                    }
                    edge_kinds[ei] = Some(kinds);
                    // The hot leg's divider gain — the single loading loss reported for the edge.
                    edge_gains[ei] = Some(gains[k]);
                }
            }
            Domain::DigitalAudio => {
                // No electrical solve on a digital wire: each channel is a same-domain sample copy.
                let src_rate = out_face
                    .digital()
                    .expect("digital output face")
                    .format()
                    .rate();
                for &ei in group {
                    let e = &edges[ei];
                    let dst = nodes[e.to_node.0].inputs()[e.to_port]
                        .digital()
                        .expect("digital input face")
                        .format();
                    // Same sample rate ⇒ equal lane length (the copy is total). A cross-rate edge
                    // is a sample-rate conversion, not yet modeled.
                    if dst.rate() != src_rate {
                        return Err(CompileError::ClockCrossingUnsupported {
                            from_node,
                            to_node: e.to_node.0,
                        });
                    }
                    let kinds = (0..dst.channels() as usize)
                        .map(|_| EdgeKind::DigitalRoute)
                        .collect();
                    edge_kinds[ei] = Some(kinds);
                }
            }
            Domain::Events => {
                // No electrical solve and no clock on an event wire: each edge is a sparse
                // event-list copy. An event port owns exactly one lane, so one route per edge.
                for &ei in group {
                    edge_kinds[ei] = Some(vec![EdgeKind::EventRoute]);
                }
            }
        }
        i = j;
    }

    // --- 7b. Seed each edge's coupled interference — broadband pickup and/or ground-loop hum.
    //         Split a stream per edge in **edge-index order** from a root salted off the compile
    //         seed (kept separate from node seeding so a node's stream is unchanged whether or not
    //         edges couple anything). Every conductor the source drives gets the *identical* pickup
    //         clone and hum generator, so both are common-mode on a balanced line. A cold leg
    //         grounded by an unbalanced plug gets neither: it is shorted to ground, so the hot leg's
    //         interference has nothing to cancel against. Edges with nothing still consume their
    //         split, so each edge's stream is stable regardless of its neighbours.
    let mut edge_root = Rng::from_seed(seed ^ EDGE_SEED_SALT);
    for (ei, e) in edges.iter().enumerate() {
        let mut stream = edge_root.split();
        let Some(cable) = e.cable else { continue };

        // Hum: a deterministic 50/60 Hz tone whose initial phase is seeded from the edge stream.
        let hum = cable
            .hum()
            .map(|(freq, amp)| HumGen::new(freq, amp, rate, &mut stream));
        // Pickup: broadband Gaussian; the same (post-phase) stream clone on every driven conductor.
        let pickup_sigma = {
            let d = cable.pickup();
            (d != NoiseDensity::ZERO).then(|| d.per_sample_sigma(rate))
        };

        if hum.is_none() && pickup_sigma.is_none() {
            continue;
        }
        let src_conductors = nodes[e.from_node.0].outputs()[e.from_port].lane_count();
        if let Some(kinds) = &mut edge_kinds[ei] {
            for kind in kinds.iter_mut().take(src_conductors) {
                // Interference only couples onto analog wires (a cabled edge is always analog).
                if let EdgeKind::Analog(t) = kind {
                    if let Some(sigma) = pickup_sigma {
                        t.pickup = Some((stream.clone(), sigma));
                    }
                    t.hum = hum;
                }
            }
        }
    }

    // --- 8. Steps in topo order: each node, then its outgoing edges (so a downstream node's
    //        inputs are filled before it runs). ---
    let mut edges_from: Vec<Vec<usize>> = vec![Vec::new(); node_count];
    for (ei, e) in edges.iter().enumerate() {
        edges_from[e.from_node.0].push(ei);
    }
    // A closure baking one edge into its per-lane `Step::Edge`s, appended to `dst`.
    let mut emit_edge = |dst: &mut Vec<Step>, ei: usize| {
        let e = &edges[ei];
        let kinds = edge_kinds[ei]
            .take()
            .expect("each edge is baked once and emitted once");
        // Map lane k of the source port to lane k of the destination port.
        let src_base = out_port_base[e.from_node.0][e.from_port];
        let dst_base = in_port_base[e.to_node.0][e.to_port];
        // The source port's own lane count. On a matched edge it equals the destination's, so each
        // lane maps straight across. On the grounding edge (1-conductor source → 2-conductor input)
        // the extra cold leg has no source lane, so it reads the single source lane — harmless,
        // since its transform's gain is 0 (it writes only its grounded 0 V).
        let src_lanes = nodes[e.from_node.0].outputs()[e.from_port].lane_count();
        for (k, kind) in kinds.into_iter().enumerate() {
            dst.push(Step::Edge {
                src: src_base + k.min(src_lanes - 1),
                dst: dst_base + k,
                kind,
            });
        }
    };

    // Delayed edges first, in edge-index order (deterministic). They run *before* the main loop each
    // block, reading the producers' persistent output buffers — last block's values.
    let mut delayed_steps = Vec::new();
    for (ei, e) in edges.iter().enumerate() {
        if e.delayed {
            emit_edge(&mut delayed_steps, ei);
        }
    }

    let mut steps = Vec::with_capacity(node_count + edges.len());
    for &node in &order {
        steps.push(Step::Node {
            node,
            in_start: in_offset[node],
            in_len: in_count[node],
            out_start: out_offset[node],
            out_len: out_count[node],
        });
        for &ei in &edges_from[node] {
            if edges[ei].delayed {
                continue; // emitted in the pre-loop pass above
            }
            emit_edge(&mut steps, ei);
        }
    }

    // --- 8b. Resolve the phantom DC operating point (the superposition split: the bias network
    //         is linear and static, so its solve belongs here, not per-sample). For every output
    //         port declaring a phantom load, find the engaged supplies among its consumers'
    //         declared input faces: exactly one ⇒ deliver the divider-solved terminal volts
    //         (feed/2 ∥ common-mode + the edge's cable R against the load); none ⇒ deliver an
    //         explicit 0 V (never "hook not called" — a node's powered state is always this
    //         compile's truth); more than one ⇒ a legible error (multi-supply bias is deferred).
    //         An engaged supply facing a producer with no load declaration resolves nothing — the
    //         real-world "mostly harmless" case (48 V into a line output), simplified to a no-op.
    //         Single-edge resolution only: phantom does not propagate through intermediate nodes. ---
    let mut phantom = Vec::new();
    for n in 0..node_count {
        for p in 0..nodes[n].outputs().len() {
            let Some(load) = nodes[n].phantom_load(p) else {
                continue;
            };
            let mut resolved = Volts::ZERO;
            let mut engaged_feeds = 0usize;
            for e in &edges {
                if e.from_node.0 != n || e.from_port != p {
                    continue;
                }
                let Some(supply) = nodes[e.to_node.0].phantom_supply(e.to_port) else {
                    continue;
                };
                if !supply.engaged() {
                    continue;
                }
                engaged_feeds += 1;
                if engaged_feeds > 1 {
                    return Err(CompileError::PhantomFanIn { node: n, port: p });
                }
                let r_cable = e.cable.map_or(Ohms::ZERO, |c| c.r());
                resolved = supply.terminal_volts(r_cable, load);
            }
            nodes[n].resolve_phantom(p, resolved);
            phantom.push(PhantomPoint {
                node: n,
                port: p,
                volts: resolved,
            });
        }
    }

    // --- 9. Prepare each node off the hot path: hand it the analog `rate` (so filter nodes bake
    //        their coefficients), then seed its stochastic state from an independent child
    //        stream. Split in node index order so a node's stream is stable regardless of topo
    //        order or which other nodes are noisy; rate-free / deterministic nodes use the
    //        default no-ops and ignore both. ---
    let mut root = Rng::from_seed(seed);
    for node in &mut nodes {
        node.prepare(rate);
        node.seed(root.split());
    }

    // --- 10. Build the control-param smoother store: one de-zipper smoother per declared param,
    //         contiguous by node, each starting at its declared default and gliding over its
    //         `smooth_ms` (converted to samples at the analog rate). A node's id `p` resolves to
    //         `param_base[node] + p` (params declared in id order). ---
    let mut param_store = Vec::new();
    let mut param_base = vec![0usize; node_count];
    let mut param_count = vec![0usize; node_count];
    for (n, node) in nodes.iter().enumerate() {
        param_base[n] = param_store.len();
        for decl in node.params() {
            param_store.push(Smoother::new(
                decl.default,
                decl.min,
                decl.max,
                smooth_samples(decl.smooth_ms, rate.as_hz()),
            ));
        }
        param_count[n] = param_store.len() - param_base[n];
    }

    // --- 11. Reserve the readout store: one scalar slot per declared readout, contiguous by node
    //         (the node→host mirror of the param store). Zero-initialised; the first processed block
    //         fills it. A node's readout `r` resolves to `readout_base[node] + r`. ---
    let mut readout_base = vec![0usize; node_count];
    let mut readout_count = vec![0usize; node_count];
    let mut readout_len = 0usize;
    for (n, node) in nodes.iter().enumerate() {
        readout_base[n] = readout_len;
        readout_count[n] = node.readouts().len();
        readout_len += readout_count[n];
    }
    let readout_store = vec![0.0_f32; readout_len];

    // --- 12. The latency to the tap. The converters' delays are known only once prepared (step 9). ---
    let tap = (out_node.0, out_port);
    let group_delay = latency::longest_path_to_tap(&nodes, &edges, &order, tap, block_len);

    // The tap is the output port's first conductor (its hot leg for a balanced port).
    let out_buf = out_port_base[out_node.0][out_port];
    Ok(Schedule {
        nodes,
        input_pool,
        output_pool,
        delayed_steps,
        steps,
        phantom,
        out_buf,
        block_len,
        event_inputs,
        sample_pos: 0,
        param_store,
        param_base,
        param_count,
        readout_store,
        readout_base,
        readout_count,
        edge_gains,
        group_delay,
    })
}

/// Infer each per-conductor node's conductor multiplicity from the wiring.
///
/// A balanced line is two wires, and an inline per-conductor processor inherits its conductor
/// count from what it's wired to — anchored by the fixed faces of sources, the balanced driver,
/// and the receiver. This propagates those counts along edges to a fixpoint: a `Some` count on
/// one end of an edge fixes a still-unknown per-conductor node on the other. Two *known* counts
/// that disagree (e.g. a balanced output into an unbalanced input) are a [`LaneCountMismatch`] —
/// with **one** exception: an analog **1-conductor output into a 2-conductor input** is legal (the
/// grounding edge — a TS plug in a combo jack shorts the cold pin), so it is neither rejected nor
/// propagated (a terminating boundary, not a constraint to spread). Per-conductor nodes left
/// unconstrained (isolated, or in an all-unbalanced subgraph) default to one conductor — i.e. they
/// stay plain unbalanced nodes and are never lifted.
///
/// Returns one multiplicity per node (meaningful for per-conductor nodes; 1 otherwise).
///
/// [`LaneCountMismatch`]: CompileError::LaneCountMismatch
fn infer_conductors(
    nodes: &[Box<dyn Node>],
    edges: &[Edge],
    per_c: &[bool],
) -> Result<Vec<usize>, CompileError> {
    // `m[i]` is a per-conductor node's resolved count (`None` until inferred); fixed nodes read
    // their count straight off the face, so their `m` entry is unused.
    let mut m: Vec<Option<usize>> = vec![None; nodes.len()];

    // A port's conductor count if currently known: the face for a fixed node, `m` for a
    // per-conductor one (all its ports share the single multiplicity).
    let port_cond = |node: usize, is_output: bool, port: usize, m: &[Option<usize>]| {
        if per_c[node] {
            m[node]
        } else if is_output {
            Some(nodes[node].outputs()[port].lane_count())
        } else {
            Some(nodes[node].inputs()[port].lane_count())
        }
    };

    loop {
        let mut changed = false;
        for e in edges {
            let from = port_cond(e.from_node.0, true, e.from_port, &m);
            let to = port_cond(e.to_node.0, false, e.to_port, &m);
            // The grounding edge: a 1-conductor **analog** output into a 2-conductor input is legal
            // (the cold pin is shorted to ground). It's a terminating boundary, so it neither errors
            // nor propagates — it just falls through to the no-op arm. Restricted to analog: a
            // digital 1ch→2ch is a real channel-count mismatch and still errors.
            let unbal_into_bal = from == Some(1)
                && to == Some(2)
                && nodes[e.from_node.0].outputs()[e.from_port].domain() == Domain::Analog;
            match (from, to) {
                (Some(a), Some(b)) if a != b && !unbal_into_bal => {
                    return Err(CompileError::LaneCountMismatch {
                        from_node: e.from_node.0,
                        from_port: e.from_port,
                        to_node: e.to_node.0,
                        to_port: e.to_port,
                    });
                }
                (Some(a), None) => {
                    m[e.to_node.0] = Some(a);
                    changed = true;
                }
                (None, Some(b)) => {
                    m[e.from_node.0] = Some(b);
                    changed = true;
                }
                _ => {}
            }
        }
        if !changed {
            break;
        }
    }

    Ok(m.into_iter().map(|x| x.unwrap_or(1)).collect())
}

fn check_node(nodes: &[Box<dyn Node>], node: usize) -> Result<(), CompileError> {
    if node < nodes.len() {
        Ok(())
    } else {
        Err(CompileError::NodeOutOfRange { node })
    }
}

fn check_output_port(
    nodes: &[Box<dyn Node>],
    node: usize,
    port: usize,
) -> Result<(), CompileError> {
    if port < nodes[node].outputs().len() {
        Ok(())
    } else {
        Err(CompileError::OutputPortOutOfRange { node, port })
    }
}

/// The output tap, checked to be an existing **analog** output port: `process` renders it as volts.
fn check_tap(
    nodes: &[Box<dyn Node>],
    output: Option<(NodeId, usize)>,
) -> Result<(NodeId, usize), CompileError> {
    let (node, port) = output.ok_or(CompileError::NoOutput)?;
    check_node(nodes, node.0)?;
    check_output_port(nodes, node.0, port)?;
    if nodes[node.0].outputs()[port].domain() != Domain::Analog {
        return Err(CompileError::OutputTapNotAnalog { node: node.0, port });
    }
    Ok((node, port))
}

fn check_input_port(nodes: &[Box<dyn Node>], node: usize, port: usize) -> Result<(), CompileError> {
    if port < nodes[node].inputs().len() {
        Ok(())
    } else {
        Err(CompileError::InputPortOutOfRange { node, port })
    }
}

/// Allocate one pool lane for a port, by domain: an analog lane spans the full `block_len`; a
/// digital lane spans `block_len / M`, where `M = analog / digital` rate; an event lane is sparse,
/// pre-allocated to the face's capacity. Validates the integer-divide, oversampling and block-length
/// constraints. `node` names the owner for errors.
///
/// Every digital lane belongs to one converter clock domain; the [`ClockDomainId`] is a placeholder
/// until multiple clock domains are modeled.
fn alloc_lane(
    acoustic: Option<AcousticFace>,
    digital: Option<DigitalFace>,
    event: Option<EventFace>,
    block_len: usize,
    rate: AnalogRate,
    node: usize,
) -> Result<Lane, CompileError> {
    if acoustic.is_some() {
        // Acoustic pressure: a dense block at the analog rate, mono (one lane), like voltage.
        return Ok(Lane::Pressure(PressureBuffer::zeros(block_len, rate)));
    }
    if let Some(face) = event {
        // Sparse carrier: a bounded list, sized by capacity rather than block length.
        return Ok(Lane::Events(EventBuffer::with_capacity(face.capacity())));
    }
    let Some(face) = digital else {
        return Ok(Lane::Voltage(VoltageBuffer::zeros(block_len, rate)));
    };
    let fmt = face.format();
    let ratio = rate.as_hz() / fmt.rate().as_hz();
    if ratio < 1.0 || ratio.fract() != 0.0 {
        return Err(CompileError::RateIndivisible {
            node,
            analog_hz: rate.as_hz(),
            digital_hz: fmt.rate().as_hz(),
        });
    }
    let m = ratio as usize;
    if m == 1 {
        return Err(CompileError::NotOversampled {
            node,
            rate_hz: rate.as_hz(),
        });
    }
    if !block_len.is_multiple_of(m) {
        return Err(CompileError::BlockLenIndivisible {
            node,
            block_len,
            factor: m,
        });
    }
    // Every digital lane is assigned the one clock domain: with a single analog reference and exact
    // integer ratios nothing can drift. Once devices declare a clock source, the domain will be
    // resolved from the producing converter here instead of fixed. See `ClockDomainId::SINGLE`.
    Ok(Lane::Sample(SampleBuffer::zeros(
        block_len / m,
        fmt.rate(),
        fmt.bits(),
        ClockDomainId::SINGLE,
    )))
}

#[cfg(test)]
mod tests;
