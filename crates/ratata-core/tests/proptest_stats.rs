//! Property-based tests (`proptest`) for pure-Rust A/B statistical significance engine.

use proptest::prelude::*;
use ratata_core::stats::{
    analyze_continuous_experiment, analyze_conversion_experiment, bayesian_prob_beat_control,
    check_srm, chi_squared_survival, holm_bonferroni_adjust, ln_gamma, newcombe_wilson_ci,
    normal_cdf, normal_quantile, regularized_incomplete_beta, student_t_cdf, student_t_quantile,
    ContinuousVariantInput, ConversionVariantInput, StatsConfig,
};

/// Evan Miller's exact closed-form discrete recurrence for P(Beta(a_t, b_t) > Beta(a_c, b_c))
/// on small/medium integer counts (independent oracle!).
fn evan_miller_exact_beta_prob(x_t: u64, n_t: u64, x_c: u64, n_c: u64) -> f64 {
    let a_t = (x_t + 1) as f64;
    let b_t = (n_t - x_t + 1) as f64;
    let a_c = (x_c + 1) as f64;
    let b_c = (n_c - x_c + 1) as f64;

    let mut total = 0.0;
    for i in 0..(a_t as u64) {
        let i_f = i as f64;
        let log_num = ln_gamma(a_c + i_f) + ln_gamma(b_c + b_t) - ln_gamma(a_c + b_c + b_t + i_f);
        let log_den = (b_t + i_f).ln() + ln_gamma(1.0 + i_f) + ln_gamma(b_t)
            - ln_gamma(1.0 + i_f + b_t)
            + ln_gamma(a_c)
            + ln_gamma(b_c)
            - ln_gamma(a_c + b_c);
        total += (log_num - log_den).exp();
    }
    total.clamp(0.0, 1.0)
}

