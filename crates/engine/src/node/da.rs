//! The DA converter: the digital → analog boundary.

use super::Node;
use crate::electrical::{Ohms, OutputZ};
use crate::fir::{CONVERTER_STOPBAND_DB, Interpolator, converter_taps, kaiser_beta};
use crate::param::{ParamDecl, ParamId, Params};
use crate::port::{AudioFormat, DigitalFace, InputPort, OutputPort};
use crate::signal::{AnalogRate, BitDepth, Lane, SampleRate, Volts};

/// A **DA converter**: it lifts a digital stream back to the oversampled analog rate, the modeled
/// boundary where dBFS samples become volts. The mirror of [`AdConverter`](super::AdConverter).
///
/// Three stages, in order:
/// 1. **Full-scale limit** — each sample is hard-limited to ±1.0. The digital path carries floats, so
///    a mixer or gain can push a sample past full scale, but a converter has no code above it: a
///    digital over clips here, and its harmonics are in the analog output.
/// 2. **Reconstruction interpolation** — a polyphase windowed-sinc FIR ([`Interpolator`]) upsamples
///    the digital stream to the analog rate, inserting `M − 1` zeros between samples and low-passing
///    around the pre-upsampling Nyquist to reject the spectral images of the zero-stuffed signal.
///    The default length follows the oversampling ratio ([`converter_taps`]), so at any analog rate a
///    48 kHz converter is flat to 20 kHz and the images of everything up to 20 kHz are at least 95 dB
///    down. Content from 20 to 24 kHz leaves a partly attenuated image between 24 and 28 kHz.
///    Its tap count is the "weak filter" knob ([`with_recon_taps`](Self::with_recon_taps)); a short
///    kernel leaves images in the band (audible imaging).
///    The curve it draws **may overshoot full scale between samples** (an inter-sample peak), as in a
///    real converter: only the samples are limited, never the reconstructed waveform.
/// 3. **De-calibration** — the normalized samples (±1.0 = full scale) are scaled by the converter's
///    **reference voltage** (the peak volts at full scale), so a full-scale sample leaves as
///    ±reference volts. The same calibration the AD applies in reverse; a 13.80 V-peak reference puts
///    −18 dBFS back at +4 dBu. Interpolation is linear, so this scaling commutes with stage 2 — it's done in place on
///    the analog output after interpolation.
///
/// One digital channel in, single-ended analog out (converters are mono; a balanced line driver is
/// a separate node). There is no quantization or dither here — the DA reads samples
/// that are already on the bit grid and produces continuous volts.
pub struct DaConverter {
    rate: SampleRate,
    /// Reconstruction FIR length override — the "weak filter" knob. `None` ⇒ [`converter_taps`].
    recon_taps: Option<usize>,
    /// Peak volts at digital full scale (normalized → volts).
    reference: f64,
    /// The reconstruction interpolator, built at [`prepare`](Node::prepare) once the factor is known.
    interp: Option<Interpolator>,
    /// The declared control params: [`POWERED`](Self::POWERED).
    param_decls: [ParamDecl; 1],
    inputs: [InputPort; 1],
    outputs: [OutputPort; 1],
}

impl DaConverter {
    /// Power switch (`0` = off, `1` = on). A powered-off converter **drives nothing** — its analog
    /// output is gated to silence. The smoothed value de-clicks the on/off transition, so a toggle is
    /// glitch-free without being a structural graph edit. Defaults on (`1.0`). The one declared
    /// param, so its id is 0. Its decl is deliberately **identical** (range/default/smooth) to
    /// [`GainStage::POWERED`](super::GainStage::POWERED) and
    /// [`AdConverter::POWERED`](super::AdConverter::POWERED) so a
    /// device-level power group can bind all three from one control.
    pub const POWERED: ParamId = ParamId(0);

    /// De-click glide for the power switch — matches [`GainStage`](super::GainStage)'s.
    const POWER_SMOOTH_MS: f32 = 5.0;

