//! Windowed-sinc FIR low-pass filtering — the converter's decimation/reconstruction kernel.
//!
//! This is **designed DSP**, not emergent physics: it is the steep anti-alias / reconstruction
//! filter a modern oversampling converter runs *digitally* (the gentle analog pre-filter sits up
//! near the analog Nyquist and we don't model it). Unlike the cable's recursive
//! [`OnePole`](crate::OnePole), an FIR is **feed-forward**: its output is a weighted sum of
//! the last `L` inputs (the taps), so it can be made arbitrarily steep and **linear-phase**
//! (symmetric taps ⇒ constant group delay) — exactly what band-limiting at the AD/DA boundary needs.
//!
//! The taps are a **Kaiser-windowed sinc**, designed once at construction (an `exp`/Bessel cost paid
//! off the hot path); [`Decimator::process`] then only multiplies and accumulates. The number of
//! taps is the demonstrable **"weak filter" knob**: a short kernel widens the transition band and
//! lifts the stopband floor, so content above the decimated Nyquist leaks through and folds back
//! as audible aliasing. What counts as short is relative to the rate change: [`converter_taps`] gives
//! the length that keeps a converter's response the same at every analog rate.

use std::f64::consts::PI;

/// The modified Bessel function of the first kind, order 0 — `I₀(x)` — by its power series
/// `Σ ((x/2)^(2m) / m!²)`. Used to shape the Kaiser window; evaluated only at design time.
fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0_f64;
    let mut term = 1.0_f64;
    let half_sq = (x / 2.0) * (x / 2.0);
    for m in 1..64 {
        term *= half_sq / (m as f64 * m as f64);
        sum += term;
        if term < 1e-14 * sum {
            break;
        }
    }
    sum
}

/// Design an `num_taps`-tap linear-phase low-pass: a sinc at `cutoff` (in cycles/sample, i.e. a
/// fraction of the sample rate) shaped by a Kaiser window of parameter `beta`, normalized to unity
/// DC gain. Symmetric, so the group delay is `(num_taps − 1) / 2` samples. Off the hot path.
///
/// # Panics
/// Panics if `num_taps == 0` or `cutoff` is not in `(0, 0.5)`. A construction-time check.
fn design_lowpass(num_taps: usize, cutoff: f64, beta: f64) -> Vec<f32> {
    assert!(num_taps >= 1, "an FIR needs at least one tap");
    assert!(
        cutoff > 0.0 && cutoff < 0.5,
        "cutoff must be in (0, 0.5) cycles/sample, got {cutoff}"
    );
    let center = (num_taps - 1) as f64 / 2.0;
    let denom = (num_taps - 1).max(1) as f64;
    let i0_beta = bessel_i0(beta);
    let mut taps = vec![0.0_f32; num_taps];
    let mut sum = 0.0_f64;
    for (n, tap) in taps.iter_mut().enumerate() {
        let x = n as f64 - center;
        // Ideal low-pass impulse response: 2·cutoff·sinc(2·cutoff·x), sinc(y) = sin(πy)/(πy).
        let arg = 2.0 * cutoff * x;
        let sinc = if arg == 0.0 {
            1.0
        } else {
            (PI * arg).sin() / (PI * arg)
        };
        let ideal = 2.0 * cutoff * sinc;
        // Kaiser window: I₀(beta·√(1 − r²)) / I₀(beta), with r ∈ [−1, 1] across the taps.
        let r = 2.0 * n as f64 / denom - 1.0;
        let w = bessel_i0(beta * (1.0 - r * r).max(0.0).sqrt()) / i0_beta;
        let val = ideal * w;
        *tap = val as f32;
        sum += val;
    }
    // Normalize so the taps sum to 1 (exact unity gain at DC).
    let inv = 1.0 / sum;
    for tap in &mut taps {
        *tap = (f64::from(*tap) * inv) as f32;
    }
    taps
}

/// Kaiser `beta` for a target stopband attenuation `stopband_db`, per Kaiser's empirical formula.
/// Off the hot path (used at converter construction to size the AA/reconstruction filter).
#[must_use]
pub fn kaiser_beta(stopband_db: f64) -> f64 {
    if stopband_db > 50.0 {
        0.1102 * (stopband_db - 8.7)
    } else if stopband_db >= 21.0 {
        0.5842 * (stopband_db - 21.0).powf(0.4) + 0.07886 * (stopband_db - 21.0)
    } else {
        0.0
    }
}

