//! Handing a running [`Schedule`]'s state to the one that replaces it, so a structural edit doesn't
//! restart what it didn't touch.
//!
//! A replacement schedule starts with fresh nodes. For a node that is the same in both patches, the
//! handover **moves the running node over**, with everything it holds: envelopes, filter memory, held
//! notes, a transport. No node type has to take part. Around the nodes it also carries what the
//! schedule keeps for them: the control-param glides, the cable filters and interference of
//! connections present in both, the last output block (delayed connections read it) and the clock.
//!
//! Work is split by thread. [`Schedule::plan_handover`] compares the two schedules and allocates; it
//! belongs with `compile`. [`Schedule::take_over`] only swaps and copies along the plan, so it may run
//! between two blocks on the audio thread. The displaced fresh nodes end up in the old schedule.
//!
//! What depends on the wiring is **not** carried: divider gains, cable corners and the phantom
//! operating point are always the new schedule's own.

use super::{EdgeKind, EdgeTransform, EventInputId, Schedule, Step};
use crate::graph::NodeId;
use std::collections::BTreeMap;

/// Which parts of two patches are the same thing, as `(running, replacement)` pairs. The caller knows
/// this (a device kept its identity and configuration); the schedules can't.
#[derive(Debug, Default)]
pub struct Continuity {
    /// Nodes built the same way in both. A pair whose lane counts differ (rewiring changed how many
    /// conductors the node runs on) is left out, and the replacement starts fresh.
    pub nodes: Vec<(NodeId, NodeId)>,
    /// Recorders built differently that continue the same session: see
    /// [`MultitrackRecorder::take_over`](crate::MultitrackRecorder::take_over).
    pub recorders: Vec<(NodeId, NodeId)>,
    /// Event inputs whose undelivered events should reach the replacement.
    pub events: Vec<(EventInputId, EventInputId)>,
}

/// A connection's place in a schedule: which step list, and where in it.
#[derive(Debug, Clone, Copy)]
struct EdgeRef {
    delayed: bool,
    index: usize,
}

/// What [`Schedule::take_over`] moves, worked out ahead by [`Schedule::plan_handover`]. All pairs are
/// `(running, replacement)` indices, meaningful only for the two schedules it was planned for.
#[derive(Debug, Default)]
pub struct Handover {
    nodes: Vec<(usize, usize)>,
    recorders: Vec<(usize, usize)>,
    output_lanes: Vec<(usize, usize)>,
    params: Vec<(usize, usize)>,
    edges: Vec<(EdgeRef, EdgeRef)>,
    events: Vec<(EventInputId, EventInputId)>,
    seamless: bool,
}

impl Handover {
    /// Whether everything that feeds the output tap carries over unchanged, so the replacement
    /// continues the output exactly where the running schedule left it.
    #[must_use]
    pub fn is_seamless(&self) -> bool {
        self.seamless
    }

    /// Where events queued for `target` go after the handover, or `None` if nothing takes them.
    pub(crate) fn event_target(&self, target: EventInputId) -> Option<EventInputId> {
        self.events
            .iter()
            .find(|(from, _)| *from == target)
            .map(|&(_, to)| to)
    }
}

/// A contiguous run of pool lanes.
#[derive(Clone, Copy, Default)]
struct Run {
    start: usize,
    len: usize,
}

/// A schedule's wiring, read back from its steps.
struct Wiring<'a> {
    /// Per node: its input and output lanes.
    inputs: Vec<Run>,
    outputs: Vec<Run>,
    /// The node owning each output lane.
    output_owner: Vec<usize>,
    /// Input lane → the connection feeding it: its place, source lane and behavior.
    feeds: BTreeMap<usize, (EdgeRef, usize, &'a EdgeKind)>,
}

impl<'a> Wiring<'a> {
    fn of(schedule: &'a Schedule) -> Self {
        let node_count = schedule.nodes.len();
        let mut wiring = Self {
            inputs: vec![Run::default(); node_count],
            outputs: vec![Run::default(); node_count],
            output_owner: vec![0; schedule.output_pool.len()],
            feeds: BTreeMap::new(),
        };
        for (delayed, steps) in [(true, &schedule.delayed_steps), (false, &schedule.steps)] {
            for (index, step) in steps.iter().enumerate() {
                wiring.read(step, EdgeRef { delayed, index });
            }
        }
        wiring
    }

    fn read(&mut self, step: &'a Step, place: EdgeRef) {
        match step {
            Step::Node {
                node,
                in_start,
                in_len,
                out_start,
                out_len,
            } => {
                self.inputs[*node] = Run {
                    start: *in_start,
                    len: *in_len,
                };
                self.outputs[*node] = Run {
                    start: *out_start,
                    len: *out_len,
                };
                self.output_owner[*out_start..*out_start + *out_len].fill(*node);
            }
            Step::Edge { src, dst, kind } => {
                self.feeds.insert(*dst, (place, *src, kind));
            }
        }
    }

