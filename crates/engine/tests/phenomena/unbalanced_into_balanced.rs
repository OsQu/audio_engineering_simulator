//! The **grounding edge**: a 1-conductor (unbalanced) output into a 2-conductor (balanced) input —
//! the honest model of a TS plug seated in a combo/TRS jack, whose sleeve shorts the cold pin to
//! ground. The hot leg carries the ordinary divider transform (its gain is *exactly* the 1→1 case —
//! the differential formula is unchanged) plus whatever the lead picks up; the cold leg is held at
//! ground, so it carries no copy of that interference and the receiver difference has nothing to
//! cancel it with. A balanced *input* alone does not reject hum — the line has to be balanced too.
//! The reverse (2 conductors into 1) has no such physics and stays a mismatch. Tests are the oracle.

use crate::support::{BalancedTestSource, rate, rms};
use approx::assert_relative_eq;
use core::f32::consts::FRAC_1_SQRT_2;
use engine::{
    BalancedDriver, BalancedReceiver, Cable, CompileError, Farads, GainStage, Graph, InputZ,
    MicPreamp, NoiseDensity, Ohms, TestSource, VoltageBuffer, Volts, compile, divider_gain,
};

#[test]
fn hot_leg_gain_equals_the_unbalanced_divider() {
    // Unbalanced 100 Ω source into a balanced 10 kΩ **differential** input, no cable. The
    // grounding edge's hot leg uses the ordinary 1→1 divider — the differential Zin plays
    // exactly the role an unbalanced Zin would:
    //   gain = Zin / (Zout + Zcable + Zin) = 10000 / (100 + 0 + 10000) = 0.990099.
    let mut g = Graph::new();
    let src = g.add(TestSource::new(Volts::new(1.0), Ohms::new(100.0)));
    let rcv = g.add(BalancedReceiver::new(Ohms::new(10_000.0), Ohms::new(150.0)));
    g.connect_ideal(src, 0, rcv, 0);
    g.set_output(rcv, 0);
    let sched = compile(g, 8, rate(), 0).expect("unbal→bal is a legal grounding edge");

    // Identical to the canonical 1→1 divider solve, and to the hand number.
    let one_to_one = divider_gain(
        Ohms::new(100.0),
        Ohms::ZERO,
        InputZ::new(Ohms::new(10_000.0)),
    );
    assert_relative_eq!(
        sched.edge_gain(0).expect("analog edge"),
        one_to_one,
        epsilon = 1e-7
    );
    assert_relative_eq!(
        sched.edge_gain(0).expect("analog edge"),
        0.990_099,
        epsilon = 1e-5
    );
}

#[test]
fn balanced_receiver_recovers_the_full_signal() {
    // Near-ideal unbalanced source (2 V, 1 Ω) into a balanced receiver (1 GΩ differential in).
    // The edge divider ≈ 1, so the hot leg carries ≈2 V and the cold leg is grounded 0 V. The
    // receiver difference recovers the *full* signal: V+ − V− = 2 − 0 = 2 V (no halving).
    let mut g = Graph::new();
    let src = g.add(TestSource::new(Volts::new(2.0), Ohms::new(1.0)));
    let rcv = g.add(BalancedReceiver::new(Ohms::new(1e9), Ohms::new(150.0)));
    g.connect_ideal(src, 0, rcv, 0);
    g.set_output(rcv, 0);
    let mut sched = compile(g, 8, rate(), 0).expect("legal grounding edge");
    let mut out = VoltageBuffer::zeros(8, rate());
    sched.process(&mut out);
    for &v in out.as_slice() {
        assert_relative_eq!(v, 2.0, epsilon = 1e-4);
    }
}