/// Taps per **digital-rate** sample in a converter's default filter.
const CONVERTER_TAPS_PER_SAMPLE: usize = 40;

/// Stopband attenuation (dB) a converter's default filter is designed for; shapes the Kaiser window.
pub const CONVERTER_STOPBAND_DB: f64 = 96.0;

/// Length of a converter's default filter when the analog rate is `factor` times the digital rate
/// `fs`: 40 taps per digital sample, plus one to keep the kernel symmetric about a tap.
///
/// The width of the transition band, relative to `fs`, depends on the taps per digital sample. So
/// the length follows `factor`, and the response is the same at every analog rate. Designed for
/// [`CONVERTER_STOPBAND_DB`], for a 48 kHz converter:
///
/// - **Passband:** flat within 0.01 dB up to 20 kHz (0.417 `fs`).
/// - **Stopband:** at least 95 dB down from 28 kHz (0.583 `fs`), the first frequency that folds to
///   20 kHz or below.
/// - **Between them** the filter rolls off through −6 dB at Nyquist (24 kHz), so input from 24 to
///   28 kHz still folds, partly attenuated, into 20–24 kHz.
/// - **Delay:** 20 digital samples, 0.417 ms.
#[must_use]
pub fn converter_taps(factor: usize) -> usize {
    CONVERTER_TAPS_PER_SAMPLE * factor + 1
}

/// The last `len` samples pushed, readable as one contiguous slice.
///
/// Each sample is stored twice, `len` apart, so some run of `len` slots always holds the whole
/// window in time order. The dot product then has no wrap-around to test for on every tap.
struct History {
    /// `2 · len` slots; the two halves are copies.
    slots: Vec<f32>,
    /// Next write position in the first half, which is also where the window starts.
    pos: usize,
}

impl History {
    fn new(len: usize) -> Self {
        Self {
            slots: vec![0.0; 2 * len],
            pos: 0,
        }
    }

    fn len(&self) -> usize {
        self.slots.len() / 2
    }

    fn push(&mut self, x: f32) {
        let len = self.len();
        self.slots[self.pos] = x;
        self.slots[self.pos + len] = x;
        self.pos += 1;
        if self.pos == len {
            self.pos = 0;
        }
    }

    /// The last `len` samples, oldest first.
    fn window(&self) -> &[f32] {
        &self.slots[self.pos..self.pos + self.len()]
    }

    fn reset(&mut self) {
        self.slots.fill(0.0);
        self.pos = 0;
    }
}

/// Dot product of two equally long slices, accumulated in `f64`. Eight independent running sums let
/// the compiler vectorize it; one sum would force the additions into sequence.
fn dot(a: &[f32], b: &[f32]) -> f64 {
    const LANES: usize = 8;
    let (a_chunks, b_chunks) = (a.chunks_exact(LANES), b.chunks_exact(LANES));
    let tail: f64 = a_chunks
        .remainder()
        .iter()
        .zip(b_chunks.remainder())
        .map(|(&x, &y)| f64::from(x) * f64::from(y))
        .sum();
    let mut sums = [0.0_f64; LANES];
    for (xs, ys) in a_chunks.zip(b_chunks) {
        for ((sum, &x), &y) in sums.iter_mut().zip(xs).zip(ys) {
            *sum += f64::from(x) * f64::from(y);
        }
    }
    tail + sums.iter().sum::<f64>()
}

/// `y`, or zero if it is subnormal.
fn flush_denormal(y: f32) -> f32 {
    if y.is_subnormal() { 0.0 } else { y }
}

/// A **decimating** linear-phase FIR low-pass: consumes `factor` input samples per output sample,
/// band-limiting around the decimated Nyquist first, so that little folds back.
///
/// It computes **one length-`L` dot product per retained output** — the polyphase decimation
/// saving: the `factor − 1` discarded outputs are never computed. The tap history carries across
/// blocks; [`process`](Self::process) is zero-allocation and panic-free.
pub struct Decimator {
    /// The taps in time order, oldest input first, to line up with [`History::window`].
    taps: Vec<f32>,
    /// The last `taps.len()` inputs.
    history: History,
    /// Decimation factor `M`: inputs consumed per output produced.
    factor: usize,
}

