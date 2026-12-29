//! A balanced electro-optical-style line leveler.

use super::Node;
use crate::dsp::flush_denormal;
use crate::electrical::{InputZ, Ohms, OutputZ};
use crate::level::volts_to_dbu;
use crate::param::{ParamDecl, ParamId, Params};
use crate::port::{InputPort, OutputPort};
use crate::readout::{ReadoutDecl, ReadoutId};
use crate::signal::{AnalogRate, Lane, Volts};

/// A mono balanced analog leveler with an intentionally small, legible optical-style model.
///
/// The detector always sees the differential input `V+ − V−`, before compression or output clipping.
/// That ordering preserves ideal common-mode rejection; the processed differential output is then split
/// equally and oppositely across the two output conductors. It is a voltage-domain line processor — no
/// converter or digital carrier is involved.
///
/// It is an RMS detector, because its threshold is in dBu: a mean-square average sets the attack, and
/// the optical release lets the level it reached fall slowly.
pub struct LumaLeveler {
    mean_square_coeff: f64,
    optical_release_coeffs: [f64; Self::OPTICAL_RELEASE_STEPS],
    optical_memory_charge_coeff: f64,
    optical_memory_fade_coeff: f64,
    output_meter_coeff: f64,
    /// Running mean of the squared differential input, in V².
    mean_square: f64,
    /// Detected level in volts RMS: `mean_square`'s root on the way up, the optical release on the way
    /// down.
    detector: f64,
    optical_memory: f64,
    output_mean_square: f64,
    gain_reduction_db: f32,
    output_dbu: f32,
    param_decls: [ParamDecl; 4],
    readouts: [ReadoutDecl; 2],
    inputs: [InputPort; 1],
    outputs: [OutputPort; 1],
}

impl LumaLeveler {
    /// Peak Reduction is a unitless front-panel drive control: 0 leaves a high threshold; 1 reaches
    /// the low threshold where the model can show approximately 40 dB of reduction.
    pub const PEAK_REDUCTION: ParamId = ParamId(0);
    /// Post-reduction voltage gain: 1.0 is unity, 100 is +40 dB.
    pub const GAIN: ParamId = ParamId(1);
    /// 0 selects the gentle Compress ratio; 1 selects the firmer Limit ratio.
    pub const LIMIT: ParamId = ParamId(2);
    /// Smoothed output gate; this chassis has no bypass path.
    pub const POWERED: ParamId = ParamId(3);

    /// Current downward gain reduction, expressed as a positive number of dB.
    pub const GAIN_REDUCTION_DB: ReadoutId = ReadoutId(0);
    /// Ballistic differential output level, in dBu RMS.
    pub const OUTPUT_DBU: ReadoutId = ReadoutId(1);

    const LINE_Z_OHMS: f32 = 600.0;
    const OUTPUT_RAIL_PER_LEG_V: f32 = 20.0;
    const PEAK_REDUCTION_DEFAULT: f32 = 0.0;
    const GAIN_DEFAULT: f32 = 1.0;
    /// Time constant of the detector's mean square. A level step's root reaches √(1 − e^(−1/2)) = 63 %
    /// after half of it, which is the 10 ms attack.
    const MEAN_SQUARE_MS: f64 = 20.0;
    const OPTICAL_RELEASE_MIN_MS: f64 = 500.0;
    const OPTICAL_RELEASE_MAX_MS: f64 = 5_000.0;
    const OPTICAL_MEMORY_CHARGE_MS: f64 = 125.0;
    const OPTICAL_MEMORY_FADE_MS: f64 = 6_000.0;
    const OPTICAL_RELEASE_STEPS: usize = 256;
    const OUTPUT_METER_MS: f64 = 65.0;
    const KNEE_DB: f64 = 6.0;
    const COMPRESS_RATIO: f64 = 3.0;
    const LIMIT_RATIO: f64 = 20.0;
    const MAX_REDUCTION_DB: f64 = 40.0;
    const READING_FLOOR_DBU: f32 = -60.0;

