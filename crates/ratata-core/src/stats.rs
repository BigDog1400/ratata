//! Pure-Rust A/B statistical significance engine with zero external math dependencies.
//!
//! Includes:
//! - High-precision special functions (`erfc`, `normal_cdf`, `normal_quantile`, `ln_gamma`,
//!   cancellation-free `regularized_incomplete_beta`, `student_t_cdf`/`quantile`, `chi_squared_survival`).
//! - Conversion experiments: two-proportion z-test, Newcombe-Wilson 95% CI, omnibus chi-squared
//!   ($k > 2$), Holm-Bonferroni correction, mandatory Sample Ratio Mismatch (SRM) check ($p < 0.001$),
//!   and exact-complementarity Bayesian Beta $P(\text{beat control})$.
//! - Continuous experiments: Welch's t-test with Welch-Satterthwaite degrees of freedom,
//!   t-distribution confidence intervals, Holm-Bonferroni correction, and SRM check.
//! - Strict finite / non-`NaN` guardrails across all edge cases.

use serde::{Deserialize, Serialize};
use std::f64::consts::{FRAC_1_SQRT_2, PI};

const FRAC_1_SQRT_PI: f64 = 0.564_189_583_547_756_3;
const SQRT_2_PI: f64 = 2.506_628_274_631_000_7;
const LN_SQRT_2_PI: f64 = 0.918_938_533_204_672_8;

/// Positive half-nodes and weights for 16-point Gauss-Legendre quadrature on `[-1, 1]`.
const GL16_HALF: [(f64, f64); 8] = [
    (9.501_250_983_763_744e-2, 1.894_506_104_550_684_7e-1),
    (2.816_035_507_792_589e-1, 1.826_034_150_449_236e-1),
    (4.580_167_776_572_273_7e-1, 1.691_565_193_950_025_6e-1),
    (6.178_762_444_026_438e-1, 1.495_959_888_165_768_2e-1),
    (7.554_044_083_550_03e-1, 1.246_289_712_555_339_4e-1),
    (8.656_312_023_878_318e-1, 9.515_851_168_249_29e-2),
    (9.445_750_230_732_326e-1, 6.225_352_393_864_777_5e-2),
    (9.894_009_349_916_5e-1, 2.715_245_941_175_406e-2),
];

/// Errors returned when validating experiment statistical inputs.
#[derive(Debug, Clone, thiserror::Error, PartialEq)]
pub enum StatsError {
    #[error("experiment requires at least one variant")]
    EmptyVariants,
    #[error("control variant '{0}' not found")]
    ControlVariantNotFound(String),
    #[error("conversions ({conversions}) exceed exposures ({exposures}) for variant '{variant}'")]
    ConversionsExceedExposures {
        variant: String,
        conversions: u64,
        exposures: u64,
    },
    #[error("invalid statistical parameter: {0}")]
    InvalidInput(String),
}

/// Statistical configuration for experiment evaluation.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct StatsConfig {
    pub alpha: f64,
    pub min_sample_size: u64,
    pub srm_alpha: f64,
}

impl Default for StatsConfig {
    fn default() -> Self {
        Self {
            alpha: 0.05,
            min_sample_size: 100,
            srm_alpha: 0.001,
        }
    }
}

/// High-level statistical decision status for a variant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SignificanceStatus {
    SignificantPositive,
    SignificantNegative,
    NotSignificant,
    InsufficientData,
}

/// Two-sided confidence interval for absolute lift (`treatment - control`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ConfidenceInterval {
    pub lower: f64,
    pub upper: f64,
    pub level: f64,
}

/// Sample Ratio Mismatch (SRM) goodness-of-fit test result.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct SrmResult {
    pub chi_squared: f64,
    pub degrees_of_freedom: usize,
    pub p_value: f64,
    pub srm_detected: bool,
    pub expected_counts: Vec<f64>,
}

impl Serialize for SrmResult {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeStruct;
        let mut state = serializer.serialize_struct("SrmResult", 6)?;
        state.serialize_field("chi_squared", &self.chi_squared)?;
        state.serialize_field("degrees_of_freedom", &self.degrees_of_freedom)?;
        state.serialize_field("p_value", &self.p_value)?;
        state.serialize_field("srm_detected", &self.srm_detected)?;
        state.serialize_field("detected", &self.srm_detected)?;
        state.serialize_field("expected_counts", &self.expected_counts)?;
        state.end()
    }
}

/// Omnibus $\chi^2$ heterogeneity test across $k > 2$ conversion variants.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OmnibusChiSquaredResult {
    pub chi_squared: f64,
    pub degrees_of_freedom: usize,
    pub p_value: f64,
}

/// Input counts and expected split weight for a conversion experiment variant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConversionVariantInput {
    pub key: String,
    pub exposures: u64,
    pub conversions: u64,
    pub expected_weight: f64,
}

/// Computed Frequentist & Bayesian metrics for one conversion variant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConversionVariantStats {
    pub key: String,
    pub is_control: bool,
    pub exposures: u64,
    pub conversions: u64,
    pub conversion_rate: f64,
    pub absolute_lift: Option<f64>,
    pub relative_lift: Option<f64>,
    pub z_score: Option<f64>,
    pub p_value: Option<f64>,
    pub adjusted_p_value: Option<f64>,
    pub confidence_interval: Option<ConfidenceInterval>,
    pub bayesian_prob_beat_control: Option<f64>,
    pub status: SignificanceStatus,
}

/// Full statistical report for a conversion A/B experiment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConversionExperimentResult {
    pub control_key: String,
    pub variants: Vec<ConversionVariantStats>,
    pub omnibus: Option<OmnibusChiSquaredResult>,
    pub srm: SrmResult,
    pub alpha: f64,
    pub min_sample_size: u64,
}

/// Input summary statistics (count, sample mean, unbiased sample variance $s^2$) for a continuous variant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContinuousVariantInput {
    pub key: String,
    pub count: u64,
    pub mean: f64,
    pub variance: f64,
    pub expected_weight: f64,
}

impl ContinuousVariantInput {
    /// Computes exact count, mean, and unbiased sample variance using scale-normalized Welford's
    /// algorithm so extreme finite values (e.g. `&[1e308, -1e308]`) never overflow intermediate
    /// `x - mean` terms or produce `NaN`/`Infinity`.
    pub fn from_samples(key: impl Into<String>, samples: &[f64], expected_weight: f64) -> Self {
        let mut count = 0u64;
        let mut max_abs = 0.0_f64;
        for &x in samples {
            if x.is_finite() {
                count += 1;
                let ax = x.abs();
                if ax > max_abs {
                    max_abs = ax;
                }
            }
        }
        if count == 0 || max_abs == 0.0 {
            return Self {
                key: key.into(),
                count,
                mean: 0.0,
                variance: 0.0,
                expected_weight,
            };
        }

        let mut seen = 0u64;
        let mut scaled_mean = 0.0_f64;
        let mut scaled_m2 = 0.0_f64;
        for &x in samples {
            if !x.is_finite() {
                continue;
            }
            seen += 1;
            let sx = x / max_abs;
            let delta = sx - scaled_mean;
            scaled_mean += delta / (seen as f64);
            let delta2 = sx - scaled_mean;
            scaled_m2 += delta * delta2;
        }

        let raw_mean = scaled_mean * max_abs;
        let mean = if raw_mean.is_finite() { raw_mean } else { 0.0 };
        let variance = if count >= 2 {
            let scaled_var = (scaled_m2 / ((count - 1) as f64)).max(0.0);
            let raw_var = (scaled_var * max_abs) * max_abs;
            if raw_var.is_finite() {
                raw_var
            } else {
                f64::MAX
            }
        } else {
            0.0
        };
        Self {
            key: key.into(),
            count,
            mean,
            variance,
            expected_weight,
        }
    }
}

/// Computed Welch's t-test metrics for one continuous experiment variant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContinuousVariantStats {
    pub key: String,
    pub is_control: bool,
    pub count: u64,
    pub mean: f64,
    pub variance: f64,
    pub absolute_lift: Option<f64>,
    pub relative_lift: Option<f64>,
    pub t_statistic: Option<f64>,
    pub degrees_of_freedom: Option<f64>,
    pub p_value: Option<f64>,
    pub adjusted_p_value: Option<f64>,
    pub confidence_interval: Option<ConfidenceInterval>,
    pub status: SignificanceStatus,
}

/// Full statistical report for a continuous-metric A/B experiment.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContinuousExperimentResult {
    pub control_key: String,
    pub variants: Vec<ContinuousVariantStats>,
    pub srm: SrmResult,
    pub alpha: f64,
    pub min_sample_size: u64,
}

// ============================================================================
// Pure-Rust High-Precision Special Functions
// ============================================================================

/// Lanczos approximation ($g = 7, n = 9$) of $\ln \Gamma(z)$.
pub fn ln_gamma(z: f64) -> f64 {
    const COEFFS: [f64; 9] = [
        0.999_999_999_999_809_9,
        676.520_368_121_885_1,
        -1_259.139_216_722_402_8,
        771.323_428_777_653_1,
        -176.615_029_162_140_6,
        12.507_343_278_686_905,
        -0.138_571_095_265_720_12,
        9.984_369_578_019_572e-6,
        1.505_632_735_149_311_6e-7,
    ];

    if z < 0.5 {
        if z > 0.0 && z < 1e-10 {
            return -z.ln() - ln_gamma(1.0 - z);
        }
        return (PI / (PI * z).sin()).ln() - ln_gamma(1.0 - z);
    }
    let z = z - 1.0;
    let mut x = COEFFS[0];
    for (i, &c) in COEFFS.iter().enumerate().skip(1) {
        x += c / (z + i as f64);
    }
    let t = z + 7.5;
    LN_SQRT_2_PI + (z + 0.5) * t.ln() - t + x.ln()
}

/// 6-term Bernoulli Stirling correction $\Delta(z)$ for $z \ge 10.0$ (accuracy $< 10^{-16}$).
fn stirling_delta(z: f64) -> f64 {
    let inv = 1.0 / z;
    let inv2 = inv * inv;
    inv * (1.0 / 12.0
        + inv2
            * (-1.0 / 360.0
                + inv2
                    * (1.0 / 1260.0
                        + inv2
                            * (-1.0 / 1680.0
                                + inv2 * (1.0 / 1188.0 - inv2 * (691.0 / 360_360.0))))))
}

/// Cancellation-free `ln(1 + u) - u` for `u > -1.0`.
fn ln1p_minus_x(u: f64) -> f64 {
    if u.abs() < 0.125 {
        let mut term = -u * u;
        let mut acc = 0.0_f64;
        for k in 2..24 {
            let add = term / (k as f64);
            acc += add;
            if add.abs() <= acc.abs() * 1e-16 {
                break;
            }
            term *= -u;
        }
        acc
    } else {
        u.ln_1p() - u
    }
}

/// Cancellation-free $\ln\Gamma(\text{big} + \text{small}) - \ln\Gamma(\text{big})$
/// for `big >= 10.0` and `small > 0.0`.
fn ln_gamma_diff_large(big: f64, small: f64) -> f64 {
    let r = small / big;
    let sum = big + small;
    let d_sum = if sum.is_finite() {
        stirling_delta(sum)
    } else {
        0.0
    };
    small * big.ln() + big * ln1p_minus_x(r) + (small - 0.5) * r.ln_1p() + d_sum
        - stirling_delta(big)
}

/// Cancellation-free $\ln\!\left(\frac{x^a (1 - x)^b}{B(a, b)}\right)$ for $x \in (0, 1), a > 0, b > 0$.
fn log_beta_density_core(x: f64, one_minus_x: f64, a: f64, b: f64) -> f64 {
    let ln_x = if x > 0.5 {
        (-one_minus_x).ln_1p()
    } else {
        x.ln()
    };
    let ln_1mx = if one_minus_x > 0.5 {
        (-x).ln_1p()
    } else {
        one_minus_x.ln()
    };

    if a >= 10.0 && b >= 10.0 {
        let s = a.max(b);
        let as_ = a / s;
        let bs_ = b / s;
        let abs_ = as_ + bs_;
        let pa = as_ / abs_;
        let pb = bs_ / abs_;
        let delta = if x > 0.5 && pa > 0.5 {
            pb - one_minus_x
        } else {
            x - pa
        };
        let log_ratio = if delta.abs() < 0.25 * pa.min(pb) {
            a * ln1p_minus_x(delta / pa) + b * ln1p_minus_x(-delta / pb)
        } else {
            let ln_pa = if pa > 0.5 { (-pb).ln_1p() } else { pa.ln() };
            let ln_pb = if pb > 0.5 { (-pa).ln_1p() } else { pb.ln() };
            a * (ln_x - ln_pa) + b * (ln_1mx - ln_pb)
        };
        let ab_pq = if a >= b { a * pb } else { b * pa };
        let scale = 0.5 * (ab_pq.ln() - (2.0 * PI).ln());
        let ab = a + b;
        let d_ab = if ab.is_finite() {
            stirling_delta(ab)
        } else {
            0.0
        };
        log_ratio + scale + d_ab - stirling_delta(a) - stirling_delta(b)
    } else if a >= 10.0 || b >= 10.0 {
        // Single-large-parameter Stirling-cancelled branch (e.g., high-df Student-t or rare-event Beta).
        let (big, small, ln_big, x_small, ln_small) = if a >= 10.0 {
            (a, b, ln_x, one_minus_x, ln_1mx)
        } else {
            (b, a, ln_1mx, x, ln_x)
        };
        let prod = big * x_small;
        let small_log_term = if prod > 1e-300 && prod < 1e300 {
            small * prod.ln()
        } else {
            small * (big.ln() + ln_small)
        };
        let r = small / big;
        let sum = big + small;
        let d_sum = if sum.is_finite() {
            stirling_delta(sum)
        } else {
            0.0
        };
        big * ln_big + small_log_term + big * ln1p_minus_x(r) + (small - 0.5) * r.ln_1p() + d_sum
            - stirling_delta(big)
            - ln_gamma(small)
    } else {
        a * ln_x + b * ln_1mx + ln_gamma(a + b) - ln_gamma(a) - ln_gamma(b)
    }
}

