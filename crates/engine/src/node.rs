//! Nodes: black-box processing elements that transform voltage between electrical terminals.
//!
//! A [`Node`] is the engine's unit of processing and scheduling — the thing the graph wires
//! together and the schedule sorts and runs. It presents **real electrical faces**
//! (the local-solve model): each analog input has an input impedance ([`InputZ`](crate::InputZ)),
//! each analog output an output impedance ([`OutputZ`](crate::OutputZ) — the `Zout` of a
//! [`Thevenin`](crate::Thevenin) source), wrapped in a domain-tagged [`InputPort`] / [`OutputPort`].
//! We model
//! the *observable I/O*, not the circuitry inside — the transform from input voltages to
//! output (open-circuit) voltages.
//!
//! **Node vs. device.** A *node* is one schedulable processing element. A physical *device*
//! (a chassis — a mixer, an audio interface) may map to **several** nodes when its signal
//! path leaves and re-enters the box (an insert, a routed interface): those are distinct
//! stages of the path, scheduled separately. The node ⇄ logical-device grouping (one chassis,
//! many nodes) lives above the engine, in the device catalog.
//!
//! The fixed electrical faces are declared up front ([`Node::inputs`] / [`Node::outputs`]);
//! the dynamic per-block signal flows through [`Node::process`]. The voltage *between* nodes
//! — the loading divider and cable rolloff — is owned by the connection, not the node, and
//! applied by the schedule, so a node's output is always its **open-circuit** `v_src` (what
//! it would produce into an infinite load).

mod ad;
mod balanced;
mod compressor;
mod condenser;
mod da;
mod dc_blocker;
mod digital_meter;
mod digital_mux;
mod dynamic;
mod eq;
mod event_thru;
mod gain;
mod lifted;
mod luma_leveler;
mod matrix;
mod mic_preamp;
mod multitrack;
mod powered_monitor;
mod sound_font;
mod sound_source;
mod source;
mod speaker;
mod sum;
mod synth;
mod vu_meter;

pub use ad::AdConverter;
pub use balanced::{BalancedDriver, BalancedReceiver};
pub use compressor::Compressor;
pub use condenser::CondenserMic;
pub use da::DaConverter;
pub use dc_blocker::DcBlocker;
pub use digital_meter::DigitalMeter;
pub use digital_mux::{DigitalDemux, DigitalMux};
pub use dynamic::DynamicMic;
pub use eq::{EqBand, ThreeBandEq};
pub use event_thru::EventThru;
pub use gain::GainStage;
pub(crate) use lifted::Lifted;
pub use luma_leveler::LumaLeveler;
pub use matrix::Matrix;
pub use mic_preamp::MicPreamp;
pub use multitrack::MultitrackRecorder;
pub use powered_monitor::PoweredMonitor;
pub use sound_font::{SoundFontBank, SoundFontError, SoundFontSource};
pub use sound_source::SoundSource;
pub use source::TestSource;
pub use speaker::Speaker;
pub use sum::PassiveSum;
pub use synth::SynthVoice;
pub use vu_meter::VuMeter;

use crate::daw::DawControl;
use crate::electrical::{PhantomLoad, PhantomSupply};
use crate::param::{ParamDecl, Params};
use crate::port::{InputPort, OutputPort};
use crate::readout::ReadoutDecl;
use crate::rng::Rng;
use crate::signal::{AnalogRate, Lane, Volts};

/// A black-box processing element: fixed electrical faces plus a per-block voltage transform.
///
/// # Hot-path contract
/// [`process`](Self::process) is on the audio path: it must **not allocate, panic, or
/// block**. All fallible setup (sizing, validation) happens earlier, at graph construction
/// and compile. The schedule owns every buffer and hands `process` the node's own input and
/// output blocks as already-sized slices — the node only reads inputs and writes outputs.
///
/// # Ports, lanes and conductors
/// [`inputs`](Self::inputs) / [`outputs`](Self::outputs) declare the node's **ports** (their
/// faces); the [`process`](Self::process) slices are the **lanes** buffering them — one
/// [`Lane`] per conductor (analog) or channel (digital), in port-then-lane order. An unbalanced
/// analog port owns one lane, a **balanced** one two (V+ then V−); a node maps ports to lanes
/// from its faces' [`lane_count`](crate::InputPort::lane_count) (e.g. a balanced input's two
/// lanes are `inputs[0]` = V+, `inputs[1]` = V−). An analog node reads each input lane as
/// [`voltage()`](Lane::voltage) and writes each output lane via
/// [`voltage_mut()`](Lane::voltage_mut); `compile` guarantees a lane's domain matches the port's,
/// so the typed accessor's other arm is unreachable. Each input carries the already
/// loaded-and-filtered signal; the node writes each output's **open-circuit** value. Every block
/// is the same length within a domain, fixed at compile; an unconnected lane reads silence.
pub trait Node {
    /// The node's input ports, in declaration order. Its length is the node's input-port count
    /// and must stay constant for the node's lifetime.
    fn inputs(&self) -> &[InputPort];

