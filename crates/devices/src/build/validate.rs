//! The numeric checks on a patch: every config, param and cable value against its declared limits.
//!
//! The engine's constructors assert on impossible values and size their buffers from counts, and a
//! panic in the browser's WASM engine is permanent. So a value a hand-edited or corrupt scene could
//! carry is checked here before it reaches one. Limits come from the descriptors (and the cable
//! catalog), never from this file.

use std::ops::RangeInclusive;

use super::BuildError;
use crate::cables::{CABLE_CAPACITANCE_FARADS, CABLE_RESISTANCE_OHMS};
use crate::catalog::{ConfigKind, DeviceDescriptor, config_descriptors};
use crate::scene::{Connection, DeviceInstance};

/// Check `device`'s structural configs. An unknown device type passes (building it reports the error),
/// as does an unknown key, which no builder reads.
pub(super) fn configs(device: &DeviceInstance) -> Result<(), BuildError> {
    let limits = config_descriptors(&device.type_id).unwrap_or_default();
    for setting in &device.config {
        let Some(config) = limits.iter().find(|c| c.key == setting.key) else {
            continue;
        };
        if config.accepts(setting.value) {
            continue;
        }
        let (device, key, value) = (device.id.clone(), setting.key.clone(), setting.value);
        return Err(match config.kind {
            ConfigKind::Select => BuildError::ConfigNotAnOption { device, key, value },
            ConfigKind::Toggle | ConfigKind::Count => BuildError::ConfigOutOfRange {
                device,
                key,
                value,
                min: config.min,
                max: config.max,
            },
        });
    }
    Ok(())
}

/// Check `device`'s saved param values against its own `descriptor`. An unknown param id passes: it
/// drives nothing.
pub(super) fn params(
    device: &DeviceInstance,
    descriptor: &DeviceDescriptor,
) -> Result<(), BuildError> {
    for setting in &device.params {
        let Some(param) = descriptor.params.get(setting.id as usize) else {
            continue;
        };
        if !(param.min..=param.max).contains(&setting.value) {
            return Err(BuildError::ParamOutOfRange {
                device: device.id.clone(),
                param: setting.id,
                label: param.label.clone(),
                value: setting.value,
                min: param.min,
                max: param.max,
            });
        }
    }
    Ok(())
}

/// Check the electrical values of `conn`'s cable, if it has one. A digital or event edge ignores its
/// cable, but a bad value there is still a corrupt patch.
pub(super) fn cable(conn: &Connection) -> Result<(), BuildError> {
    let Some(cable) = &conn.cable else {
        return Ok(());
    };
    let check = |quantity, value: f32, limits: RangeInclusive<f32>| {
        if limits.contains(&value) {
            return Ok(());
        }
        Err(BuildError::CableOutOfRange {
            from: conn.from.clone(),
            to: conn.to.clone(),
            quantity,
            value,
            min: *limits.start(),
            max: *limits.end(),
        })
    };
    check(
        "resistance (ohms)",
        cable.resistance_ohms,
        CABLE_RESISTANCE_OHMS,
    )?;
    check(
        "capacitance (farads)",
        cable.capacitance_farads,
        CABLE_CAPACITANCE_FARADS,
    )
}