impl Decimator {
    /// Build a decimator from explicit `taps` and decimation `factor`; `taps[k]` weights the input
    /// `k` samples before the newest.
    ///
    /// # Panics
    /// Panics if `taps` is empty or `factor == 0`.
    #[must_use]
    pub fn new(mut taps: Vec<f32>, factor: usize) -> Self {
        assert!(!taps.is_empty(), "a decimator needs at least one tap");
        assert!(factor >= 1, "decimation factor must be >= 1");
        taps.reverse();
        Self {
            history: History::new(taps.len()),
            taps,
            factor,
        }
    }

    /// An anti-alias decimator: a `num_taps` Kaiser-windowed sinc whose cutoff sits at the
    /// **decimated Nyquist** (`0.5 / factor` of the input rate), with window `beta` (see
    /// [`kaiser_beta`]).
    #[must_use]
    pub fn lowpass(num_taps: usize, factor: usize, beta: f64) -> Self {
        let taps = design_lowpass(num_taps, 0.5 / factor as f64, beta);
        Self::new(taps, factor)
    }

    /// The decimation factor `M`.
    pub fn factor(&self) -> usize {
        self.factor
    }

    /// The filter's group delay, `(taps − 1) / 2` samples — exact and constant because the kernel is
    /// symmetric (linear phase). A decimator's taps live at the **input** (here analog) rate, so this
    /// is in analog-rate samples: the latency the anti-alias decimation adds. Off the hot path.
    #[must_use]
    pub fn group_delay(&self) -> f64 {
        (self.taps.len() - 1) as f64 / 2.0
    }

    /// Clear the tap history (zeroed state), as at the start of a fresh run.
    pub fn reset(&mut self) {
        self.history.reset();
    }

    /// Decimate `input` into `output`, where `input.len() == output.len() * factor`. Hot path:
    /// no allocation, no panic; the per-output convolution accumulates in `f64` and flushes a
    /// denormal result to zero.
    pub fn process(&mut self, input: &[f32], output: &mut [f32]) {
        for (chunk, out) in input.chunks_exact(self.factor).zip(output) {
            for &x in chunk {
                self.history.push(x);
            }
            // Only the retained output costs a dot product (polyphase).
            *out = flush_denormal(dot(&self.taps, self.history.window()) as f32);
        }
    }
}

/// An **interpolating** linear-phase FIR low-pass: produces `factor` output samples per input
/// sample, the mirror of [`Decimator`]. It upsamples by inserting `factor − 1` zeros between
/// inputs (which replicates the spectrum into `factor` images) and low-passes at the original
/// Nyquist to keep only the baseband — the reconstruction filter of an oversampling DA.
///
/// It computes the polyphase form directly: for each input it emits the `factor` output phases,
/// where phase `p` convolves the input history with the sub-filter `taps[p], taps[p+factor], …`.
/// Because the inserted zeros contribute nothing, only the nonzero inputs are ever multiplied —
/// the same saving as the decimator, from the other side. To undo the `1/factor` energy loss of
/// zero-stuffing, the taps are scaled by `factor` so the passband gain is unity. The input
/// history carries across blocks; [`process`](Self::process) is zero-allocation and panic-free.
pub struct Interpolator {
    /// The `factor` polyphase sub-filters back to back, each `ceil(num_taps / factor)` long, in
    /// time order (oldest input first) and zero-padded where the kernel runs out.
    phases: Vec<f32>,
    /// Kernel length, before splitting into phases.
    num_taps: usize,
    /// The last `ceil(num_taps / factor)` input samples — all one phase reaches.
    history: History,
    /// Interpolation factor `M`: outputs produced per input consumed.
    factor: usize,
}