    /// Construct the fixed 600 Ω balanced line faces and their ordinary operating defaults.
    #[must_use]
    pub fn new() -> Self {
        Self {
            mean_square_coeff: 1.0,
            optical_release_coeffs: [1.0; Self::OPTICAL_RELEASE_STEPS],
            optical_memory_charge_coeff: 1.0,
            optical_memory_fade_coeff: 1.0,
            output_meter_coeff: 1.0,
            mean_square: 0.0,
            detector: 0.0,
            optical_memory: 0.0,
            output_mean_square: 0.0,
            gain_reduction_db: 0.0,
            output_dbu: Self::READING_FLOOR_DBU,
            param_decls: [
                ParamDecl {
                    id: Self::PEAK_REDUCTION,
                    default: Self::PEAK_REDUCTION_DEFAULT,
                    min: 0.0,
                    max: 1.0,
                    smooth_ms: 10.0,
                },
                ParamDecl {
                    id: Self::GAIN,
                    default: Self::GAIN_DEFAULT,
                    min: 1.0,
                    max: 100.0,
                    smooth_ms: 5.0,
                },
                ParamDecl {
                    id: Self::LIMIT,
                    default: 0.0,
                    min: 0.0,
                    max: 1.0,
                    smooth_ms: 5.0,
                },
                ParamDecl {
                    id: Self::POWERED,
                    default: 1.0,
                    min: 0.0,
                    max: 1.0,
                    smooth_ms: 5.0,
                },
            ],
            readouts: [
                ReadoutDecl {
                    id: Self::GAIN_REDUCTION_DB,
                },
                ReadoutDecl {
                    id: Self::OUTPUT_DBU,
                },
            ],
            inputs: [InputZ::balanced(Ohms::new(Self::LINE_Z_OHMS)).into()],
            outputs: [OutputZ::balanced(Ohms::new(Self::LINE_Z_OHMS)).into()],
        }
    }

    fn coeff(rate: AnalogRate, ms: f64) -> f64 {
        let samples = ms * 1e-3 * rate.as_hz();
        if samples > 0.0 {
            1.0 - (-1.0 / samples).exp()
        } else {
            1.0
        }
    }

    /// The gain reduction in dB for the current detector level. This intentionally simple curve is
    /// a first-pass optical lesson, not a T4 cell emulation: Peak Reduction lowers the threshold from
    /// +20 to −20 dBu; Limit crossfades the ratio from 3:1 to 20:1.
    fn reduction_db(detector: f64, peak_reduction: f32, limit: f32) -> f64 {
        let level_dbu = f64::from(volts_to_dbu(Volts::new(detector as f32)));
        let threshold_dbu = 20.0 - 40.0 * f64::from(peak_reduction);
        let ratio =
            Self::COMPRESS_RATIO + (Self::LIMIT_RATIO - Self::COMPRESS_RATIO) * f64::from(limit);
        let slope = 1.0 - 1.0 / ratio;
        let over = level_dbu - threshold_dbu;
        let half_knee = Self::KNEE_DB / 2.0;
        let reduction = if over <= -half_knee {
            0.0
        } else if over >= half_knee {
            slope * over
        } else {
            let t = over + half_knee;
            slope * t * t / (2.0 * Self::KNEE_DB)
        };
        reduction.clamp(0.0, Self::MAX_REDUCTION_DB)
    }

    fn release_coeff(&self) -> f64 {
        let index = (self.optical_memory * (Self::OPTICAL_RELEASE_STEPS - 1) as f64) as usize;
        self.optical_release_coeffs[index.min(Self::OPTICAL_RELEASE_STEPS - 1)]
    }

    fn update_optical_memory(&mut self, reduction: f64) {
        let target = (reduction / Self::MAX_REDUCTION_DB).clamp(0.0, 1.0);
        let coeff = if target > self.optical_memory {
            self.optical_memory_charge_coeff
        } else {
            self.optical_memory_fade_coeff
        };
        self.optical_memory =
            flush_denormal(self.optical_memory + coeff * (target - self.optical_memory))
                .clamp(0.0, 1.0);
    }
}

impl Default for LumaLeveler {
    fn default() -> Self {
        Self::new()
    }
}

impl Node for LumaLeveler {
    fn inputs(&self) -> &[InputPort] {
        &self.inputs
    }

    fn outputs(&self) -> &[OutputPort] {
        &self.outputs
    }

    fn params(&self) -> &[ParamDecl] {
        &self.param_decls
    }

    fn readouts(&self) -> &[ReadoutDecl] {
        &self.readouts
    }

    fn prepare(&mut self, rate: AnalogRate) {
        self.mean_square_coeff = Self::coeff(rate, Self::MEAN_SQUARE_MS);
        for (index, coeff) in self.optical_release_coeffs.iter_mut().enumerate() {
            let memory = index as f64 / (Self::OPTICAL_RELEASE_STEPS - 1) as f64;
            let release_ms = Self::OPTICAL_RELEASE_MIN_MS
                + (Self::OPTICAL_RELEASE_MAX_MS - Self::OPTICAL_RELEASE_MIN_MS) * memory;
            *coeff = Self::coeff(rate, release_ms);
        }
        self.optical_memory_charge_coeff = Self::coeff(rate, Self::OPTICAL_MEMORY_CHARGE_MS);
        self.optical_memory_fade_coeff = Self::coeff(rate, Self::OPTICAL_MEMORY_FADE_MS);
        self.output_meter_coeff = Self::coeff(rate, Self::OUTPUT_METER_MS);
    }