    /// An output lane as `(owning node, lane within it)`, comparable across schedules.
    fn source(&self, lane: usize) -> (usize, usize) {
        let node = self.output_owner[lane];
        (node, lane - self.outputs[node].start)
    }
}

/// The two schedules side by side while a handover is planned.
struct Comparison<'a> {
    old: &'a Schedule,
    new: &'a Schedule,
    old_wiring: Wiring<'a>,
    new_wiring: Wiring<'a>,
    /// Replacement node → the running node that moves into its place.
    moved: BTreeMap<usize, usize>,
}

impl<'a> Comparison<'a> {
    fn new(old: &'a Schedule, new: &'a Schedule, nodes: &[(NodeId, NodeId)]) -> Self {
        let moved = nodes
            .iter()
            .map(|&(from, to)| (from.0, to.0))
            .filter(|&(from, to)| interchangeable(old, from, new, to))
            .map(|(from, to)| (to, from))
            .collect();
        Self {
            old,
            new,
            old_wiring: Wiring::of(old),
            new_wiring: Wiring::of(new),
            moved,
        }
    }

    /// The two feeds of lane `k` into replacement node `to` and the running node `from`, if the same
    /// source drives both.
    fn same_feed(&self, from: usize, to: usize, k: usize) -> Option<(Feed<'a>, Feed<'a>)> {
        let old = self.feed(&self.old_wiring, from, k)?;
        let new = self.feed(&self.new_wiring, to, k)?;
        let (old_node, old_lane) = self.old_wiring.source(old.src);
        let (new_node, new_lane) = self.new_wiring.source(new.src);
        (self.moved.get(&new_node) == Some(&old_node) && old_lane == new_lane).then_some((old, new))
    }

    fn feed(&self, wiring: &Wiring<'a>, node: usize, k: usize) -> Option<Feed<'a>> {
        let &(place, src, kind) = wiring.feeds.get(&(wiring.inputs[node].start + k))?;
        Some(Feed { place, src, kind })
    }

    fn kept_edges(&self) -> Vec<(EdgeRef, EdgeRef)> {
        self.moved
            .iter()
            .flat_map(|(&to, &from)| {
                (0..self.new_wiring.inputs[to].len).filter_map(move |k| {
                    let (old, new) = self.same_feed(from, to, k)?;
                    Some((old.place, new.place))
                })
            })
            .collect()
    }

    /// Whether the output tap, and everything upstream of it, is the same in both schedules.
    fn is_seamless(&self) -> bool {
        let (old_tap, old_lane) = self.old_wiring.source(self.old.out_buf);
        let (new_tap, new_lane) = self.new_wiring.source(self.new.out_buf);
        if self.moved.get(&new_tap) != Some(&old_tap) || old_lane != new_lane {
            return false;
        }
        let mut seen = vec![false; self.new.nodes.len()];
        let mut pending = vec![new_tap];
        while let Some(to) = pending.pop() {
            if std::mem::replace(&mut seen[to], true) {
                continue;
            }
            match self.unchanged_sources(to) {
                Some(sources) => pending.extend(sources),
                None => return false,
            }
        }
        true
    }

    /// The nodes feeding replacement node `to`, or `None` if it or any of its inputs changed.
    fn unchanged_sources(&self, to: usize) -> Option<Vec<usize>> {
        let from = *self.moved.get(&to)?;
        if phantom_at(self.old, from) != phantom_at(self.new, to) {
            return None;
        }
        let mut sources = Vec::new();
        for k in 0..self.new_wiring.inputs[to].len {
            let old_open = self.feed(&self.old_wiring, from, k).is_none();
            let new_open = self.feed(&self.new_wiring, to, k).is_none();
            if old_open && new_open {
                continue;
            }
            let (old, new) = self.same_feed(from, to, k)?;
            if old.place.delayed != new.place.delayed || !old.kind.same_transfer(new.kind) {
                return None;
            }
            sources.push(self.new_wiring.source(new.src).0);
        }
        Some(sources)
    }
}

/// One input lane's incoming connection.
struct Feed<'a> {
    place: EdgeRef,
    src: usize,
    kind: &'a EdgeKind,
}

/// Whether the node `from` of `old` fits where `to` sits in `new`: the same ports on the same lanes, and
/// the same params.
fn interchangeable(old: &Schedule, from: usize, new: &Schedule, to: usize) -> bool {
    let (Some(a), Some(b)) = (old.nodes.get(from), new.nodes.get(to)) else {
        return false;
    };
    let inputs = a.inputs().iter().map(|p| (p.domain(), p.lane_count()));
    let outputs = a.outputs().iter().map(|p| (p.domain(), p.lane_count()));
    inputs.eq(b.inputs().iter().map(|p| (p.domain(), p.lane_count())))
        && outputs.eq(b.outputs().iter().map(|p| (p.domain(), p.lane_count())))
        && old.param_count[from] == new.param_count[to]
}

