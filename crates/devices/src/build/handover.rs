//! Carrying a running scene into the one an edit replaces it with, matched up by device.
//!
//! A device that keeps its id, type and structural config is the same device: its nodes move over with
//! everything they hold. One whose config changed is rebuilt and starts fresh, except that a recorder
//! continues its session on the tracks that remain. The engine side is
//! [`Schedule::plan_handover`](engine::Schedule::plan_handover).
//!
//! An edit that would cut a take short is refused while planning, before anything changes.

use super::BuiltScene;
use crate::catalog::BuiltDevice;
use crate::scene::{ConfigSetting, Patch};
use engine::{Continuity, EventInputId, Handover, NodeId};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

/// What makes a device the same device in the next scene, and the nodes it expanded into.
pub(super) struct DeviceIdentity {
    type_id: String,
    config: Vec<ConfigSetting>,
    nodes: Vec<NodeId>,
}

impl DeviceIdentity {
    /// Whether both describe the same build. The order settings are listed in doesn't matter.
    fn is_same_build(&self, other: &Self) -> bool {
        self.type_id == other.type_id
            && self.config.len() == other.config.len()
            && self.config.iter().all(|c| other.config.contains(c))
    }
}

/// Every device's identity, by scene id, once `built`.
pub(super) fn identities(
    patch: &Patch,
    built: &BTreeMap<String, BuiltDevice>,
) -> BTreeMap<String, DeviceIdentity> {
    patch
        .devices
        .iter()
        .map(|device| {
            let identity = DeviceIdentity {
                type_id: device.type_id.clone(),
                config: device.config.clone(),
                nodes: built[&device.id].nodes.clone(),
            };
            (device.id.clone(), identity)
        })
        .collect()
}

/// How much of the running scene the next one continues.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Carry {
    /// An edit: every device that stays the same goes on undisturbed.
    Unchanged,
    /// Another scene, or a restart of this one: every device starts fresh.
    Nothing,
}

/// The change would cut short a take that `device` is recording.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TakeInProgress {
    pub device: String,
}

impl fmt::Display for TakeInProgress {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{:?} is recording, and this would cut its take short; stop recording first",
            self.device
        )
    }
}

impl std::error::Error for TakeInProgress {}

/// How the next scene continues the running one: made by [`BuiltScene::plan_handover`], carried out by
/// [`BuiltScene::take_over`].
#[derive(Debug, Default)]
pub struct SceneHandover {
    schedule: Handover,
    /// Recorders of either scene whose session doesn't continue.
    restarted_recorders: Vec<String>,
}

impl SceneHandover {
    /// Whether the output continues exactly where it was. If not, it may jump at the swap.
    #[must_use]
    pub fn is_seamless(&self) -> bool {
        self.schedule.is_seamless()
    }

    /// The engine's part of the plan, for the queues addressed to the old schedule.
    #[must_use]
    pub fn schedule(&self) -> &Handover {
        &self.schedule
    }

    /// The recorders, by device id, that are gone or stopped at the start after the handover.
    #[must_use]
    pub fn restarted_recorders(&self) -> &[String] {
        &self.restarted_recorders
    }

    /// Whether `device`'s recorder starts over (or doesn't exist) in the next scene.
    #[must_use]
    pub fn restarts_recorder(&self, device: &str) -> bool {
        self.restarted_recorders.iter().any(|d| d == device)
    }
}

impl BuiltScene {
    /// Plan how `next` continues this running scene. Off the audio path: it allocates.
    ///
    /// # Errors
    /// [`TakeInProgress`] if a track that is capturing now has no successor in `next`.
    pub fn plan_handover(
        &mut self,
        next: &mut Self,
        carry: Carry,
    ) -> Result<SceneHandover, TakeInProgress> {
        let continuity = match carry {
            Carry::Unchanged => self.continuity(next),
            // A note played while the scene waited is meant for the instrument, whichever scene it is in.
            Carry::Nothing => Continuity {
                events: self.shared_event_inputs(next),
                ..Continuity::default()
            },
        };
        let mut restarted_recorders = Vec::new();
        let recorders: BTreeSet<&String> =
            self.daw_nodes.keys().chain(next.daw_nodes.keys()).collect();
        for device in recorders.into_iter().cloned().collect::<Vec<_>>() {
            let continues = self.recorder_continues(next, &device, carry);
            let tracks = if continues {
                next.track_count(&device)
            } else {
                restarted_recorders.push(device.clone());
                0
            };
            if self.is_capturing_past(&device, tracks) {
                return Err(TakeInProgress { device });
            }
        }
        Ok(SceneHandover {
            schedule: self.schedule.plan_handover(&next.schedule, continuity),
            restarted_recorders,
        })
    }

    /// Continue from `previous` along a `plan` made for these two scenes. Run it between blocks; it
    /// neither allocates, frees nor panics.
    pub fn take_over(&mut self, previous: &mut Self, plan: &SceneHandover) {
        self.schedule
            .take_over(&mut previous.schedule, &plan.schedule);
    }

    fn continuity(&self, next: &Self) -> Continuity {
        let mut same = Continuity {
            events: self.shared_event_inputs(next),
            ..Continuity::default()
        };
        for (id, old) in &self.identities {
            let Some(new) = next.identities.get(id) else {
                continue;
            };
            if old.is_same_build(new) {
                same.nodes
                    .extend(old.nodes.iter().copied().zip(new.nodes.iter().copied()));
            } else if let (Some(&from), Some(&to)) =
                (self.daw_nodes.get(id), next.daw_nodes.get(id))
            {
                same.recorders.push((from, to));
            }
        }
        same
    }

    /// The event inputs of the devices both scenes can play.
    fn shared_event_inputs(&self, next: &Self) -> Vec<(EventInputId, EventInputId)> {
        self.events
            .iter()
            .filter_map(|(id, &from)| Some((from, next.event_input(id)?)))
            .collect()
    }

    fn recorder_continues(&self, next: &Self, device: &str, carry: Carry) -> bool {
        carry == Carry::Unchanged
            && self.daw_nodes.contains_key(device)
            && next.daw_nodes.contains_key(device)
    }

    fn track_count(&mut self, device: &str) -> usize {
        self.daw(device).map_or(0, |daw| daw.track_count())
    }

    /// Whether `device` is capturing on any track from `first` on.
    fn is_capturing_past(&mut self, device: &str, first: usize) -> bool {
        self.daw(device)
            .is_some_and(|daw| (first..daw.track_count()).any(|t| daw.is_capturing(t)))
    }
}

#[cfg(test)]
mod tests;