/// Complementary error function $\operatorname{erfc}(x)$ using W.J. Cody (1969) rational
/// Chebyshev approximations (max relative error $< 4 \times 10^{-16}$ across $[-20, 26]$).
pub fn erfc(x: f64) -> f64 {
    const A: [f64; 5] = [
        3.161_123_743_870_565_6,
        1.138_641_541_510_501_6e2,
        3.774_852_376_853_02e2,
        3.209_377_589_138_469_5e3,
        1.857_777_061_846_031_5e-1,
    ];
    const B: [f64; 4] = [
        2.360_129_095_234_412e1,
        2.440_246_379_344_441_7e2,
        1.282_616_526_077_372_3e3,
        2.844_236_833_439_171e3,
    ];
    const C: [f64; 9] = [
        5.641_884_969_886_701e-1,
        8.883_149_794_388_376,
        6.611_919_063_714_163e1,
        2.986_351_381_974_001e2,
        8.819_522_212_417_69e2,
        1.712_047_612_634_070_6e3,
        2.051_078_377_826_071_5e3,
        1.230_339_354_797_997_2e3,
        2.153_115_354_744_038_5e-8,
    ];
    const D: [f64; 8] = [
        1.574_492_611_070_983_5e1,
        1.176_939_508_913_125e2,
        5.371_811_018_620_099e2,
        1.621_389_574_566_690_2e3,
        3.290_799_235_733_459_6e3,
        4.362_619_090_143_247e3,
        3.439_367_674_143_721_6e3,
        1.230_339_354_803_749_4e3,
    ];
    const P: [f64; 6] = [
        3.053_266_349_612_323_4e-1,
        3.603_448_999_498_044_4e-1,
        1.257_817_261_112_292_5e-1,
        1.608_378_514_874_228e-2,
        6.587_491_615_298_378e-4,
        1.631_538_713_730_209_8e-2,
    ];
    const Q: [f64; 5] = [
        2.568_520_192_289_822,
        1.872_952_849_923_460_5,
        5.279_051_029_514_284e-1,
        6.051_834_131_244_132e-2,
        2.335_204_976_268_692e-3,
    ];

    if x.is_nan() {
        return f64::NAN;
    }
    let y = x.abs();
    if y <= 0.46875 {
        let ysq = y * y;
        let mut xnum = A[4] * ysq;
        let mut xden = ysq;
        for i in 0..3 {
            xnum = (xnum + A[i]) * ysq;
            xden = (xden + B[i]) * ysq;
        }
        let erf_y = y * (xnum + A[3]) / (xden + B[3]);
        if x < 0.0 {
            1.0 + erf_y
        } else {
            1.0 - erf_y
        }
    } else if y <= 4.0 {
        let mut xnum = C[8] * y;
        let mut xden = y;
        for i in 0..7 {
            xnum = (xnum + C[i]) * y;
            xden = (xden + D[i]) * y;
        }
        let mut res = (xnum + C[7]) / (xden + D[7]);
        let ysq = (y * 16.0).trunc() / 16.0;
        let del = (y - ysq) * (y + ysq);
        res *= (-ysq * ysq).exp() * (-del).exp();
        if x < 0.0 {
            2.0 - res
        } else {
            res
        }
    } else if y >= 27.3 {
        if x < 0.0 {
            2.0
        } else {
            0.0
        }
    } else {
        let ysq = 1.0 / (y * y);
        let mut xnum = P[5] * ysq;
        let mut xden = ysq;
        for i in 0..4 {
            xnum = (xnum + P[i]) * ysq;
            xden = (xden + Q[i]) * ysq;
        }
        let mut res = ysq * (xnum + P[4]) / (xden + Q[4]);
        res = (FRAC_1_SQRT_PI - res) / y;
        let ysq_t = (y * 16.0).trunc() / 16.0;
        let del = (y - ysq_t) * (y + ysq_t);
        res *= (-ysq_t * ysq_t).exp() * (-del).exp();
        if x < 0.0 {
            2.0 - res
        } else {
            res
        }
    }
}

/// Standard normal cumulative distribution function $\Phi(z)$.
pub fn normal_cdf(z: f64) -> f64 {
    0.5 * erfc(-z * FRAC_1_SQRT_2)
}

/// Two-sided standard normal p-value $2(1 - \Phi(|z|)) = \operatorname{erfc}(|z| / \sqrt{2})$.
pub fn normal_two_sided_p(z: f64) -> f64 {
    erfc(z.abs() * FRAC_1_SQRT_2).clamp(0.0, 1.0)
}

