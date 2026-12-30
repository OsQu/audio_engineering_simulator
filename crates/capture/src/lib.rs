//! The implicit capture: the harness-side analog→digital conversion that turns the simulation's
//! tapped speaker voltage into host-rate samples (for a WAV now, real-time playback later).
//!
//! It sits **outside** the engine on purpose. The simulation ends in the analog domain at the
//! speaker's output; this captures that voltage and resamples it to the host rate. It is the
//! "internal AD" role minus the acoustics and minus node status — it carries
//! **no clock domain**, rides on **no modeled-converter rate**, and has no dBFS-calibration
//! meaning. Its one job is to stay **transparent**: every audible artifact in a render must
//! originate in the *modeled* AD/DA under test, never here. So it reuses the same windowed-sinc
//! [`Decimator`] the modeled AD uses, with the same default spec ([`converter_taps`]).
//!
//! It lives in its **own crate** (depending only on `engine`, no native deps) so it is reachable
//! from both the native render harness *and* the wasm32 browser bindings. Keeping it out of
//! `engine` makes the "capture is outside the simulation" boundary explicit.

use engine::{
    AnalogRate, CONVERTER_STOPBAND_DB, Decimator, SampleRate, converter_taps, kaiser_beta,
};

/// Converts the tapped speaker **voltage** (at the analog rate) into normalized host **samples**
/// (±1.0 = full scale, at the host rate).
///
/// Stateful: hold **one** instance for a whole render and feed it block by block — the decimator's
/// tap history carries across blocks, so re-creating it per block would inject discontinuities.
/// Volts map to full scale through a **fixed monitor reference** (no per-render auto-normalization,
/// which would break determinism and cross-render level comparison).
pub struct Capture {
    decimator: Decimator,
    /// `1 / full_scale_volts`: the fixed monitor reference (speaker volts mapping to ±1.0).
    inv_full_scale: f32,
}

impl Capture {
    /// A capture decimating `analog_rate` → `host_rate`, mapping `full_scale_volts` of speaker
    /// voltage to digital full scale (±1.0).
    ///
    /// # Panics
    /// Panics unless `host_rate` integer-divides `analog_rate` (the host rate must be an integer
    /// divisor of the analog rate — a fractional resampler is not yet modeled), and unless
    /// `full_scale_volts` is finite and `> 0`. This is render tooling, off the engine's hot path,
    /// so it validates loudly at construction.
    #[must_use]
    pub fn new(analog_rate: AnalogRate, host_rate: SampleRate, full_scale_volts: f32) -> Self {
        let ratio = analog_rate.as_hz() / host_rate.as_hz();
        let m = ratio.round();
        assert!(
            m >= 1.0 && (ratio - m).abs() < 1e-9,
            "capture host rate ({}) must integer-divide the analog rate ({})",
            host_rate.as_hz(),
            analog_rate.as_hz(),
        );
        assert!(
            full_scale_volts.is_finite() && full_scale_volts > 0.0,
            "capture full-scale volts must be finite and > 0, got {full_scale_volts}"
        );
        Self {
            decimator: Decimator::lowpass(
                converter_taps(m as usize),
                m as usize,
                kaiser_beta(CONVERTER_STOPBAND_DB),
            ),
            inv_full_scale: 1.0 / full_scale_volts,
        }
    }

    /// The decimation factor `M`: analog samples consumed per host sample produced.
    #[must_use]
    pub fn factor(&self) -> usize {
        self.decimator.factor()
    }

    /// The capture decimator's group delay in **analog-rate samples** — the latency this final
    /// (off-simulation) resample adds, part of the end-to-end figure even though it sits outside the
    /// engine. Off the hot path.
    #[must_use]
    pub fn group_delay_samples(&self) -> f64 {
        self.decimator.group_delay()
    }

    /// Host samples produced from `analog_len` analog-rate input samples.
    #[must_use]
    pub fn host_len(&self, analog_len: usize) -> usize {
        analog_len / self.factor()
    }