impl Interpolator {
    /// Build an interpolator from explicit `taps` (already scaled for unity gain) and `factor`.
    ///
    /// # Panics
    /// Panics if `taps` is empty or `factor == 0`.
    #[must_use]
    pub fn new(taps: &[f32], factor: usize) -> Self {
        assert!(!taps.is_empty(), "an interpolator needs at least one tap");
        assert!(factor >= 1, "interpolation factor must be >= 1");
        let num_taps = taps.len();
        let span = num_taps.div_ceil(factor);
        // Phase `p` holds taps p, p+M, p+2M, …; the k-th of them weights the input k samples back.
        let mut phases = vec![0.0; span * factor];
        for (t, &tap) in taps.iter().enumerate() {
            let (p, k) = (t % factor, t / factor);
            phases[p * span + (span - 1 - k)] = tap;
        }
        Self {
            phases,
            num_taps,
            history: History::new(span),
            factor,
        }
    }

    /// A reconstruction interpolator: a `num_taps` Kaiser-windowed sinc whose cutoff sits at the
    /// **pre-upsampling Nyquist** (`0.5 / factor` of the output rate), window `beta` (see
    /// [`kaiser_beta`]), scaled by `factor` so the passband gain is unity.
    #[must_use]
    pub fn lowpass(num_taps: usize, factor: usize, beta: f64) -> Self {
        let mut taps = design_lowpass(num_taps, 0.5 / factor as f64, beta);
        // Zero-stuffing drops average energy by `factor`; scale the taps to restore unity gain.
        let gain = factor as f32;
        for tap in &mut taps {
            *tap *= gain;
        }
        Self::new(&taps, factor)
    }

    /// The interpolation factor `M`.
    pub fn factor(&self) -> usize {
        self.factor
    }

    /// The filter's group delay, `(taps − 1) / 2` samples — exact and constant (symmetric kernel ⇒
    /// linear phase). An interpolator's taps live at the **output** (here analog) rate, so this is in
    /// analog-rate samples: the latency the reconstruction adds. Off the hot path.
    #[must_use]
    pub fn group_delay(&self) -> f64 {
        (self.num_taps - 1) as f64 / 2.0
    }

    /// Clear the input history (zeroed state), as at the start of a fresh run.
    pub fn reset(&mut self) {
        self.history.reset();
    }