    /// A DA reading `rate` / `bits` samples, emitting `reference` peak volts at full scale, with
    /// output impedance `z_out`. Uses a steep default reconstruction filter.
    ///
    /// # Panics
    /// Panics unless `reference` is finite and `> 0` (the calibration would be degenerate).
    #[must_use]
    pub fn new(rate: SampleRate, bits: BitDepth, reference: Volts, z_out: Ohms) -> Self {
        let reference = reference.get();
        assert!(
            reference.is_finite() && reference > 0.0,
            "DA reference voltage must be finite and > 0, got {reference}"
        );
        Self {
            rate,
            recon_taps: None,
            reference: f64::from(reference),
            interp: None,
            param_decls: [ParamDecl {
                id: Self::POWERED,
                default: 1.0,
                min: 0.0,
                max: 1.0,
                smooth_ms: Self::POWER_SMOOTH_MS,
            }],
            inputs: [DigitalFace::new(AudioFormat::new(rate, bits, 1)).into()],
            outputs: [OutputZ::new(z_out).into()],
        }
    }

    /// Override the reconstruction filter length (in analog-rate taps) — the demonstrable "weak filter" knob. A short
    /// kernel can't reject the upsampling images, so they leak through (audible imaging).
    #[must_use]
    pub fn with_recon_taps(mut self, taps: usize) -> Self {
        self.recon_taps = Some(taps);
        self
    }

    /// The converter's sample rate.
    pub fn rate(&self) -> SampleRate {
        self.rate
    }
}

impl Node for DaConverter {
    fn inputs(&self) -> &[InputPort] {
        &self.inputs
    }

    fn outputs(&self) -> &[OutputPort] {
        &self.outputs
    }

    fn params(&self) -> &[ParamDecl] {
        &self.param_decls
    }

    fn prepare(&mut self, rate: AnalogRate) {
        // Interpolation factor M = analog rate / digital rate. The integer-divide and block-length
        // constraints were already validated when `compile` sized this DA's input lane.
        let m = (rate.as_hz() / self.rate.as_hz()).round().max(1.0) as usize;
        self.interp = Some(Interpolator::lowpass(
            self.recon_taps.unwrap_or_else(|| converter_taps(m)),
            m,
            kaiser_beta(CONVERTER_STOPBAND_DB),
        ));
    }

    fn group_delay_samples(&self) -> f64 {
        // The reconstruction interpolator's linear-phase group delay (in analog-rate samples); 0
        // until `prepare` builds it, which `compile` always does before this is read.
        self.interp.as_ref().map_or(0.0, Interpolator::group_delay)
    }

