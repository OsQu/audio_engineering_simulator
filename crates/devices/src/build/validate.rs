//! The numeric checks on a patch: every config, param and cable value against its declared limits.
//!
//! The engine's constructors assert on impossible values and size their buffers from counts, and a
//! panic in the browser's WASM engine is permanent. So a value a hand-edited or corrupt scene could
//! carry is checked here before it reaches one. Limits come from the descriptors (and the cable
//! catalog), never from this file.

use std::fmt;
use std::ops::RangeInclusive;

use crate::cables::{CABLE_CAPACITANCE_FARADS, CABLE_RESISTANCE_OHMS};
use crate::catalog::{ConfigKind, DeviceDescriptor, config_descriptors};
use crate::scene::{Connection, DeviceInstance, PortRef};

/// A number in a patch that its device or cable can't take. Names the device or connection.
#[derive(Debug, Clone, PartialEq)]
pub enum ValueError {
    /// A structural config is not finite or lies outside its descriptor's limits.
    ConfigOutOfRange {
        device: String,
        key: String,
        value: f32,
        min: f32,
        max: f32,
    },
    /// A selector config names a value that isn't one of its descriptor's options.
    ConfigNotAnOption {
        device: String,
        key: String,
        value: f32,
    },
    /// A saved param value is not finite or lies outside its descriptor's range.
    ParamOutOfRange {
        device: String,
        param: u32,
        label: String,
        value: f32,
        min: f32,
        max: f32,
    },
    /// A connection's cable has a non-finite or out-of-range electrical value. Names both ends.
    CableOutOfRange {
        from: PortRef,
        to: PortRef,
        /// What is out of range, with its unit: "resistance (ohms)" or "capacitance (farads)".
        quantity: &'static str,
        value: f32,
        min: f32,
        max: f32,
    },
}

impl fmt::Display for ValueError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ConfigOutOfRange {
                device,
                key,
                value,
                min,
                max,
            } => write!(
                f,
                "device {device:?} config {key:?} is {value}, outside {min} to {max}"
            ),
            Self::ConfigNotAnOption { device, key, value } => write!(
                f,
                "device {device:?} config {key:?} is {value}, which is not one of its options"
            ),
            Self::ParamOutOfRange {
                device,
                param,
                label,
                value,
                min,
                max,
            } => write!(
                f,
                "device {device:?} param {param} ({label}) is {value}, outside {min} to {max}"
            ),
            Self::CableOutOfRange {
                from,
                to,
                quantity,
                value,
                min,
                max,
            } => write!(
                f,
                "cable {:?} port {} -> {:?} port {}: {quantity} is {value}, outside {min} to {max}",
                from.device, from.port, to.device, to.port
            ),
        }
    }
}

/// Check `device`'s structural configs. An unknown device type passes (building it reports the error),
/// as does an unknown key, which no builder reads.
pub(super) fn configs(device: &DeviceInstance) -> Result<(), ValueError> {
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
            ConfigKind::Select => ValueError::ConfigNotAnOption { device, key, value },
            ConfigKind::Toggle | ConfigKind::Count => ValueError::ConfigOutOfRange {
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
) -> Result<(), ValueError> {
    for setting in &device.params {
        let Some(param) = descriptor.params.get(setting.id as usize) else {
            continue;
        };
        if !(param.min..=param.max).contains(&setting.value) {
            return Err(ValueError::ParamOutOfRange {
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
pub(super) fn cable(conn: &Connection) -> Result<(), ValueError> {
    let Some(cable) = &conn.cable else {
        return Ok(());
    };
    let check = |quantity, value: f32, limits: RangeInclusive<f32>| {
        if limits.contains(&value) {
            return Ok(());
        }
        Err(ValueError::CableOutOfRange {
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
