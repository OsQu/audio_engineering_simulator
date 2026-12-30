use super::*;
use crate::electrical::{Cable, Farads, InputZ, Ohms};
use crate::graph::Graph;
use crate::node::{
    AdConverter, BalancedReceiver, CondenserMic, DaConverter, GainStage, MicPreamp,
    MultitrackRecorder, PassiveSum, SoundSource, SynthVoice,
};
use crate::param::ParamQueue;
use crate::schedule::{EventQueue, compile};
use crate::signal::{BitDepth, EventMessage, Pascals, SampleRate, VoltageBuffer, Volts};
use crate::test_util::{BalancedTestSource, rate};

const BLOCK: usize = 64;

fn gain(g: f32) -> GainStage {
    GainStage::new(
        g,
        Volts::new(10.0),
        InputZ::new(Ohms::new(10_000.0)),
        Ohms::new(150.0),
    )
}

/// A cable whose corner is low enough to hold an audible charge.
fn cable() -> Cable {
    Cable::new(Ohms::new(100.0), Farads::new(10e-9))
        .with_hum(50.0, Volts::new(0.01))
        .with_pickup(crate::noise::NoiseDensity::new(50e-9))
}

/// `synth → cable → gain`, tapped at the gain. `extra` devices are added first, so every index shifts.
struct Voice {
    schedule: Schedule,
    synth: NodeId,
    amp: NodeId,
}

fn voice(extra: usize) -> Voice {
    let mut g = Graph::new();
    for _ in 0..extra {
        let idle = g.add(SynthVoice::new(Volts::new(1.0), Ohms::new(100.0)));
        let sink = g.add(gain(1.0));
        g.connect_ideal(idle, 0, sink, 0);
    }
    let synth = g.add(SynthVoice::new(Volts::new(1.0), Ohms::new(100.0)));
    let amp = g.add(gain(2.0));
    g.connect_cabled(synth, 0, amp, 0, cable());
    g.set_output(amp, 0);
    Voice {
        schedule: compile(g, BLOCK, rate(), 7).expect("the voice compiles"),
        synth,
        amp,
    }
}

fn same_devices(old: &Voice, new: &Voice) -> Continuity {
    Continuity {
        nodes: vec![(old.synth, new.synth), (old.amp, new.amp)],
        ..Continuity::default()
    }
}

fn play(v: &mut Voice, note: u8) {
    let target = v.schedule.event_input(v.synth, 0).expect("the synth plays");
    let mut events = EventQueue::with_capacity(1);
    events.push(
        0,
        target,
        EventMessage::NoteOn {
            note,
            velocity: 100,
        },
    );
    v.schedule
        .process_with_events(&mut VoltageBuffer::zeros(BLOCK, rate()), &mut events);
}

fn render(s: &mut Schedule, blocks: usize) -> Vec<f32> {
    let mut out = VoltageBuffer::zeros(BLOCK, rate());
    (0..blocks)
        .flat_map(|_| {
            s.process(&mut out);
            out.as_slice().to_vec()
        })
        .collect()
}

#[test]
fn an_unrelated_edit_continues_sample_for_sample() {
    let (mut edited, mut untouched) = (voice(0), voice(0));
    for v in [&mut edited, &mut untouched] {
        play(v, 69);
        render(&mut v.schedule, 20);
        // Leave a glide in progress: 5 ms is 30 blocks.
        let level = v.schedule.param(v.synth, SynthVoice::LEVEL).unwrap();
        let mut params = ParamQueue::with_capacity(1);
        params.set(level, 0.25);
        v.schedule
            .process_with_params(&mut VoltageBuffer::zeros(BLOCK, rate()), &mut params);
    }

    let mut next = voice(2);
    // The patch behind the edit holds the knob's new value.
    let level = next.schedule.param(next.synth, SynthVoice::LEVEL).unwrap();
    next.schedule.reset_param(level, 0.25);
    let plan = edited
        .schedule
        .plan_handover(&next.schedule, same_devices(&edited, &next));
    assert!(plan.is_seamless());
    next.schedule.take_over(&mut edited.schedule, &plan);

    let expected = render(&mut untouched.schedule, 60);
    assert!(expected.iter().any(|v| v.abs() > 0.1), "the note sounds");
    assert_eq!(render(&mut next.schedule, 60), expected);
}

