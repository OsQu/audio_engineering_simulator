//! The fade that joins two scenes: out to silence, the swap, and back in.
//!
//! It works on the captured host samples, after the simulation has ended. What the simulation itself
//! hears of an edit (and records into a take) is untouched.

/// A raised-cosine gain on the output, normally fully open.
///
/// **Bound.** The gain is `(1 − cos(π·k/N))/2` for `N` = one block, so between two samples it moves by
/// at most `sin(π/2N)`: 0.0123 for 128 samples. The fade itself therefore never adds a step larger than
/// 1.23 % of the signal's peak.
pub(crate) struct SwapFade {
    /// Gain by position: `curve[0]` is silence, the last entry exactly 1.
    curve: Vec<f32>,
    /// Current position in `curve`.
    position: usize,
    closing: bool,
    /// Samples still to stay silent before opening.
    hold: usize,
    /// How long `hold` starts at: until the capture filter has forgotten the previous scene.
    flush: usize,
}

impl SwapFade {
    /// An open fade over blocks of `block` samples. Each opening first stays silent for `flush` samples.
    pub(crate) fn new(block: usize, flush: usize) -> Self {
        let mut curve: Vec<f32> = (0..=block)
            .map(|k| {
                let angle = std::f64::consts::PI * k as f64 / block as f64;
                ((1.0 - angle.cos()) / 2.0) as f32
            })
            .collect();
        curve[block] = 1.0;
        Self {
            curve,
            position: block,
            closing: false,
            hold: 0,
            flush,
        }
    }

    /// Close over the next block, from wherever the gain is now.
    pub(crate) fn close(&mut self) {
        self.closing = true;
    }

    /// Whether the output has reached silence, so the scene may change under it.
    pub(crate) fn is_silent(&self) -> bool {
        self.position == 0
    }

    /// The scene changed: open again (nothing to do if it never closed).
    pub(crate) fn open(&mut self) {
        self.closing = false;
        if self.is_silent() {
            self.hold = self.flush;
        }
    }

    /// Apply the gain to one block. Hot path: no allocation, no panic.
    pub(crate) fn apply(&mut self, block: &mut [f32]) {
        let open = self.curve.len() - 1;
        if !self.closing && self.position == open {
            return;
        }
        for sample in block {
            if self.closing {
                self.position = self.position.saturating_sub(1);
            } else if self.hold > 0 {
                self.hold -= 1;
            } else {
                self.position = (self.position + 1).min(open);
            }
            *sample *= self.curve.get(self.position).copied().unwrap_or(1.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BLOCK: usize = 128;
    /// sin(π/256), the steepest step of a raised cosine over 128 samples.
    const STEEPEST: f32 = 0.012_272;

    /// The gain itself: what a block of ones becomes.
    fn gain(fade: &mut SwapFade) -> Vec<f32> {
        let mut block = vec![1.0; BLOCK];
        fade.apply(&mut block);
        block
    }

    #[test]
    fn an_open_fade_leaves_the_signal_alone() {
        let mut fade = SwapFade::new(BLOCK, 21);
        fade.open(); // a seamless swap opens without having closed
        assert_eq!(gain(&mut fade), vec![1.0; BLOCK]);
    }

    #[test]
    fn it_reaches_silence_in_one_block_and_never_steps_more_than_the_bound() {
        let mut fade = SwapFade::new(BLOCK, 21);
        let mut gains = vec![1.0];
        fade.close();
        gains.extend(gain(&mut fade));
        assert!(fade.is_silent());
        fade.open();
        gains.extend(gain(&mut fade));
        gains.extend(gain(&mut fade));
        assert_eq!(
            gains[129..150],
            [0.0; 21],
            "silent while the filter flushes"
        );
        assert_eq!(gains.last(), Some(&1.0));
        for pair in gains.windows(2) {
            assert!((pair[1] - pair[0]).abs() <= STEEPEST, "{pair:?}");
        }
    }

    #[test]
    fn a_second_edit_while_opening_closes_from_there() {
        let mut fade = SwapFade::new(BLOCK, 21);
        fade.close();
        gain(&mut fade);
        fade.open();
        let mut gains = gain(&mut fade);
        fade.close();
        gains.extend(gain(&mut fade));
        assert!(fade.is_silent());
        for pair in gains.windows(2) {
            assert!((pair[1] - pair[0]).abs() <= STEEPEST, "{pair:?}");
        }
    }
}