    fn process(&mut self, params: &Params, inputs: &[Lane], outputs: &mut [Lane]) {
        let src = inputs[0].sample().as_slice();
        let out = outputs[0].voltage_mut().as_mut_slice();

        // 1. + 2. Limit each sample to full scale, then interpolate it up to the analog rate (still
        //    normalized). Fed one sample at a time, so the limited copy needs no scratch buffer. The
        //    output is not limited: overshoot between samples is part of reconstruction.
        if let Some(interp) = &mut self.interp {
            let factor = interp.factor();
            for (&sample, slots) in src.iter().zip(out.chunks_mut(factor)) {
                interp.process(&[sample.clamp(-1.0, 1.0)], slots);
            }
        }

        // 3. De-calibrate: full scale ±1.0 → ±reference volts. Linear, so it commutes with stage 2.
        //    Then 4. gate by `powered` (last, like `GainStage`). The output is analog-rate, so the
        //    smoothed gate is read per-sample with `value_at_or(i)` directly, matching the
        //    once-per-block smoother advance for a click-free transition.
        let reference = self.reference;
        for (i, v) in out.iter_mut().enumerate() {
            let powered = params.value_at_or(Self::POWERED, i, 1.0);
            *v = (f64::from(*v) * reference) as f32 * powered;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::level::dbu_to_volts;
    use crate::signal::{ClockDomainId, Domain, SampleBuffer, VoltageBuffer};
    use crate::test_util::tone_amplitude;
    use approx::assert_relative_eq;

    fn hi() -> AnalogRate {
        AnalogRate::new(384_000.0)
    }
    fn lo() -> SampleRate {
        SampleRate::new(48_000.0)
    }
    /// 48 kHz as an `AnalogRate`, purely so a digital tone can be synthesized at the sample rate.
    fn lo_as_analog() -> AnalogRate {
        AnalogRate::new(48_000.0)
    }

    /// Run a DA directly over `samples` (digital) and return its analog output (8× longer).
    fn run(da: &mut DaConverter, samples: &[f32]) -> Vec<f32> {
        let inp = [Lane::Sample(SampleBuffer::from_samples(
            samples.to_vec(),
            lo(),
            BitDepth::new(24),
            ClockDomainId::SINGLE,
        ))];
        let mut out = [Lane::Voltage(VoltageBuffer::zeros(samples.len() * 8, hi()))];
        da.process(&Params::EMPTY, &inp, &mut out);
        out[0].voltage().as_slice().to_vec()
    }

    /// A digital sine of normalized amplitude `amp` at `freq`, `len` samples at the 48 kHz rate.
    fn digital_sine(freq_hz: f64, amp: f32, len: usize) -> Vec<f32> {
        let step = freq_hz / lo().as_hz();
        (0..len)
            .map(|n| amp * (2.0 * std::f32::consts::PI * (step * n as f64) as f32).sin())
            .collect()
    }

    #[test]
    fn declares_mono_digital_in_single_ended_analog_out() {
        let da = DaConverter::new(lo(), BitDepth::new(24), Volts::new(13.80), Ohms::new(150.0));
        let inp = da.inputs()[0];
        assert_eq!(inp.domain(), Domain::DigitalAudio);
        assert_eq!(inp.lane_count(), 1); // mono
        assert_eq!(inp.digital().unwrap().format().rate(), lo());
        assert_eq!(da.outputs()[0].domain(), Domain::Analog);
        assert_eq!(da.outputs()[0].lane_count(), 1); // single-ended
    }

    #[test]
    fn response_meets_the_target_at_every_analog_rate() {
        // At 4×, 8× and 16× the 48 kHz converter, for full-scale tones:
        //   droop at 20 kHz within 0.01 dB of unity: 10^(±0.01/20) = 1 ± 0.00115;
        //   images at k·48 kHz ± f at least 95 dB down: 10^(−95/20) = 1.778e-5.
        // 20 kHz has the image nearest the band, at 48 − 20 = 28 kHz.
        for factor in [4_usize, 8, 16] {
            let rate = AnalogRate::new(lo().as_hz() * factor as f64);
            for freq in [1_000.0, 12_000.0, 20_000.0] {
                let mut da =
                    DaConverter::new(lo(), BitDepth::new(24), Volts::new(1.0), Ohms::new(150.0));
                da.prepare(rate);
                assert_relative_eq!(da.group_delay_samples() / factor as f64, 20.0);

                // 48 samples settle the 41-sample kernel; 240 more are whole cycles of every tone.
                let inp = [Lane::Sample(SampleBuffer::from_samples(
                    digital_sine(freq, 1.0, 288),
                    lo(),
                    BitDepth::new(24),
                    ClockDomainId::SINGLE,
                ))];
                let mut out = [Lane::Voltage(VoltageBuffer::zeros(288 * factor, rate))];
                da.process(&Params::EMPTY, &inp, &mut out);
                let settled = &out[0].voltage().as_slice()[48 * factor..];

                assert_relative_eq!(tone_amplitude(settled, freq, rate), 1.0, epsilon = 0.00115);
                for k in 1..=factor / 2 {
                    let center = k as f64 * lo().as_hz();
                    for image in [center - freq, center + freq] {
                        if image < rate.as_hz() / 2.0 {
                            let level = tone_amplitude(settled, image, rate);
                            assert!(
                                level <= 1.778e-5,
                                "{freq} Hz at {factor}x leaves {level} at {image} Hz"
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn half_full_scale_reconstructs_to_half_reference() {
        // 0.5 normalized into a 10 V-peak reference ⇒ 5 V analog, once the filter settles.
        let mut da = DaConverter::new(lo(), BitDepth::new(24), Volts::new(10.0), Ohms::new(150.0));
        da.prepare(hi());
        let out = run(&mut da, &[0.5_f32; 960]);
        // Past settling (the 321-tap kernel spans 320 hi-rate samples), the tail sits at 5 V.
        assert!(
            out[800..].iter().all(|&v| (v - 5.0).abs() < 1e-2),
            "0.5 full-scale should reconstruct to half the reference voltage"
        );
    }

    #[test]
    fn minus_18_dbfs_reconstructs_to_plus_4_dbu() {
        // The AD calibration in reverse: −18 dBFS (0.12589 normalized peak) into a 13.80 V-peak
        // reference comes back out at +4 dBu (1.737 V peak). 0.12589 = 10^(−18/20).
        let mut da = DaConverter::new(lo(), BitDepth::new(24), Volts::new(13.80), Ohms::new(150.0));
        da.prepare(hi());
        let norm_peak = 10.0_f32.powf(-18.0 / 20.0); // −18 dBFS as a normalized peak
        let samples = digital_sine(1_000.0, norm_peak, 960);
        let out = run(&mut da, &samples);
        let amp = tone_amplitude(&out[800..], 1_000.0, hi());
        let expected_peak = dbu_to_volts(4.0).get() * std::f32::consts::SQRT_2; // ≈ 1.737 V
        assert_relative_eq!(amp, expected_peak, epsilon = 0.02);
    }

    #[test]
    fn powered_off_drives_silence() {
        // A settled power gate at 0 zeroes the analog output — the monitor/phones-silence check.
        use crate::param::{Params, Smoother};
        let mut da = DaConverter::new(lo(), BitDepth::new(24), Volts::new(10.0), Ohms::new(150.0));
        da.prepare(hi());
        let inp = [Lane::Sample(SampleBuffer::from_samples(
            vec![0.5_f32; 960],
            lo(),
            BitDepth::new(24),
            ClockDomainId::SINGLE,
        ))];
        let mut out = [Lane::Voltage(VoltageBuffer::zeros(960 * 8, hi()))];
        // POWERED (id 0) settled at 0: value_at(i) == 0 for all i.
        let smoothers = [Smoother::new(0.0, 0.0, 1.0, 1.0)];
        let params = Params::new(&smoothers, 960 * 8);
        da.process(&params, &inp, &mut out);
        assert!(
            out[0].voltage().as_slice().iter().all(|&v| v == 0.0),
            "a powered-off DA must drive exact silence"
        );
    }

    #[test]
    fn passband_tone_reconstructs_at_unity() {
        // A −6 dBFS, 1 kHz digital tone into a 1 V reference comes out as a 0.5 V-peak analog tone.
        let mut da = DaConverter::new(lo(), BitDepth::new(24), Volts::new(1.0), Ohms::new(150.0));
        da.prepare(hi());
        let samples = digital_sine(1_000.0, 0.5, 960);
        let out = run(&mut da, &samples);
        let amp = tone_amplitude(&out[800..], 1_000.0, hi());
        assert_relative_eq!(amp, 0.5, epsilon = 0.01);
        // Sanity: the synthesized tone period divides the buffer, so `lo_as_analog` reads the same
        // 1 kHz when measured on the digital samples directly.
        let dig_amp = tone_amplitude(&samples[100..], 1_000.0, lo_as_analog());
        assert_relative_eq!(dig_amp, 0.5, epsilon = 0.01);
    }

    #[test]
    fn a_digital_over_leaves_at_the_reference() {
        // A steady 4.0 (+12 dBFS) into a 2 V reference: the sample limits to 1.0, and the filter's
        // unity DC gain puts 1.0 · 2 V = 2 V out. Unlimited it would be 4 · 2 V = 8 V.
        for sign in [1.0_f32, -1.0] {
            let mut da =
                DaConverter::new(lo(), BitDepth::new(24), Volts::new(2.0), Ohms::new(150.0));
            da.prepare(hi());
            let out = run(&mut da, &[sign * 4.0; 960]);
            assert!(
                out[800..].iter().all(|&v| (v - sign * 2.0).abs() < 2e-3),
                "a held over should sit at the reference voltage"
            );
        }
    }

    #[test]
    fn an_over_distorts_the_tone() {
        // A 0.9 full-scale sine boosted ×4 peaks at A = 3.6, so its samples clip at ±1.
        // Clipping starts at the angle θ = asin(1/3.6) = 0.28146 rad. Fourier series of that wave:
        //   b1 = (2A/π)·(θ + sinθ·cosθ) = 2.29183 · (0.28146 + 0.26685) = 1.2566
        //   b3 = (4/π)·[(A/2)·(sin2θ/2 − sin4θ/4) + cos3θ/3]
        //      = 1.27324 · [1.8 · (0.26685 − 0.22567) + 0.22140]        = 0.3763
        // so the third harmonic is 0.3763/1.2566 = 0.30 of the fundamental (−10.5 dB). The samples
        // are clipped at 48 kHz, so the harmonics near 48 kHz (k ≈ 45–49, each ≤ 4/(π·45) = 0.028)
        // fold back onto these bins; two of them can move a reading by up to 0.06.
        let mut da = DaConverter::new(lo(), BitDepth::new(24), Volts::new(1.0), Ohms::new(150.0));
        da.prepare(hi());
        let out = run(&mut da, &digital_sine(1_000.0, 0.9 * 4.0, 960));
        // Whole 384-sample cycles after settling, so the harmonic bins stay orthogonal.
        let settled = &out[384 * 4..];
        let fund = tone_amplitude(settled, 1_000.0, hi());
        let third = tone_amplitude(settled, 3_000.0, hi());
        assert_relative_eq!(fund, 1.2566, epsilon = 0.06);
        assert_relative_eq!(third, 0.3763, epsilon = 0.06);
    }

    #[test]
    fn reconstruction_may_overshoot_between_full_scale_samples() {
        // Samples +1, +1, −1, −1 are a 12 kHz sine (fs/4) sampled at 45°, 135°, … so its true peak
        // is 1/sin 45° = √2 = 1.414: legal samples, a +3 dB inter-sample peak. Only the samples are
        // limited, so a 1 V reference must put out the full 1.414 V.
        let samples: Vec<f32> = [1.0, 1.0, -1.0, -1.0].repeat(240);
        let mut da = DaConverter::new(lo(), BitDepth::new(24), Volts::new(1.0), Ohms::new(150.0));
        da.prepare(hi());
        let out = run(&mut da, &samples);
        let peak = out[800..].iter().fold(0.0_f32, |m, &v| m.max(v.abs()));
        assert_relative_eq!(peak, std::f32::consts::SQRT_2, epsilon = 0.02);
    }

    #[test]
    fn in_range_samples_pass_unchanged() {
        // Up to and including full scale the limiter is transparent: the output is bit-for-bit the
        // plain reconstruction filter's, times the reference (2 V). Exact, so compared as bits.
        let samples = digital_sine(1_000.0, 1.0, 960);
        let peak = samples.iter().fold(0.0_f32, |m, &v| m.max(v.abs()));
        assert_relative_eq!(peak, 1.0, epsilon = 1e-6); // 48 samples/cycle: one lands on the crest

        let mut plain =
            Interpolator::lowpass(converter_taps(8), 8, kaiser_beta(CONVERTER_STOPBAND_DB));
        let mut expected = vec![0.0_f32; samples.len() * 8];
        plain.process(&samples, &mut expected);

        let mut da = DaConverter::new(lo(), BitDepth::new(24), Volts::new(2.0), Ohms::new(150.0));
        da.prepare(hi());
        let out = run(&mut da, &samples);
        assert!(
            out.iter()
                .zip(&expected)
                .all(|(v, e)| v.to_bits() == (e * 2.0).to_bits()),
            "an in-range signal must not be altered"
        );
    }
}