#[test]
fn an_edit_that_loads_the_sounding_output_is_not_seamless() {
    let old = voice(0);
    let mut g = Graph::new();
    let synth = g.add(SynthVoice::new(Volts::new(1.0), Ohms::new(100.0)));
    let amp = g.add(gain(2.0));
    let second = g.add(gain(1.0));
    g.connect_cabled(synth, 0, amp, 0, cable());
    g.connect_ideal(synth, 0, second, 0); // a second load on the synth: every divider changes
    g.set_output(amp, 0);
    let new = Voice {
        schedule: compile(g, BLOCK, rate(), 7).unwrap(),
        synth,
        amp,
    };
    let plan = old
        .schedule
        .plan_handover(&new.schedule, same_devices(&old, &new));
    assert!(!plan.is_seamless());
}

#[test]
fn a_replaced_or_unmatched_source_is_not_seamless() {
    let (old, new) = (voice(0), voice(0));
    let only_the_amp = Continuity {
        nodes: vec![(old.amp, new.amp)],
        ..Continuity::default()
    };
    let plan = old.schedule.plan_handover(&new.schedule, only_the_amp);
    assert!(!plan.is_seamless());
}

#[test]
fn queued_events_follow_their_input_or_are_dropped() {
    let (old, new) = (voice(0), voice(1));
    let from = old.schedule.event_input(old.synth, 0).unwrap();
    let to = new.schedule.event_input(new.synth, 0).unwrap();
    assert_ne!(from, to, "the extra device shifts the lanes");
    let plan = old.schedule.plan_handover(
        &new.schedule,
        Continuity {
            events: vec![(from, to)],
            ..Continuity::default()
        },
    );
    let note = EventMessage::NoteOff { note: 60 };
    let mut events = EventQueue::with_capacity(2);
    events.push(5, from, note);
    events.push(6, EventInputId(999), note);
    events.follow(&plan);
    let left: Vec<_> = events.drain_due(100).map(|e| (e.when, e.target)).collect();
    assert_eq!(left, [(5, to)]);
}

/// `condenser → preamp`, phantom engaged or not: the mic is the same device either way, but whether it
/// is powered belongs to the wiring.
fn miked(phantom: bool) -> (Schedule, NodeId, NodeId) {
    let mut g = Graph::new();
    let tone = g.add(SoundSource::new(Pascals::new(1.0)));
    let mic = g.add(CondenserMic::new(0.01, Ohms::new(150.0)));
    let pre = g.add(
        MicPreamp::new(
            10.0,
            Volts::new(10.0),
            InputZ::balanced(Ohms::new(3_000.0)),
            Ohms::new(150.0),
        )
        .with_phantom(phantom),
    );
    g.connect_ideal(tone, 0, mic, 0);
    g.connect_ideal(mic, 0, pre, 0);
    g.set_output(pre, 0);
    (compile(g, BLOCK, rate(), 0).unwrap(), tone, mic)
}

#[test]
fn a_moved_microphone_gets_the_new_wirings_phantom_power() {
    let peak = |s: &mut Schedule| render(s, 40).iter().fold(0.0_f32, |p, v| p.max(v.abs()));
    for powered in [true, false] {
        let (mut old, tone, mic) = miked(!powered);
        render(&mut old, 4);
        let (mut new, new_tone, new_mic) = miked(powered);
        let plan = old.plan_handover(
            &new,
            Continuity {
                nodes: vec![(tone, new_tone), (mic, new_mic)],
                ..Continuity::default()
            },
        );
        new.take_over(&mut old, &plan);
        let sounding = peak(&mut new) > 0.01;
        assert_eq!(sounding, powered);
    }
}

