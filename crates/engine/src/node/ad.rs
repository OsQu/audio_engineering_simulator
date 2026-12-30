//! The AD converter: the analog → digital boundary.

use super::Node;
use crate::electrical::{InputZ, Ohms};
use crate::fir::{CONVERTER_STOPBAND_DB, Decimator, converter_taps, kaiser_beta};
use crate::param::{ParamDecl, ParamId, Params};
use crate::port::{AudioFormat, DigitalFace, InputPort, OutputPort};
use crate::rng::Rng;
use crate::signal::{AnalogRate, BitDepth, Lane, SampleRate, Volts};

/// An **AD converter**: it samples the analog voltage at its own digital rate, the modeled
/// boundary where volts become dBFS samples.
///
/// Three stages, in order:
/// 1. **Anti-alias decimation** — a polyphase windowed-sinc FIR ([`Decimator`]) band-limits
///    around the decimated Nyquist and drops the oversampled analog stream to the converter's sample
///    rate. The default length follows the oversampling ratio ([`converter_taps`]), so at any analog
///    rate a 48 kHz converter is flat to 20 kHz and anything that would fold to 20 kHz or below is at
///    least 95 dB down. Input between 24 and 28 kHz still folds, partly attenuated, into 20–24 kHz.
///    The tap count is the demonstrable "weak filter" knob ([`with_aa_taps`](Self::with_aa_taps)).
/// 2. **Calibration** — the decimated volts are normalized by the converter's **reference voltage**
///    (the peak volts at digital full scale), so a signal at the reference reads 0 dBFS. This is the
///    volts↔dBFS calibration the rest of the engine reads via
///    [`sample_to_dbfs`](crate::sample_to_dbfs); e.g. a 13.80 V-peak reference puts +4 dBu at
///    −18 dBFS.
/// 3. **Quantization** — round-to-nearest onto the bit-depth grid (`Δ = 1 / 2^(bits−1)`,
///    **mid-tread** so silence stays silent), hard-clamped at full scale (a digital over clips),
///    with **non-subtractive TPDF dither** (±1 LSB, from the seeded per-node RNG) decorrelating the
///    error into a flat noise floor.
///
/// Single-ended analog input, one digital channel out (converters are mono; a balanced front-end
/// is a separate `BalancedReceiver` / preamp node). It **opens a clock domain**: every sample it
/// produces is stamped with the converter's rate.
pub struct AdConverter {
    rate: SampleRate,
    /// Anti-alias FIR length override — the "weak filter" knob. `None` ⇒ [`converter_taps`].
    aa_taps: Option<usize>,
    /// `1 / reference`, precomputed (volts → normalized).
    inv_ref: f64,
    /// Quantization step on the normalized scale, `1 / 2^(bits−1)`.
    delta: f64,
    /// The anti-alias decimator, built at [`prepare`](Node::prepare) once the factor is known.
    decimator: Option<Decimator>,
    /// The seeded dither stream, installed at [`seed`](Node::seed). `None` ⇒ undithered.
    dither: Option<Rng>,
    /// The declared control params: [`POWERED`](Self::POWERED).
    param_decls: [ParamDecl; 1],
    inputs: [InputPort; 1],
    outputs: [OutputPort; 1],
}

impl AdConverter {
    /// Power switch (`0` = off, `1` = on). A powered-off converter **produces nothing** — its
    /// output is gated to digital silence. The smoothed value de-clicks the on/off transition, so a
    /// toggle is glitch-free without being a structural graph edit. Defaults on (`1.0`). The one
    /// declared param, so its id is 0. Its decl is deliberately **identical** (range/default/smooth)
    /// to [`GainStage::POWERED`](super::GainStage::POWERED) and
    /// [`DaConverter::POWERED`](super::DaConverter::POWERED) so a
    /// device-level power group can bind all three from one control.
    pub const POWERED: ParamId = ParamId(0);

    /// De-click glide for the power switch — matches [`GainStage`](super::GainStage)'s.
    const POWER_SMOOTH_MS: f32 = 5.0;

