//! Proves every device in the catalog is heap-silent on the audio thread: no allocation and no free
//! while its schedule processes.
//!
//! The scenes are derived from the catalog's descriptors. Each device gets a patch that feeds its
//! inputs and terminates its outputs according to their domain and connector, so a new catalog entry
//! is covered without touching this file.
//!
//! A separate integration-test binary so its counting `#[global_allocator]` is isolated from the
//! library's unit tests.
#![allow(
    unsafe_code,
    reason = "implementing GlobalAlloc (an unsafe trait) is the only way to observe allocations; \
              the impl merely counts and forwards to the System allocator"
)]

use devices::{
    BuiltScene, CableSpec, ConfigDescriptor, ConfigKind, ConfigSetting, Connection, Connector,
    DeviceConfig, DeviceDescriptor, DeviceInstance, Patch, PortDescriptor, PortDirection,
    PortDomain, PortKind, PortRef, SoundFontBankLibrary, build_patch_with_assets,
    cable_matches_connectors, cable_types, connectors_compatible, describe_device, descriptors,
};
use engine::{
    AnalogRate, EventInputId, EventMessage, EventQueue, ParamHandle, ParamQueue, SoundFontBank,
    VoltageBuffer,
};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

/// Counts allocations and deallocations, otherwise delegating to the system allocator.
struct CountingAlloc;

static ALLOCS: AtomicUsize = AtomicUsize::new(0);
static FREES: AtomicUsize = AtomicUsize::new(0);

// SAFETY: every method forwards to `System` with the exact same arguments it received, so the
// allocator contract is upheld; we only add an atomic increment alongside. (`realloc` keeps its
// default, which goes through `alloc` and `dealloc` and so is counted.)
unsafe impl GlobalAlloc for CountingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCS.fetch_add(1, Ordering::Relaxed);
        // SAFETY: forwarding the caller's layout to the system allocator.
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        FREES.fetch_add(1, Ordering::Relaxed);
        // SAFETY: forwarding the caller's ptr+layout back to the system allocator.
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static GLOBAL: CountingAlloc = CountingAlloc;

/// `(allocations, frees)` since the process started.
fn heap_counts() -> (usize, usize) {
    (
        ALLOCS.load(Ordering::Relaxed),
        FREES.load(Ordering::Relaxed),
    )
}

/// 1024 samples at 384 kHz: the block the browser renders per AudioWorklet quantum.
const BLOCK_LEN: usize = 1024;
const ANALOG_RATE_HZ: f64 = 384_000.0;
const BLOCKS: usize = 64;

/// The id of the device being tested in its patch.
const SUBJECT: &str = "subject";
/// The USB channel counts of the interface the computer is paired with (8 sends, 6 returns).
const INTERFACE_USB: (u16, u16) = (8, 6);
/// Smallest swing at the output tap that counts as signal, in volts peak to peak.
const AUDIBLE_V: f32 = 1e-4;

// NB: one `#[test]` — the counters are process-global, so parallel tests would corrupt each other.
#[test]
fn every_catalog_device_processes_without_heap_traffic() {
    let assets = soundfonts();
    let mut edges = Vec::new();
    let mut offenders = Vec::new();

    for device in descriptors() {
        for config in config_variants(&device) {
            let scene = SceneBuilder::around(&device.type_id, &config);
            edges.extend(scene.edges);

            let (heap, swing) = render(&scene.patch, &assets);
            assert!(
                swing > AUDIBLE_V,
                "{} rendered silence (swing {swing} V), so its test proves little; config {config:?}",
                device.type_id
            );
            if heap != (0, 0) {
                offenders.push((device.type_id.clone(), heap));
            }
        }
    }

    assert!(
        offenders.is_empty(),
        "heap traffic in process, as (device the scene is built around, (allocs, frees)); a scene also \
         holds supporting gear, so look for what the listed ones share: {offenders:?}"
    );

    // Guard the coverage itself: each kind of edge the schedule copies appeared in some scene.
    for domain in [
        PortDomain::Analog,
        PortDomain::Acoustic,
        PortDomain::Digital,
        PortDomain::Events,
    ] {
        assert!(
            edges.iter().any(|e| e.domain == domain),
            "no scene had a {domain:?} edge"
        );
    }
    assert!(
        edges.iter().any(|e| e.delayed),
        "no scene had a delayed edge"
    );
}