#[test]
fn pickup_reaches_the_receiver_unrejected() {
    // A silent unbalanced source through a cable coupling 50 nV/√Hz of pickup, into the balanced
    // receiver. Only the hot wire picks it up; the cold pin is shorted to ground. So the receiver
    // difference is the full pickup floor:
    //   V+ − V− = pickup − 0,  σ = 50e-9·√(384000/2) = 50e-9·√192000 = 21.909 µV.
    let len = 200_000;
    let mut g = Graph::new();
    let src = g.add(TestSource::new(Volts::new(0.0), Ohms::new(1.0)));
    let rcv = g.add(BalancedReceiver::new(Ohms::new(1e9), Ohms::new(150.0)));
    let cable = Cable::new(Ohms::ZERO, Farads::ZERO).with_pickup(NoiseDensity::new(50e-9));
    g.connect_cabled(src, 0, rcv, 0, cable);
    g.set_output(rcv, 0);
    let mut sched = compile(g, len, rate(), 0xC0DE_C01D).expect("grounding edge with pickup");
    let mut out = VoltageBuffer::zeros(len, rate());
    sched.process(&mut out);
    assert_relative_eq!(rms(out.as_slice()), 21.909e-6, max_relative = 0.02);
}

/// The RMS out of a ×10 [`MicPreamp`] fed by a silent source over a lead carrying 0.1 V of 60 Hz
/// hum. `balanced_line` puts a [`BalancedDriver`] at the source end; otherwise the unbalanced
/// source plugs straight into the preamp's balanced input.
fn preamp_hum_rms(balanced_line: bool) -> f32 {
    const LEN: usize = 64_000; // 10 whole cycles of 60 Hz at 384 kHz (6400 samples/cycle)
    let cable = Cable::new(Ohms::ZERO, Farads::ZERO).with_hum(60.0, Volts::new(0.1));
    let mut g = Graph::new();
    let src = g.add(TestSource::new(Volts::new(0.0), Ohms::new(1.0)));
    let pre = g.add(MicPreamp::new(
        10.0,
        Volts::new(10.0),
        InputZ::balanced(Ohms::new(1e9)),
        Ohms::new(150.0),
    ));
    if balanced_line {
        let drv = g.add(BalancedDriver::new(
            InputZ::new(Ohms::new(1e9)),
            Ohms::new(1.0),
        ));
        g.connect_ideal(src, 0, drv, 0);
        g.connect_cabled(drv, 0, pre, 0, cable);
    } else {
        g.connect_cabled(src, 0, pre, 0, cable);
    }
    g.set_output(pre, 0);
    let mut sched = compile(g, LEN, rate(), 9).expect("humming lead into a preamp");
    let mut out = VoltageBuffer::zeros(LEN, rate());
    sched.process(&mut out);
    rms(out.as_slice())
}

#[test]
fn a_preamp_amplifies_the_hum_of_an_unbalanced_lead() {
    // Hot = 0.1 V peak of hum, cold = 0 V. The difference is the whole tone, amplified ×10:
    //   0.1 V · 10 = 1 V peak (under the 10 V rail) → 1/√2 = 0.70711 V RMS.
    assert_relative_eq!(preamp_hum_rms(false), FRAC_1_SQRT_2, max_relative = 1e-3);
    // The same hum on a line that is balanced end to end is equal on both legs and cancels.
    assert!(
        preamp_hum_rms(true) == 0.0,
        "a balanced line must reject common-mode hum to bit-exact zero"
    );
}

#[test]
fn balanced_into_unbalanced_still_errors() {
    // The reverse direction has no grounding-plug physics: a 2-conductor output into a
    // 1-conductor input stays a hard conductor mismatch, rejected at compile.
    let mut g = Graph::new();
    let src = g.add(BalancedTestSource::new(
        Volts::new(2.0),
        Volts::new(0.0),
        Ohms::new(1.0),
    ));
    let amp = g.add(GainStage::new(
        1.0,
        Volts::new(10.0),
        InputZ::new(Ohms::new(10_000.0)),
        Ohms::new(150.0),
    ));
    g.connect_ideal(src, 0, amp, 0); // balanced out → unbalanced in
    g.set_output(amp, 0);
    assert_eq!(
        compile(g, 8, rate(), 0).err(),
        Some(CompileError::LaneCountMismatch {
            from_node: 0,
            from_port: 0,
            to_node: 1,
            to_port: 0,
        })
    );
}