/// `synth → AD ⇢ DA`, the digital link delayed by one block.
fn delayed(extra: usize) -> (Schedule, Vec<NodeId>) {
    let fs = SampleRate::new(48_000.0);
    let bits = BitDepth::new(24);
    let mut g = Graph::new();
    for _ in 0..extra {
        g.add(gain(1.0));
    }
    let synth = g.add(SynthVoice::new(Volts::new(1.0), Ohms::new(100.0)));
    let ad = g.add(AdConverter::new(
        fs,
        bits,
        Volts::new(5.0),
        Ohms::new(10_000.0),
    ));
    let da = g.add(DaConverter::new(
        fs,
        bits,
        Volts::new(5.0),
        Ohms::new(100.0),
    ));
    g.connect_ideal(synth, 0, ad, 0);
    g.connect_delayed(ad, 0, da, 0);
    g.set_output(da, 0);
    (compile(g, BLOCK, rate(), 0).unwrap(), vec![synth, ad, da])
}

#[test]
fn a_delayed_connection_delivers_the_block_from_before_the_swap() {
    let (mut old, nodes) = delayed(0);
    let (mut untouched, _) = delayed(0);
    for s in [&mut old, &mut untouched] {
        let mut events = EventQueue::with_capacity(1);
        let target = s.event_input(nodes[0], 0).unwrap();
        let note = EventMessage::NoteOn {
            note: 90,
            velocity: 100,
        };
        events.push(0, target, note);
        s.process_with_events(&mut VoltageBuffer::zeros(BLOCK, rate()), &mut events);
        render(s, 30);
    }
    let (mut new, new_nodes) = delayed(1);
    let nodes = nodes.into_iter().zip(new_nodes).collect();
    let plan = old.plan_handover(
        &new,
        Continuity {
            nodes,
            ..Continuity::default()
        },
    );
    assert!(plan.is_seamless());
    new.take_over(&mut old, &plan);
    assert_eq!(render(&mut new, 20), render(&mut untouched, 20));
}

#[test]
fn a_node_whose_conductor_count_changed_starts_fresh() {
    use crate::node::DcBlocker;
    let blocker = || DcBlocker::new(Farads::new(1e-6), Ohms::new(10_000.0), Ohms::new(150.0));
    let mut a = Graph::new();
    let single = a.add(blocker());
    let sum = a.add(PassiveSum::new(
        vec![InputZ::new(Ohms::new(10_000.0))],
        Ohms::new(150.0),
    ));
    a.connect_ideal(single, 0, sum, 0);
    a.set_output(sum, 0);
    let old = compile(a, BLOCK, rate(), 0).unwrap();

    let mut b = Graph::new();
    let source = b.add(BalancedTestSource::new(
        Volts::new(1.0),
        Volts::ZERO,
        Ohms::new(150.0),
    ));
    let lifted = b.add(blocker());
    let receiver = b.add(BalancedReceiver::new(Ohms::new(10_000.0), Ohms::new(150.0)));
    b.connect_ideal(source, 0, lifted, 0);
    b.connect_ideal(lifted, 0, receiver, 0);
    b.set_output(receiver, 0);
    let new = compile(b, BLOCK, rate(), 0).unwrap();

    let plan = old.plan_handover(
        &new,
        Continuity {
            nodes: vec![(single, lifted)],
            ..Continuity::default()
        },
    );
    assert!(plan.nodes.is_empty());
}

#[test]
fn a_resized_recorder_continues_the_session() {
    let recorder =
        |tracks| MultitrackRecorder::new(SampleRate::new(48_000.0), BitDepth::new(24), 2, tracks);
    let (mut old, mut new) = (recorder(2), recorder(3));
    {
        use crate::daw::DawControl;
        old.play();
        old.set_record_enabled(true);
        old.set_track_armed(1, true);
        old.seek(640);
        old.feed_playback(0, &[1, 2, 3, 4]);
    }
    old.record_ring_mut(1).unwrap().write(&[5, 6, 7, 8]);
    new.take_over(&mut old);
    assert_eq!(new.transport().playhead(), 640);
    assert!(new.transport().is_recording());
    assert!(new.is_armed(1) && !new.is_armed(2));
    assert_eq!(new.playback_ring_mut(0).unwrap().len(), 4);
    assert_eq!(new.record_ring_mut(1).unwrap().len(), 4);
}