/// Standard normal inverse CDF $\Phi^{-1}(p)$ via Acklam's rational approximation + 1 Halley step.
pub fn normal_quantile(p: f64) -> f64 {
    const A: [f64; 6] = [
        -3.969_683_028_665_376e1,
        2.209_460_984_245_205e2,
        -2.759_285_104_469_687e2,
        1.383_577_518_672_69e2,
        -3.066_479_806_614_716e1,
        2.506_628_277_459_239,
    ];
    const B: [f64; 5] = [
        -5.447_609_879_822_406e1,
        1.615_858_368_580_409e2,
        -1.556_989_798_598_866e2,
        6.680_131_188_771_972e1,
        -1.328_068_155_288_572e1,
    ];
    const C: [f64; 6] = [
        -7.784_894_002_430_293e-3,
        -3.223_964_580_411_365e-1,
        -2.400_758_277_161_838,
        -2.549_732_539_343_734,
        4.374_664_141_464_968,
        2.938_163_982_698_783,
    ];
    const D: [f64; 4] = [
        7.784_695_709_041_462e-3,
        3.224_671_290_700_398e-1,
        2.445_134_137_142_996,
        3.754_408_661_907_416,
    ];

    if p <= 0.0 {
        return f64::NEG_INFINITY;
    }
    if p >= 1.0 {
        return f64::INFINITY;
    }
    if (p - 0.5).abs() == 0.0 {
        return 0.0;
    }

    let upper = p > 0.5;
    let qp = if upper { 1.0 - p } else { p };

    let mut x = if qp < 0.02425 {
        let q = (-2.0 * qp.ln()).sqrt();
        (((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5])
            / ((((D[0] * q + D[1]) * q + D[2]) * q + D[3]) * q + 1.0)
    } else {
        let q = qp - 0.5;
        let r = q * q;
        (((((A[0] * r + A[1]) * r + A[2]) * r + A[3]) * r + A[4]) * r + A[5]) * q
            / (((((B[0] * r + B[1]) * r + B[2]) * r + B[3]) * r + B[4]) * r + 1.0)
    };

    // One Halley refinement step for full f64 precision (~5e-15).
    // Guard against overflow on subnormal tail probabilities (e.g. `p = 1e-310`).
    let err = normal_cdf(x) - qp;
    let u = err * SQRT_2_PI * (0.5 * x * x).exp();
    if u.is_finite() {
        let denom = 1.0 + 0.5 * x * u;
        if denom.is_finite() && denom != 0.0 {
            let step = u / denom;
            if step.is_finite() {
                x -= step;
            }
        }
    }

    if upper {
        -x
    } else {
        x
    }
}

fn betacf(x: f64, one_minus_x: f64, a: f64, b: f64) -> f64 {
    const MAX_ITER: usize = 4_000;
    const EPS: f64 = 1e-15;
    const FPMIN: f64 = 1e-300;

    let s = a.max(b).max(1.0);
    let a_s = a / s;
    let b_s = b / s;
    let qab_s = a_s + b_s;
    let qap_s = a_s + 1.0 / s;
    let qap = a + 1.0;
    let qam = a - 1.0;

    let scale_q = |val: f64| -> f64 {
        if qap_s >= 1e-300 {
            (qab_s / qap_s) * val
        } else {
            qab_s * (val / qap_s)
        }
    };

    let mut c = 1.0;
    let mut d = if x > 0.5 {
        (1.0 - b) / qap + scale_q(one_minus_x)
    } else {
        1.0 - scale_q(x)
    };
    if d.abs() < FPMIN {
        d = FPMIN;
    }
    d = 1.0 / d;
    let mut h = d;

    for m in 1..=MAX_ITER {
        let m_f = m as f64;
        let m2 = 2.0 * m_f;

        // Even step: factored divisions avoid quadratic O(a^2) overflow when a, b >= 1e155.
        let aa_even = (m_f / (qam + m2)) * ((b - m_f) / (a + m2)) * x;
        let eps = aa_even * d;
        let delta = aa_even / c;
        let mut d_even_denom = 1.0 + eps;
        if d_even_denom.abs() < FPMIN {
            d_even_denom = FPMIN;
        }
        let mut c_even = 1.0 + delta;
        if c_even.abs() < FPMIN {
            c_even = FPMIN;
        }
        let d_even = 1.0 / d_even_denom;
        h *= d_even * c_even;

        // Odd step: factored divisions + cancellation-free `1 + aa_odd = q` identity when `x > 0.5`.
        let r1 = (a + m_f) / (a + m2);
        let num_r2 = qab_s + m_f / s;
        let denom_r2 = qap_s + m2 / s;
        let scale_r2 = |val: f64| -> f64 {
            if denom_r2 >= 1e-300 {
                (num_r2 / denom_r2) * val
            } else {
                num_r2 * (val / denom_r2)
            }
        };
        if x > 0.5 {
            let t1 = (a / (a + m2)) * ((m2 + 1.0 - b) / (qap + m2));
            let t2 = (m_f / (a + m2)) * ((3.0 * m_f + 2.0 - b) / (qap + m2));
            let t3 = r1 * scale_r2(one_minus_x);
            let q = t1 + t2 + t3;
            let mut d_odd_denom = eps + q;
            if d_odd_denom.abs() < FPMIN {
                d_odd_denom = FPMIN;
            }
            d = d_even_denom / d_odd_denom;
            let mut c_odd_num = delta + q;
            if c_odd_num.abs() < FPMIN {
                c_odd_num = FPMIN;
            }
            c = c_odd_num / c_even;
        } else {
            let aa_odd = -r1 * scale_r2(x);
            let mut d_odd = 1.0 + aa_odd * d_even;
            if d_odd.abs() < FPMIN {
                d_odd = FPMIN;
            }
            let mut c_odd = 1.0 + aa_odd / c_even;
            if c_odd.abs() < FPMIN {
                c_odd = FPMIN;
            }
            d = 1.0 / d_odd;
            c = c_odd;
        }

        let del = d * c;
        h *= del;

        if (del - 1.0).abs() <= EPS {
            break;
        }
    }
    h
}

/// First-order Temme uniform asymptotic approximation of $I_{p + \delta}(a, b)$
/// for `a >= 1e7 && b >= 1e7` (accuracy `<= 1e-13`, O(1), overflow-free to `1e308`).
fn temme_ibeta_delta(delta: f64, a: f64, b: f64) -> f64 {
    let s = a.max(b);
    let as_ = a / s;
    let bs_ = b / s;
    let abs_ = as_ + bs_;
    let pa = as_ / abs_;
    let pb = bs_ / abs_;

    if delta <= -pa {
        return 0.0;
    }
    if delta >= pb {
        return 1.0;
    }

    let ab_pq = if a >= b { a * pb } else { b * pa };
    if delta == 0.0 {
        let corr = (pb - pa) / (3.0 * SQRT_2_PI * ab_pq.sqrt());
        return (0.5 + corr).clamp(0.0, 1.0);
    }

    let d = if delta.abs() < 0.25 * pa.min(pb) {
        -(a * ln1p_minus_x(delta / pa) + b * ln1p_minus_x(-delta / pb))
    } else {
        let x = pa + delta;
        let omx = pb - delta;
        if x <= 0.0 {
            return 0.0;
        }
        if omx <= 0.0 {
            return 1.0;
        }
        let ln_x = if x > 0.5 { (-omx).ln_1p() } else { x.ln() };
        let ln_1mx = if omx > 0.5 { (-x).ln_1p() } else { omx.ln() };
        let ln_pa = if pa > 0.5 { (-pb).ln_1p() } else { pa.ln() };
        let ln_pb = if pb > 0.5 { (-pa).ln_1p() } else { pb.ln() };
        -(a * (ln_x - ln_pa) + b * (ln_1mx - ln_pb))
    };

    if !d.is_finite() {
        return if delta > 0.0 { 1.0 } else { 0.0 };
    }
    let eta = if d <= 0.0 {
        0.0
    } else {
        (2.0 * d).sqrt().copysign(delta)
    };
    let phi = normal_cdf(eta);
    if eta.abs() < 38.0 {
        let sigma_p = if a >= b {
            pa * (pb.sqrt() / a.sqrt())
        } else {
            pb * (pa.sqrt() / b.sqrt())
        };
        let ratio = if eta.abs() < 2e-2 {
            (pa - pb) / (3.0 * ab_pq.sqrt()) + ((1.0 - pa * pb) / (12.0 * ab_pq)) * eta
        } else {
            let f_eta = (sigma_p * eta) / delta;
            (f_eta - 1.0) / eta
        };
        let corr = (-d).exp() / SQRT_2_PI * ratio;
        if corr.is_finite() {
            return (phi - corr).clamp(0.0, 1.0);
        }
    }
    phi.clamp(0.0, 1.0)
}

/// Regularized incomplete beta $I_x(a, b)$ given both `x` and `1 - x` to avoid cancellation near `1`.
pub fn regularized_incomplete_beta_pair(x: f64, one_minus_x: f64, a: f64, b: f64) -> f64 {
    if x.is_nan()
        || one_minus_x.is_nan()
        || a.is_nan()
        || b.is_nan()
        || a <= 0.0
        || b <= 0.0
        || !a.is_finite()
        || !b.is_finite()
    {
        return f64::NAN;
    }
    if x <= 0.0 || one_minus_x > 1.0 {
        return 0.0;
    }
    if one_minus_x <= 0.0 || x > 1.0 {
        return 1.0;
    }

    if a >= 1e7 && b >= 1e7 {
        let s = a.max(b);
        let as_ = a / s;
        let bs_ = b / s;
        let abs_ = as_ + bs_;
        let pa = as_ / abs_;
        let pb = bs_ / abs_;
        let delta = if x > 0.5 && pa > 0.5 {
            pb - one_minus_x
        } else {
            x - pa
        };
        return temme_ibeta_delta(delta, a, b);
    }

    // Exact Poisson/Gamma limit when one shape parameter is huge (>= 1e16), the other is
    // moderate (< 1e7), and the corresponding tail coordinate is tiny (<= 1e-16).
    // Eliminates `betacf` FPMIN clamping errors all the way to `f64::MAX` with remainder O(1/max(a,b)).
    if a >= 1e16 && b < 1e7 && one_minus_x <= 1e-16 {
        let prod = a * one_minus_x;
        if !prod.is_finite() {
            return 0.0;
        }
        if prod <= 0.0 {
            return 1.0;
        }
        let res = regularized_gamma_pair(b, prod).1.clamp(0.0, 1.0);
        return if res == 0.0 { 0.0 } else { res };
    }
    if b >= 1e16 && a < 1e7 && x <= 1e-16 {
        let prod = b * x;
        if !prod.is_finite() {
            return 1.0;
        }
        if prod <= 0.0 {
            return 0.0;
        }
        let res = regularized_gamma_pair(a, prod).0.clamp(0.0, 1.0);
        return if res == 0.0 { 0.0 } else { res };
    }

    let log_bt = log_beta_density_core(x, one_minus_x, a, b);
    let bt = if log_bt < -745.0 { 0.0 } else { log_bt.exp() };
    let s = a.max(b).max(1.0);
    let denom_s = a / s + b / s + 2.0 / s;
    let use_direct = if x > 0.5 {
        let threshold_b = (b / s + 1.0 / s) / denom_s;
        one_minus_x > threshold_b
    } else {
        let threshold_a = (a / s + 1.0 / s) / denom_s;
        x < threshold_a
    };
    if bt == 0.0 {
        return if use_direct { 0.0 } else { 1.0 };
    }
    let res = if use_direct {
        (bt * betacf(x, one_minus_x, a, b) / a).clamp(0.0, 1.0)
    } else {
        (1.0 - bt * betacf(one_minus_x, x, b, a) / b).clamp(0.0, 1.0)
    };
    if res == 0.0 {
        0.0
    } else {
        res
    }
}

/// Regularized incomplete beta function $I_x(a, b)$.
pub fn regularized_incomplete_beta(x: f64, a: f64, b: f64) -> f64 {
    regularized_incomplete_beta_pair(x, 1.0 - x, a, b)
}

/// Exact power-law upper-tail log-constant $\ln C(\nu)$ for Student's $t$, where
/// $P(T > x) \sim C(\nu)\,x^{-\nu}$ with $C(\nu) = \frac{\Gamma((\nu+1)/2)}{\sqrt{\pi}\Gamma(\nu/2)} \nu^{\nu/2 - 1}$.
fn student_t_tail_log_c(df: f64) -> f64 {
    let half_df = 0.5 * df;
    let log_gamma_ratio = if half_df >= 10.0 {
        ln_gamma_diff_large(half_df, 0.5)
    } else {
        ln_gamma(half_df + 0.5) - ln_gamma(half_df)
    };
    log_gamma_ratio - 0.5 * PI.ln() + (0.5 * df - 1.0) * df.ln()
}

/// Two-sided Student's $t$ p-value for statistic `t` and degrees of freedom `df > 0`.
pub fn student_t_two_sided_p(t: f64, df: f64) -> f64 {
    if t.is_nan() || !df.is_finite() || df <= 0.0 {
        return 1.0;
    }
    if t.is_infinite() {
        return 0.0;
    }
    if df >= 1e9 {
        return normal_two_sided_p(t);
    }
    // For |t| >= 1e150 (with finite df < 1e9), the leading power-law tail has relative
    // error < df^2 / (2 t^2) < 1e-282 (exact to all 53 bits) and avoids `t * t` overflow.
    if t.abs() >= 1e150 {
        let log_p = std::f64::consts::LN_2 + student_t_tail_log_c(df) - df * t.abs().ln();
        return log_p.exp().clamp(0.0, 1.0);
    }
    let t2 = t * t;
    let denom = df + t2;
    if !denom.is_finite() {
        let log_p = std::f64::consts::LN_2 + student_t_tail_log_c(df) - df * t.abs().ln();
        return log_p.exp().clamp(0.0, 1.0);
    }
    let x = df / denom;
    let one_minus_x = t2 / denom;
    regularized_incomplete_beta_pair(x, one_minus_x, 0.5 * df, 0.5).clamp(0.0, 1.0)
}

/// Student's $t$ cumulative distribution function.
pub fn student_t_cdf(t: f64, df: f64) -> f64 {
    if t == 0.0 {
        return 0.5;
    }
    let two_sided = student_t_two_sided_p(t, df);
    if t > 0.0 {
        (1.0 - 0.5 * two_sided).clamp(0.0, 1.0)
    } else {
        (0.5 * two_sided).clamp(0.0, 1.0)
    }
}

fn student_t_pdf(t: f64, df: f64) -> f64 {
    let half_df = 0.5 * df;
    let log_gamma_ratio = if half_df >= 10.0 {
        ln_gamma_diff_large(half_df, 0.5)
    } else {
        ln_gamma(half_df + 0.5) - ln_gamma(half_df)
    };
    let log_norm = log_gamma_ratio - 0.5 * (df * PI).ln();
    let r = t.abs() / df.sqrt();
    let log_term = if r < 1e100 {
        (r * r).ln_1p()
    } else {
        2.0 * r.ln()
    };
    (log_norm - 0.5 * (df + 1.0) * log_term).exp()
}

/// Student's $t$ upper-tail quantile $t_{1 - q_{\text{tail}},\,\text{df}} \ge 0$ computed directly
/// from the tail probability `q_tail ∈ (0, 0.5]` without `1.0 - q_tail` cancellation.
pub fn student_t_upper_tail_quantile(q_tail: f64, df: f64) -> f64 {
    if q_tail.is_nan() || !df.is_finite() || df <= 0.0 {
        return f64::NAN;
    }
    if q_tail <= 0.0 {
        return f64::INFINITY;
    }
    if q_tail >= 1.0 {
        return f64::NEG_INFINITY;
    }
    if (q_tail - 0.5).abs() == 0.0 {
        return 0.0;
    }
    if q_tail > 0.5 {
        return -student_t_upper_tail_quantile(1.0 - q_tail, df);
    }
    if (df - 1.0).abs() < 1e-12 {
        return if q_tail > 0.25 {
            (PI * (0.5 - q_tail)).tan()
        } else {
            1.0 / (PI * q_tail).tan()
        };
    }
    if (df - 2.0).abs() < 1e-12 {
        let num = 2.0 * (0.5 - q_tail);
        return num / (2.0 * q_tail * (1.0 - q_tail)).sqrt();
    }
    if df >= 1e9 {
        return -normal_quantile(q_tail);
    }

    // Cornish-Fisher + power-law tail asymptotic seeds, solving 0.5 * student_t_two_sided_p(x, df) = q_tail.
    let z = -normal_quantile(q_tail);
    let g1 = (z.powi(3) + z) / (4.0 * df);
    let g2 = (5.0 * z.powi(5) + 16.0 * z.powi(3) + 3.0 * z) / (96.0 * df * df);
    let cf_guess = (z + g1 + g2).max(0.0);

    let log_c = student_t_tail_log_c(df);
    let log_asym = (log_c - q_tail.ln()) / df;
    // When log_asym > 350 (t > 1e152), the leading power-law asymptotic has relative error
    // < df / t^2 < 1e-290 (exact to full 53-bit f64 precision) and stays finite & strictly
    // monotone up to f64::MAX, overflowing to +Infinity only when true t > f64::MAX.
    if log_asym > 350.0 {
        return log_asym.exp();
    }
    let asym_guess = log_asym.exp();

    let mut lo = 0.0_f64;
    let mut hi = cf_guess.max(asym_guess).max(z + 1.0) * 1.5;
    if q_tail <= 0.25 && df >= 1.0 {
        let cauchy = 1.0 / (PI * q_tail).tan();
        if cauchy.is_finite() {
            let cap = hi.min(cauchy);
            hi = if 0.5 * student_t_two_sided_p(cap, df) <= q_tail {
                cap
            } else {
                cauchy
            };
        }
    }
    while 0.5 * student_t_two_sided_p(hi, df) > q_tail && hi < 1e306 {
        lo = hi;
        hi *= 2.0;
    }

    let mut x = if cf_guess > lo && cf_guess < hi {
        cf_guess
    } else if asym_guess > lo && asym_guess < hi {
        asym_guess
    } else {
        0.5 * (lo + hi)
    };

    let f_tol = 1e-14 * q_tail.min((0.5 - q_tail).max(1e-300));
    let use_center_residual = q_tail > 0.25;
    let target_center = 0.5 - q_tail;

    for _ in 0..100 {
        let (s, f) = if use_center_residual {
            // Cancellation-free central residual: P(0 <= T <= x) - (0.5 - q_tail) == q_tail - P(T > x).
            let t2 = x * x;
            let denom = df + t2;
            let c_val = if t2.is_finite() && denom.is_finite() {
                0.5 * regularized_incomplete_beta_pair(t2 / denom, df / denom, 0.5, 0.5 * df)
            } else {
                0.5
            };
            ((0.5 - c_val).max(0.0), c_val - target_center)
        } else {
            let s = 0.5 * student_t_two_sided_p(x, df);
            (s, q_tail - s)
        };
        if f.abs() <= f_tol {
            break;
        }
        if f < 0.0 {
            lo = x;
        } else {
            hi = x;
        }

        let pdf = student_t_pdf(x, df);
        let mut cand = f64::NAN;
        if q_tail < 0.05 && s > 0.0 && pdf > 1e-300 && x > 0.0 {
            // Log-space Newton in ln(x): exact linear convergence on power-law t tails.
            let dlx = (s / (x * pdf)) * (s / q_tail).ln();
            if dlx.is_finite() && dlx.abs() < 50.0 {
                cand = x * dlx.exp();
            }
        } else if pdf > 1e-300 {
            cand = x - f / pdf;
        }

        let next = if cand > lo && cand < hi {
            cand
        } else if lo > 0.0 && hi / lo > 16.0 {
            lo.sqrt() * hi.sqrt()
        } else {
            0.5 * (lo + hi)
        };
        if (next - x).abs() <= 1e-14 * x.abs() {
            x = next;
            break;
        }
        x = next;
    }
    x
}

/// Student's $t$ inverse CDF (quantile) for `p ∈ (0, 1)` and `df >= 1.0`.
pub fn student_t_quantile(p: f64, df: f64) -> f64 {
    if p.is_nan() || !df.is_finite() || df <= 0.0 {
        return f64::NAN;
    }
    if p <= 0.0 {
        return f64::NEG_INFINITY;
    }
    if p >= 1.0 {
        return f64::INFINITY;
    }
    if (p - 0.5).abs() == 0.0 {
        return 0.0;
    }
    if p < 0.5 {
        -student_t_upper_tail_quantile(p, df)
    } else {
        student_t_upper_tail_quantile(1.0 - p, df)
    }
}

/// Returns `(P(a, x), Q(a, x))` (lower and upper regularized incomplete gamma functions)
/// without double `1 - (1 - ...)` cancellation, overflow-free for tiny `a` and O(1) via
/// Temme's uniform asymptotic expansion for `a >= 1e5`.
fn regularized_gamma_pair(a: f64, x: f64) -> (f64, f64) {
    const MAX_ITER: usize = 4_000;
    const EPS: f64 = 1e-15;
    const FPMIN: f64 = 1e-300;

    if x <= 0.0 {
        return (0.0, 1.0);
    }
    if a <= 0.0 {
        return (1.0, 0.0);
    }
    if !x.is_finite() {
        return (1.0, 0.0);
    }

    if a >= 1e5 {
        // Temme (1979) uniform asymptotic expansion for large `a` (accuracy < 1e-14, O(1)).
        let lam = x / a;
        let mu = lam - 1.0;
        let d = if mu.abs() < 0.125 {
            -a * ln1p_minus_x(mu)
        } else {
            a * (mu - lam.ln())
        };
        if !d.is_finite() {
            return if mu > 0.0 { (1.0, 0.0) } else { (0.0, 1.0) };
        }
        let eta = ((2.0 * d / a).max(0.0)).sqrt().copysign(mu);
        let zeta = eta * a.sqrt();
        let phi_q = normal_cdf(-zeta);
        let phi_p = normal_cdf(zeta);
        if zeta.abs() < 38.0 {
            let (c0, c1) = if eta.abs() < 0.02 {
                let c0 = -1.0 / 3.0
                    + eta
                        * (1.0 / 12.0
                            + eta
                                * (-2.0 / 135.0
                                    + eta
                                        * (1.0 / 864.0
                                            + eta * (1.0 / 2835.0 + eta * (-139.0 / 777_600.0)))));
                let c1 = -1.0 / 540.0 + eta * (-1.0 / 288.0 + eta * (1.0 / 378.0));
                (c0, c1)
            } else {
                let c0 = 1.0 / mu - 1.0 / eta;
                let c1 = 1.0 / (eta * eta * eta)
                    - 1.0 / (mu * mu * mu)
                    - 1.0 / (mu * mu)
                    - 1.0 / (12.0 * mu);
                (c0, c1)
            };
            let corr = (-d).exp() / (SQRT_2_PI * a.sqrt()) * (c0 + c1 / a);
            if corr.is_finite() {
                return (
                    (phi_p - corr).clamp(0.0, 1.0),
                    (phi_q + corr).clamp(0.0, 1.0),
                );
            }
        }
        return (phi_p.clamp(0.0, 1.0), phi_q.clamp(0.0, 1.0));
    }

    if x < a + 1.0 {
        // Series for lower P(a, x) normalized by Gamma(a + 1) so tiny `a` never overflows `1/a`.
        let gln1 = ln_gamma(a + 1.0);
        let mut ap = a;
        let mut sum = 1.0;
        let mut del = 1.0;
        for _ in 0..MAX_ITER {
            ap += 1.0;
            del *= x / ap;
            sum += del;
            if del.abs() < sum.abs() * EPS {
                break;
            }
        }
        let log_pref = -x + a * x.ln() - gln1;
        let p_lower = if log_pref < -745.0 {
            0.0
        } else {
            (sum * log_pref.exp()).clamp(0.0, 1.0)
        };
        (p_lower, (1.0 - p_lower).clamp(0.0, 1.0))
    } else {
        // Modified Lentz continued fraction for upper Q(a, x).
        let gln = ln_gamma(a);
        let mut b = x + 1.0 - a;
        let mut c = 1.0 / FPMIN;
        let mut d = 1.0 / b;
        let mut h = d;
        for i in 1..=MAX_ITER {
            let i_f = i as f64;
            let an = -i_f * (i_f - a);
            b += 2.0;
            d = an * d + b;
            if d.abs() < FPMIN {
                d = FPMIN;
            }
            c = b + an / c;
            if c.abs() < FPMIN {
                c = FPMIN;
            }
            d = 1.0 / d;
            let del = d * c;
            h *= del;
            if (del - 1.0).abs() <= EPS {
                break;
            }
        }
        let log_pref = -x + a * x.ln() - gln;
        let q_upper = if log_pref < -745.0 {
            0.0
        } else {
            (log_pref.exp() * h).clamp(0.0, 1.0)
        };
        ((1.0 - q_upper).clamp(0.0, 1.0), q_upper)
    }
}

/// Regularized upper incomplete gamma function $Q(a, x) = \frac{\Gamma(a, x)}{\Gamma(a)}$.
pub fn regularized_upper_gamma(a: f64, x: f64) -> f64 {
    regularized_gamma_pair(a, x).1
}

/// Chi-squared upper-tail survival probability $P(\chi^2_{\mathrm{df}} \ge \chi^2)$.
pub fn chi_squared_survival(chi2: f64, df: usize) -> f64 {
    if df == 0 || chi2.is_nan() || chi2 <= 0.0 {
        return 1.0;
    }
    if chi2.is_infinite() {
        return 0.0;
    }
    regularized_upper_gamma(df as f64 * 0.5, chi2 * 0.5)
}

// ============================================================================
// Building-Block Statistical Tests
// ============================================================================

/// Mandatory Sample Ratio Mismatch (SRM) $\chi^2$ goodness-of-fit test.
///
/// Guarantees finite non-`NaN` output in all edge cases (including zero traffic,
/// `u64::MAX` totals, extreme expected weights, or unexpected observations in a
/// zero-weight bucket).
pub fn check_srm(observed: &[u64], expected_weights: &[f64], srm_alpha: f64) -> SrmResult {
    let n = observed.len().min(expected_weights.len());
    let total: u128 = observed.iter().take(n).map(|&x| u128::from(x)).sum();
    let total_f = total as f64;

    // Normalize positive finite weights by `max_weight` BEFORE summing so extreme
    // weights (e.g. `[1e308, 1e308]`) never overflow `weight_sum` to `Infinity`.
    let max_weight = expected_weights
        .iter()
        .take(n)
        .copied()
        .filter(|w| w.is_finite() && *w > 0.0)
        .fold(0.0_f64, f64::max);

    if n == 0 || total == 0 || max_weight <= 0.0 {
        return SrmResult {
            chi_squared: 0.0,
            degrees_of_freedom: 0,
            p_value: 1.0,
            srm_detected: false,
            expected_counts: vec![0.0; n],
        };
    }

    let norm_weight_sum: f64 = expected_weights
        .iter()
        .take(n)
        .copied()
        .filter(|w| w.is_finite() && *w > 0.0)
        .map(|w| w / max_weight)
        .sum();

    if norm_weight_sum <= 0.0 || !norm_weight_sum.is_finite() {
        return SrmResult {
            chi_squared: 0.0,
            degrees_of_freedom: 0,
            p_value: 1.0,
            srm_detected: false,
            expected_counts: vec![0.0; n],
        };
    }

    let mut expected_counts = Vec::with_capacity(n);
    let mut chi_sq = 0.0_f64;
    let mut active_buckets = 0usize;
    let mut zero_weight_violation_obs = 0u128;

    for i in 0..n {
        let w = expected_weights[i];
        let obs = observed[i];
        if w.is_finite() && w > 0.0 {
            let prop = (w / max_weight) / norm_weight_sum;
            let exp_cnt = total_f * prop;
            expected_counts.push(exp_cnt);
            active_buckets += 1;
            if exp_cnt > 0.0 {
                let diff = (obs as f64) - exp_cnt;
                chi_sq += (diff * diff) / exp_cnt;
            } else if obs > 0 {
                chi_sq = f64::INFINITY;
            }
        } else {
            expected_counts.push(0.0);
            if obs > 0 {
                zero_weight_violation_obs =
                    zero_weight_violation_obs.saturating_add(u128::from(obs));
            }
        }
    }

    if zero_weight_violation_obs > 0 {
        let raw_chi = (zero_weight_violation_obs as f64) * 1e6;
        return SrmResult {
            chi_squared: if raw_chi.is_finite() {
                raw_chi
            } else {
                f64::MAX
            },
            degrees_of_freedom: active_buckets.max(1),
            p_value: 0.0,
            srm_detected: true,
            expected_counts,
        };
    }

    if active_buckets < 2 {
        return SrmResult {
            chi_squared: 0.0,
            degrees_of_freedom: 0,
            p_value: 1.0,
            srm_detected: false,
            expected_counts,
        };
    }

    let df = active_buckets - 1;
    let threshold = if srm_alpha.is_finite() && srm_alpha > 0.0 {
        srm_alpha
    } else {
        0.001
    };

    if !chi_sq.is_finite() {
        return SrmResult {
            chi_squared: f64::MAX,
            degrees_of_freedom: df,
            p_value: 0.0,
            srm_detected: true,
            expected_counts,
        };
    }

    let p_value = chi_squared_survival(chi_sq, df);
    SrmResult {
        chi_squared: chi_sq,
        degrees_of_freedom: df,
        p_value,
        srm_detected: p_value < threshold,
        expected_counts,
    }
}

/// Holm-Bonferroni step-down family-wise error rate adjustment for raw p-values.
pub fn holm_bonferroni_adjust(p_values: &[f64]) -> Vec<f64> {
    let m = p_values.len();
    if m == 0 {
        return Vec::new();
    }
    let mut indexed: Vec<(usize, f64)> = p_values
        .iter()
        .enumerate()
        .map(|(i, &p)| {
            let clean = if p.is_finite() {
                p.clamp(0.0, 1.0)
            } else {
                1.0
            };
            (i, clean)
        })
        .collect();
    indexed.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));

    let mut adjusted = vec![1.0; m];
    let mut running_max = 0.0_f64;
    for (rank, (orig_idx, raw_p)) in indexed.into_iter().enumerate() {
        let factor = (m - rank) as f64;
        let val = (raw_p * factor).max(running_max).clamp(0.0, 1.0);
        running_max = val;
        adjusted[orig_idx] = val;
    }
    adjusted
}