    fn process(&mut self, params: &Params, inputs: &[Lane], outputs: &mut [Lane]) {
        let plus = inputs[0].voltage().as_slice();
        let minus = inputs[1].voltage().as_slice();
        let (out_plus, out_minus) = outputs.split_at_mut(1);
        let out_plus = out_plus[0].voltage_mut().as_mut_slice();
        let out_minus = out_minus[0].voltage_mut().as_mut_slice();
        let (square_coeff, meter_coeff) = (self.mean_square_coeff, self.output_meter_coeff);
        let mut mean_square = self.mean_square;
        let (mut detector, mut output_mean_square) = (self.detector, self.output_mean_square);
        let mut gain_reduction_db = 0.0_f32;

        for (i, (((out_p, out_n), &p), &n)) in out_plus
            .iter_mut()
            .zip(out_minus.iter_mut())
            .zip(plus.iter())
            .zip(minus.iter())
            .enumerate()
        {
            // Difference first: a shared phantom pedestal or cable pickup cancels while both legs
            // remain linear. Compression never sees common-mode voltage.
            let differential = p - n;
            let square = f64::from(differential) * f64::from(differential);
            mean_square = flush_denormal(mean_square + square_coeff * (square - mean_square));
            let rms = mean_square.sqrt();
            detector = if rms > detector {
                rms
            } else {
                flush_denormal(detector + self.release_coeff() * (rms - detector))
            };

            let peak_reduction =
                params.value_at_or(Self::PEAK_REDUCTION, i, Self::PEAK_REDUCTION_DEFAULT);
            let gain = params.value_at_or(Self::GAIN, i, Self::GAIN_DEFAULT);
            let limit = params.value_at_or(Self::LIMIT, i, 0.0);
            let powered = params.value_at_or(Self::POWERED, i, 1.0);
            let reduction = Self::reduction_db(detector, peak_reduction, limit);
            self.update_optical_memory(reduction);
            let compressed = f64::from(differential) * 10.0_f64.powf(-reduction / 20.0);
            // The rail belongs to one conductor. Clamp the differential to twice that rail before
            // splitting it, so both balanced legs stay equal and opposite even at output overload.
            let output_differential = (compressed * f64::from(gain)).clamp(
                -2.0 * f64::from(Self::OUTPUT_RAIL_PER_LEG_V),
                2.0 * f64::from(Self::OUTPUT_RAIL_PER_LEG_V),
            ) * f64::from(powered);
            *out_p = (0.5 * output_differential) as f32;
            *out_n = (-0.5 * output_differential) as f32;
            output_mean_square = flush_denormal(
                output_mean_square
                    + meter_coeff
                        * (output_differential * output_differential - output_mean_square),
            );
            gain_reduction_db = reduction as f32;
        }

        self.mean_square = mean_square;
        self.detector = detector;
        self.output_mean_square = output_mean_square;
        self.gain_reduction_db = gain_reduction_db;
        let rms = output_mean_square.sqrt() as f32;
        self.output_dbu = if rms > 0.0 {
            volts_to_dbu(Volts::new(rms)).max(Self::READING_FLOOR_DBU)
        } else {
            Self::READING_FLOOR_DBU
        };
    }