    /// The node's output ports, in declaration order. Its length is the node's output-port
    /// count and must stay constant for the node's lifetime.
    fn outputs(&self) -> &[OutputPort];

    /// The node's smoothed control parameters, in id order — the knobs/faders the host can drive.
    /// Each [`ParamDecl`] names an id, its initial value, range, and de-zipper time; `compile`
    /// builds one smoother per declaration and hands their current values to
    /// [`process`](Self::process) via [`Params`]. Default: no params. A node names its params with
    /// `const`s whose [`ParamId`](crate::ParamId) equals the declaration's position here.
    fn params(&self) -> &[ParamDecl] {
        &[]
    }

    /// The node's scalar readouts, in id order — the meter/probe values the host reads back (the
    /// node→host lane). Each [`ReadoutDecl`] names an id; `compile` reserves one slot per declaration
    /// in the schedule's readout store and refreshes it each block from
    /// [`read_readouts`](Self::read_readouts). Default: none. A node names its readouts with `const`s
    /// whose [`ReadoutId`](crate::ReadoutId) equals the declaration's position here.
    fn readouts(&self) -> &[ReadoutDecl] {
        &[]
    }

    /// Transform a block: read the `inputs` lanes and current `params`, write each output lane's
    /// **open-circuit** value into `outputs`. Hot path — no allocation, no panic. The slice
    /// lengths are the nodes' total lane counts (sum of each port's
    /// [`lane_count`](crate::InputPort::lane_count)); a node reads a control param at sample `i`
    /// with [`params.value_at_or`](Params::value_at_or), passing its own field as the fallback. That
    /// index counts analog samples; a loop over a digital lane reads through
    /// [`params.for_samples`](Params::for_samples).
    fn process(&mut self, params: &Params, inputs: &[Lane], outputs: &mut [Lane]);

    /// Write this node's current readout values into `out`, in [`readouts()`](Self::readouts) id
    /// order (`out.len() == readouts().len()`, guaranteed by the schedule). Called once per block,
    /// after [`process`](Self::process), to snapshot the readings into the schedule's store. Off the
    /// per-sample path but **on the audio thread**: no allocation, no panic. A node whose reading is
    /// already a field just copies it out; nodes with no readouts use the default no-op.
    fn read_readouts(&self, _out: &mut [f32]) {}

    /// Seed this node's stochastic state from `rng`, an independent per-node stream.
    ///
    /// Called once by [`compile`](crate::compile) before any [`process`](Self::process), so a
    /// run is reproducible: the same compile `seed` gives every node the same stream every
    /// time. Most nodes are deterministic and use the default no-op; a node with a noise floor
    /// (or any randomness) keeps the `rng` and draws from it on the hot path. Off the hot path.
    fn seed(&mut self, _rng: Rng) {}

    /// Prepare rate-dependent state for the analog `rate` the schedule will run at.
    ///
    /// Called once by [`compile`](crate::compile) before any [`process`](Self::process). This
    /// is where a node bakes any coefficient that depends on the sample period — a filter pole,
    /// an oscillator increment, an anti-alias kernel — so the expensive setup (an `exp`, a
    /// kernel design) is paid here, not on the hot path. Rate-free nodes use the default no-op.
    /// Nodes own their state across compiles, so a stateful filter node needs the rate delivered
    /// to it here. Off the hot path.
    fn prepare(&mut self, _rate: AnalogRate) {}

    /// The phantom-power **supply** this node feeds back up input port `port`'s wire pair, if any
    /// — a preamp's mic input declaring "+48 V behind 6.8 kΩ per leg, engaged or not".
    ///
    /// A **circuit-topology declaration**, the same class of port-fact as
    /// [`InputZ`](crate::InputZ)/[`OutputZ`](crate::OutputZ) — never a label on the signal.
    /// `compile` reads it when resolving each analog edge's DC operating point (see
    /// [`resolve_phantom`](Self::resolve_phantom)). Default: no port supplies phantom. Not
    /// forwarded through the per-conductor lift — phantom lives on fixed balanced faces.
    fn phantom_supply(&self, _port: usize) -> Option<PhantomSupply> {
        None
    }

    /// The phantom-power **load** this node draws through output port `port`'s wire pair, if any —
    /// a condenser mic's XLR output declaring its DC resistance and minimum operating volts.
    ///
    /// The load-side twin of [`phantom_supply`](Self::phantom_supply): a circuit-topology
    /// declaration `compile` solves the DC divider against. Default: no port draws phantom.
    fn phantom_load(&self, _port: usize) -> Option<PhantomLoad> {
        None
    }

    /// Deliver the compile-solved phantom DC **operating point** at output port `port`'s terminals.
    ///
    /// Called by [`compile`](crate::compile) — the `prepare`-like delivery of the local-divider DC
    /// solve — **once for every output port that declares a [`phantom_load`](Self::phantom_load)**:
    /// the solved terminal volts when the port faces exactly one engaged supply, and an explicit
    /// **0 V** otherwise (no consumer, no supply declared, or the supply disengaged) — so a node's
    /// powered state is always this compile's truth, never stale. Ports without a load declaration
    /// are never called; the default is a no-op. Off the hot path.
    fn resolve_phantom(&mut self, _port: usize, _volts: Volts) {}