fn wilson_bounds(x: u64, n: u64, z: f64) -> Option<(f64, f64)> {
    if n == 0 || x > n || !z.is_finite() || z < 0.0 {
        return None;
    }
    let n_f = n as f64;
    let p = (x as f64) / n_f;
    let z2 = z * z;
    if !z2.is_finite() {
        return Some((0.0, 1.0));
    }
    let denom = 1.0 + z2 / n_f;
    let center = (p + z2 / (2.0 * n_f)) / denom;
    let half = (z / denom) * (p * (1.0 - p) / n_f + z2 / (4.0 * n_f * n_f)).sqrt();
    let lower = (center - half).clamp(0.0, 1.0);
    let upper = (center + half).clamp(0.0, 1.0);
    if lower.is_finite() && upper.is_finite() {
        Some((lower, upper))
    } else {
        None
    }
}

/// Newcombe-Wilson (Method 10) confidence interval for absolute difference `p_t - p_c`.
pub fn newcombe_wilson_ci(
    x_c: u64,
    n_c: u64,
    x_t: u64,
    n_t: u64,
    alpha: f64,
) -> Option<ConfidenceInterval> {
    if n_c == 0 || n_t == 0 || x_c > n_c || x_t > n_t {
        return None;
    }
    if !alpha.is_finite() || alpha <= 0.0 || alpha >= 1.0 {
        return None;
    }
    let z = -normal_quantile(alpha * 0.5);
    if !z.is_finite() || z < 0.0 {
        return None;
    }
    let p_c = (x_c as f64) / (n_c as f64);
    let p_t = (x_t as f64) / (n_t as f64);
    let (l_c, u_c) = wilson_bounds(x_c, n_c, z)?;
    let (l_t, u_t) = wilson_bounds(x_t, n_t, z)?;

    let delta = p_t - p_c;
    let lower_delta = (p_t - l_t).hypot(u_c - p_c);
    let upper_delta = (u_t - p_t).hypot(p_c - l_c);

    let lower = (delta - lower_delta).clamp(-1.0, 1.0);
    let upper = (delta + upper_delta).clamp(-1.0, 1.0);
    if !lower.is_finite() || !upper.is_finite() {
        return None;
    }
    Some(ConfidenceInterval {
        lower: lower.min(upper),
        upper: lower.max(upper),
        level: 1.0 - alpha,
    })
}

