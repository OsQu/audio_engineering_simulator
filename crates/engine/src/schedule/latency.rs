//! The signal-path latency of a compiled graph: the longest path to the output tap.

use crate::graph::Edge;
use crate::node::Node;

/// A path from anywhere in the graph up to some node.
#[derive(Clone)]
struct Path {
    /// Group delay accumulated along the path, in analog-rate samples.
    delay: f64,
    /// The delayed output ports the path has left through, as indices into the list of them.
    crossed: Vec<usize>,
}

/// Keep the longer of `slot` and `candidate`.
fn keep_longer(slot: &mut Option<Path>, candidate: Path) {
    if slot.as_ref().is_none_or(|p| candidate.delay > p.delay) {
        *slot = Some(candidate);
    }
}

/// The delay of the longest path ending at the `tap` output port, in **analog-rate samples**: each
/// node on the path adds its own group delay and each delayed edge adds one block.
///
/// `order` is the topological order of the graph without its delayed edges. A node's outputs are
/// taken to depend on all of its inputs.
///
/// Delayed edges can close loops, so two rules keep the path finite. It ends the first time it
/// reaches the tap, and it leaves each delayed output port at most once. Recirculating feedback
/// therefore adds nothing, while a round trip through a computer counts its block even though the
/// signal passes the interface's routing matrix twice.
///
/// The search keeps one longest path per node for each number of delayed crossings. Where several
/// loops interlock that can miss a longer path, but the cost stays polynomial.
pub(super) fn longest_path_to_tap(
    nodes: &[Box<dyn Node>],
    edges: &[Edge],
    order: &[usize],
    tap: (usize, usize),
    block_len: usize,
) -> f64 {
    let port = |e: &Edge| (e.from_node.0, e.from_port);
    let mut delayed_ports: Vec<(usize, usize)> =
        edges.iter().filter(|e| e.delayed).map(port).collect();
    delayed_ports.sort_unstable();
    delayed_ports.dedup();

    let mut edges_from: Vec<Vec<&Edge>> = vec![Vec::new(); nodes.len()];
    for e in edges.iter().filter(|e| port(e) != tap) {
        edges_from[e.from_node.0].push(e);
    }

    // A path may start at any node; delays only add, so the longest one starts at a source.
    let start = Path {
        delay: 0.0,
        crossed: Vec::new(),
    };
    let mut arriving = vec![Some(start); nodes.len()];
    let mut longest = 0.0_f64;
    // Pass `k` extends the paths that have crossed `k` delayed edges.
    for _ in 0..=delayed_ports.len() {
        let mut crossing: Vec<Option<Path>> = vec![None; nodes.len()];
        for &n in order {
            let Some(mut path) = arriving[n].take() else {
                continue;
            };
            path.delay += nodes[n].group_delay_samples();
            if n == tap.0 {
                longest = longest.max(path.delay);
            }
            for e in &edges_from[n] {
                let mut next = path.clone();
                if !e.delayed {
                    keep_longer(&mut arriving[e.to_node.0], next);
                } else if let Ok(id) = delayed_ports.binary_search(&port(e))
                    && !next.crossed.contains(&id)
                {
                    next.crossed.push(id);
                    next.delay += block_len as f64;
                    keep_longer(&mut crossing[e.to_node.0], next);
                }
            }
        }
        arriving = crossing;
    }
    longest
}
