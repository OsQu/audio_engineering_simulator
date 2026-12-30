use crate::scene::{ConfigSetting, Connection, DeviceInstance, Patch, PortRef};
use crate::{BuiltScene, Carry, build_patch};
use engine::{AnalogRate, VoltageBuffer};

const BLOCK_LEN: usize = 1024;

fn device(id: &str, type_id: &str, config: &[(&str, f32)]) -> DeviceInstance {
    DeviceInstance {
        id: id.into(),
        type_id: type_id.into(),
        params: vec![],
        config: config
            .iter()
            .map(|&(key, value)| ConfigSetting {
                key: key.into(),
                value,
            })
            .collect(),
    }
}

/// `synth → speaker`, tapped at the speaker, beside `others`.
fn scene(others: Vec<DeviceInstance>) -> BuiltScene {
    let port = |device: &str| PortRef {
        device: device.into(),
        port: 0,
    };
    let mut devices = others;
    devices.push(device("synth", "synth_voice", &[]));
    devices.push(device("spk", "speaker", &[]));
    let patch = Patch {
        devices,
        connections: vec![Connection {
            from: port("synth"),
            to: port("spk"),
            cable: None,
            duplex: false,
        }],
        output: port("spk"),
    };
    build_patch(&patch, BLOCK_LEN, AnalogRate::new(384_000.0), 0).expect("the scene builds")
}

fn computer(tracks: f32) -> DeviceInstance {
    device("daw", "computer", &[("track_count", tracks)])
}

/// A scene with a two-track computer recording on its second track, a few blocks in.
fn recording() -> BuiltScene {
    let mut scene = scene(vec![computer(2.0)]);
    let daw = scene.daw("daw").expect("the computer is a DAW");
    daw.set_track_armed(1, true);
    daw.set_record_enabled(true);
    daw.play();
    let mut out = VoltageBuffer::zeros(BLOCK_LEN, AnalogRate::new(384_000.0));
    for _ in 0..3 {
        scene.schedule_mut().process(&mut out);
    }
    scene
}

#[test]
fn an_unrelated_edit_keeps_the_recorder_and_is_seamless() {
    let mut old = recording();
    let mut new = scene(vec![device("extra", "scarlett_8i6", &[]), computer(2.0)]);
    let plan = old.plan_handover(&mut new, Carry::Unchanged).expect("ok");
    assert!(plan.is_seamless());
    assert!(!plan.restarts_recorder("daw"));
    new.take_over(&mut old, &plan);
    let daw = new.daw("daw").unwrap();
    assert_eq!(daw.transport().playhead(), 3 * 128);
    assert!(daw.is_capturing(1));
    let mut take = [0u8; 4 * 1024];
    assert_eq!(daw.drain_record_into(1, &mut take), 3 * 128 * 4);
}

#[test]
fn the_order_of_config_settings_does_not_make_another_device() {
    let config = [("usb_sends", 8.0), ("track_count", 2.0)];
    let reversed = [config[1], config[0]];
    let mut old = scene(vec![device("daw", "computer", &config)]);
    let new = scene(vec![device("daw", "computer", &reversed)]);
    let same = old.continuity(&new);
    assert_eq!(same.recorders.len(), 0);
    assert_eq!(same.nodes.len(), old.identities["daw"].nodes.len() + 2);
    assert_eq!(old.track_count("daw"), 2);
}

#[test]
fn a_recorder_with_more_tracks_continues_the_take() {
    let mut old = recording();
    let mut new = scene(vec![computer(4.0)]);
    let plan = old.plan_handover(&mut new, Carry::Unchanged).expect("ok");
    assert!(!plan.restarts_recorder("daw"));
    new.take_over(&mut old, &plan);
    let daw = new.daw("daw").unwrap();
    assert_eq!(daw.track_count(), 4);
    assert_eq!(daw.transport().playhead(), 3 * 128);
    assert!(daw.is_capturing(1));
}

#[test]
fn an_edit_that_would_cut_the_take_short_is_refused() {
    let without_the_computer = scene(vec![]);
    let another_type = scene(vec![device("daw", "scarlett_8i6", &[])]);
    let without_the_track = scene(vec![computer(1.0)]);
    for mut next in [without_the_computer, another_type, without_the_track] {
        let refused = recording()
            .plan_handover(&mut next, Carry::Unchanged)
            .expect_err("the take would end");
        assert_eq!(refused.device, "daw");
        assert!(refused.to_string().contains("stop recording first"));
    }
    let mut same = scene(vec![computer(2.0)]);
    assert!(
        recording()
            .plan_handover(&mut same, Carry::Nothing)
            .is_err(),
        "loading a scene restarts even an identical recorder"
    );
}

#[test]
fn a_recorder_that_captures_nothing_can_go() {
    let mut old = recording();
    old.daw("daw").unwrap().stop();
    let plan = old
        .plan_handover(&mut scene(vec![]), Carry::Unchanged)
        .expect("no take is running");
    assert_eq!(plan.restarted_recorders(), ["daw"]);
}

#[test]
fn removing_an_unarmed_track_leaves_the_other_take_alone() {
    let mut old = recording();
    let daw = old.daw("daw").unwrap();
    daw.set_track_armed(1, false);
    daw.set_track_armed(0, true);
    let mut next = scene(vec![computer(1.0)]);
    assert!(old.plan_handover(&mut next, Carry::Unchanged).is_ok());
}
