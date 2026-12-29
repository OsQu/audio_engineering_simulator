//! The signal-path latency of a compiled graph: the longest path to the output tap.
//!
//! Each node on a path adds its own group delay and each delayed edge adds one block. A node's
//! outputs are taken to depend on all of its inputs.
//!
//! A path starts where sound enters the graph: at a node with no inputs, an instrument (an event
//! input) or a microphone (an acoustic input). An unpatched line input is silent, so nothing starts
//! there. Only when no such node reaches the tap may a path start anywhere, which covers a recorder
//! playing back and an interface with nothing plugged in.
//!
//! Delayed edges can close loops, so three rules keep a path to the sound's first arrival. It ends at
//! the tap port, it leaves each delayed output port at most once, and it never enters the same input
//! port twice. A lap of a feedback loop therefore adds nothing, whether or not the tap is on the loop,
//! while a round trip through a computer counts its block: it passes the interface's routing matrix
//! twice, but on different inputs.
//!
//! A cross path between loops does count. With two miked monitors, one mic's sound also reaches the
//! other mic through a monitor, and that longer way to the tap enters no port twice.

use crate::graph::Edge;
use crate::node::Node;
use crate::signal::Domain;

/// A path from where sound enters the graph up to some node.
#[derive(Clone, Default)]
struct Path {
    /// Group delay accumulated along the path, in analog-rate samples.
    delay: f64,
    /// The delayed output ports the path has left through, as `(node, port)`.
    crossed: Vec<(usize, usize)>,
    /// The input ports the path has entered, as `(node, port)`.
    entered: Vec<(usize, usize)>,
}

impl Path {
    /// The path continued along `e`, or `None` if that would repeat a port.
    fn along(&self, e: &Edge, block_len: usize) -> Option<Self> {
        let output = (e.from_node.0, e.from_port);
        let input = (e.to_node.0, e.to_port);
        if self.entered.contains(&input) || (e.delayed && self.crossed.contains(&output)) {
            return None;
        }
        let mut next = self.clone();
        next.entered.push(input);
        if e.delayed {
            next.crossed.push(output);
            next.delay += block_len as f64;
        }
        Some(next)
    }
}

/// Keep the longer of `slot` and `candidate`.
fn keep_longer(slot: &mut Option<Path>, candidate: Path) {
    if slot.as_ref().is_none_or(|p| candidate.delay > p.delay) {
        *slot = Some(candidate);
    }
}

/// `true` if sound enters the graph at `node`, rather than only passing through it.
fn is_origin(node: &dyn Node) -> bool {
    let inputs = node.inputs();
    inputs.is_empty()
        || inputs
            .iter()
            .any(|i| matches!(i.domain(), Domain::Events | Domain::Acoustic))
}

/// The delay of the longest path to the `tap` output port, in **analog-rate samples** (see the module
/// docs for what counts as a path).
///
/// `order` is the topological order of the graph without its delayed edges.
pub(super) fn longest_path_to_tap(
    nodes: &[Box<dyn Node>],
    edges: &[Edge],
    order: &[usize],
    tap: (usize, usize),
    block_len: usize,
) -> f64 {
    let mut edges_from: Vec<Vec<&Edge>> = vec![Vec::new(); nodes.len()];
    for e in edges.iter().filter(|e| (e.from_node.0, e.from_port) != tap) {
        edges_from[e.from_node.0].push(e);
    }
    let search = Search {
        nodes,
        edges_from,
        order,
        tap_node: tap.0,
        block_len,
        max_crossings: edges.iter().filter(|e| e.delayed).count(),
    };

    // One search per origin: searched together, one origin's path would hide another's.
    (0..nodes.len())
        .filter(|&n| is_origin(nodes[n].as_ref()))
        .filter_map(|n| search.longest_from(&[n]))
        .reduce(f64::max)
        .or_else(|| search.longest_from(order))
        .unwrap_or(0.0)
}

/// The graph as the path search sees it.
struct Search<'a> {
    nodes: &'a [Box<dyn Node>],
    /// Each node's outgoing edges, without those that leave the tap port.
    edges_from: Vec<Vec<&'a Edge>>,
    order: &'a [usize],
    tap_node: usize,
    block_len: usize,
    max_crossings: usize,
}

impl Search<'_> {
    /// The delay of the longest path from any of `starts` to the tap, or `None` if none reaches it.
    ///
    /// Keeps one longest path per node for each number of delayed crossings. Where several loops
    /// interlock that can miss a longer path, but the cost stays polynomial.
    fn longest_from(&self, starts: &[usize]) -> Option<f64> {
        let mut arriving: Vec<Option<Path>> = vec![None; self.nodes.len()];
        for &n in starts {
            arriving[n] = Some(Path::default());
        }
        let mut longest: Option<f64> = None;
        // Pass `k` extends the paths that have crossed `k` delayed edges.
        for _ in 0..=self.max_crossings {
            let mut crossing: Vec<Option<Path>> = vec![None; self.nodes.len()];
            for &n in self.order {
                let Some(mut path) = arriving[n].take() else {
                    continue;
                };
                path.delay += self.nodes[n].group_delay_samples();
                if n == self.tap_node {
                    longest = Some(longest.map_or(path.delay, |l| l.max(path.delay)));
                }
                let onward = self.edges_from[n]
                    .iter()
                    .filter_map(|e| Some((e, path.along(e, self.block_len)?)));
                for (e, next) in onward {
                    let reached = if e.delayed {
                        &mut crossing
                    } else {
                        &mut arriving
                    };
                    keep_longer(&mut reached[e.to_node.0], next);
                }
            }
            arriving = crossing;
        }
        longest
    }
}