    fn read_readouts(&self, out: &mut [f32]) {
        out[0] = self.gain_reduction_db;
        out[1] = self.output_dbu;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::electrical::Ohms;
    use crate::graph::Graph;
    use crate::param::{ParamQueue, Smoother};
    use crate::signal::VoltageBuffer;
    use crate::test_util::rate;
    use crate::test_util::{BalancedTestSource, process_voltage, sine};
    use crate::{Volts, compile};
    use approx::assert_relative_eq;

    fn process(leveler: &mut LumaLeveler, plus: &[f32], minus: &[f32]) -> [VoltageBuffer; 2] {
        let input = [
            VoltageBuffer::from_volts(plus.to_vec(), rate()),
            VoltageBuffer::from_volts(minus.to_vec(), rate()),
        ];
        let mut output = [
            VoltageBuffer::zeros(plus.len(), rate()),
            VoltageBuffer::zeros(plus.len(), rate()),
        ];
        process_voltage(leveler, &input, &mut output);
        output
    }

    #[test]
    fn declares_fixed_balanced_line_faces_controls_and_readouts() {
        let leveler = LumaLeveler::new();
        assert_eq!(
            leveler.inputs(),
            &[InputPort::Analog(InputZ::balanced(Ohms::new(600.0)))]
        );
        assert_eq!(
            leveler.outputs(),
            &[OutputPort::Analog(OutputZ::balanced(Ohms::new(600.0)))]
        );
        assert_eq!(leveler.params().len(), 4);
        assert_eq!(leveler.readouts().len(), 2);
    }

    #[test]
    fn rejects_common_mode_and_preserves_the_differential_as_equal_opposite_legs() {
        // V+ = 3 V and V− = 1 V contain 2 V common mode plus a 2 V differential signal. At
        // unity gain/reduction the output differential is 3 − 1 = 2 V, split equally: +1 V and
        // −1 V. A second sample with V+ = V− = 4 V has zero differential and must be silent.
        let mut leveler = LumaLeveler::new();
        let out = process(&mut leveler, &[3.0, 4.0], &[1.0, 4.0]);
        assert_relative_eq!(out[0].get(0).get(), 1.0, epsilon = 1e-6);
        assert_relative_eq!(out[1].get(0).get(), -1.0, epsilon = 1e-6);
        assert_relative_eq!(out[0].get(1).get(), 0.0, epsilon = 1e-6);
        assert_relative_eq!(out[1].get(1).get(), 0.0, epsilon = 1e-6);
    }

    #[test]
    fn limit_reduces_more_than_compress_at_the_same_overdrive() {
        // At +22.22 dBu into the −20 dBu full-drive threshold, the 3:1 curve reduces less than
        // the 20:1 curve; both stay below the model's 40 dB ceiling.
        let compress = LumaLeveler::reduction_db(10.0, 1.0, 0.0);
        let limit = LumaLeveler::reduction_db(10.0, 1.0, 1.0);
        assert!(limit > compress);
        assert!(limit <= 40.0);
    }

    #[test]
    fn detector_reaches_sixty_three_percent_after_ten_ms() {
        // 10 ms at 384 kHz is 3,840 samples, half the 20 ms mean-square time constant. A 1 V step's
        // mean square reaches 1 − e^(−1/2) = 0.39347 V², so its root reads 0.62727 V.
        let mut leveler = LumaLeveler::new();
        leveler.prepare(rate());
        let input = vec![1.0; 3_840];
        let silent = vec![0.0; input.len()];
        let _ = process(&mut leveler, &input, &silent);
        assert_relative_eq!(leveler.detector, 0.627_27, epsilon = 1e-4);
    }

    #[test]
    fn optical_memory_charges_with_program_dwell() {
        let mut leveler = LumaLeveler::new();
        leveler.prepare(rate());

        // A 25 ms full-reduction hold is 9,600 samples at 384 kHz. With a 125 ms charge time,
        // the one-pole memory reaches 1 − e^(−25/125) = 0.18127 of its full target.
        for _ in 0..9_600 {
            leveler.update_optical_memory(LumaLeveler::MAX_REDUCTION_DB);
        }
        assert_relative_eq!(
            leveler.optical_memory,
            1.0 - (-0.2_f64).exp(),
            epsilon = 1e-4
        );

        leveler.optical_memory = 0.0;
        // A 1 s hold is eight charge constants, so it reaches 1 − e^(−8) = 0.99966.
        for _ in 0..384_000 {
            leveler.update_optical_memory(LumaLeveler::MAX_REDUCTION_DB);
        }
        assert_relative_eq!(
            leveler.optical_memory,
            1.0 - (-8.0_f64).exp(),
            epsilon = 1e-4
        );
    }

    #[test]
    fn longer_reduction_recovers_more_slowly_and_stays_balanced() {
        let mut short = LumaLeveler::new();
        let mut long = LumaLeveler::new();
        short.prepare(rate());
        long.prepare(rate());

        // These are the two dwell states proved above: a 25 ms full-reduction hold starts at
        // ~0.181 memory (about 1.31 s release), while a 1 s hold starts at ~0.9997 (about 5 s).
        // After the same 250 ms low-level recovery signal, the longer dwell must still show more
        // reduction. The 0.1 V differential is below either held detector value, so it exercises
        // release while giving the balanced output a nonzero signal to check.
        short.detector = 10.0;
        short.optical_memory = 1.0 - (-0.2_f64).exp();
        long.detector = 10.0;
        long.optical_memory = 1.0 - (-8.0_f64).exp();
        let recovery = vec![0.1; 96_000];
        let quiet = vec![0.0; recovery.len()];
        let short_output = process(&mut short, &recovery, &quiet);
        let long_output = process(&mut long, &recovery, &quiet);

        let mut short_readouts = [0.0; 2];
        let mut long_readouts = [0.0; 2];
        short.read_readouts(&mut short_readouts);
        long.read_readouts(&mut long_readouts);
        assert!(long_readouts[0] > short_readouts[0]);
        for (&plus, &minus) in long_output[0]
            .as_slice()
            .iter()
            .zip(long_output[1].as_slice())
        {
            assert_relative_eq!(plus, -minus, epsilon = 1e-6);
        }
        for (&plus, &minus) in short_output[0]
            .as_slice()
            .iter()
            .zip(short_output[1].as_slice())
        {
            assert_relative_eq!(plus, -minus, epsilon = 1e-6);
        }
    }

    #[test]
    fn output_readout_is_measured_from_processed_voltage() {
        let mut leveler = LumaLeveler::new();
        leveler.prepare(rate());
        // A constant 1.2283 V differential signal is +4 dBu RMS. After several 65 ms meter
        // constants, its measured output level settles to +4 dBu — the value comes from volts,
        // not from the Gain knob.
        let input = vec![1.2283; 125_000];
        let silent = vec![0.0; input.len()];
        let _ = process(&mut leveler, &input, &silent);
        let mut readouts = [0.0; 2];
        leveler.read_readouts(&mut readouts);
        assert_relative_eq!(readouts[1], 4.0, epsilon = 0.05);
    }

    #[test]
    fn power_glides_the_balanced_output_to_silence() {
        let mut graph = Graph::new();
        let source = graph.add(BalancedTestSource::new(
            Volts::new(2.0),
            Volts::new(0.0),
            Ohms::new(1.0),
        ));
        let leveler = graph.add(LumaLeveler::new());
        graph.connect_ideal(source, 0, leveler, 0);
        graph.set_output(leveler, 0);

        let block = 64;
        let mut schedule = compile(graph, block, rate(), 0).expect("valid balanced leveler chain");
        let powered = schedule
            .param(leveler, LumaLeveler::POWERED)
            .expect("power param resolves");
        let mut out = VoltageBuffer::zeros(block, rate());
        schedule.process(&mut out);
        assert!(out.as_slice().iter().any(|&v| v.abs() > 0.1));

        // The 5 ms power glide is 1,920 samples at 384 kHz, or 30 blocks of 64. Run 40 blocks
        // after requesting power-off: the source remains live, so only the leveler's smoothed
        // output gate can make the tapped balanced hot leg settle at zero.
        let mut queue = ParamQueue::with_capacity(1);
        queue.set(powered, 0.0);
        for block_index in 0..40 {
            if block_index == 0 {
                schedule.process_with_params(&mut out, &mut queue);
            } else {
                schedule.process(&mut out);
            }
        }
        let peak = out
            .as_slice()
            .iter()
            .fold(0.0_f32, |max, &v| max.max(v.abs()));
        assert!(
            peak < 1e-4,
            "powered-off output must be silent, got {peak} V"
        );
    }

    #[test]
    fn a_sine_ten_db_over_the_threshold_is_reduced_by_the_ratio() {
        // Peak Reduction 0.5 puts the threshold at 20 − 40·0.5 = 0 dBu. A +10 dBu sine is
        // 0.774597·10^(10/20) = 2.44949 V RMS = 3.46410 V peak, 10 dB over and clear of the ±3 dB
        // knee, so 3:1 takes off 10·(1 − 1/3) = 6.67 dB.
        let mut leveler = LumaLeveler::new();
        leveler.prepare(rate());
        let tone = sine(1_000.0, Volts::new(3.464_10), 192_000, rate());
        let input = [
            Lane::Voltage(tone),
            Lane::Voltage(VoltageBuffer::zeros(192_000, rate())),
        ];
        let mut output = [
            Lane::Voltage(VoltageBuffer::zeros(192_000, rate())),
            Lane::Voltage(VoltageBuffer::zeros(192_000, rate())),
        ];
        // Settled smoothers for Peak Reduction, Gain, Limit and Power, in declaration order.
        let settled = [0.5, 1.0, 0.0, 1.0].map(|v| Smoother::new(v, 0.0, 100.0, 1.0));
        leveler.process(&Params::new(&settled, 192_000), &input, &mut output);
        let mut readouts = [0.0; 2];
        leveler.read_readouts(&mut readouts);
        assert_relative_eq!(readouts[0], 6.6667, epsilon = 0.05);
    }
}