/// Centered-coordinate $u = p - \mu_1$ quadrature for ultra-large outer Beta posteriors
/// where `min(a1, b1) >= 1e7` (both dual-large and mixed-scale vs small/medium `a2, b2`).
/// Computes `mu1 - mu2` cancellation-free in `u128` and evaluates `I_{mu1 + u}(a2, b2)`
/// via `temme_ibeta_delta` when `min(a2, b2) >= 1e7` or `regularized_incomplete_beta_pair`
/// otherwise, maintaining `< 3e-12` accuracy up to `u64::MAX`.
fn integrate_beta_gt_centered(a1_u: u128, b1_u: u128, a2_u: u128, b2_u: u128) -> f64 {
    let a1 = a1_u as f64;
    let b1 = b1_u as f64;
    let a2 = a2_u as f64;
    let b2 = b2_u as f64;
    let n1 = (a1_u + b1_u) as f64;
    let n2 = (a2_u + b2_u) as f64;
    let p1 = a1 / n1;
    let q1 = b1 / n1;
    let p2 = a2 / n2;
    let q2 = b2 / n2;
    let sigma1 = ((p1 * q1) / (n1 + 1.0)).sqrt();
    let sigma2 = ((p2 * q2) / (n2 + 1.0)).sqrt();

    let mu_diff = match (a1_u.checked_mul(b2_u), a2_u.checked_mul(b1_u)) {
        (Some(lhs), Some(rhs)) => {
            let num = if lhs >= rhs {
                (lhs - rhs) as f64
            } else {
                -((rhs - lhs) as f64)
            };
            num / (n1 * n2)
        }
        _ => p1 - p2,
    };

    let use_temme2 = a2_u.min(b2_u) >= 10_000_000;
    if a2_u.min(b2_u) >= 100 && mu_diff.abs() > 40.0 * (sigma1 + sigma2) {
        return if mu_diff > 0.0 { 1.0 } else { 0.0 };
    }

    let log_norm = 0.5 * (n1 / (2.0 * PI * p1 * q1)).ln() + stirling_delta(n1)
        - stirling_delta(a1)
        - stirling_delta(b1);

    let eval_integrand = |u: f64| -> f64 {
        let ua = u / p1;
        let ub = -u / q1;
        if ua <= -1.0 || ub <= -1.0 {
            return 0.0;
        }
        let lp = a1 * ln1p_minus_x(ua) + b1 * ln1p_minus_x(ub) - ua.ln_1p() - ub.ln_1p() + log_norm;
        if lp < -740.0 {
            return 0.0;
        }
        let cdf2 = if use_temme2 {
            temme_ibeta_delta(mu_diff + u, a2, b2)
        } else {
            regularized_incomplete_beta_pair(
                (p1 + u).clamp(0.0, 1.0),
                (q1 - u).clamp(0.0, 1.0),
                a2,
                b2,
            )
        };
        lp.exp() * cdf2
    };

    let lo = -14.0 * sigma1;
    let hi = 14.0 * sigma1;
    let mut knots = vec![lo, hi];
    for mult in [-12.0, -8.0, -4.0, -2.0, -1.0, 0.0, 1.0, 2.0, 4.0, 8.0, 12.0] {
        let pt = mult * sigma1;
        if pt > lo && pt < hi {
            knots.push(pt);
        }
    }
    for mult in [-2.0, 0.0, 2.0] {
        let pt = -mu_diff + mult * sigma2;
        if pt > lo && pt < hi {
            knots.push(pt);
        }
    }
    knots.sort_by(f64::total_cmp);
    let dedup_tol = 1e-15 * (hi - lo).max(f64::MIN_POSITIVE);
    knots.dedup_by(|a, b| (*a - *b).abs() <= dedup_tol);

    let mut total = 0.0;
    for w in knots.windows(2) {
        let a = w[0];
        let b = w[1];
        let mid = 0.5 * (a + b);
        let half = 0.5 * (b - a);
        let mut seg = 0.0;
        for &(node, weight) in &GL16_HALF {
            let dx = half * node;
            seg += weight * (eval_integrand(mid - dx) + eval_integrand(mid + dx));
        }
        total += half * seg;
    }

    total.clamp(0.0, 1.0)
}

fn integrate_beta_gt(a1: f64, b1: f64, a2: f64, b2: f64) -> f64 {
    // When p1 > 0.5 (`a1 > b1`), substitute `q = 1 - p` so quadrature operates near `q = 0`
    // with full 53-bit precision down to `1e-308`, eliminating `1.0 - p` cancellation even at `u64::MAX`.
    let reflected = a1 > b1;
    let (alpha1, beta1) = if reflected { (b1, a1) } else { (a1, b1) };

    let n1 = a1 + b1;
    let mu1 = alpha1 / n1;
    let sigma1 = ((alpha1 / n1) * (beta1 / n1) / (n1 + 1.0)).sqrt();

    let n2 = a2 + b2;
    let mu2 = if reflected { b2 / n2 } else { a2 / n2 };
    let sigma2 = ((a2 / n2) * (b2 / n2) / (n2 + 1.0)).sqrt();

    let log_pdf1 = |u: f64| -> f64 {
        if u <= 0.0 || u >= 1.0 {
            f64::NEG_INFINITY
        } else {
            let one_minus_u = 1.0 - u;
            let ln_u = if u > 0.5 {
                (-one_minus_u).ln_1p()
            } else {
                u.ln()
            };
            let ln_1mu = if one_minus_u > 0.5 {
                (-u).ln_1p()
            } else {
                one_minus_u.ln()
            };
            log_beta_density_core(u, one_minus_u, alpha1, beta1) - ln_u - ln_1mu
        }
    };

    let k = if alpha1 < 25.0 || beta1 < 25.0 {
        30.0
    } else {
        14.0
    };
    let mut lo = (mu1 - k * sigma1).max(0.0);
    let mut hi = (mu1 + k * sigma1).min(1.0);
    let mut tail_knots = Vec::new();

    // Adaptively expand tails proportionally to `sigma1` (never jumping by a fixed `1e-6`
    // on rare-event `n = 1e9` posteriors!) until log_pdf1 <= -40 (~4e-18).
    let mut step = (6.0 * sigma1).max(f64::MIN_POSITIVE);
    for _ in 0..64 {
        if lo <= 0.0 || log_pdf1(lo) <= -40.0 {
            break;
        }
        tail_knots.push(lo);
        lo = (lo - step).max(0.0);
        step *= 2.0;
    }
    let mut step = (6.0 * sigma1).max(f64::MIN_POSITIVE);
    for _ in 0..64 {
        if hi >= 1.0 || log_pdf1(hi) <= -40.0 {
            break;
        }
        tail_knots.push(hi);
        hi = (hi + step).min(1.0);
        step *= 2.0;
    }

    if hi <= lo {
        return if reflected {
            if mu1 < mu2 {
                1.0
            } else {
                0.0
            }
        } else if mu1 > mu2 {
            1.0
        } else {
            0.0
        };
    }

    let mut knots = vec![lo, hi];
    knots.extend(tail_knots);
    for mult in [
        -24.0, -16.0, -12.0, -8.0, -4.0, -2.0, 0.0, 2.0, 4.0, 8.0, 12.0, 16.0, 24.0,
    ] {
        let pt1 = mu1 + mult * sigma1;
        if pt1 > lo && pt1 < hi {
            knots.push(pt1);
        }
    }
    for mult in [-2.0, 0.0, 2.0] {
        let pt2 = mu2 + mult * sigma2;
        if pt2 > lo && pt2 < hi {
            knots.push(pt2);
        }
    }
    knots.sort_by(f64::total_cmp);
    let dedup_tol = 1e-15 * (hi - lo).max(f64::MIN_POSITIVE);
    knots.dedup_by(|a, b| (*a - *b).abs() <= dedup_tol);

    // Halve each subinterval for high precision across steep boundary modes.
    let mut sub_knots = Vec::with_capacity(knots.len() * 2);
    for w in knots.windows(2) {
        sub_knots.push(w[0]);
        sub_knots.push(0.5 * (w[0] + w[1]));
    }
    sub_knots.push(*knots.last().unwrap_or(&hi));

    let eval_integrand = |u: f64| -> f64 {
        let lp = log_pdf1(u);
        if lp < -740.0 {
            return 0.0;
        }
        let cdf2 = if reflected {
            regularized_incomplete_beta_pair(1.0 - u, u, a2, b2)
        } else {
            regularized_incomplete_beta_pair(u, 1.0 - u, a2, b2)
        };
        lp.exp() * cdf2
    };

    let mut total = 0.0;
    for w in sub_knots.windows(2) {
        let a = w[0];
        let b = w[1];
        let mid = 0.5 * (a + b);
        let half = 0.5 * (b - a);
        let mut seg = 0.0;
        for &(node, weight) in &GL16_HALF {
            let dx = half * node;
            seg += weight * (eval_integrand(mid - dx) + eval_integrand(mid + dx));
        }
        total += half * seg;
    }

    total.clamp(0.0, 1.0)
}

fn bayesian_gt_dispatch(a1_u: u128, b1_u: u128, a2_u: u128, b2_u: u128) -> f64 {
    if a1_u.min(b1_u) >= 10_000_000 {
        integrate_beta_gt_centered(a1_u, b1_u, a2_u, b2_u)
    } else {
        integrate_beta_gt(a1_u as f64, b1_u as f64, a2_u as f64, b2_u as f64)
    }
}

/// Exact Bayesian posterior probability $P(\theta_{\text{treatment}} > \theta_{\text{control}})$
/// under uniform $\mathrm{Beta}(1, 1)$ priors, guaranteeing exact complementarity
/// $P(A > B) + P(B > A) = 1.0$ and `< 3e-12` accuracy up to $n = \text{u64::MAX}$.
pub fn bayesian_prob_beat_control(x_t: u64, n_t: u64, x_c: u64, n_c: u64) -> f64 {
    let x_t = x_t.min(n_t);
    let x_c = x_c.min(n_c);
    if x_t == x_c && n_t == n_c {
        return 0.5;
    }

    let a1_u = u128::from(x_t) + 1;
    let b1_u = u128::from(n_t - x_t) + 1;
    let a2_u = u128::from(x_c) + 1;
    let b2_u = u128::from(n_c - x_c) + 1;

    // Canonical tie-breaking guarantees exact P(A>B) + P(B>A) == 1.0 and integrates the narrower posterior.
    let key1 = (n_t, x_t, n_t - x_t);
    let key2 = (n_c, x_c, n_c - x_c);
    if key1 < key2 {
        (1.0 - bayesian_gt_dispatch(a2_u, b2_u, a1_u, b1_u)).clamp(0.0, 1.0)
    } else {
        bayesian_gt_dispatch(a1_u, b1_u, a2_u, b2_u)
    }
}

// ============================================================================
// Top-Level Conversion & Continuous Experiment Analyzers
// ============================================================================

fn validate_config(config: &StatsConfig) -> Result<(), StatsError> {
    if !config.alpha.is_finite() || config.alpha <= 0.0 || config.alpha >= 1.0 {
        return Err(StatsError::InvalidInput(format!(
            "alpha must be in (0, 1), got {}",
            config.alpha
        )));
    }
    if !config.srm_alpha.is_finite() || config.srm_alpha <= 0.0 || config.srm_alpha >= 1.0 {
        return Err(StatsError::InvalidInput(format!(
            "srm_alpha must be in (0, 1), got {}",
            config.srm_alpha
        )));
    }
    Ok(())
}

fn compute_omnibus_chi_squared(variants: &[ConversionVariantInput]) -> OmnibusChiSquaredResult {
    let total_n: u128 = variants.iter().map(|v| u128::from(v.exposures)).sum();
    let total_x: u128 = variants.iter().map(|v| u128::from(v.conversions)).sum();
    let active: Vec<&ConversionVariantInput> =
        variants.iter().filter(|v| v.exposures > 0).collect();

    if total_n == 0 || total_x == 0 || total_x == total_n || active.len() < 2 {
        return OmnibusChiSquaredResult {
            chi_squared: 0.0,
            degrees_of_freedom: variants.len().saturating_sub(1),
            p_value: 1.0,
        };
    }

    let p_pool = (total_x as f64) / (total_n as f64);
    let denom_factor = p_pool * (1.0 - p_pool);
    if denom_factor <= 0.0 || !denom_factor.is_finite() {
        return OmnibusChiSquaredResult {
            chi_squared: 0.0,
            degrees_of_freedom: active.len() - 1,
            p_value: 1.0,
        };
    }
    let mut chi_sq = 0.0;
    for v in &active {
        let n_i = v.exposures as f64;
        let x_i = v.conversions as f64;
        let diff = x_i - n_i * p_pool;
        chi_sq += (diff * diff) / (n_i * denom_factor);
    }
    let df = active.len() - 1;
    if !chi_sq.is_finite() {
        return OmnibusChiSquaredResult {
            chi_squared: f64::MAX,
            degrees_of_freedom: df,
            p_value: 0.0,
        };
    }
    let p_value = chi_squared_survival(chi_sq, df);

    OmnibusChiSquaredResult {
        chi_squared: chi_sq,
        degrees_of_freedom: df,
        p_value,
    }
}