    /// The latency this node adds to the signal, in **analog-rate samples** — its filters' group
    /// delay. Default 0: memoryless or negligible-delay nodes (gain, sum, the voice, the speaker)
    /// add none. The linear-phase converter FIRs override it (a decimator/interpolator's symmetric
    /// kernel has a constant `(taps − 1) / 2` group delay). Off the hot path — read once after
    /// `compile` to report end-to-end latency (see [`Schedule::group_delay_samples`]).
    ///
    /// [`Schedule::group_delay_samples`]: crate::Schedule::group_delay_samples
    fn group_delay_samples(&self) -> f64 {
        0.0
    }

    /// This node's [`DawControl`] surface, if it is a DAW/recorder — the off-block seam onto its
    /// transport, tracks, and file-byte streams. Default `None`: an ordinary node exposes no DAW.
    ///
    /// The state a DAW node owns (the [`Transport`](crate::Transport), per-track faders/arm/monitor,
    /// the playback/record byte rings) can't be reached through the schedule's param/event/readout
    /// stores — it lives *inside the node* — so the host resolves `device → node → daw()` and drives
    /// it here (via [`Schedule::node_mut`](crate::Schedule::node_mut)). The same defaulted-hook shape
    /// as [`phantom_supply`](Self::phantom_supply)/[`group_delay_samples`](Self::group_delay_samples):
    /// off the hot path, most nodes use the no-op default and only
    /// [`MultitrackRecorder`] overrides it.
    fn daw(&mut self) -> Option<&mut dyn DawControl> {
        None
    }

    /// This node as a [`MultitrackRecorder`], if it is one. A rebuilt recorder takes over its
    /// predecessor's session through this, which needs both concrete types. Off the hot path.
    fn recorder(&mut self) -> Option<&mut MultitrackRecorder> {
        None
    }

    /// Whether this is a **per-conductor** processor the compiler may replicate across the
    /// conductors of a balanced connection — one independent instance per leg, identical
    /// coefficients.
    ///
    /// A balanced line is two ordinary wires; an inline processor (a DC blocker, a gain) acts on
    /// each leg independently, and that per-leg *symmetry* is what makes common-mode cancel at the
    /// receiver. So such a node is written **once** for a single conductor and declares itself
    /// per-conductor here; `compile` infers its conductor count from the wiring and lifts it. The
    /// default is `false`: sources, the balanced driver/receiver, and conductor-mixing nodes own
    /// their layout and are never lifted. A per-conductor node must have one input and one output
    /// port (or none and one) and must implement [`replicate`](Self::replicate).
    fn per_conductor(&self) -> bool {
        false
    }

    /// Mint a fresh, independent instance of this node for one extra conductor lane — same
    /// construction parameters, **zeroed** state. Called by `compile` only when
    /// [`per_conductor`](Self::per_conductor) is `true` and the node is lifted onto a balanced
    /// connection; each lane is later [`prepare`](Self::prepare)d and [`seed`](Self::seed)ed on
    /// its own. The default is unreachable — overriding it is part of opting into the lift.
    fn replicate(&self) -> Box<dyn Node> {
        unreachable!("replicate() is only called on per-conductor nodes, which must override it")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::electrical::{InputZ, Ohms, OutputZ};
    use crate::signal::{VoltageBuffer, Volts};
    use crate::test_util::process_voltage;
    use crate::test_util::rate;

    /// A minimal node exercising the trait shape: one input, one output, doubles the signal.
    /// Confirms the declared port counts line up with the lanes `process` receives.
    struct Doubler {
        inputs: [InputPort; 1],
        outputs: [OutputPort; 1],
    }

    impl Node for Doubler {
        fn inputs(&self) -> &[InputPort] {
            &self.inputs
        }

        fn outputs(&self) -> &[OutputPort] {
            &self.outputs
        }

        fn process(&mut self, _params: &Params, inputs: &[Lane], outputs: &mut [Lane]) {
            for (out, &v) in outputs[0]
                .voltage_mut()
                .as_mut_slice()
                .iter_mut()
                .zip(inputs[0].voltage().as_slice())
            {
                *out = v * 2.0;
            }
        }
    }

    #[test]
    fn port_declarations_match_the_process_slices() {
        let mut node = Doubler {
            inputs: [InputZ::new(Ohms::new(10_000.0)).into()],
            outputs: [OutputZ::new(Ohms::new(150.0)).into()],
        };
        assert_eq!(node.inputs().len(), 1);
        assert_eq!(node.outputs().len(), 1);

        let mut input = [VoltageBuffer::zeros(4, rate())];
        input[0].fill(Volts::new(0.5));
        let mut output = [VoltageBuffer::zeros(4, rate())];
        process_voltage(&mut node, &input, &mut output);

        assert!(output[0].as_slice().iter().all(|&v| (v - 1.0).abs() < 1e-6));
    }
}