proptest! {
    #[test]
    fn prop_conversion_experiment_always_finite_and_symmetric(
        n_c in 0u64..1_000_000u64,
        n_t in 0u64..1_000_000u64,
        r_c in 0.0f64..=1.0f64,
        r_t in 0.0f64..=1.0f64,
    ) {
        let x_c = ((n_c as f64) * r_c).round() as u64;
        let x_t = ((n_t as f64) * r_t).round() as u64;
        let x_c = x_c.min(n_c);
        let x_t = x_t.min(n_t);

        let cfg = StatsConfig::default();
        let res = analyze_conversion_experiment(
            "c",
            &[
                ConversionVariantInput { key: "c".into(), exposures: n_c, conversions: x_c, expected_weight: 0.5 },
                ConversionVariantInput { key: "t".into(), exposures: n_t, conversions: x_t, expected_weight: 0.5 },
            ],
            &cfg,
        ).unwrap();

        prop_assert!(res.srm.chi_squared.is_finite());
        prop_assert!(res.srm.p_value.is_finite() && (0.0..=1.0).contains(&res.srm.p_value));

        let t_stat = &res.variants[1];
        prop_assert!(t_stat.conversion_rate.is_finite());
        if let Some(z) = t_stat.z_score { prop_assert!(z.is_finite()); }
        if let Some(p) = t_stat.p_value { prop_assert!(p.is_finite() && (0.0..=1.0).contains(&p)); }
        if let Some(ap) = t_stat.adjusted_p_value { prop_assert!(ap.is_finite() && (0.0..=1.0).contains(&ap)); }
        if let Some(b) = t_stat.bayesian_prob_beat_control { prop_assert!(b.is_finite() && (0.0..=1.0).contains(&b)); }
        if let Some(ci) = t_stat.confidence_interval {
            let delta = t_stat.absolute_lift.unwrap();
            prop_assert!(ci.lower.is_finite() && ci.upper.is_finite());
            prop_assert!(-1.0 <= ci.lower && ci.lower <= delta + 1e-12);
            prop_assert!(delta - 1e-12 <= ci.upper && ci.upper <= 1.0);
        }

        // Swapping control & treatment preserves p_value and negates lift/z/CI
        if n_c > 0 && n_t > 0 {
            let swapped = analyze_conversion_experiment(
                "t",
                &[
                    ConversionVariantInput { key: "t".into(), exposures: n_t, conversions: x_t, expected_weight: 0.5 },
                    ConversionVariantInput { key: "c".into(), exposures: n_c, conversions: x_c, expected_weight: 0.5 },
                ],
                &cfg,
            ).unwrap();
            let s1 = &res.variants[1];
            let s2 = &swapped.variants[1];
            prop_assert!((s1.p_value.unwrap() - s2.p_value.unwrap()).abs() < 1e-12);
            prop_assert!((s1.z_score.unwrap() + s2.z_score.unwrap()).abs() < 1e-12);
            let ci1 = s1.confidence_interval.unwrap();
            let ci2 = s2.confidence_interval.unwrap();
            prop_assert!((ci1.lower + ci2.upper).abs() < 1e-12);
            prop_assert!((ci1.upper + ci2.lower).abs() < 1e-12);
        }
    }

    #[test]
    fn prop_continuous_experiment_always_finite_and_symmetric(
        n_c in 0u64..100_000u64,
        n_t in 0u64..100_000u64,
        m_c in -1_000.0f64..1_000.0f64,
        m_t in -1_000.0f64..1_000.0f64,
        v_c in 0.0f64..10_000.0f64,
        v_t in 0.0f64..10_000.0f64,
    ) {
        let cfg = StatsConfig::default();
        let res = analyze_continuous_experiment(
            "c",
            &[
                ContinuousVariantInput { key: "c".into(), count: n_c, mean: m_c, variance: v_c, expected_weight: 0.5 },
                ContinuousVariantInput { key: "t".into(), count: n_t, mean: m_t, variance: v_t, expected_weight: 0.5 },
            ],
            &cfg,
        ).unwrap();
        let t_stat = &res.variants[1];
        prop_assert!(t_stat.t_statistic.unwrap().is_finite());
        prop_assert!(t_stat.degrees_of_freedom.unwrap().is_finite());
        let p = t_stat.p_value.unwrap();
        prop_assert!(p.is_finite() && (0.0..=1.0).contains(&p));
        if let Some(ci) = t_stat.confidence_interval {
            let delta = t_stat.absolute_lift.unwrap();
            prop_assert!(ci.lower.is_finite() && ci.upper.is_finite());
            prop_assert!(ci.lower <= delta + 1e-9 && delta - 1e-9 <= ci.upper);
        }

        if n_c >= 2 && n_t >= 2 && (v_c > 0.0 || v_t > 0.0) {
            let swapped = analyze_continuous_experiment(
                "t",
                &[
                    ContinuousVariantInput { key: "t".into(), count: n_t, mean: m_t, variance: v_t, expected_weight: 0.5 },
                    ContinuousVariantInput { key: "c".into(), count: n_c, mean: m_c, variance: v_c, expected_weight: 0.5 },
                ],
                &cfg,
            ).unwrap();
            let s1 = &res.variants[1];
            let s2 = &swapped.variants[1];
            prop_assert!((s1.p_value.unwrap() - s2.p_value.unwrap()).abs() < 1e-11);
            prop_assert!((s1.t_statistic.unwrap() + s2.t_statistic.unwrap()).abs() < 1e-11);
        }
    }

    #[test]
    fn prop_holm_bonferroni_laws(
        raw in prop::collection::vec(0.0f64..=1.0f64, 1..=12),
    ) {
        let adj = holm_bonferroni_adjust(&raw);
        prop_assert_eq!(adj.len(), raw.len());
        if raw.len() == 1 {
            prop_assert!((adj[0] - raw[0]).abs() < 1e-15);
        }
        for (&r, &a) in raw.iter().zip(adj.iter()) {
            prop_assert!(a >= r - 1e-15 && a <= 1.0);
        }
        // Order-preserving: r_i < r_j => adj_i <= adj_j
        for i in 0..raw.len() {
            for j in 0..raw.len() {
                if raw[i] < raw[j] {
                    prop_assert!(adj[i] <= adj[j] + 1e-15);
                }
            }
        }
    }

    #[test]
    fn prop_bayesian_beta_exact_complement_monotone_and_matches_exact_oracle(
        n_t in 1u64..=60u64,
        n_c in 1u64..=60u64,
        frac_t in 0.0f64..=1.0f64,
        frac_c in 0.0f64..=1.0f64,
    ) {
        let x_t = ((n_t as f64) * frac_t).round() as u64;
        let x_c = ((n_c as f64) * frac_c).round() as u64;
        let x_t = x_t.min(n_t);
        let x_c = x_c.min(n_c);

        let p_ab = bayesian_prob_beat_control(x_t, n_t, x_c, n_c);
        let p_ba = bayesian_prob_beat_control(x_c, n_c, x_t, n_t);
        prop_assert!((0.0..=1.0).contains(&p_ab));
        prop_assert!((p_ab + p_ba - 1.0).abs() < 1e-12);
        prop_assert_eq!(bayesian_prob_beat_control(x_t, n_t, x_t, n_t), 0.5);

        // Monotonicity in x_t
        if x_t < n_t {
            let p_more = bayesian_prob_beat_control(x_t + 1, n_t, x_c, n_c);
            prop_assert!(p_more + 1e-12 >= p_ab);
        }

        // Exact discrete recurrence oracle agreement within 1e-10!
        let exact = evan_miller_exact_beta_prob(x_t, n_t, x_c, n_c);
        prop_assert!(
            (p_ab - exact).abs() < 1e-10,
            "got {p_ab} vs exact {exact} for ({x_t}/{n_t} vs {x_c}/{n_c})"
        );
    }

    #[test]
    fn prop_special_functions_accuracy_oracles(
        z in -7.0f64..7.0f64,
        p in 1e-6f64..(1.0 - 1e-6),
        df in 1.0f64..200.0f64,
        chi_x in 0.01f64..100.0f64,
        beta_x in 0.01f64..0.99f64,
        beta_a in 0.5f64..50.0f64,
        beta_b in 0.5f64..50.0f64,
    ) {
        prop_assert!((normal_cdf(z) + normal_cdf(-z) - 1.0).abs() < 1e-14);
        prop_assert!((normal_cdf(normal_quantile(p)) - p).abs() < 1e-12);
        prop_assert!((student_t_cdf(student_t_quantile(p, df), df) - p).abs() < 1e-11);
        let expected_chi2 = (-chi_x * 0.5).exp();
        prop_assert!((chi_squared_survival(chi_x, 2) - expected_chi2).abs() <= expected_chi2 * 1e-12 + 1e-15);
        let ib1 = regularized_incomplete_beta(beta_x, beta_a, beta_b);
        let ib2 = regularized_incomplete_beta(1.0 - beta_x, beta_b, beta_a);
        prop_assert!((ib1 + ib2 - 1.0).abs() < 1e-11);
    }

    #[test]
    fn prop_srm_proportional_skew_and_zero_weight(
        base in 10u64..10_000u64,
        unexpected_obs in 1u64..1_000u64,
    ) {
        // Exact proportional counts -> p == 1.0, srm_detected == false
        let exact = check_srm(&[base, base * 3], &[0.25, 0.75], 0.001);
        prop_assert!(!exact.srm_detected);
        prop_assert!((exact.p_value - 1.0).abs() < 1e-14);

        // Zero-weight bucket with traffic -> srm_detected == true, finite chi_squared
        let zero_w = check_srm(&[base, unexpected_obs], &[1.0, 0.0], 0.001);
        prop_assert!(zero_w.srm_detected);
        prop_assert_eq!(zero_w.p_value, 0.0);
        prop_assert!(zero_w.chi_squared.is_finite());

        // Newcombe-Wilson CI valid bounds on boundary conversions
        let ci = newcombe_wilson_ci(0, base, base, base, 0.05).unwrap();
        prop_assert!((-1.0..=1.0).contains(&ci.lower));
        prop_assert!((-1.0..=1.0).contains(&ci.upper));
        prop_assert!(ci.lower <= ci.upper);
    }

    #[test]
    fn prop_extreme_finite_inputs_never_panic_or_emit_nonfinite(
        n_c in prop_oneof![0u64..1000, (u64::MAX - 1000)..=u64::MAX],
        n_t in prop_oneof![0u64..1000, (u64::MAX - 1000)..=u64::MAX],
        exp_m_c in -308i32..=308i32,
        exp_m_t in -308i32..=308i32,
        sign_c in prop::bool::ANY,
        sign_t in prop::bool::ANY,
        exp_v_c in -300i32..=308i32,
        exp_v_t in -300i32..=308i32,
        exp_w_c in -310i32..=308i32,
        exp_w_t in -310i32..=308i32,
    ) {
        let m_c = (if sign_c { 1.0 } else { -1.0 }) * 10.0_f64.powi(exp_m_c);
        let m_t = (if sign_t { 1.0 } else { -1.0 }) * 10.0_f64.powi(exp_m_t);
        let v_c = 10.0_f64.powi(exp_v_c);
        let v_t = 10.0_f64.powi(exp_v_t);
        let w_c = 10.0_f64.powi(exp_w_c);
        let w_t = 10.0_f64.powi(exp_w_t);

        let srm = check_srm(&[n_c, n_t], &[w_c, w_t], 0.001);
        prop_assert!(srm.chi_squared.is_finite());
        prop_assert!(srm.p_value.is_finite() && (0.0..=1.0).contains(&srm.p_value));
        for &e in &srm.expected_counts {
            prop_assert!(e.is_finite() && e >= 0.0);
        }

        let cont = analyze_continuous_experiment(
            "c",
            &[
                ContinuousVariantInput { key: "c".into(), count: n_c, mean: m_c, variance: v_c, expected_weight: w_c },
                ContinuousVariantInput { key: "t".into(), count: n_t, mean: m_t, variance: v_t, expected_weight: w_t },
            ],
            &StatsConfig::default(),
        ).unwrap();
        prop_assert!(cont.srm.chi_squared.is_finite());
        for st in &cont.variants {
            prop_assert!(st.mean.is_finite() && st.variance.is_finite());
            if let Some(v) = st.absolute_lift { prop_assert!(v.is_finite()); }
            if let Some(v) = st.relative_lift { prop_assert!(v.is_finite()); }
            if let Some(v) = st.t_statistic { prop_assert!(v.is_finite()); }
            if let Some(v) = st.degrees_of_freedom { prop_assert!(v.is_finite()); }
            if let Some(v) = st.p_value { prop_assert!(v.is_finite() && (0.0..=1.0).contains(&v)); }
            if let Some(v) = st.adjusted_p_value { prop_assert!(v.is_finite() && (0.0..=1.0).contains(&v)); }
            if let Some(ci) = st.confidence_interval {
                prop_assert!(ci.lower.is_finite() && ci.upper.is_finite() && ci.lower <= ci.upper);
            }
        }

        let from_s = ContinuousVariantInput::from_samples("s", &[m_c, m_t], w_c);
        prop_assert!(from_s.mean.is_finite());
        prop_assert!(from_s.variance.is_finite() && from_s.variance >= 0.0);
    }

    #[test]
    fn prop_extreme_alpha_tails_huge_beta_and_high_conversion_symmetry(
        alpha_exp in -300i32..=-15i32,
        t_df in prop_oneof![1.0f64..=200.0f64, 1e4f64..=1e9f64],
        p_exp in -60i32..=-16i32,
        beta_x in 0.01f64..=0.99f64,
        beta_a_exp in 0i32..=300i32,
        beta_b_exp in 0i32..=300i32,
        n_scale in prop_oneof![100u64..=1_000_000u64, 1_000_000_000u64..=1_000_000_000_000u64],
        k1 in 0u64..=20u64,
        k2 in 0u64..=20u64,
    ) {
        let alpha = 10.0_f64.powi(alpha_exp);
        let ci = newcombe_wilson_ci(50, 100, 60, 100, alpha).unwrap();
        prop_assert!(ci.lower.is_finite() && ci.upper.is_finite());
        prop_assert!((-1.0..=1.0).contains(&ci.lower));
        prop_assert!((-1.0..=1.0).contains(&ci.upper));
        prop_assert!(ci.lower <= ci.upper);

        let p_tail = 10.0_f64.powi(p_exp);
        let q = student_t_quantile(p_tail, t_df);
        prop_assert!(q.is_finite() && q < 0.0);
        let q_up = ratata_core::stats::student_t_upper_tail_quantile(p_tail, t_df);
        prop_assert!((q + q_up).abs() <= 1e-12 * q_up.abs());
        let tail = 0.5 * ratata_core::stats::student_t_two_sided_p(q, t_df);
        prop_assert!((tail - p_tail).abs() <= 1e-9 * p_tail + 1e-300);

        let a = 10.0_f64.powi(beta_a_exp);
        let b = 10.0_f64.powi(beta_b_exp);
        let ib = regularized_incomplete_beta(beta_x, a, b);
        prop_assert!(ib.is_finite() && (0.0..=1.0).contains(&ib));

        // Exact reflection symmetry: P(Beta(n-k1+1, k1+1) > Beta(n-k2+1, k2+1)) == P(Beta(k2+1, n-k2+1) > Beta(k1+1, n-k1+1))
        let hi_prob = bayesian_prob_beat_control(n_scale - k1, n_scale, n_scale - k2, n_scale);
        let lo_mirror = bayesian_prob_beat_control(k2, n_scale, k1, n_scale);
        prop_assert!(
            (hi_prob - lo_mirror).abs() < 3e-12,
            "high-p {hi_prob:.15} != low-p mirror {lo_mirror:.15} for n={n_scale}, k1={k1}, k2={k2}"
        );
        let hi_rev = bayesian_prob_beat_control(n_scale - k2, n_scale, n_scale - k1, n_scale);
        prop_assert!((hi_prob + hi_rev - 1.0).abs() < 1e-14);
    }

    #[test]
    fn prop_iter4_extreme_t_tails_mixed_scale_bayesian_and_beta_gamma_limit(
        df_low in 1.01f64..=2.5f64,
        q_exp in -305i32..=-155i32,
        n_big in 1_000_000_000_000u64..=u64::MAX,
        n_small in 2u64..=5_000_000u64,
        rate in 0.1f64..=0.9f64,
        gamma_exp in 20i32..=304i32,
        gamma_shape in 0.5f64..=50.0f64,
        gamma_prod in 0.1f64..=20.0f64,
    ) {
        // 1. Extreme Student-t tail finiteness, roundtrip, and strict monotonicity
        let q1 = 10.0_f64.powi(q_exp);
        let q2 = 10.0_f64.powi(q_exp - 2);
        let t1 = ratata_core::stats::student_t_upper_tail_quantile(q1, df_low);
        let t2 = ratata_core::stats::student_t_upper_tail_quantile(q2, df_low);
        prop_assert!(t1.is_finite() && t1 > 0.0, "q1={q1:e}, df={df_low} -> {t1}");
        if t2.is_finite() {
            prop_assert!(t2 > t1, "monotonicity violated: t({q2:e})={t2:e} <= t({q1:e})={t1:e}");
            let rt2 = 0.5 * ratata_core::stats::student_t_two_sided_p(t2, df_low);
            prop_assert!((rt2 - q2).abs() <= 1e-11 * q2 + 1e-320);
        }
        let rt1 = 0.5 * ratata_core::stats::student_t_two_sided_p(t1, df_low);
        prop_assert!(
            (rt1 - q1).abs() <= 1e-11 * q1 + 1e-320,
            "roundtrip ({q1:e}, {df_low}): t={t1:e}, rt={rt1:e}"
        );

        // 2. Mixed-scale Bayesian reflection symmetry (< 3e-12) and bit-exact complementarity
        let x_big = ((n_big as f64) * rate).round().clamp(1.0, (n_big - 1) as f64) as u64;
        let x_small = ((n_small as f64) * rate).round().clamp(1.0, (n_small - 1) as f64) as u64;
        let p_ab = bayesian_prob_beat_control(x_big, n_big, x_small, n_small);
        let p_ba = bayesian_prob_beat_control(x_small, n_small, x_big, n_big);
        prop_assert!(p_ab.is_finite() && (0.0..=1.0).contains(&p_ab));
        prop_assert_eq!(p_ab + p_ba, 1.0);

        let p_refl = bayesian_prob_beat_control(n_small - x_small, n_small, n_big - x_big, n_big);
        prop_assert!(
            (p_ab - p_refl).abs() < 3e-12,
            "mixed-scale reflection err: {p_ab:.15} vs {p_refl:.15} for ({x_big}/{n_big} vs {x_small}/{n_small})"
        );

        // 3. Extreme Beta Gamma-limit complementarity & agreement with regularized_upper_gamma
        let big_param = 10.0_f64.powi(gamma_exp);
        let small_x = gamma_prod / big_param;
        if small_x > 0.0 && small_x <= 1e-16 {
            let ib_lo = regularized_incomplete_beta(small_x, gamma_shape, big_param);
            let ib_hi = ratata_core::stats::regularized_incomplete_beta_pair(1.0, small_x, big_param, gamma_shape);
            let q_gam = ratata_core::stats::regularized_upper_gamma(gamma_shape, gamma_prod);
            prop_assert!((ib_hi - q_gam).abs() < 1e-12, "ib_hi={ib_hi} vs q_gam={q_gam}");
            prop_assert!((ib_lo + ib_hi - 1.0).abs() < 1e-12, "ib_lo={ib_lo}, ib_hi={ib_hi}");
        }
    }
}