/// Evaluates a conversion-rate A/B or multivariate experiment.
pub fn analyze_conversion_experiment(
    control_key: &str,
    variants: &[ConversionVariantInput],
    config: &StatsConfig,
) -> Result<ConversionExperimentResult, StatsError> {
    validate_config(config)?;
    if variants.is_empty() {
        return Err(StatsError::EmptyVariants);
    }

    for v in variants {
        if v.conversions > v.exposures {
            return Err(StatsError::ConversionsExceedExposures {
                variant: v.key.clone(),
                conversions: v.conversions,
                exposures: v.exposures,
            });
        }
        if !v.expected_weight.is_finite() || v.expected_weight < 0.0 {
            return Err(StatsError::InvalidInput(format!(
                "expected_weight for '{}' must be finite and >= 0",
                v.key
            )));
        }
    }

    let control = variants
        .iter()
        .find(|v| v.key == control_key)
        .ok_or_else(|| StatsError::ControlVariantNotFound(control_key.to_owned()))?;

    let observed: Vec<u64> = variants.iter().map(|v| v.exposures).collect();
    let weights: Vec<f64> = variants.iter().map(|v| v.expected_weight).collect();
    let srm = check_srm(&observed, &weights, config.srm_alpha);
    let omnibus = if variants.len() > 2 {
        Some(compute_omnibus_chi_squared(variants))
    } else {
        None
    };

    let p_c = if control.exposures > 0 {
        (control.conversions as f64) / (control.exposures as f64)
    } else {
        0.0
    };

    // First pass: compute raw z-score, p-value, CI, and Bayesian probability for each treatment.
    let mut out = Vec::with_capacity(variants.len());
    let mut treatment_indices = Vec::new();
    let mut treatment_raw_p = Vec::new();

    for (idx, v) in variants.iter().enumerate() {
        let rate = if v.exposures > 0 {
            (v.conversions as f64) / (v.exposures as f64)
        } else {
            0.0
        };

        if v.key == control_key {
            let status = if v.exposures < config.min_sample_size {
                SignificanceStatus::InsufficientData
            } else {
                SignificanceStatus::NotSignificant
            };
            out.push(ConversionVariantStats {
                key: v.key.clone(),
                is_control: true,
                exposures: v.exposures,
                conversions: v.conversions,
                conversion_rate: rate,
                absolute_lift: None,
                relative_lift: None,
                z_score: None,
                p_value: None,
                adjusted_p_value: None,
                confidence_interval: None,
                bayesian_prob_beat_control: None,
                status,
            });
            continue;
        }

        let abs_lift = if control.exposures > 0 && v.exposures > 0 {
            Some(rate - p_c)
        } else {
            None
        };
        let rel_lift = if control.exposures > 0 && v.exposures > 0 && p_c > 0.0 {
            Some((rate - p_c) / p_c)
        } else {
            None
        };

        let ci = newcombe_wilson_ci(
            control.conversions,
            control.exposures,
            v.conversions,
            v.exposures,
            config.alpha,
        );

        let bayes = if control.exposures > 0 && v.exposures > 0 {
            Some(bayesian_prob_beat_control(
                v.conversions,
                v.exposures,
                control.conversions,
                control.exposures,
            ))
        } else {
            None
        };

        let (z_score, p_value, zero_se) = if control.exposures == 0 || v.exposures == 0 {
            (0.0, 1.0, true)
        } else {
            let n_c = control.exposures as f64;
            let n_t = v.exposures as f64;
            let pooled_x = u128::from(control.conversions) + u128::from(v.conversions);
            let pooled_n = u128::from(control.exposures) + u128::from(v.exposures);
            let p_pool = (pooled_x as f64) / (pooled_n as f64);
            let se = (p_pool * (1.0 - p_pool) * (1.0 / n_c + 1.0 / n_t)).sqrt();
            if se <= 0.0 || !se.is_finite() {
                (0.0, 1.0, true)
            } else {
                let z = (rate - p_c) / se;
                if z.is_finite() {
                    (z, normal_two_sided_p(z), false)
                } else {
                    (0.0, 1.0, true)
                }
            }
        };

        treatment_indices.push((idx, zero_se));
        treatment_raw_p.push(p_value);

        out.push(ConversionVariantStats {
            key: v.key.clone(),
            is_control: false,
            exposures: v.exposures,
            conversions: v.conversions,
            conversion_rate: rate,
            absolute_lift: abs_lift,
            relative_lift: rel_lift,
            z_score: Some(z_score),
            p_value: Some(p_value),
            adjusted_p_value: None,
            confidence_interval: ci,
            bayesian_prob_beat_control: bayes,
            status: SignificanceStatus::InsufficientData,
        });
    }

    let adjusted_ps = holm_bonferroni_adjust(&treatment_raw_p);
    for ((variant_idx, zero_se), adj_p) in treatment_indices.into_iter().zip(adjusted_ps) {
        let stat = &mut out[variant_idx];
        stat.adjusted_p_value = Some(adj_p);
        let enough_samples =
            control.exposures >= config.min_sample_size && stat.exposures >= config.min_sample_size;
        stat.status = if !enough_samples || zero_se {
            SignificanceStatus::InsufficientData
        } else if adj_p < config.alpha {
            if stat.absolute_lift.unwrap_or(0.0) >= 0.0 {
                SignificanceStatus::SignificantPositive
            } else {
                SignificanceStatus::SignificantNegative
            }
        } else {
            SignificanceStatus::NotSignificant
        };
    }

    Ok(ConversionExperimentResult {
        control_key: control_key.to_owned(),
        variants: out,
        omnibus,
        srm,
        alpha: config.alpha,
        min_sample_size: config.min_sample_size,
    })
}