    /// Decimate one block of speaker **volts** into host **samples**, scaled by the monitor
    /// reference and clamped to ±1.0.
    ///
    /// # Panics
    /// Panics unless `volts.len() == out.len() * factor()`.
    pub fn process(&mut self, volts: &[f32], out: &mut [f32]) {
        assert_eq!(
            volts.len(),
            out.len() * self.factor(),
            "capture input length must be output length × factor",
        );
        // Decimate in volts (the FIR is linear, so the reference scaling commutes — apply it after,
        // at the cheaper host rate).
        self.decimator.process(volts, out);
        let inv = self.inv_full_scale;
        for s in out.iter_mut() {
            *s = (*s * inv).clamp(-1.0, 1.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use approx::assert_relative_eq;

    const FULL_SCALE: f32 = 5.0;

    fn capture() -> Capture {
        Capture::new(
            AnalogRate::new(384_000.0),
            SampleRate::new(48_000.0),
            FULL_SCALE,
        )
    }

    /// Steady DC settles to `volts / full_scale` once the 321-tap history has filled; check the
    /// last output of a 384-sample block (48 outputs — past the 41 that fill it).
    fn settled_dc(volts: f32) -> f32 {
        let mut cap = capture();
        let input = vec![volts; 384];
        let mut out = vec![0.0_f32; cap.host_len(384)];
        cap.process(&input, &mut out);
        out[out.len() - 1]
    }

    #[test]
    fn factor_and_host_len() {
        let cap = capture();
        assert_eq!(cap.factor(), 8); // 384 kHz / 48 kHz
        assert_eq!(cap.host_len(384), 48);
    }

    /// The capture must be as clean as the modeled converters at any analog rate, or its own
    /// artifacts would be heard as theirs: 20 kHz within 0.01 dB (10^(±0.01/20) = 1 ± 0.00115), and
    /// 28 kHz, which folds to 48 − 28 = 20 kHz, at least 95 dB down (10^(−95/20) = 1.778e-5).
    #[test]
    fn response_matches_the_converters_at_every_analog_rate() {
        for factor in [4_usize, 8, 16] {
            let hz = 48_000.0 * factor as f64;
            // RMS over 240 outputs (whole cycles of 20 kHz) after 48 to settle, scaled to a peak.
            let level = |freq: f64| {
                let mut cap = Capture::new(AnalogRate::new(hz), SampleRate::new(48_000.0), 1.0);
                let input: Vec<f32> = (0..288 * factor)
                    .map(|n| (0.5 * (std::f64::consts::TAU * freq * n as f64 / hz).sin()) as f32)
                    .collect();
                let mut out = vec![0.0_f32; 288];
                cap.process(&input, &mut out);
                let sum: f64 = out[48..].iter().map(|&s| f64::from(s) * f64::from(s)).sum();
                (sum / 240.0 * 2.0).sqrt() / 0.5
            };
            assert_relative_eq!(level(20_000.0), 1.0, epsilon = 0.00115);
            assert!(
                level(28_000.0) <= 1.778e-5,
                "at {factor}x: {}",
                level(28_000.0)
            );
        }
    }

    #[test]
    fn full_scale_volts_map_to_unity() {
        // Unity-DC-gain decimator: full-scale volts → ±1.0 sample.
        assert_relative_eq!(settled_dc(FULL_SCALE), 1.0, epsilon = 1e-3);
    }

    #[test]
    fn scales_by_the_monitor_reference() {
        // Half the reference voltage → half full scale.
        assert_relative_eq!(settled_dc(0.5 * FULL_SCALE), 0.5, epsilon = 1e-3);
    }

    #[test]
    fn clamps_a_digital_over() {
        // Twice the reference would read 2.0 — a digital "over" clamps hard at full scale.
        assert_relative_eq!(settled_dc(2.0 * FULL_SCALE), 1.0, epsilon = 1e-6);
    }
}