    /// An AD sampling at `rate` / `bits`, with `reference` peak volts at full scale, presenting
    /// input impedance `z_in`. Uses a steep default anti-alias filter.
    ///
    /// # Panics
    /// Panics unless `reference` is finite and `> 0` (the calibration would be degenerate).
    #[must_use]
    pub fn new(rate: SampleRate, bits: BitDepth, reference: Volts, z_in: Ohms) -> Self {
        let reference = reference.get();
        assert!(
            reference.is_finite() && reference > 0.0,
            "AD reference voltage must be finite and > 0, got {reference}"
        );
        Self {
            rate,
            aa_taps: None,
            inv_ref: 1.0 / f64::from(reference),
            delta: bits.step(1.0),
            decimator: None,
            dither: None,
            param_decls: [ParamDecl {
                id: Self::POWERED,
                default: 1.0,
                min: 0.0,
                max: 1.0,
                smooth_ms: Self::POWER_SMOOTH_MS,
            }],
            inputs: [InputZ::new(z_in).into()],
            outputs: [DigitalFace::new(AudioFormat::new(rate, bits, 1)).into()],
        }
    }

    /// Override the anti-alias filter length (in analog-rate taps) — the demonstrable "weak filter" knob. A short kernel
    /// can't reject content above the decimated Nyquist, so it folds back (audible aliasing).
    #[must_use]
    pub fn with_aa_taps(mut self, taps: usize) -> Self {
        self.aa_taps = Some(taps);
        self
    }

    /// The converter's sample rate.
    pub fn rate(&self) -> SampleRate {
        self.rate
    }
}