/// The shared SoundFont, under the id the guitars ask for.
fn soundfonts() -> SoundFontBankLibrary {
    let bytes = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../assets/soundfonts/TimGM6mb.sf2"
    ))
    .expect("the vendored TimGM6mb.sf2 asset");
    let mut library = SoundFontBankLibrary::default();
    library.insert(
        "tim_gm_6mb",
        SoundFontBank::parse(&bytes).expect("valid soundfont"),
    );
    library
}

/// The structural configs to build a device with: its defaults and, if it has any options, all of
/// them engaged (each toggle on, each selector at its first choice).
fn config_variants(device: &DeviceDescriptor) -> Vec<Vec<ConfigSetting>> {
    let engaged = |c: &ConfigDescriptor| ConfigSetting {
        key: c.key.clone(),
        value: c.options.first().map_or(1.0, |option| option.value),
    };
    let options: Vec<ConfigSetting> = device
        .configs
        .iter()
        .filter(|c| c.kind != ConfigKind::Count) // sized to the gear it is plugged into instead
        .map(engaged)
        .collect();
    let mut variants = vec![vec![]];
    if !options.is_empty() {
        variants.push(options);
    }
    variants
}

/// The host-written config keys that size a computer's USB bus to the interface it is plugged into.
fn usb_config((sends, returns): (u16, u16)) -> Vec<ConfigSetting> {
    [("usb_sends", sends), ("usb_returns", returns)]
        .map(|(key, channels)| ConfigSetting {
            key: key.into(),
            value: f32::from(channels),
        })
        .to_vec()
}

fn describe(type_id: &str, config: &[ConfigSetting]) -> DeviceDescriptor {
    describe_device(type_id, &DeviceConfig::new(config)).expect("the type is in the catalog")
}

fn find_port(
    device: &DeviceDescriptor,
    direction: PortDirection,
    matches: impl Fn(&PortDescriptor) -> bool,
) -> Option<&PortDescriptor> {
    device
        .ports
        .iter()
        .find(|p| p.direction == direction && matches(p))
}

fn port_ref(device: &str, port: u32) -> PortRef {
    PortRef {
        device: device.into(),
        port,
    }
}

/// A catalog cable joining the two connectors, or `None` if nothing in the catalog fits.
fn cable_between(from: Connector, to: Connector) -> Option<CableSpec> {
    let types = cable_types();
    let cable = types
        .iter()
        .find(|c| cable_matches_connectors(&c.type_id, from, to))
        .or_else(|| types.first().filter(|_| connectors_compatible(from, to)))?;
    Some(CableSpec {
        type_id: Some(cable.type_id.clone()),
        resistance_ohms: cable.resistance_ohms,
        capacitance_farads: cable.capacitance_farads,
    })
}

struct EdgeKind {
    domain: PortDomain,
    delayed: bool,
}

/// Builds the patch around one device, adding whatever gear its ports need.
struct SceneBuilder {
    patch: Patch,
    edges: Vec<EdgeKind>,
}

impl SceneBuilder {
    fn around(type_id: &str, config: &[ConfigSetting]) -> Self {
        let mut config = config.to_vec();
        if type_id == "computer" {
            config.extend(usb_config(INTERFACE_USB));
        }
        let subject = describe(type_id, &config);

        let mut scene = Self {
            patch: Patch {
                devices: vec![],
                connections: vec![],
                output: port_ref("", 0),
            },
            edges: vec![],
        };
        scene.patch.devices.push(DeviceInstance {
            id: SUBJECT.into(),
            type_id: type_id.into(),
            params: vec![],
            config,
        });

        let mut listeners = vec![];
        for port in &subject.ports {
            match port.direction {
                PortDirection::Input => scene.feed(&subject, port),
                PortDirection::Output => listeners.extend(scene.terminate(&subject, port)),
            }
        }

        // Listen to the device itself if it has an analog output, else to the gear it plays into.
        scene.patch.output = find_port(&subject, PortDirection::Output, |p| {
            p.domain == PortDomain::Analog
        })
        .map(|p| port_ref(SUBJECT, p.id))
        .or_else(|| listeners.into_iter().next())
        .unwrap_or_else(|| panic!("nothing in the catalog can listen to a {type_id}"));
        scene
    }

    /// Add a supporting device and return its id.
    fn add(&mut self, type_id: &str, config: Vec<ConfigSetting>) -> String {
        let id = format!("{type_id}_{}", self.patch.devices.len());
        self.patch.devices.push(DeviceInstance {
            id: id.clone(),
            type_id: type_id.into(),
            params: vec![],
            config,
        });
        id
    }

    fn connect(&mut self, from: PortRef, to: PortRef, cable: Option<CableSpec>) {
        self.push_connection(Connection {
            from,
            to,
            cable,
            duplex: false,
        });
    }