/// The phantom operating points `compile` solved for `node`, in port order.
fn phantom_at(schedule: &Schedule, node: usize) -> Vec<(usize, f32)> {
    schedule
        .phantom
        .iter()
        .filter(|p| p.node == node)
        .map(|p| (p.port, p.volts.get()))
        .collect()
}

/// Pair up two equally long runs, element by element.
fn paired(from: usize, to: usize, len: usize) -> impl Iterator<Item = (usize, usize)> {
    (0..len).map(move |k| (from + k, to + k))
}

/// Swap `old[from]` with `new[to]`; nothing happens if either is out of range.
fn swap_across<T>(old: &mut [T], from: usize, new: &mut [T], to: usize) {
    if let (Some(a), Some(b)) = (old.get_mut(from), new.get_mut(to)) {
        std::mem::swap(a, b);
    }
}

impl EdgeKind {
    /// Whether both connections turn the same source into the same input.
    fn same_transfer(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Analog(a), Self::Analog(b)) => a.same_transfer(b),
            _ => std::mem::discriminant(self) == std::mem::discriminant(other),
        }
    }
}

impl EdgeTransform {
    fn same_transfer(&self, other: &Self) -> bool {
        self.gain == other.gain
            && self.lowpass.as_ref().map(|f| f.coefficient())
                == other.lowpass.as_ref().map(|f| f.coefficient())
            && self.pickup.as_ref().map(|(_, sigma)| *sigma)
                == other.pickup.as_ref().map(|(_, sigma)| *sigma)
            && self.hum.as_ref().map(|h| h.tone()) == other.hum.as_ref().map(|h| h.tone())
    }

    /// Continue from `previous`: the charge on the cable, and the interference streams.
    fn take_over(&mut self, previous: &Self) {
        if let (Some(new), Some(old)) = (&mut self.lowpass, &previous.lowpass) {
            new.continue_from(old);
        }
        if let (Some((new, _)), Some((old, _))) = (&mut self.pickup, &previous.pickup) {
            new.clone_from(old);
        }
        if let (Some(new), Some(old)) = (&mut self.hum, &previous.hum) {
            new.continue_from(old);
        }
    }
}

impl Schedule {
    /// Work out how `next` can take over from this running schedule, given which parts are
    /// `continuity` between them. Off the audio path: it allocates.
    #[must_use]
    pub fn plan_handover(&self, next: &Self, continuity: Continuity) -> Handover {
        let compared = Comparison::new(self, next, &continuity.nodes);
        let mut plan = Handover {
            recorders: continuity
                .recorders
                .iter()
                .map(|&(from, to)| (from.0, to.0))
                .collect(),
            events: continuity.events,
            edges: compared.kept_edges(),
            seamless: compared.is_seamless(),
            ..Handover::default()
        };
        for (&to, &from) in &compared.moved {
            plan.nodes.push((from, to));
            let lanes = compared.new_wiring.outputs[to];
            let old_start = compared.old_wiring.outputs[from].start;
            plan.output_lanes
                .extend(paired(old_start, lanes.start, lanes.len));
            plan.params.extend(paired(
                self.param_base[from],
                next.param_base[to],
                next.param_count[to],
            ));
        }
        plan
    }

    /// Continue from where `previous` stopped, along a `plan` made for these two schedules. The clock
    /// always carries on, so event timestamps stay valid across the swap.
    ///
    /// A carried param glides from its current value to **this** schedule's value for it. Run it
    /// between blocks; it neither allocates, frees nor panics.
    pub fn take_over(&mut self, previous: &mut Self, plan: &Handover) {
        self.sample_pos = previous.sample_pos;
        for &(from, to) in &plan.nodes {
            swap_across(&mut previous.nodes, from, &mut self.nodes, to);
        }
        for &(from, to) in &plan.output_lanes {
            swap_across(&mut previous.output_pool, from, &mut self.output_pool, to);
        }
        for &(from, to) in &plan.params {
            if let (Some(old), Some(new)) =
                (previous.param_store.get(from), self.param_store.get_mut(to))
            {
                new.continue_from(old);
            }
        }
        for &(from, to) in &plan.edges {
            if let (Some(old), Some(new)) = (previous.transform(from), self.transform(to)) {
                new.take_over(old);
            }
        }
        for &(from, to) in &plan.recorders {
            let old = previous.nodes.get_mut(from).and_then(|n| n.recorder());
            let new = self.nodes.get_mut(to).and_then(|n| n.recorder());
            if let (Some(old), Some(new)) = (old, new) {
                new.take_over(old);
            }
        }
        // The moved nodes still hold the operating point of the old wiring.
        for p in &self.phantom {
            if let Some(node) = self.nodes.get_mut(p.node) {
                node.resolve_phantom(p.port, p.volts);
            }
        }
    }

    fn transform(&mut self, at: EdgeRef) -> Option<&mut EdgeTransform> {
        let steps = if at.delayed {
            &mut self.delayed_steps
        } else {
            &mut self.steps
        };
        match steps.get_mut(at.index) {
            Some(Step::Edge {
                kind: EdgeKind::Analog(transform),
                ..
            }) => Some(transform),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests;