impl Node for AdConverter {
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
        // Decimation factor M = analog rate / digital rate. The integer-divide and block-length
        // constraints were already validated when `compile` sized this AD's output lane.
        let m = (rate.as_hz() / self.rate.as_hz()).round().max(1.0) as usize;
        self.decimator = Some(Decimator::lowpass(
            self.aa_taps.unwrap_or_else(|| converter_taps(m)),
            m,
            kaiser_beta(CONVERTER_STOPBAND_DB),
        ));
    }

    fn seed(&mut self, rng: Rng) {
        self.dither = Some(rng);
    }

    fn group_delay_samples(&self) -> f64 {
        // The anti-alias decimator's linear-phase group delay (in analog-rate samples); 0 until
        // `prepare` builds it, which `compile` always does before this is read.
        self.decimator.as_ref().map_or(0.0, Decimator::group_delay)
    }

    fn process(&mut self, params: &Params, inputs: &[Lane], outputs: &mut [Lane]) {
        let src = inputs[0].voltage().as_slice();
        let gate = params.for_samples(outputs[0].sample());
        let out = outputs[0].sample_mut().as_mut_slice();

        // 1. Anti-alias decimate the analog volts straight into the output slots (still volts).
        if let Some(dec) = &mut self.decimator {
            dec.process(src, out);
        }

        // 2. + 3. Normalize by the reference, clamp at full scale, dither, and quantize — in place.
        //     Then 4. gate by `powered` (last, like `GainStage`, so an off converter is exact digital
        //     silence — dither included). The gate is read on the output lane's clock, so its
        //     glide spans the block and a toggle doesn't click.
        let (inv_ref, delta) = (self.inv_ref, self.delta);
        match &mut self.dither {
            Some(rng) => {
                for (i, s) in out.iter_mut().enumerate() {
                    let norm = (f64::from(*s) * inv_ref).clamp(-1.0, 1.0);
                    // TPDF (±1 LSB): the sum of two ±½-LSB uniform draws.
                    let d = (f64::from(rng.next_f32_unit()) - 0.5 + f64::from(rng.next_f32_unit())
                        - 0.5)
                        * delta;
                    let q = (((norm + d) / delta).round() * delta).clamp(-1.0, 1.0);
                    let powered = f64::from(gate.value_at_or(Self::POWERED, i, 1.0));
                    *s = (q * powered) as f32;
                }
            }
            None => {
                for (i, s) in out.iter_mut().enumerate() {
                    let norm = (f64::from(*s) * inv_ref).clamp(-1.0, 1.0);
                    let q = ((norm / delta).round() * delta).clamp(-1.0, 1.0);
                    let powered = f64::from(gate.value_at_or(Self::POWERED, i, 1.0));
                    *s = (q * powered) as f32;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::level::{dbu_to_volts, sample_to_dbfs};
    use crate::signal::{ClockDomainId, Domain, SampleBuffer, VoltageBuffer};
    use crate::test_util::{sine, tone_amplitude};
    use approx::assert_relative_eq;

    fn hi() -> AnalogRate {
        AnalogRate::new(384_000.0)
    }
    fn lo() -> SampleRate {
        SampleRate::new(48_000.0)
    }
    /// 48 kHz expressed as an `AnalogRate`, purely so [`tone_amplitude`]'s DFT runs at the digital
    /// rate (it only needs the sample period).
    fn lo_as_analog() -> AnalogRate {
        AnalogRate::new(48_000.0)
    }

    /// Run an AD directly over `input_volts` (length a multiple of 8) and return its samples.
    fn run(ad: &mut AdConverter, input_volts: &[f32], bits: BitDepth) -> Vec<f32> {
        let inp = [Lane::Voltage(VoltageBuffer::from_volts(
            input_volts.to_vec(),
            hi(),
        ))];
        let mut out = [Lane::Sample(SampleBuffer::zeros(
            input_volts.len() / 8,
            lo(),
            bits,
            ClockDomainId::SINGLE,
        ))];
        ad.process(&Params::EMPTY, &inp, &mut out);
        out[0].sample().as_slice().to_vec()
    }

    #[test]
    fn declares_single_ended_analog_in_mono_digital_out() {
        let ad = AdConverter::new(lo(), BitDepth::new(24), Volts::new(13.80), Ohms::new(1e6));
        assert_eq!(ad.inputs()[0].domain(), Domain::Analog);
        assert_eq!(ad.inputs()[0].lane_count(), 1); // single-ended
        let out = ad.outputs()[0];
        assert_eq!(out.domain(), Domain::DigitalAudio);
        assert_eq!(out.lane_count(), 1); // mono
        assert_eq!(out.digital().unwrap().format().rate(), lo());
    }

    /// The analog rates the default filter must behave the same at: 4×, 8× and 16× the 48 kHz
    /// converter.
    const FACTORS: [usize; 3] = [4, 8, 16];

    /// The settled output of an undithered 1 V-reference AD, `factor`× oversampled, for a
    /// 1 V-peak tone.
    fn settled_tone(factor: usize, freq_hz: f64) -> Vec<f32> {
        // The kernel spans 41 digital samples; the 240 after that are whole cycles of 1 kHz steps.
        const SETTLE: usize = 48;
        let bits = BitDepth::new(24);
        let rate = AnalogRate::new(lo().as_hz() * factor as f64);
        let mut ad = AdConverter::new(lo(), bits, Volts::new(1.0), Ohms::new(1e6));
        ad.prepare(rate);
        let input = sine(freq_hz, Volts::new(1.0), (SETTLE + 240) * factor, rate);
        let mut out = [Lane::Sample(SampleBuffer::zeros(
            SETTLE + 240,
            lo(),
            bits,
            ClockDomainId::SINGLE,
        ))];
        ad.process(&Params::EMPTY, &[Lane::Voltage(input)], &mut out);
        out[0].sample().as_slice()[SETTLE..].to_vec()
    }

    #[test]
    fn passband_droop_at_20_khz_is_negligible_at_every_analog_rate() {
        // Target: within 0.01 dB of unity, 10^(±0.01/20) = 1 ± 0.00115.
        for factor in FACTORS {
            let amp = tone_amplitude(&settled_tone(factor, 20_000.0), 20_000.0, lo_as_analog());
            assert_relative_eq!(amp, 1.0, epsilon = 0.00115);
        }
    }

    #[test]
    fn aliases_into_the_audio_band_are_95_db_down_at_every_analog_rate() {
        // 48 − 28 = 20: input from 28 kHz up is what can fold to 20 kHz or below. Sweep it to the
        // analog Nyquist; no output sample may exceed 10^(−95/20) = 1.778e-5 of the 1 V input.
        // The 0.5 kHz offset keeps multiples of 48 kHz, whose alias is DC, off the sine's zeros.
        for factor in FACTORS {
            let nyquist_khz = 24 * factor;
            let tones = std::iter::once(28_000.0)
                .chain((28..nyquist_khz).map(|khz| khz as f64 * 1_000.0 + 500.0));
            for freq in tones {
                let out = settled_tone(factor, freq);
                let peak = out.iter().fold(0.0_f32, |m, &s| m.max(s.abs()));
                assert!(
                    peak <= 1.778e-5,
                    "{freq} Hz at {factor}x leaves {peak} in the output"
                );
            }
        }
    }

    #[test]
    fn delay_is_20_digital_samples_at_every_analog_rate() {
        for factor in FACTORS {
            let mut ad = AdConverter::new(lo(), BitDepth::new(24), Volts::new(1.0), Ohms::new(1e6));
            ad.prepare(AnalogRate::new(lo().as_hz() * factor as f64));
            assert_relative_eq!(ad.group_delay_samples() / factor as f64, 20.0);
        }
    }

    #[test]
    fn plus_4_dbu_calibrates_to_minus_18_dbfs() {
        // Reference 13.80 V peak puts +4 dBu (1.737 V peak) at −18 dBFS.
        let bits = BitDepth::new(24);
        let mut ad = AdConverter::new(lo(), bits, Volts::new(13.80), Ohms::new(1e6));
        ad.prepare(hi());
        ad.seed(Rng::from_seed(1));

        let peak = dbu_to_volts(4.0).get() * std::f32::consts::SQRT_2; // +4 dBu peak ≈ 1.737 V
        // 7680 analog samples ⇒ 960 digital (whole cycles of 1 kHz at 48 kHz: 48 samples/cycle).
        let input = sine(1_000.0, Volts::new(peak), 7_680, hi());
        let out = run(&mut ad, input.as_slice(), bits);

        // Read the tone's peak (drop the first half as the filter transient) and convert to dBFS.
        let amp = tone_amplitude(&out[480..], 1_000.0, lo_as_analog());
        assert_relative_eq!(sample_to_dbfs(amp), -18.0, epsilon = 0.1);
    }

    #[test]
    fn dc_at_half_reference_is_half_full_scale() {
        // DC passes the anti-alias filter at unity; 5 V into a 10 V-peak reference ⇒ 0.5 normalized.
        let bits = BitDepth::new(24);
        let mut ad = AdConverter::new(lo(), bits, Volts::new(10.0), Ohms::new(1e6));
        ad.prepare(hi());
        ad.seed(Rng::from_seed(7));
        let out = run(&mut ad, &[5.0_f32; 7_680], bits);
        // Past settling, the steady tail sits at half scale.
        assert!(
            out[480..].iter().all(|&s| (s - 0.5).abs() < 1e-3),
            "DC at half the reference should read 0.5 full-scale"
        );
    }

    #[test]
    fn powered_off_produces_digital_silence() {
        // A settled power gate at 0 zeroes the output exactly — dither included — so an "off"
        // converter feeds nothing downstream (the USB-send silence check).
        use crate::param::{Params, Smoother};
        let bits = BitDepth::new(24);
        let mut ad = AdConverter::new(lo(), bits, Volts::new(10.0), Ohms::new(1e6));
        ad.prepare(hi());
        ad.seed(Rng::from_seed(3));
        let inp = [Lane::Voltage(VoltageBuffer::from_volts(
            vec![5.0_f32; 7_680],
            hi(),
        ))];
        let mut out = [Lane::Sample(SampleBuffer::zeros(
            7_680 / 8,
            lo(),
            bits,
            ClockDomainId::SINGLE,
        ))];
        // POWERED (id 0) settled at 0: current == target == 0 ⇒ value_at(i) == 0.
        let smoothers = [Smoother::new(0.0, 0.0, 1.0, 1.0)];
        let params = Params::new(&smoothers, 7_680);
        ad.process(&params, &inp, &mut out);
        assert!(
            out[0].sample().as_slice().iter().all(|&s| s == 0.0),
            "a powered-off AD must emit exact digital silence"
        );
    }

    #[test]
    fn quantizes_to_the_bit_grid() {
        // 4-bit, undithered (no seed): Δ = 1/2^3 = 0.125. A 0.3-of-reference DC normalizes to 0.3,
        // which rounds to the nearest grid step: round(0.3 / 0.125) = 2 ⇒ 0.25.
        let bits = BitDepth::new(4);
        let mut ad = AdConverter::new(lo(), bits, Volts::new(1.0), Ohms::new(1e6));
        ad.prepare(hi()); // no seed ⇒ no dither ⇒ deterministic grid
        let out = run(&mut ad, &[0.3_f32; 7_680], bits);
        assert!(
            out[480..].iter().all(|&s| (s - 0.25).abs() < 1e-6),
            "0.3 should quantize to the 0.25 grid step at 4 bits"
        );
    }
}