    fn push_connection(&mut self, connection: Connection) {
        let source = self
            .patch
            .devices
            .iter()
            .find(|d| d.id == connection.from.device)
            .expect("connections start at a device in the patch");
        let descriptor = describe(&source.type_id, &source.config);
        let port = find_port(&descriptor, PortDirection::Output, |p| {
            p.id == connection.from.port
        })
        .expect("connections start at an output the device has");
        self.edges.push(EdgeKind {
            domain: port.domain,
            delayed: port.delayed,
        });
        self.patch.connections.push(connection);
    }

    /// Give the subject's `input` a live source. An input nothing fits stays open: its node still
    /// processes, on silence.
    fn feed(&mut self, subject: &DeviceDescriptor, input: &PortDescriptor) {
        let to = port_ref(SUBJECT, input.id);
        match (input.domain, input.connector) {
            (PortDomain::Events, _) => {
                let keys = self.add("midi_controller", vec![]);
                self.connect(port_ref(&keys, 0), to, None);
            }
            (PortDomain::Acoustic, _) => {
                let voice = self.add("vox", vec![]);
                self.connect(port_ref(&voice, 0), to, None);
            }
            (PortDomain::Analog, connector) => {
                if let Some(cable) = cable_between(Connector::QuarterInch, connector) {
                    let synth = self.add("synth_voice", vec![]);
                    self.connect(port_ref(&synth, 0), to, Some(cable));
                }
            }
            (PortDomain::Digital, Connector::Digital) if input.channels == 1 => {
                let synth = self.add("synth_voice", vec![]);
                let ad = self.add("ad_converter", vec![]);
                self.connect(port_ref(&synth, 0), port_ref(&ad, 0), None);
                self.connect(port_ref(&ad, 0), to, None);
            }
            // The output half of a duplex jack brings its own return leg.
            (PortDomain::Digital, _) if input.duplex_partner.is_some() => {}
            // No other gear has this connector (an S/PDIF pair): loop the device's own output back.
            (PortDomain::Digital, connector) => {
                let own_output = find_port(subject, PortDirection::Output, |p| {
                    p.connector == connector && p.channels == input.channels
                });
                if let Some(output) = own_output {
                    self.connect(port_ref(SUBJECT, output.id), to, None);
                }
            }
        }
    }

    /// Plug the subject's `output` into something, returning the analog output to hear it on. Analog
    /// outputs can be listened to directly, so only a mic needs anything: a preamp with 48 V on,
    /// without which a condenser is silent.
    fn terminate(
        &mut self,
        subject: &DeviceDescriptor,
        output: &PortDescriptor,
    ) -> Option<PortRef> {
        if output.connector == Connector::Usb {
            return self.link_usb(subject, output);
        }
        if output.kind == PortKind::Mic {
            let phantom = ConfigSetting {
                key: "phantom".into(),
                value: 1.0,
            };
            let interface = self.add("scarlett_8i6", vec![phantom]);
            self.connect(
                port_ref(SUBJECT, output.id),
                port_ref(&interface, 0),
                cable_between(output.connector, Connector::Combo),
            );
            return None;
        }
        let listener = match (output.domain, output.connector) {
            (PortDomain::Acoustic, _) => "dynamic_mic",
            (PortDomain::Events, _) => "synth_voice",
            (PortDomain::Digital, Connector::Digital) if output.channels == 1 => "da_converter",
            _ => return None,
        };
        let id = self.add(listener, vec![]);
        self.connect(port_ref(SUBJECT, output.id), port_ref(&id, 0), None);
        Some(port_ref(&id, 0))
    }

    /// Link the subject's duplex USB jack to its counterpart: a computer sized to an interface, or an
    /// interface for the computer. The computer's playback leg is the delayed edge.
    fn link_usb(&mut self, subject: &DeviceDescriptor, output: &PortDescriptor) -> Option<PortRef> {
        let returns = find_port(subject, PortDirection::Input, |p| {
            Some(p.id) == output.duplex_partner
        })?
        .channels;
        let (peer_type, peer_config) = if subject.type_id == "computer" {
            ("scarlett_8i6", vec![])
        } else {
            ("computer", usb_config((output.channels, returns)))
        };

        let peer = describe(peer_type, &peer_config);
        let id = self.add(peer_type, peer_config);
        let usb_in = find_port(&peer, PortDirection::Input, |p| {
            p.connector == Connector::Usb
        })?;
        self.push_connection(Connection {
            from: port_ref(SUBJECT, output.id),
            to: port_ref(&id, usb_in.id),
            cable: None,
            duplex: true,
        });
        find_port(&peer, PortDirection::Output, |p| {
            p.domain == PortDomain::Analog
        })
        .map(|p| port_ref(&id, p.id))
    }
}