    /// Interpolate `input` into `output`, where `output.len() == input.len() * factor`. Hot path:
    /// no allocation, no panic; each output phase accumulates in `f64` and flushes a denormal
    /// result to zero.
    pub fn process(&mut self, input: &[f32], output: &mut [f32]) {
        let span = self.history.len();
        for (&x, outs) in input.iter().zip(output.chunks_mut(self.factor)) {
            self.history.push(x);
            let window = self.history.window();
            for (phase, out) in self.phases.chunks_exact(span).zip(outs) {
                *out = flush_denormal(dot(phase, window) as f32);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signal::{AnalogRate, Volts};
    use crate::test_util::{sine, tone_amplitude};
    use approx::assert_relative_eq;

    /// 8× decimation: 384 kHz → 48 kHz.
    const M: usize = 8;
    fn hi() -> AnalogRate {
        AnalogRate::new(384_000.0)
    }
    fn lo() -> AnalogRate {
        AnalogRate::new(48_000.0)
    }

    /// Decimate a high-rate slice into a fresh low-rate `Vec`.
    fn decimate(dec: &mut Decimator, input: &[f32]) -> Vec<f32> {
        let mut out = vec![0.0; input.len() / dec.factor()];
        dec.process(input, &mut out);
        out
    }

    /// Interpolate a low-rate slice into a fresh high-rate `Vec`.
    fn interpolate(interp: &mut Interpolator, input: &[f32]) -> Vec<f32> {
        let mut out = vec![0.0; input.len() * interp.factor()];
        interp.process(input, &mut out);
        out
    }

    #[test]
    fn taps_are_symmetric_and_unity_dc() {
        let taps = design_lowpass(101, 0.5 / M as f64, 8.0);
        // Linear phase ⇒ symmetric taps.
        for k in 0..taps.len() / 2 {
            assert_relative_eq!(taps[k], taps[taps.len() - 1 - k], epsilon = 1e-7);
        }
        // Normalized to unity DC gain ⇒ taps sum to 1.
        let sum: f64 = taps.iter().map(|&t| f64::from(t)).sum();
        assert_relative_eq!(sum, 1.0, epsilon = 1e-6);
    }

    /// Kernel and signal with no symmetry, so a reversed or shifted tap order can't pass.
    fn asymmetric(len: usize, seed: usize) -> Vec<f32> {
        (0..len)
            .map(|n| ((n * 37 + seed) % 101) as f32 / 101.0 - 0.3)
            .collect()
    }

    /// `y[n] = Σ taps[k] · x[n − k]`, straight from the definition.
    fn convolve_at(taps: &[f32], x: &[f32], n: usize) -> f64 {
        (0..taps.len().min(n + 1))
            .map(|k| f64::from(taps[k]) * f64::from(x[n - k]))
            .sum()
    }

    #[test]
    fn decimator_matches_direct_convolution_across_blocks() {
        for num_taps in [1, 5, 8, 33] {
            let taps = asymmetric(num_taps, 11);
            let x = asymmetric(30 * M, 5);
            let mut dec = Decimator::new(taps.clone(), M);
            let out: Vec<f32> = x
                .chunks(3 * M)
                .flat_map(|b| decimate(&mut dec, b))
                .collect();
            for (i, &y) in out.iter().enumerate() {
                let expected = convolve_at(&taps, &x, i * M + M - 1);
                assert_relative_eq!(f64::from(y), expected, epsilon = 1e-5);
            }
        }
    }

    #[test]
    fn interpolator_matches_direct_convolution_across_blocks() {
        // Shorter than one phase set, a whole number of them, and one tap over.
        for num_taps in [5, 32, 33] {
            let taps = asymmetric(num_taps, 11);
            let x = asymmetric(30, 5);
            let mut stuffed = vec![0.0; x.len() * M];
            for (slot, &v) in stuffed.iter_mut().step_by(M).zip(&x) {
                *slot = v;
            }
            let mut interp = Interpolator::new(&taps, M);
            let out: Vec<f32> = x
                .chunks(3)
                .flat_map(|b| interpolate(&mut interp, b))
                .collect();
            for (n, &y) in out.iter().enumerate() {
                let expected = convolve_at(&taps, &stuffed, n);
                assert_relative_eq!(f64::from(y), expected, epsilon = 1e-5);
            }
        }
    }

    #[test]
    fn dc_passes_at_unity() {
        // A constant 1.0 in ⇒ after the filter fills, a constant 1.0 out (unity DC gain).
        let mut dec = Decimator::lowpass(161, M, 8.0);
        let input = vec![1.0_f32; 8_000];
        let out = decimate(&mut dec, &input);
        // Past settling (the group delay is ~161/2 inputs = ~10 outputs), the tail is ≈ 1.0.
        assert!(
            out[500..].iter().all(|&v| (v - 1.0).abs() < 1e-4),
            "DC gain should be unity"
        );
    }

    #[test]
    fn passband_tone_passes_near_unity() {
        // 4 kHz is deep in the passband (cutoff is the 24 kHz decimated Nyquist) ⇒ ~unity.
        let mut dec = Decimator::lowpass(161, M, 8.0);
        let input = sine(4_000.0, Volts::new(1.0), 8_000, hi());
        let out = decimate(&mut dec, input.as_slice());
        let amp = tone_amplitude(&out[400..], 4_000.0, lo());
        assert!(amp > 0.97, "passband tone should pass ~unity, got {amp}");
    }

    #[test]
    fn above_nyquist_is_attenuated_so_it_barely_aliases() {
        // 40 kHz is above the 24 kHz decimated Nyquist; without filtering it would fold to
        // 48 − 40 = 8 kHz. A good AA filter attenuates it first, so the 8 kHz alias is tiny.
        let mut dec = Decimator::lowpass(241, M, 8.0);
        let input = sine(40_000.0, Volts::new(1.0), 16_000, hi());
        let out = decimate(&mut dec, input.as_slice());
        let alias = tone_amplitude(&out[400..], 8_000.0, lo());
        assert!(
            alias < 0.02,
            "alias of an out-of-band tone should be tiny, got {alias}"
        );
    }

    #[test]
    fn weak_filter_aliases_more_than_a_strong_one() {
        // The "weak filter" knob is the tap count: a short kernel can't reject the 40 kHz tone,
        // so much more of it folds back to 8 kHz than with a long kernel.
        let input = sine(40_000.0, Volts::new(1.0), 16_000, hi());
        let strong = {
            let mut d = Decimator::lowpass(241, M, 8.0);
            tone_amplitude(&decimate(&mut d, input.as_slice())[400..], 8_000.0, lo())
        };
        let weak = {
            let mut d = Decimator::lowpass(15, M, 8.0);
            tone_amplitude(&decimate(&mut d, input.as_slice())[400..], 8_000.0, lo())
        };
        assert!(
            weak > strong * 5.0,
            "a weak (short) filter must alias far more: weak {weak} vs strong {strong}"
        );
    }

    #[test]
    fn kaiser_beta_matches_known_points() {
        // Kaiser's formula: ~60 dB ⇒ beta ≈ 0.1102·(60−8.7) = 5.653.
        assert_relative_eq!(kaiser_beta(60.0), 0.1102 * 51.3, epsilon = 1e-9);
        // Below 21 dB a rectangular window suffices ⇒ beta = 0.
        assert_eq!(kaiser_beta(10.0), 0.0);
    }

    #[test]
    fn interpolator_dc_passes_at_unity() {
        // A constant 1.0 upsampled ×M is a pulse train averaging 1/M; the taps are scaled by M
        // so the reconstruction restores a constant ≈ 1.0 (images rejected by the stopband).
        let mut interp = Interpolator::lowpass(161, M, kaiser_beta(96.0));
        let out = interpolate(&mut interp, &[1.0_f32; 1_000]);
        // Past settling (group delay ~161/2 hi-rate samples = ~80 ≈ 10 inputs), the tail is ≈ 1.0.
        assert!(
            out[800..].iter().all(|&v| (v - 1.0).abs() < 1e-3),
            "interpolated DC gain should be unity"
        );
    }

    #[test]
    fn interpolator_preserves_a_passband_tone() {
        // A 4 kHz tone at 48 kHz (deep in the passband) upsampled ×8 to 384 kHz keeps unity
        // amplitude — the reconstruction filter passes the baseband and rejects the images.
        let mut interp = Interpolator::lowpass(161, M, kaiser_beta(96.0));
        let input = sine(4_000.0, Volts::new(1.0), 1_000, lo());
        let out = interpolate(&mut interp, input.as_slice());
        let amp = tone_amplitude(&out[800..], 4_000.0, hi());
        assert!(amp > 0.97, "passband tone should survive ~unity, got {amp}");
    }

    #[test]
    fn interpolator_rejects_the_first_image() {
        // Upsampling a 4 kHz tone by 8 puts spectral images at 48k ± 4k, 96k ± 4k, … The nearest
        // image (44 kHz) sits in the stopband, so it should be attenuated to near nothing.
        let mut interp = Interpolator::lowpass(161, M, kaiser_beta(96.0));
        let input = sine(4_000.0, Volts::new(1.0), 1_000, lo());
        let out = interpolate(&mut interp, input.as_slice());
        let image = tone_amplitude(&out[800..], 44_000.0, hi());
        assert!(image < 0.01, "first image should be rejected, got {image}");
    }

    #[test]
    fn interpolate_then_decimate_round_trips_a_passband_tone() {
        // Up ×8 then back down ×8 through matched filters is identity in the passband (the two
        // group delays add, so compare past the combined settling). 3 kHz is well in band.
        let input = sine(3_000.0, Volts::new(0.8), 1_000, lo());
        let mut interp = Interpolator::lowpass(161, M, kaiser_beta(96.0));
        let mut dec = Decimator::lowpass(161, M, kaiser_beta(96.0));
        let up = interpolate(&mut interp, input.as_slice());
        let down = decimate(&mut dec, &up);
        let amp = tone_amplitude(&down[400..], 3_000.0, lo());
        assert_relative_eq!(amp, 0.8, epsilon = 0.02);
    }

    #[test]
    fn group_delay_is_half_the_kernel() {
        // A symmetric (linear-phase) kernel of L taps delays by exactly (L − 1)/2 operating-rate
        // samples: 161 taps ⇒ 80. Same for both directions (the taps live at the high/analog rate).
        let dec = Decimator::lowpass(161, M, 8.0);
        assert_relative_eq!(dec.group_delay(), 80.0, epsilon = 1e-12);
        let interp = Interpolator::lowpass(161, M, kaiser_beta(96.0));
        assert_relative_eq!(interp.group_delay(), 80.0, epsilon = 1e-12);
    }
}
