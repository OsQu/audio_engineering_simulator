//! What a structural edit does to a scene that is sounding, rolling or recording.

use super::*;
use devices::{ConfigSetting, Connection, DeviceInstance, ParamSetting, PortRef};

fn dev(id: &str, type_id: &str, config: &[(&str, f32)], params: &[(u32, f32)]) -> DeviceInstance {
    DeviceInstance {
        id: id.into(),
        type_id: type_id.into(),
        params: params
            .iter()
            .map(|&(id, value)| ParamSetting { id, value })
            .collect(),
        config: config
            .iter()
            .map(|&(key, value)| ConfigSetting {
                key: key.into(),
                value,
            })
            .collect(),
    }
}

fn port(device: &str, port: u32) -> PortRef {
    PortRef {
        device: device.into(),
        port,
    }
}

fn conn(from: (&str, u32), to: (&str, u32)) -> Connection {
    Connection {
        from: port(from.0, from.1),
        to: port(to.0, to.1),
        cable: None,
        duplex: false,
    }
}

/// The interface's Gain 1, its Combo In 1 → Monitor L route, and its Monitor knob.
const MONITORING: [(u32, f32); 3] = [(0, 300.0), (16, 1.0), (204, 1.0)];

/// A steady tone in the air → mic → 8i6 → Line Out 1, which is the tap. A sine has no edges of its
/// own, so any step in the output comes from the swap.
fn tone() -> Patch {
    Patch {
        devices: vec![
            dev("voice", "vox", &[], &[]),
            dev("mic", "dynamic_mic", &[], &[]),
            dev("if", "scarlett_8i6", &[], &MONITORING),
        ],
        connections: vec![conn(("voice", 0), ("mic", 0)), conn(("mic", 0), ("if", 0))],
        output: port("if", 2),
    }
}

/// `synth → speaker`, with a computer recording the interface's USB sends beside it.
fn studio(tracks: f32) -> Patch {
    let usb = [("usb_sends", 8.0), ("usb_returns", 6.0)];
    let mut computer = dev("daw", "computer", &usb, &[]);
    computer.config.push(ConfigSetting {
        key: "track_count".into(),
        value: tracks,
    });
    Patch {
        devices: vec![
            dev("synth", "synth_voice", &[], &[]),
            dev("spk", "speaker", &[], &[]),
            dev("if", "scarlett_8i6", &[], &[]),
            computer,
        ],
        connections: vec![conn(("synth", 0), ("spk", 0)), conn(("if", 0), ("daw", 0))],
        output: port("spk", 0),
    }
}

/// `patch` with one more device in front, so every index in the schedule shifts.
fn with_extra_device(mut patch: Patch) -> Patch {
    patch
        .devices
        .insert(0, dev("extra", "synth_voice", &[], &[]));
    patch
}

fn engine(patch: &Patch) -> SceneEngine {
    SceneEngine::from_patch(patch).expect("the patch builds")
}

fn render(engine: &mut SceneEngine, quanta: usize) -> Vec<f32> {
    (0..quanta)
        .flat_map(|_| {
            engine.render_quantum();
            engine.host.clone()
        })
        .collect()
}

fn peak(samples: &[f32]) -> f32 {
    samples.iter().fold(0.0, |p, s| p.max(s.abs()))
}

fn largest_step(samples: &[f32]) -> f32 {
    samples
        .windows(2)
        .fold(0.0, |s, w| s.max((w[1] - w[0]).abs()))
}

/// Swap between the tone and `other` again and again, and hold every swap to the bound: the tone's own
/// steepest step, plus the fade's sin(π/256) = 1.2272 % of the peak. The swaps fall at different points
/// of the tone's cycle, so the output they interrupt differs each time.
fn assert_swaps_stay_within_the_bound(other: &Patch, carry: Carry) {
    let mut e = engine(&tone());
    render(&mut e, 12); // past the filters' start-up
    let steady = render(&mut e, 8);
    let (loudest, own) = (peak(&steady), largest_step(&steady));
    assert!((0.1..0.9).contains(&loudest), "a clean tone, got {loudest}");
    let mut last = steady[steady.len() - 1];
    for swap in 0..12 {
        let next = if swap % 2 == 0 { other } else { &tone() };
        e.queue_patch(next, carry).expect("builds");
        assert!(!e.pending.as_ref().unwrap().handover.is_seamless());
        let mut heard = vec![last];
        heard.extend(render(&mut e, 5 + swap % 3));
        assert!(!e.has_pending_scene(), "installed");
        last = heard[heard.len() - 1];
        let bound = own + 0.012_272 * loudest.max(peak(&heard)) + 1e-4;
        let step = largest_step(&heard);
        assert!(step <= bound, "swap {swap}: {step} > {bound}");
    }
}

#[test]
fn unplugging_a_sounding_cable_stays_within_the_bound() {
    let mut unplugged = tone();
    unplugged.connections.pop();
    assert_swaps_stay_within_the_bound(&unplugged, Carry::Unchanged);
}

#[test]
fn reconfiguring_a_sounding_device_stays_within_the_bound() {
    let mut hi_z = tone();
    hi_z.devices[2] = dev("if", "scarlett_8i6", &[("inst1", 1.0)], &MONITORING);
    assert_swaps_stay_within_the_bound(&hi_z, Carry::Unchanged);
}

#[test]
fn reloading_a_sounding_scene_stays_within_the_bound() {
    assert_swaps_stay_within_the_bound(&tone(), Carry::Nothing);
}