/// One param the host moves: its handles and range.
struct Knob {
    handles: Vec<ParamHandle>,
    min: f32,
    max: f32,
}

/// Build `patch` and play it for [`BLOCKS`] blocks, returning the `(allocs, frees)` counted from the
/// first block on and the peak-to-peak swing at the output tap (which ignores a phantom DC pedestal).
fn render(patch: &Patch, assets: &SoundFontBankLibrary) -> ((usize, usize), f32) {
    let rate = AnalogRate::new(ANALOG_RATE_HZ);
    let mut scene = build_patch_with_assets(patch, BLOCK_LEN, rate, 0, assets)
        .unwrap_or_else(|e| panic!("the patch around {} builds: {e}", patch.devices[0].type_id));
    roll_daws(&mut scene, patch);
    let knobs = knobs(&scene);
    let note_inputs: Vec<EventInputId> = patch
        .devices
        .iter()
        .filter_map(|d| scene.event_input(&d.id))
        .collect();

    let handle_count = knobs.iter().map(|k| k.handles.len()).sum();
    let mut params = ParamQueue::with_capacity(handle_count);
    let mut events = EventQueue::with_capacity(note_inputs.len());
    let mut out = VoltageBuffer::zeros(BLOCK_LEN, rate);
    let (mut low, mut high) = (f32::INFINITY, f32::NEG_INFINITY);

    let before = heap_counts();
    for block in 0..BLOCKS {
        turn_knobs(&knobs, block, &mut params);
        play_notes(&note_inputs, block, &mut events);
        scene
            .schedule_mut()
            .process_io(&mut out, &mut params, &mut events);
        for &v in out.as_slice() {
            low = low.min(v);
            high = high.max(v);
        }
    }
    let after = heap_counts();

    ((after.0 - before.0, after.1 - before.1), high - low)
}

/// Every param of every device in the scene.
fn knobs(scene: &BuiltScene) -> Vec<Knob> {
    scene
        .device_descriptors()
        .iter()
        .flat_map(|(id, device)| {
            device.params.iter().map(|p| Knob {
                handles: scene.param(id, p.id).to_vec(),
                min: p.min,
                max: p.max,
            })
        })
        .collect()
}

/// Swing each param between its extremes. Four blocks (about 11 ms) or more per swing covers both the
/// 5 ms glide and the settled value after it. Neighbours swing at different speeds, so every
/// combination comes up: a power switch in step against a volume would leave the device silent.
fn turn_knobs(knobs: &[Knob], block: usize, params: &mut ParamQueue) {
    for (i, knob) in knobs.iter().enumerate() {
        let up = (block / (4 * (1 + i % 3))).is_multiple_of(2);
        let target = if up { knob.max } else { knob.min };
        for &handle in &knob.handles {
            assert!(params.set(handle, target), "the queue holds every param");
        }
    }
}

/// Press or release one note per block on every open event input, mid-block. A release names the
/// latest note, the only one a last-note-priority voice lets go of. Presses outpace releases, so
/// polyphonic instruments still hold several voices.
fn play_notes(inputs: &[EventInputId], block: usize, events: &mut EventQueue) {
    let note = 48 + (block % 24) as u8;
    let message = if block % 4 == 3 {
        EventMessage::NoteOff { note: note - 1 }
    } else {
        EventMessage::NoteOn {
            note,
            velocity: 100,
        }
    };
    let when = (block * BLOCK_LEN + BLOCK_LEN / 3) as u64;
    for &input in inputs {
        assert!(
            events.push(when, input, message),
            "the queue holds a block's notes"
        );
    }
}

/// Put every DAW in the scene to work: playing back a file and recording, with its faders gliding.
fn roll_daws(scene: &mut BuiltScene, patch: &Patch) {
    let playback: Vec<u8> = (0..4096)
        .flat_map(|i: usize| {
            let sample: f32 = if i.is_multiple_of(100) { 0.5 } else { -0.25 };
            sample.to_le_bytes()
        })
        .collect();
    for device in &patch.devices {
        let Some(daw) = scene.daw(&device.id) else {
            continue;
        };
        for track in 0..daw.track_count() {
            assert!(
                daw.feed_playback(track, &playback),
                "the ring takes the file"
            );
            daw.set_track_armed(track, true);
            daw.set_track_level(track, 0.5);
        }
        daw.transport_mut().set_record_enabled(true);
        daw.transport_mut().play();
    }
}