/// Evaluates a continuous-metric A/B or multivariate experiment using Welch's t-test.
pub fn analyze_continuous_experiment(
    control_key: &str,
    variants: &[ContinuousVariantInput],
    config: &StatsConfig,
) -> Result<ContinuousExperimentResult, StatsError> {
    validate_config(config)?;
    if variants.is_empty() {
        return Err(StatsError::EmptyVariants);
    }

    for v in variants {
        if !v.mean.is_finite() {
            return Err(StatsError::InvalidInput(format!(
                "mean for '{}' must be finite",
                v.key
            )));
        }
        if !v.variance.is_finite() || v.variance < 0.0 {
            return Err(StatsError::InvalidInput(format!(
                "variance for '{}' must be finite and >= 0",
                v.key
            )));
        }
        if !v.expected_weight.is_finite() || v.expected_weight < 0.0 {
            return Err(StatsError::InvalidInput(format!(
                "expected_weight for '{}' must be finite and >= 0",
                v.key
            )));
        }
    }

    let control = variants
        .iter()
        .find(|v| v.key == control_key)
        .ok_or_else(|| StatsError::ControlVariantNotFound(control_key.to_owned()))?;

    let observed: Vec<u64> = variants.iter().map(|v| v.count).collect();
    let weights: Vec<f64> = variants.iter().map(|v| v.expected_weight).collect();
    let srm = check_srm(&observed, &weights, config.srm_alpha);

    let mut out = Vec::with_capacity(variants.len());
    let mut treatment_indices = Vec::new();
    let mut treatment_raw_p = Vec::new();

    for (idx, v) in variants.iter().enumerate() {
        if v.key == control_key {
            let status = if v.count < config.min_sample_size || v.count < 2 {
                SignificanceStatus::InsufficientData
            } else {
                SignificanceStatus::NotSignificant
            };
            out.push(ContinuousVariantStats {
                key: v.key.clone(),
                is_control: true,
                count: v.count,
                mean: v.mean,
                variance: v.variance,
                absolute_lift: None,
                relative_lift: None,
                t_statistic: None,
                degrees_of_freedom: None,
                p_value: None,
                adjusted_p_value: None,
                confidence_interval: None,
                status,
            });
            continue;
        }

        let raw_delta = v.mean - control.mean;
        let abs_lift = if control.count > 0 && v.count > 0 && raw_delta.is_finite() {
            Some(raw_delta)
        } else {
            None
        };
        let rel_lift = if control.count > 0
            && v.count > 0
            && control.mean.abs() > 0.0
            && raw_delta.is_finite()
        {
            let rel = raw_delta / control.mean.abs();
            if rel.is_finite() {
                Some(rel)
            } else {
                None
            }
        } else {
            None
        };

        let (t_stat, df_opt, p_val, ci, insufficient_math) = if control.count < 2 || v.count < 2 {
            (Some(0.0), Some(0.0), 1.0, None, true)
        } else {
            let n_c = control.count as f64;
            let n_t = v.count as f64;
            let vc = control.variance / n_c;
            let vt = v.variance / n_t;
            let se_sq = vc + vt;
            if se_sq <= 0.0 || !se_sq.is_finite() {
                (Some(0.0), Some(0.0), 1.0, None, true)
            } else {
                let se = se_sq.sqrt();
                // Normalize Welch-Satterthwaite terms by `se_sq` so large variances
                // (e.g. `1e160`) never overflow `vc * vc` and distort `df`.
                let wc = vc / se_sq;
                let wt = vt / se_sq;
                let denom_df = (wc * wc) / (n_c - 1.0) + (wt * wt) / (n_t - 1.0);
                let df = if denom_df > 0.0 && denom_df.is_finite() {
                    (1.0 / denom_df).max(1.0)
                } else {
                    (n_c + n_t - 2.0).max(1.0)
                };

                let t_raw = if raw_delta.is_finite() {
                    raw_delta / se
                } else {
                    (v.mean / se) - (control.mean / se)
                };

                if t_raw.is_nan() {
                    (None, Some(df), 1.0, None, true)
                } else if !t_raw.is_finite() {
                    // Genuine infinite t-statistic on extreme finite means:
                    // emit `t_statistic = None` (never `±Infinity`), exact `p = 0.0`, `ci = None`.
                    (None, Some(df), 0.0, None, false)
                } else {
                    let p = student_t_two_sided_p(t_raw, df);
                    let t_crit = student_t_upper_tail_quantile(config.alpha * 0.5, df);
                    let margin = t_crit * se;
                    let ci = if raw_delta.is_finite() && margin.is_finite() {
                        let lower = raw_delta - margin;
                        let upper = raw_delta + margin;
                        if lower.is_finite() && upper.is_finite() {
                            Some(ConfidenceInterval {
                                lower,
                                upper,
                                level: 1.0 - config.alpha,
                            })
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    (Some(t_raw), Some(df), p, ci, false)
                }
            }
        };

        treatment_indices.push((idx, insufficient_math, v.mean >= control.mean));
        treatment_raw_p.push(p_val);

        out.push(ContinuousVariantStats {
            key: v.key.clone(),
            is_control: false,
            count: v.count,
            mean: v.mean,
            variance: v.variance,
            absolute_lift: abs_lift,
            relative_lift: rel_lift,
            t_statistic: t_stat,
            degrees_of_freedom: df_opt,
            p_value: Some(p_val),
            adjusted_p_value: None,
            confidence_interval: ci,
            status: SignificanceStatus::InsufficientData,
        });
    }

    let adjusted_ps = holm_bonferroni_adjust(&treatment_raw_p);
    for ((variant_idx, insufficient_math, is_non_negative_lift), adj_p) in
        treatment_indices.into_iter().zip(adjusted_ps)
    {
        let stat = &mut out[variant_idx];
        stat.adjusted_p_value = Some(adj_p);
        let enough_samples =
            control.count >= config.min_sample_size && stat.count >= config.min_sample_size;
        stat.status = if !enough_samples || insufficient_math {
            SignificanceStatus::InsufficientData
        } else if adj_p < config.alpha {
            if is_non_negative_lift {
                SignificanceStatus::SignificantPositive
            } else {
                SignificanceStatus::SignificantNegative
            }
        } else {
            SignificanceStatus::NotSignificant
        };
    }

    Ok(ContinuousExperimentResult {
        control_key: control_key.to_owned(),
        variants: out,
        srm,
        alpha: config.alpha,
        min_sample_size: config.min_sample_size,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn special_functions_match_reference_precision() {
        // erfc & normal_cdf
        assert!((erfc(0.0) - 1.0).abs() < 1e-15);
        assert!((erfc(1.0) - 0.157_299_207_050_285_13).abs() < 1e-14);
        assert!((erfc(4.5) - 1.966_160_441_542_887_3e-10).abs() < 1e-24);
        assert!((normal_quantile(0.975) - 1.959_963_984_540_054).abs() < 1e-13);

        // chi-squared df=2 has exact survival exp(-x/2)
        for x in [0.5_f64, 2.0, 10.0, 40.0, 150.0] {
            let expected = (-x / 2.0).exp();
            let got = chi_squared_survival(x, 2);
            assert!((got - expected).abs() <= expected * 1e-12 + 1e-300);
        }

        // Student-t df=10 two-sided p for t=2.228138851986274 -> 0.05
        let t_crit = student_t_quantile(0.975, 10.0);
        assert!((t_crit - 2.228_138_851_986_274).abs() < 1e-12);
        assert!((student_t_two_sided_p(t_crit, 10.0) - 0.05).abs() < 1e-12);
    }

    #[test]
    fn bayesian_beta_exact_boundary_and_large_n() {
        assert_eq!(bayesian_prob_beat_control(50, 100, 50, 100), 0.5);
        let p_ab = bayesian_prob_beat_control(0, 1_000_000, 5, 1_000_000);
        let p_ba = bayesian_prob_beat_control(5, 1_000_000, 0, 1_000_000);
        assert!((p_ab + p_ba - 1.0).abs() < 1e-14);
        assert!(p_ba > 0.98);
    }

    #[test]
    fn conversion_and_continuous_experiments_work() {
        let conv = analyze_conversion_experiment(
            "control",
            &[
                ConversionVariantInput {
                    key: "control".into(),
                    exposures: 5_000,
                    conversions: 500,
                    expected_weight: 0.5,
                },
                ConversionVariantInput {
                    key: "treatment".into(),
                    exposures: 5_000,
                    conversions: 620,
                    expected_weight: 0.5,
                },
            ],
            &StatsConfig::default(),
        )
        .unwrap();

        assert!(!conv.srm.srm_detected);
        assert_eq!(
            conv.variants[1].status,
            SignificanceStatus::SignificantPositive
        );
        assert!(conv.variants[1].bayesian_prob_beat_control.unwrap() > 0.99);

        let cont = analyze_continuous_experiment(
            "control",
            &[
                ContinuousVariantInput {
                    key: "control".into(),
                    count: 500,
                    mean: 10.0,
                    variance: 4.0,
                    expected_weight: 0.5,
                },
                ContinuousVariantInput {
                    key: "treatment".into(),
                    count: 500,
                    mean: 11.2,
                    variance: 4.5,
                    expected_weight: 0.5,
                },
            ],
            &StatsConfig::default(),
        )
        .unwrap();
        assert_eq!(
            cont.variants[1].status,
            SignificanceStatus::SignificantPositive
        );
    }

    #[test]
    fn infinities_subnormals_srm_weights_and_u64_max_never_overflow_or_emit_nan() {
        // chi_squared_survival(+inf, df>0) == 0.0; student_t_two_sided_p(±inf, df>0) == 0.0
        assert_eq!(chi_squared_survival(f64::INFINITY, 1), 0.0);
        assert_eq!(chi_squared_survival(f64::INFINITY, 5), 0.0);
        assert_eq!(chi_squared_survival(f64::NAN, 1), 1.0);
        assert_eq!(chi_squared_survival(f64::NEG_INFINITY, 1), 1.0);
        assert_eq!(chi_squared_survival(f64::INFINITY, 0), 1.0);

        assert_eq!(student_t_two_sided_p(f64::INFINITY, 10.0), 0.0);
        assert_eq!(student_t_two_sided_p(f64::NEG_INFINITY, 10.0), 0.0);
        assert_eq!(student_t_two_sided_p(f64::NAN, 10.0), 1.0);
        assert_eq!(student_t_two_sided_p(f64::INFINITY, 0.0), 1.0);

        // normal_quantile on subnormal tail probability must remain finite (no NaN from Halley exp overflow)
        let q_sub = normal_quantile(1e-310);
        assert!(q_sub.is_finite() && q_sub < -35.0, "got {q_sub}");

        // SRM tiny-weight chi^2 overflow MUST clamp chi_squared finite, p_value=0.0, srm_detected=true
        let srm_tiny = check_srm(&[1_000_000, 1_000_000], &[1.0, 1e-310], 0.001);
        assert!(srm_tiny.chi_squared.is_finite());
        assert_eq!(srm_tiny.p_value, 0.0);
        assert!(srm_tiny.srm_detected);

        // SRM huge weights [1e308, 1e308] normalize cleanly to [0.5, 0.5]
        let srm_huge = check_srm(&[1_000, 1_000], &[1e308, 1e308], 0.001);
        assert!(srm_huge.chi_squared.is_finite() && srm_huge.chi_squared.abs() < 1e-12);
        assert!((srm_huge.p_value - 1.0).abs() < 1e-12);
        assert!(!srm_huge.srm_detected);
        assert_eq!(srm_huge.expected_counts, vec![1_000.0, 1_000.0]);

        // u64::MAX sums MUST NOT panic in check_srm, conversion (incl. 3-arm omnibus), or continuous
        let srm_max = check_srm(&[u64::MAX, u64::MAX], &[0.5, 0.5], 0.001);
        assert!(srm_max.chi_squared.is_finite());
        assert!(!srm_max.srm_detected);

        let conv_max = analyze_conversion_experiment(
            "c",
            &[
                ConversionVariantInput {
                    key: "c".into(),
                    exposures: u64::MAX,
                    conversions: u64::MAX,
                    expected_weight: 0.33,
                },
                ConversionVariantInput {
                    key: "t1".into(),
                    exposures: u64::MAX,
                    conversions: u64::MAX,
                    expected_weight: 0.33,
                },
                ConversionVariantInput {
                    key: "t2".into(),
                    exposures: u64::MAX,
                    conversions: u64::MAX / 2,
                    expected_weight: 0.34,
                },
            ],
            &StatsConfig::default(),
        )
        .unwrap();
        assert!(conv_max.srm.chi_squared.is_finite());
        assert!(conv_max.omnibus.as_ref().unwrap().chi_squared.is_finite());
        assert!(conv_max.omnibus.as_ref().unwrap().p_value.is_finite());

        let cont_max = analyze_continuous_experiment(
            "c",
            &[
                ContinuousVariantInput {
                    key: "c".into(),
                    count: u64::MAX,
                    mean: 1.0,
                    variance: 1.0,
                    expected_weight: 0.5,
                },
                ContinuousVariantInput {
                    key: "t".into(),
                    count: u64::MAX,
                    mean: 2.0,
                    variance: 1.0,
                    expected_weight: 0.5,
                },
            ],
            &StatsConfig::default(),
        )
        .unwrap();
        assert!(cont_max.srm.chi_squared.is_finite());
        assert!(cont_max.variants[1].p_value.unwrap().is_finite());
    }

    #[test]
    fn welch_df_large_variance_and_extreme_means_and_from_samples() {
        // Welch df overflow regression: variance=1e160 MUST give exact df=4.0 (NOT 503.0!)
        let cfg = StatsConfig {
            alpha: 0.05,
            min_sample_size: 2,
            srm_alpha: 0.001,
        };
        let welch = analyze_continuous_experiment(
            "c",
            &[
                ContinuousVariantInput {
                    key: "c".into(),
                    count: 5,
                    mean: 0.0,
                    variance: 1e160,
                    expected_weight: 0.5,
                },
                ContinuousVariantInput {
                    key: "t".into(),
                    count: 500,
                    mean: 1e80,
                    variance: 1e10,
                    expected_weight: 0.5,
                },
            ],
            &cfg,
        )
        .unwrap();
        let st = &welch.variants[1];
        assert!(
            (st.degrees_of_freedom.unwrap() - 4.0).abs() < 1e-12,
            "df={:?}",
            st.degrees_of_freedom
        );
        assert!(
            (st.p_value.unwrap() - 0.089_009_342_500_085_64).abs() < 1e-11,
            "p={:?}",
            st.p_value
        );
        assert_eq!(st.status, SignificanceStatus::NotSignificant);

        // Extreme finite means (1e308 vs -1e308) MUST NEVER emit ±inf or NaN anywhere
        let ext = analyze_continuous_experiment(
            "c",
            &[
                ContinuousVariantInput {
                    key: "c".into(),
                    count: 100,
                    mean: 1e308,
                    variance: 1.0,
                    expected_weight: 0.5,
                },
                ContinuousVariantInput {
                    key: "t".into(),
                    count: 100,
                    mean: -1e308,
                    variance: 1.0,
                    expected_weight: 0.5,
                },
            ],
            &StatsConfig::default(),
        )
        .unwrap();
        let ts = &ext.variants[1];
        assert!(ts.absolute_lift.is_none());
        assert!(ts.relative_lift.is_none());
        assert!(ts.t_statistic.is_none());
        assert!(ts.confidence_interval.is_none());
        assert!(ts.degrees_of_freedom.unwrap().is_finite());
        assert_eq!(ts.p_value, Some(0.0));
        assert_eq!(ts.adjusted_p_value, Some(0.0));
        assert_eq!(ts.status, SignificanceStatus::SignificantNegative);

        // Relative lift overflow (control.mean=1e-308, v.mean=1e100) emits relative_lift=None
        let rel_ov = analyze_continuous_experiment(
            "c",
            &[
                ContinuousVariantInput {
                    key: "c".into(),
                    count: 100,
                    mean: 1e-308,
                    variance: 1.0,
                    expected_weight: 0.5,
                },
                ContinuousVariantInput {
                    key: "t".into(),
                    count: 100,
                    mean: 1e100,
                    variance: 1.0,
                    expected_weight: 0.5,
                },
            ],
            &StatsConfig::default(),
        )
        .unwrap();
        assert!(rel_ov.variants[1].relative_lift.is_none());
        assert!(rel_ov.variants[1].absolute_lift.unwrap().is_finite());

        // from_samples(&[1e308, -1e308]) MUST yield finite mean=0.0 and finite variance
        let fs = ContinuousVariantInput::from_samples("ext", &[1e308, -1e308], 0.5);
        assert_eq!(fs.count, 2);
        assert_eq!(fs.mean, 0.0);
        assert!(fs.variance.is_finite() && fs.variance > 0.0);
    }

    #[test]
    fn cancellation_free_beta_achieves_high_precision_at_skewed_parameters() {
        // High-df Student-t (a = df/2 = 4.5e8, b = 0.5)
        let p_t = student_t_two_sided_p(1.5, 899_999_998.0);
        assert!(
            (p_t - 0.133_614_402_888_173).abs() < 3e-12,
            "student_t_two_sided_p(1.5, 899_999_998) = {p_t:.15}"
        );
        let q_t = student_t_quantile(0.975, 500_000_000.0);
        assert!(
            (q_t - 1.959_963_989_284_591).abs() < 3e-12,
            "student_t_quantile(0.975, 500_000_000) = {q_t:.15}"
        );

        // Rare-event Bayesian Beta vs exact closed-form rational values:
        // P(Beta(2, N) > Beta(1, N+1)) = 3/4 + 1 / (4 * (2N + 1))
        let b_1m = bayesian_prob_beat_control(1, 1_000_000, 0, 1_000_000);
        let exact_1m = 0.75 + 1.0 / (4.0 * 2_000_001.0);
        assert!(
            (b_1m - exact_1m).abs() < 3e-12,
            "1/1M vs 0/1M: got {b_1m:.15}, exact {exact_1m:.15}, err={:e}",
            (b_1m - exact_1m).abs()
        );

        // P(Beta(3, N-1) > Beta(2, N)) = (11*N^2 + 3*N - 2) / (16*N^2 - 4) for N = 1e8
        let b_100m = bayesian_prob_beat_control(2, 100_000_000, 1, 100_000_000);
        let exact_100m = 0.687_500_001_875_000;
        assert!(
            (b_100m - exact_100m).abs() < 3e-12,
            "2/100M vs 1/100M: got {b_100m:.15}, exact {exact_100m:.15}, err={:e}",
            (b_100m - exact_100m).abs()
        );

        let b_1b = bayesian_prob_beat_control(1, 1_000_000_000, 0, 1_000_000_000);
        let exact_1b = 0.75 + 1.0 / (4.0 * 2_000_000_001.0);
        assert!(
            (b_1b - exact_1b).abs() < 3e-12,
            "1/1B vs 0/1B: got {b_1b:.15}, exact {exact_1b:.15}, err={:e}",
            (b_1b - exact_1b).abs()
        );
    }

    #[test]
    fn extreme_alpha_ci_small_t_beta_overflow_high_p_bayesian_and_t_tail_quantiles() {
        // Fix #2: Newcombe-Wilson CI & conversion experiment MUST NEVER emit NaN for tiny alpha
        for alpha in [1e-16, 1e-17, 1e-20, 1e-100, 1e-300] {
            let ci = newcombe_wilson_ci(50, 100, 60, 100, alpha).unwrap();
            assert!(
                ci.lower.is_finite()
                    && ci.upper.is_finite()
                    && ci.lower >= -1.0
                    && ci.upper <= 1.0
                    && ci.lower <= ci.upper,
                "alpha={alpha:e} gave {ci:?}"
            );
            let cfg = StatsConfig {
                alpha,
                min_sample_size: 10,
                srm_alpha: 0.001,
            };
            let res = analyze_conversion_experiment(
                "c",
                &[
                    ConversionVariantInput {
                        key: "c".into(),
                        exposures: 100,
                        conversions: 50,
                        expected_weight: 0.5,
                    },
                    ConversionVariantInput {
                        key: "t".into(),
                        exposures: 100,
                        conversions: 60,
                        expected_weight: 0.5,
                    },
                ],
                &cfg,
            )
            .unwrap();
            let vci = res.variants[1].confidence_interval.unwrap();
            assert!(vci.lower.is_finite() && vci.upper.is_finite() && vci.lower <= vci.upper);
        }
        // Underflowing alpha * 0.5 == 0.0 MUST return None (never NaN)
        assert!(newcombe_wilson_ci(50, 100, 60, 100, f64::from_bits(1)).is_none());

        // Fix #3: regularized_incomplete_beta_pair MUST NOT discard one_minus_x > 0 when x == 1.0
        let p_small_hi_df = student_t_two_sided_p(0.0002, 900_000_000.0);
        assert!(
            (p_small_hi_df - 0.999_840_423_088_948).abs() < 1e-11,
            "got {p_small_hi_df:.15}"
        );
        let p_small_df1 = student_t_two_sided_p(1e-8, 1.0);
        assert!(
            (p_small_df1 - 0.999_999_993_633_802).abs() < 1e-12,
            "got {p_small_df1:.15}"
        );
        let q_near_half = student_t_quantile(0.50005, 900_000_000.0);
        assert!(
            (q_near_half - 0.000_125_331_414_094_5).abs() < 1e-11,
            "got {q_near_half:.15}"
        );
        let ib_pair = regularized_incomplete_beta_pair(1.0, 1e-17, 450_000_000.0, 0.5);
        assert!(ib_pair < 1.0 && ib_pair > 0.9999, "got {ib_pair:.15}");

        // Fix #4: High-conversion (p ≈ 1.0) Bayesian Beta reflection symmetry + ultra-large balanced
        let hi_100m = bayesian_prob_beat_control(99_999_999, 100_000_000, 99_999_998, 100_000_000);
        assert!(
            (hi_100m - 0.687_500_001_875_000).abs() < 3e-12,
            "got {hi_100m:.15}"
        );
        let hi_1b =
            bayesian_prob_beat_control(1_000_000_000, 1_000_000_000, 999_999_999, 1_000_000_000);
        assert!(
            (hi_1b - 0.750_000_000_125_000).abs() < 3e-12,
            "got {hi_1b:.15}"
        );
        let hi_1t = bayesian_prob_beat_control(
            1_000_000_000_000,
            1_000_000_000_000,
            999_999_999_999,
            1_000_000_000_000,
        );
        assert!(
            (hi_1t - 0.750_000_000_000_125).abs() < 3e-12,
            "got {hi_1t:.15}"
        );
        let hi_umax = bayesian_prob_beat_control(u64::MAX, u64::MAX, u64::MAX - 1, u64::MAX);
        assert!((hi_umax - 0.75).abs() < 3e-12, "got {hi_umax:.15}");
        let hi_umax_rev = bayesian_prob_beat_control(u64::MAX - 1, u64::MAX, u64::MAX, u64::MAX);
        assert!((hi_umax + hi_umax_rev - 1.0).abs() < 1e-15);

        let bal_1t = bayesian_prob_beat_control(
            500_000_000_001,
            1_000_000_000_000,
            500_000_000_000,
            1_000_000_000_000,
        );
        let bal_1t_rev = bayesian_prob_beat_control(
            500_000_000_000,
            1_000_000_000_000,
            500_000_000_001,
            1_000_000_000_000,
        );
        assert!(bal_1t > 0.5 && (bal_1t - 0.500_000_564_189_583_5).abs() < 3e-12);
        assert!((bal_1t + bal_1t_rev - 1.0).abs() < 1e-15);

        // Fix #5: regularized_incomplete_beta NEVER returns NaN for huge a, b >= 1e155
        // and stays accurate across the 1e7 crossover boundary (zero betacf MAX_ITER gap)
        for (x, a, b, expected) in [
            (0.6, 1e160, 0.5, 0.0),
            (0.4, 1e160, 0.5, 0.0),
            (0.5, 1e160, 1e160, 0.5),
            (0.6, 1e200, 1e200, 1.0),
            (0.5, 1e300, 0.5, 0.0),
            (0.5, 1e308, 1e308, 0.5),
            (0.5, 9_999_999.0, 9_999_999.0, 0.5),
            (0.5, 50_000_000.0, 50_000_000.0, 0.5),
        ] {
            let v = regularized_incomplete_beta(x, a, b);
            assert!(
                v.is_finite() && (0.0..=1.0).contains(&v) && (v - expected).abs() < 1e-12,
                "ibeta({x}, {a:e}, {b:e}) = {v}, expected {expected}"
            );
        }

        // Fix #6: student_t_quantile direct tail computation for p <= 5.55e-17 + continuous CI
        for (p, df) in [
            (1e-17, 1.0),
            (1e-17, 2.0),
            (1e-17, 10.0),
            (1e-17, 1e4),
            (1e-17, 1e9),
            (1e-20, 1e4),
        ] {
            let q = student_t_quantile(p, df);
            assert!(q.is_finite() && q < 0.0, "q({p:e}, {df}) = {q}");
            let tail = 0.5 * student_t_two_sided_p(q, df);
            assert!(
                (tail - p).abs() <= 1e-11 * p,
                "q({p:e}, {df})={q}, tail={tail:e}"
            );
        }

        let cont_ext = analyze_continuous_experiment(
            "c",
            &[
                ContinuousVariantInput {
                    key: "c".into(),
                    count: 500,
                    mean: 10.0,
                    variance: 4.0,
                    expected_weight: 0.5,
                },
                ContinuousVariantInput {
                    key: "t".into(),
                    count: 500,
                    mean: 11.2,
                    variance: 4.5,
                    expected_weight: 0.5,
                },
            ],
            &StatsConfig {
                alpha: 1e-18,
                min_sample_size: 10,
                srm_alpha: 0.001,
            },
        )
        .unwrap();
        let cci = cont_ext.variants[1].confidence_interval.unwrap();
        assert!(cci.lower.is_finite() && cci.upper.is_finite() && cci.lower < cci.upper);
    }

    #[test]
    fn iter4_student_t_extreme_tails_mixed_scale_bayesian_and_beta_gamma_limit_oracles() {
        // 1. Student-t power-law log_c exactness at df = 1.0 (1/pi) and df = 2.0 (1/2)
        assert!((student_t_tail_log_c(1.0) - (-PI.ln())).abs() < 1e-15);
        assert!((student_t_tail_log_c(2.0) - (-std::f64::consts::LN_2)).abs() < 1e-15);

        // Extreme tail roundtrip & finiteness across all Iteration 3 counterexamples
        let extreme_t_cases = [
            (1e-225, 1.5),
            (1e-305, 2.0001),
            (1e-180, 1.2),
            (1e-170, 1.1),
            (1e-160, 1.01),
            (1e-200, 1.01),
            (1e-300, 1.5),
            (1e-310, 1.5),
            (1e-200, 1.0),
        ];
        for (q_tail, df) in extreme_t_cases {
            let t = student_t_upper_tail_quantile(q_tail, df);
            assert!(
                t.is_finite() && t > 0.0,
                "student_t_upper_tail_quantile({q_tail:e}, {df}) = {t}"
            );
            let q_lo = student_t_quantile(q_tail, df);
            assert!(
                q_lo.is_finite() && (q_lo + t).abs() <= 1e-14 * t,
                "student_t_quantile({q_tail:e}, {df}) = {q_lo} vs -{t}"
            );
            let rt_tail = 0.5 * student_t_two_sided_p(t, df);
            let rel_err = (rt_tail - q_tail).abs() / q_tail;
            assert!(
                rel_err < 1e-12,
                "roundtrip ({q_tail:e}, {df}): t={t:e}, rt_tail={rt_tail:e}, rel_err={rel_err:e}"
            );
        }

        // Strict monotonicity across deep subnormal/finite tails for df = 1.5 and df = 2.0001
        let q15_225 = student_t_upper_tail_quantile(1e-225, 1.5);
        let q15_300 = student_t_upper_tail_quantile(1e-300, 1.5);
        let q15_310 = student_t_upper_tail_quantile(1e-310, 1.5);
        assert!(q15_225 < q15_300 && q15_300 < q15_310 && q15_310.is_finite());

        let q2_305 = student_t_upper_tail_quantile(1e-305, 2.0001);
        let q2_310 = student_t_upper_tail_quantile(1e-310, 2.0001);
        assert!(q2_305 < q2_310 && q2_310.is_finite());

        // Near-0.5 quantile accuracy (p = 0.5 + 1e-12, df = 2.5): relative error < 1e-13
        let p_near = 0.5 + 1e-12;
        let q_near = student_t_quantile(p_near, 2.5);
        let t2 = q_near * q_near;
        let center_prob =
            0.5 * regularized_incomplete_beta_pair(t2 / (2.5 + t2), 2.5 / (2.5 + t2), 0.5, 1.25);
        let target_center = p_near - 0.5;
        assert!(
            (center_prob - target_center).abs() / target_center < 1e-13,
            "near-0.5 quantile rel err too high: q={q_near:e}, center={center_prob:e}, target={target_center:e}"
        );

        // 2. Mixed-scale bayesian_prob_beat_control (< 3e-12 & bit-exact complementarity)
        let exact_half_1 =
            bayesian_prob_beat_control(500_000_000_000_000_000, 1_000_000_000_000_000_000, 1, 2);
        let exact_half_1_rev =
            bayesian_prob_beat_control(1, 2, 500_000_000_000_000_000, 1_000_000_000_000_000_000);
        assert!(
            (exact_half_1 - 0.5).abs() < 3e-12,
            "mixed 1e18 vs 1/2 got {exact_half_1:.16}"
        );
        assert_eq!(exact_half_1 + exact_half_1_rev, 1.0);

        let exact_half_2 = bayesian_prob_beat_control(
            500_000_000_000_000_000,
            1_000_000_000_000_000_000,
            5_000_000,
            10_000_000,
        );
        let exact_half_2_rev = bayesian_prob_beat_control(
            5_000_000,
            10_000_000,
            500_000_000_000_000_000,
            1_000_000_000_000_000_000,
        );
        assert!(
            (exact_half_2 - 0.5).abs() < 3e-12,
            "mixed 1e18 vs 5M/10M got {exact_half_2:.16}"
        );
        assert_eq!(exact_half_2 + exact_half_2_rev, 1.0);

        let mixed_third = bayesian_prob_beat_control(u64::MAX / 3, u64::MAX, 1, 3);
        let mixed_third_rev = bayesian_prob_beat_control(1, 3, u64::MAX / 3, u64::MAX);
        let exact_11_27 = 11.0 / 27.0;
        assert!(
            (mixed_third - exact_11_27).abs() < 3e-12,
            "mixed u64::MAX/3 vs 1/3 got {mixed_third:.16} vs {exact_11_27:.16}"
        );
        assert_eq!(mixed_third + mixed_third_rev, 1.0);

        // Reflection symmetry at u64::MAX mixed-scale (< 3e-12)
        let x1 = u64::MAX / 3;
        let p_a = bayesian_prob_beat_control(x1, u64::MAX, 1_000_000, 3_000_000);
        let p_a_refl = bayesian_prob_beat_control(2_000_000, 3_000_000, u64::MAX - x1, u64::MAX);
        assert!(
            (p_a - p_a_refl).abs() < 3e-12,
            "u64::MAX/3 vs 1M/3M refl err: {p_a:.16} vs {p_a_refl:.16}"
        );
        assert_eq!(
            p_a + bayesian_prob_beat_control(1_000_000, 3_000_000, x1, u64::MAX),
            1.0
        );

        let x2 = 5_534_023_222_112_865_484_u64;
        let p_b = bayesian_prob_beat_control(x2, u64::MAX, 300_000, 1_000_000);
        let p_b_refl = bayesian_prob_beat_control(700_000, 1_000_000, u64::MAX - x2, u64::MAX);
        assert!(
            (p_b - p_b_refl).abs() < 3e-12,
            "u64::MAX 0.3 vs 300k/1M refl err: {p_b:.16} vs {p_b_refl:.16}"
        );
        assert_eq!(
            p_b + bayesian_prob_beat_control(300_000, 1_000_000, x2, u64::MAX),
            1.0
        );

        // 3. Beta Gamma limit exactness to < 1e-14 + Temme linear smoothness + subnormal guards
        let ib_erf = regularized_incomplete_beta(2e-304, 0.5, 1e304);
        assert!(
            (ib_erf - 0.954_499_736_103_641_6).abs() < 1e-14,
            "ibeta(2e-304, 0.5, 1e304) = {ib_erf:.16}"
        );
        let ib_erfc = regularized_incomplete_beta_pair(1.0, 2e-304, 1e304, 0.5);
        assert!(
            (ib_erfc - 0.045_500_263_896_358_4).abs() < 1e-14,
            "ibeta_pair(1.0, 2e-304, 1e304, 0.5) = {ib_erfc:.16}"
        );
        let ib_gamma2 = regularized_incomplete_beta(5e-304, 2.0, 1e304);
        let exact_gamma2 = 1.0 - 6.0 * (-5.0_f64).exp();
        assert!(
            (ib_gamma2 - exact_gamma2).abs() < 1e-14,
            "ibeta(5e-304, 2.0, 1e304) = {ib_gamma2:.16} vs {exact_gamma2:.16}"
        );

        // Temme |eta| = 1e-3 and |eta| = 2e-2 smoothness (< 1e-14 jump)
        let a_t = 1e7_f64;
        let sigma_t = 0.5 / (2.0 * a_t).sqrt();
        for center in [0.001_f64, 0.02_f64] {
            let v_lo = temme_ibeta_delta((center - 1e-6) * sigma_t, a_t, a_t);
            let v_mid = temme_ibeta_delta(center * sigma_t, a_t, a_t);
            let v_hi = temme_ibeta_delta((center + 1e-6) * sigma_t, a_t, a_t);
            let second_diff = (v_hi - 2.0 * v_mid + v_lo).abs();
            assert!(
                second_diff < 1e-14,
                "temme_ibeta_delta jump at |eta|={center} too large: {second_diff:e}"
            );
        }

        // Subnormal guards: never -0.0 or NaN
        let sub_beta = regularized_incomplete_beta(1e-309, 1e-100, f64::MAX);
        assert!(
            sub_beta.is_finite() && sub_beta >= 0.0 && !sub_beta.is_sign_negative(),
            "subnormal beta returned {sub_beta:?}"
        );
        let tiny_ab = regularized_incomplete_beta(0.5, 1e-309, 1e-309);
        assert!(
            tiny_ab.is_finite() && (0.0..=1.0).contains(&tiny_ab),
            "tiny a,b beta returned {tiny_ab:?}"
        );
    }

    #[test]
    fn srm_result_serializes_detected_alias_and_roundtrips_cleanly() {
        for detected in [false, true] {
            let srm = SrmResult {
                chi_squared: if detected { 25.0 } else { 0.0 },
                degrees_of_freedom: 1,
                p_value: if detected { 5.7e-7 } else { 1.0 },
                srm_detected: detected,
                expected_counts: vec![500.0, 500.0],
            };
            let val = serde_json::to_value(&srm).expect("serialize SrmResult");
            assert_eq!(val["srm_detected"], serde_json::json!(detected));
            assert_eq!(val["detected"], serde_json::json!(detected));
            assert_eq!(val["degrees_of_freedom"], serde_json::json!(1));
            assert_eq!(val["expected_counts"], serde_json::json!([500.0, 500.0]));

            let raw = serde_json::to_string(&srm).expect("to_string SrmResult");
            let roundtrip: SrmResult =
                serde_json::from_str(&raw).expect("round-trip deserialize SrmResult");
            assert_eq!(roundtrip, srm);
        }
    }
}
