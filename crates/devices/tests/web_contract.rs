//! Pins the serialized shapes the web UI mirrors by hand (`web/src/catalog.ts`, `web/src/scene.ts`).
//!
//! The UI can't import these types, so this test writes what Rust really serializes to a committed
//! JSON fixture, and Vitest checks the TypeScript side against that file. This half fails when the
//! file no longer matches the code.

use std::collections::BTreeSet;
use std::path::PathBuf;

use devices::{
    AssetBuildError, BuildError, CableSpec, CableType, ConfigSetting, Connection, DeviceConfig,
    DeviceDescriptor, DeviceInstance, ParamSetting, Patch, PortRef, build_patch, cable_types,
    describe_device, descriptors,
};
use engine::AnalogRate;
use serde::Serialize;

const UPDATE_VAR: &str = "UPDATE_WEB_CONTRACT";
const REFRESH: &str = "UPDATE_WEB_CONTRACT=1 cargo test -p devices --test web_contract";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WebContract {
    catalog: Vec<DeviceDescriptor>,
    cables: Vec<CableType>,
    sized_computer: SizedDevice,
    /// A patch with every optional field present, so each field name is pinned.
    patch: Patch,
    /// The banks the host must supply for every catalog device to build.
    soundfonts: Vec<SoundFontRef>,
}

#[derive(Serialize)]
struct SoundFontRef {
    id: String,
}

/// A device whose face depends on its config, described at that config.
#[derive(Serialize)]
struct SizedDevice {
    config: Vec<ConfigSetting>,
    descriptor: DeviceDescriptor,
}

/// The computer attached to an 8-send / 6-return interface. Two tracks, so the order of the
/// track × return crossbar shows in its param ids.
fn sized_computer() -> SizedDevice {
    let config: Vec<ConfigSetting> = [
        ("usb_sends", 8.0),
        ("usb_returns", 6.0),
        ("track_count", 2.0),
    ]
    .map(|(key, value)| ConfigSetting {
        key: key.into(),
        value,
    })
    .into();
    let descriptor = describe_device("computer", &DeviceConfig::new(&config))
        .expect("computer is in the catalog");
    SizedDevice { config, descriptor }
}

fn port(device: &str, port: u32) -> PortRef {
    PortRef {
        device: device.into(),
        port,
    }
}

fn full_patch() -> Patch {
    Patch {
        devices: vec![DeviceInstance {
            id: "a".into(),
            type_id: "scarlett_8i6".into(),
            params: vec![ParamSetting { id: 0, value: 1.0 }],
            config: vec![ConfigSetting {
                key: "inst1".into(),
                value: 1.0,
            }],
        }],
        connections: vec![Connection {
            from: port("a", 2),
            to: port("a", 0),
            cable: Some(CableSpec {
                type_id: Some("patch_short".into()),
                resistance_ohms: 0.5,
                capacitance_farads: 0.25,
            }),
            duplex: true,
        }],
        output: port("a", 2),
    }
}

/// Build each catalog device with no banks loaded and collect the ids it asks for.
fn required_soundfonts(catalog: &[DeviceDescriptor]) -> Vec<SoundFontRef> {
    let ids: BTreeSet<String> = catalog
        .iter()
        .filter_map(|device| {
            let patch = Patch {
                devices: vec![DeviceInstance {
                    id: "a".into(),
                    type_id: device.type_id.clone(),
                    params: vec![],
                    config: vec![],
                }],
                connections: vec![],
                output: port("a", 0),
            };
            // Other errors (a device with no analog output to tap) don't concern the banks.
            match build_patch(&patch, 1024, AnalogRate::new(384_000.0), 0) {
                Err(BuildError::Asset(AssetBuildError::MissingSoundFont { asset_id })) => {
                    Some(asset_id)
                }
                _ => None,
            }
        })
        .collect();
    ids.into_iter().map(|id| SoundFontRef { id }).collect()
}

#[test]
fn web_contract_fixture_is_current() {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../web/test/fixtures/engine-contract.json");
    let catalog = descriptors();
    let contract = WebContract {
        soundfonts: required_soundfonts(&catalog),
        catalog,
        cables: cable_types(),
        sized_computer: sized_computer(),
        patch: full_patch(),
    };
    let current = serde_json::to_string_pretty(&contract).expect("contract serializes") + "\n";

    if std::env::var_os(UPDATE_VAR).is_some() {
        std::fs::write(&path, current).expect("fixture is writable");
        return;
    }

    // Compare values, not text: the web formatter owns the file's layout.
    let parse = |json: &str| serde_json::from_str::<serde_json::Value>(json).ok();
    let committed = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        parse(&committed) == parse(&current),
        "web/test/fixtures/engine-contract.json is stale: the catalog, cables or patch format \
         changed.\nRefresh it with:\n\n    {REFRESH}\n\nthen run `pnpm run test` in web/ to see \
         what the UI has to change."
    );
}