#[test]
fn an_unrelated_edit_does_not_change_one_sample() {
    let (mut edited, mut untouched) = (engine(&studio(1.0)), engine(&studio(1.0)));
    for e in [&mut edited, &mut untouched] {
        e.note_on("synth", 69, 100);
        render(e, 30);
    }
    edited
        .queue_patch(&with_extra_device(studio(1.0)), Carry::Unchanged)
        .expect("builds");
    let expected = render(&mut untouched, 60);
    assert!(peak(&expected) > 0.1);
    assert_eq!(render(&mut edited, 60), expected);
}

#[test]
fn a_held_note_survives_an_edit_on_its_own_path() {
    let mut e = engine(&studio(1.0));
    e.note_on("synth", 69, 100);
    render(&mut e, 30);
    let mut patched = studio(1.0);
    patched.connections.push(conn(("synth", 0), ("if", 0))); // loads the sounding output
    e.queue_patch(&patched, Carry::Unchanged).expect("builds");
    render(&mut e, 4);
    assert!(peak(&render(&mut e, 40)) > 0.1, "still sounding");
    e.note_off("synth", 69);
    render(&mut e, 20);
    assert!(peak(&render(&mut e, 10)) < 0.01, "and still releasable");
}

#[test]
fn a_note_played_while_a_scene_waits_sounds_in_it() {
    for carry in [Carry::Unchanged, Carry::Nothing] {
        for quanta_after_queueing in 0..3 {
            let mut e = engine(&studio(1.0));
            render(&mut e, 50);
            let mut patched = studio(1.0);
            patched.connections.push(conn(("synth", 0), ("if", 0)));
            e.queue_patch(&patched, carry).expect("builds");
            render(&mut e, quanta_after_queueing);
            e.note_on("synth", 69, 100);
            render(&mut e, 4);
            assert!(peak(&render(&mut e, 20)) > 0.1, "{carry:?}");
        }
    }
}

/// Drain track 0's stream like the worklet does, as sample frames.
fn drain(e: &mut SceneEngine) -> Vec<f32> {
    let n = e.drain_record("daw", 0);
    e.record[..n]
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .collect()
}

fn start_recording(e: &mut SceneEngine) {
    e.set_track_armed("daw", 0, true);
    e.transport_record_enable("daw", true);
    e.transport_play("daw");
}

#[test]
fn a_rolling_transport_and_its_take_run_through_edits() {
    let mut e = engine(&studio(1.0));
    start_recording(&mut e);
    let mut frames = 0;
    let mut quanta = 0;
    let more_tracks = with_extra_device(studio(3.0));
    for next in [with_extra_device(studio(1.0)), studio(1.0), more_tracks] {
        for _ in 0..7 {
            e.render_quantum();
            quanta += 1;
            frames += drain(&mut e).len();
        }
        e.queue_patch(&next, Carry::Unchanged).expect("allowed");
        assert!(e.pending_restarted_recorders().is_empty());
    }
    for _ in 0..7 {
        e.render_quantum();
        quanta += 1;
        frames += drain(&mut e).len();
    }
    assert!(!e.has_pending_scene());
    assert_eq!(e.track_count("daw"), 3);
    assert!(e.is_recording("daw"));
    assert_eq!(e.playhead("daw"), f64::from(quanta * 128));
    assert_eq!(frames, quanta as usize * 128, "every block is in the take");
}

#[test]
fn an_edit_that_would_end_a_take_is_refused_and_changes_nothing() {
    let mut e = engine(&studio(1.0));
    start_recording(&mut e);
    render(&mut e, 3);
    let mut removed = studio(1.0);
    removed.devices.pop();
    removed.connections.pop();
    for (next, carry) in [(removed, Carry::Unchanged), (studio(1.0), Carry::Nothing)] {
        let refused = e.queue_patch(&next, carry).expect_err("refused");
        assert!(matches!(refused, LoadError::Recording(_)));
    }
    render(&mut e, 3);
    assert_eq!(drain(&mut e).len(), 6 * 128);
    e.transport_stop("daw");
    e.queue_patch(&studio(1.0), Carry::Nothing)
        .expect("no take is running any more");
}

/// A command given between queueing a fresh scene and its install is for the recorder that stays.
#[test]
fn transport_commands_reach_the_recorder_that_stays() {
    let mut e = engine(&studio(1.0));
    e.queue_patch(&studio(1.0), Carry::Nothing).expect("builds");
    assert_eq!(e.pending_restarted_recorders(), ["daw"]);
    e.transport_seek("daw", 640.0);
    start_recording(&mut e);
    render(&mut e, 5);
    assert!(e.is_recording("daw"));
    let recorded = drain(&mut e).len();
    assert_eq!(e.playhead("daw"), 640.0 + recorded as f64);
}

/// An edit made while a loaded scene still waits must not bring the scene before it back to life.
#[test]
fn an_edit_on_top_of_a_waiting_scene_stays_fresh() {
    let mut e = engine(&studio(1.0));
    e.transport_play("daw");
    render(&mut e, 5);
    e.queue_patch(&studio(1.0), Carry::Nothing).expect("builds");
    e.queue_patch(&with_extra_device(studio(1.0)), Carry::Unchanged)
        .expect("builds");
    render(&mut e, 4);
    assert!(!e.is_rolling("daw"));
    assert_eq!(e.playhead("daw"), 0.0);
}

/// With the context suspended since the start, only the scene that replaced the first one is heard.
#[test]
fn a_scene_replaced_before_the_first_quantum_never_sounds() {
    let mut silent = tone();
    silent.devices[2].params[2].value = 0.0;
    let mut e = engine(&tone());
    e.queue_patch(&silent, Carry::Nothing).expect("builds");
    assert!(peak(&render(&mut e, 10)) < 1e-3);
}
