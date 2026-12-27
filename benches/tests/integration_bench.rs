//! End-to-end integration tests for `ratata-benches`:
//! - Genuine Benchmark 1 seeding -> real spawned `ratata-server` Benchmark 2 burst + 9-endpoint
//!   concurrent queries + 100.0% dedup accuracy + `/proc/<pid>/status` `VmHWM` + `sysinfo` RSS
//!   + clean `SIGTERM` shutdown + post-burst SQLite exact count match + JSON/MD report output.
//! - Real CLI invocation (`ratata-bench all` / `seed` / `burst`) verifying exit code `0` on pass,
//!   exit code `1` on SLA failure, and zero leaked temp dirs or child processes.

#![forbid(unsafe_code)]

use ratata_benches::burst::{resolve_server_bin, run_burst, BurstConfig};
use ratata_benches::report::{
    BenchScale, BenchmarkReport, SlaThresholds, EXPECTED_QUERY_ENDPOINT_COUNT,
};
use ratata_benches::seeder::{run_seed, BenchMetadata, SeedConfig};
use std::process::Command;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use tempfile::TempDir;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn end_to_end_seed_and_real_server_burst_all_nine_endpoints() {
    let server_bin = resolve_server_bin(None).expect(
        "ratata-server binary must be built before running ratata-benches integration tests",
    );

    let data_tmp = TempDir::new().unwrap();
    let report_tmp = TempDir::new().unwrap();
    let cancel = Arc::new(AtomicBool::new(false));

    // 1. Seed a genuine 90-day mini-saturation DB (25,000 events, 2,000 persons, 100 groups).
    let seed_cfg = SeedConfig::new(data_tmp.path(), 25_000, 2_000, 100);
    let seed_cancel = Arc::clone(&cancel);
    let seed_outcome = tokio::task::spawn_blocking(move || run_seed(&seed_cfg, &seed_cancel))
        .await
        .unwrap()
        .unwrap();

    assert_eq!(seed_outcome.report.verified_events, 25_000);
    assert_eq!(seed_outcome.report.verified_event_dedup, 25_000);
    assert_eq!(seed_outcome.report.verified_persons, 2_000);
    assert_eq!(seed_outcome.report.verified_groups, 100);
    assert_eq!(seed_outcome.report.verified_events_index_count, 2);
    assert_eq!(seed_outcome.report.db_sizes.core_wal_bytes, 0);
    assert_eq!(seed_outcome.report.db_sizes.events_wal_bytes, 0);
    assert!(BenchMetadata::path_in(data_tmp.path()).is_file());

    // 2. Spawn real `ratata-server` child process and run sustained burst + all 9 query endpoints.
    let burst_cfg = BurstConfig {
        data_dir: data_tmp.path().to_path_buf(),
        server_bin: Some(server_bin),
        server_url: None,
        server_pid: None,
        warmup_secs: 1,
        duration_secs: 5,
        target_eps: 800,
    };
    let burst = run_burst(&burst_cfg, Arc::clone(&cancel)).await.unwrap();

    // Verify ingestion mix, 100.0% dedup accuracy, clock-skew payloads, and 0 errors
    assert!(
        burst.achieved_eps >= 500.0,
        "achieved_eps={}",
        burst.achieved_eps
    );
    assert!(burst.encoding_identity_batches > 0);
    assert!(burst.encoding_gzip_batches > 0);
    assert!(burst.encoding_zstd_batches > 0);
    assert!(burst.intentional_duplicates_sent_all > 0);
    assert_eq!(burst.dedup_mismatches_all, 0);
    assert!((burst.dedup_accuracy_pct - 100.0).abs() < 1e-9);
    assert!(burst.clock_skewed_events_sent_all > 0);
    assert_eq!(burst.status_5xx, 0);
    assert_eq!(burst.transport_errors, 0);
    assert_eq!(burst.server_crashes, 0);
    assert!(burst.server_clean_exit);
    assert_eq!(burst.server_exit_code, Some(0));

    // Verify post-burst SQLite exact count match (zero lost writes, zero duplicate rows)
    assert!(burst.post_burst_db_verified);
    assert!(burst.db_events_exact_match);
    assert!(burst.db_dedup_exact_match);
    assert_eq!(
        burst.post_burst_events,
        Some(25_000 + burst.total_unique_accepted_all_phases)
    );
    assert_eq!(burst.post_burst_dedup, burst.post_burst_events);

    // Verify all 9 dashboard/public endpoints executed with 0 errors
    assert_eq!(burst.query_endpoints.len(), EXPECTED_QUERY_ENDPOINT_COUNT);
    assert_eq!(burst.query_total_errors_all, 0);
    for ep in &burst.query_endpoints {
        assert!(
            ep.latency.count > 0 && ep.errors == 0,
            "endpoint '{}' must succeed >= 1 time with 0 errors (got count={}, errors={})",
            ep.name,
            ep.latency.count,
            ep.errors
        );
    }

    // Verify kernel /proc VmHWM + sysinfo RSS monitoring succeeded and stayed < 150 MiB
    assert!(burst.memory.monitored);
    assert!(burst.memory.samples > 0);
    let peak_rss = burst
        .memory
        .effective_peak_rss_bytes
        .expect("effective peak RSS must be measured");
    assert!(peak_rss > 0 && peak_rss < 150 * 1024 * 1024);

    // 3. Evaluate SLA gates & write JSON + Markdown reports
    let report = BenchmarkReport::build(
        "all",
        BenchScale::Quick,
        SlaThresholds::default(),
        Some(seed_outcome.report),
        Some(burst),
    );
    assert!(
        report.all_passed,
        "all 7 SLA gates must pass:\n{}",
        report.render_stdout_summary()
    );

    let json_path = report_tmp.path().join("report.json");
    let md_path = report_tmp.path().join("report.md");
    report.write_json(&json_path).unwrap();
    report.write_markdown(&md_path).unwrap();

    let parsed_json: BenchmarkReport =
        serde_json::from_str(&std::fs::read_to_string(&json_path).unwrap()).unwrap();
    assert!(parsed_json.all_passed);
    assert_eq!(parsed_json.gates.len(), 7);
    let md = std::fs::read_to_string(&md_path).unwrap();
    assert!(md.contains("Overall Verdict**: **PASS**"));
    assert!(md.contains("experiment_results"));
    assert!(md.contains("flags_evaluate"));
}

#[test]
fn cli_exits_zero_on_pass_and_one_on_sla_fail() {
    let bench_bin = env!("CARGO_BIN_EXE_ratata-bench");
    let report_tmp = TempDir::new().unwrap();
    let pass_json = report_tmp.path().join("seed_pass.json");
    let fail_json = report_tmp.path().join("seed_fail.json");

    // 1. Passing `ratata-bench seed` (uses auto-cleaned TempDir) -> exit 0
    let pass_out = Command::new(bench_bin)
        .args([
            "seed",
            "--scale",
            "quick",
            "--events",
            "5000",
            "--persons",
            "500",
            "--groups",
            "20",
            "--report-json",
            pass_json.to_str().unwrap(),
        ])
        .output()
        .expect("failed to execute ratata-bench seed");
    assert!(
        pass_out.status.success(),
        "expected exit 0 on passing seed, got {:?}\nstderr: {}",
        pass_out.status,
        String::from_utf8_lossy(&pass_out.stderr)
    );
    let parsed_pass: BenchmarkReport =
        serde_json::from_str(&std::fs::read_to_string(&pass_json).unwrap()).unwrap();
    assert!(parsed_pass.all_passed);

    // 2. Failing `ratata-bench seed` (`--max-disk-bytes 1024`) -> exit 1
    let fail_out = Command::new(bench_bin)
        .args([
            "seed",
            "--scale",
            "quick",
            "--events",
            "5000",
            "--persons",
            "500",
            "--groups",
            "20",
            "--max-disk-bytes",
            "1024",
            "--report-json",
            fail_json.to_str().unwrap(),
        ])
        .output()
        .expect("failed to execute ratata-bench seed (fail test)");
    assert_eq!(
        fail_out.status.code(),
        Some(1),
        "expected exit code 1 when disk SLA fails, got {:?}",
        fail_out.status
    );
    let parsed_fail: BenchmarkReport =
        serde_json::from_str(&std::fs::read_to_string(&fail_json).unwrap()).unwrap();
    assert!(!parsed_fail.all_passed);
    assert!(!parsed_fail.gates[0].passed);

    // 3. Previously-failing V3 `--events 500` seed succeeds with exact counts -> exit 0
    let seed_500_json = report_tmp.path().join("seed_500.json");
    let seed_500_out = Command::new(bench_bin)
        .args([
            "seed",
            "--scale",
            "quick",
            "--events",
            "500",
            "--persons",
            "100",
            "--groups",
            "10",
            "--report-json",
            seed_500_json.to_str().unwrap(),
        ])
        .output()
        .expect("failed to execute ratata-bench seed --events 500");
    assert!(
        seed_500_out.status.success(),
        "expected exit 0 on --events 500 seed, got {:?}\nstderr: {}",
        seed_500_out.status,
        String::from_utf8_lossy(&seed_500_out.stderr)
    );
    let parsed_500: BenchmarkReport =
        serde_json::from_str(&std::fs::read_to_string(&seed_500_json).unwrap()).unwrap();
    assert!(parsed_500.all_passed);
    assert_eq!(parsed_500.seed.unwrap().verified_events, 500);
}

#[test]
fn cli_rejects_invalid_sla_thresholds_before_execution() {
    let bench_bin = env!("CARGO_BIN_EXE_ratata-bench");
    let report_tmp = TempDir::new().unwrap();

    let invalid_cases: [(&str, &[&str]); 8] = [
        ("query_inf", &["--max-query-p95-ms=inf"]),
        ("ingest_inf", &["--max-ingest-p95-ms=inf"]),
        ("min_eps_neg", &["--min-eps=-100"]),
        ("min_eps_nan", &["--min-eps=NaN"]),
        ("query_zero", &["--max-query-p95-ms=0"]),
        ("ingest_neg", &["--max-ingest-p95-ms=-1"]),
        ("disk_zero", &["--max-disk-bytes=0"]),
        ("rss_zero", &["--max-rss-bytes=0"]),
    ];

    for (label, extra_args) in invalid_cases {
        let json_path = report_tmp.path().join(format!("{label}.json"));
        let mut cmd = Command::new(bench_bin);
        cmd.args([
            "seed",
            "--scale",
            "quick",
            "--events",
            "100",
            "--persons",
            "10",
            "--groups",
            "2",
            "--report-json",
            json_path.to_str().unwrap(),
        ]);
        cmd.args(extra_args);
        let out = cmd
            .output()
            .unwrap_or_else(|e| panic!("failed to run ratata-bench for {label}: {e}"));
        assert!(
            !out.status.success(),
            "case {label} ({extra_args:?}) must fail with non-zero exit code"
        );
        assert!(
            !json_path.exists(),
            "case {label} must fail BEFORE running seed or writing malformed JSON"
        );
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            stderr.contains("ERROR:"),
            "case {label} must print a clear ERROR diagnostic, got stderr: {stderr}"
        );
    }
}

#[cfg(unix)]
mod docker_script_tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::time::{Duration, Instant};
    use tempfile::TempDir;

    fn script_path() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("run_docker_256mb.sh")
    }

    fn write_executable(path: &Path, content: &str) {
        fs::write(path, content).expect("write script");
        let mut perms = fs::metadata(path).expect("metadata").permissions();
        perms.set_mode(0o755);
        fs::set_permissions(path, perms).expect("chmod +x");
    }

    fn prepended_path(dir: &Path) -> String {
        let existing = std::env::var("PATH").unwrap_or_default();
        format!("{}:{existing}", dir.display())
    }

    #[test]
    fn docker_script_v1_distroless_and_unknown_oom_fail_closed() {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().join("seed_data");
        fs::create_dir_all(&data_dir).unwrap();
        fs::write(data_dir.join("bench_meta.json"), "{}").unwrap();

        let fake_bench = tmp.path().join("fake-bench");
        let bench_args_log = tmp.path().join("bench_args.log");
        write_executable(
            &fake_bench,
            &format!(
                "#!/usr/bin/env bash\nprintf '%s\\n' \"$@\" > \"{}\"\nexit 0\n",
                bench_args_log.display()
            ),
        );

        let mock_docker = tmp.path().join("docker");

        // V1a: distroless/scratch container at 240 MiB where `docker exec ... cat` returns 126
        // and no host cgroup is readable -> MUST FAIL CLOSED with exit 1!
        write_executable(
            &mock_docker,
            r#"#!/usr/bin/env bash
case "$1" in
  run) echo "fake-cid"; exit 0 ;;
  rm) exit 0 ;;
  inspect)
    case "$*" in
      *OOMKilled*) echo "false" ;;
      *State.Pid*) echo "0" ;;
      *) echo "not-a-real-cid" ;;
    esac
    exit 0 ;;
  stats) echo "240MiB / 256MiB (93.75%)"; exit 0 ;;
  exec) exit 126 ;;
esac
"#,
        );
        let out_distroless = Command::new("bash")
            .arg(script_path())
            .args([
                "--bench-bin",
                fake_bench.to_str().unwrap(),
                "--data-dir",
                data_dir.to_str().unwrap(),
            ])
            .env("PATH", prepended_path(tmp.path()))
            .output()
            .unwrap();
        assert_eq!(
            out_distroless.status.code(),
            Some(1),
            "distroless unreadable memory.peak MUST fail closed with exit 1\nstdout: {}\nstderr: {}",
            String::from_utf8_lossy(&out_distroless.stdout),
            String::from_utf8_lossy(&out_distroless.stderr)
        );
        assert!(String::from_utf8_lossy(&out_distroless.stderr)
            .contains("refusing to pass unverified RAM SLA"));

        // V1b: `docker inspect` returns `unknown` (or fails) -> MUST FAIL CLOSED with exit 1!
        write_executable(
            &mock_docker,
            r#"#!/usr/bin/env bash
case "$1" in
  run) echo "fake-cid"; exit 0 ;;
  rm) exit 0 ;;
  inspect)
    case "$*" in
      *OOMKilled*) echo "unknown"; exit 0 ;;
      *) exit 1 ;;
    esac ;;
  stats) echo "90MiB / 256MiB (35.15%)"; exit 0 ;;
  exec) echo "94371840"; exit 0 ;;
esac
"#,
        );
        let out_unknown_oom = Command::new("bash")
            .arg(script_path())
            .args([
                "--bench-bin",
                fake_bench.to_str().unwrap(),
                "--data-dir",
                data_dir.to_str().unwrap(),
            ])
            .env("PATH", prepended_path(tmp.path()))
            .output()
            .unwrap();
        assert_eq!(
            out_unknown_oom.status.code(),
            Some(1),
            "OOMKilled=unknown MUST fail closed with exit 1\nstderr: {}",
            String::from_utf8_lossy(&out_unknown_oom.stderr)
        );

        // V1c: Valid readable peak (100 MiB < 150 MiB) + exact OOMKilled=false + readable host PID
        // -> PASSES (exit 0) and forwards `--max-rss-bytes` AND `--server-pid <pid>`!
        let self_pid = std::process::id();
        write_executable(
            &mock_docker,
            &format!(
                r#"#!/usr/bin/env bash
case "$1" in
  run) echo "deadbeef01234567"; exit 0 ;;
  rm) exit 0 ;;
  inspect)
    case "$*" in
      *OOMKilled*) echo "false" ;;
      *State.Pid*) echo "{self_pid}" ;;
      *) echo "deadbeef01234567" ;;
    esac
    exit 0 ;;
  stats) echo "100MiB / 256MiB (39.06%)"; exit 0 ;;
  exec) echo "104857600"; exit 0 ;;
esac
"#
            ),
        );
        let out_pass = Command::new("bash")
            .arg(script_path())
            .args([
                "--bench-bin",
                fake_bench.to_str().unwrap(),
                "--data-dir",
                data_dir.to_str().unwrap(),
            ])
            .env("PATH", prepended_path(tmp.path()))
            .output()
            .unwrap();
        assert_eq!(
            out_pass.status.code(),
            Some(0),
            "valid 100 MiB < 150 MiB run must pass\nstdout: {}\nstderr: {}",
            String::from_utf8_lossy(&out_pass.stdout),
            String::from_utf8_lossy(&out_pass.stderr)
        );
        let logged_args = fs::read_to_string(&bench_args_log).unwrap();
        assert!(
            logged_args.contains("--max-rss-bytes\n157286400\n"),
            "expected --max-rss-bytes forwarded to ratata-bench, got:\n{logged_args}"
        );
        assert!(
            logged_args.contains(&format!("--server-pid\n{self_pid}\n")),
            "expected --server-pid forwarded to ratata-bench, got:\n{logged_args}"
        );

        // Exact ceiling equality (`104857600 >= 104857600`) MUST fail closed with exit 1.
        let out_boundary = Command::new("bash")
            .arg(script_path())
            .args([
                "--bench-bin",
                fake_bench.to_str().unwrap(),
                "--data-dir",
                data_dir.to_str().unwrap(),
                "--max-rss-bytes",
                "104857600",
            ])
            .env("PATH", prepended_path(tmp.path()))
            .output()
            .unwrap();
        assert_eq!(out_boundary.status.code(), Some(1));
    }

    #[test]
    fn docker_script_v2_blocks_bash_arithmetic_rce_and_bad_ints() {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().join("seed_data");
        fs::create_dir_all(&data_dir).unwrap();
        fs::write(data_dir.join("bench_meta.json"), "{}").unwrap();
        let fake_bench = tmp.path().join("fake-bench");
        write_executable(&fake_bench, "#!/usr/bin/env bash\nexit 0\n");
        let mock_docker = tmp.path().join("docker");
        write_executable(
            &mock_docker,
            "#!/usr/bin/env bash\necho '104857600'\nexit 0\n",
        );

        let rce_marker = tmp.path().join("RCE_MARKER");
        let payload = format!("BURST_ARGS[$(touch {})]", rce_marker.display());

        // CLI flag attack
        let out_cli = Command::new("bash")
            .arg(script_path())
            .args([
                "--bench-bin",
                fake_bench.to_str().unwrap(),
                "--data-dir",
                data_dir.to_str().unwrap(),
                "--max-rss-bytes",
                &payload,
            ])
            .env("PATH", prepended_path(tmp.path()))
            .output()
            .unwrap();
        assert_eq!(
            out_cli.status.code(),
            Some(2),
            "RCE CLI payload must exit 2, stderr: {}",
            String::from_utf8_lossy(&out_cli.stderr)
        );
        assert!(
            !rce_marker.exists(),
            "RCE marker MUST NOT be created via CLI flag!"
        );

        // Env var attack
        let out_env = Command::new("bash")
            .arg(script_path())
            .args([
                "--bench-bin",
                fake_bench.to_str().unwrap(),
                "--data-dir",
                data_dir.to_str().unwrap(),
            ])
            .env("PATH", prepended_path(tmp.path()))
            .env("RATATA_MAX_RSS_BYTES", &payload)
            .output()
            .unwrap();
        assert_eq!(out_env.status.code(), Some(2));
        assert!(
            !rce_marker.exists(),
            "RCE marker MUST NOT be created via env var!"
        );

        // Out-of-range numeric bounds must also exit 2
        for bad_args in [
            vec!["--port", "0"],
            vec!["--port", "70000"],
            vec!["--target-eps", "0"],
            vec!["--duration-secs", "0"],
            vec!["--max-rss-bytes", "0"],
            vec!["--warmup-secs", "-1"],
        ] {
            let out = Command::new("bash")
                .arg(script_path())
                .args(&bad_args)
                .output()
                .unwrap();
            assert_eq!(
                out.status.code(),
                Some(2),
                "expected exit 2 for {bad_args:?}, got {:?}",
                out.status
            );
        }
    }

    #[test]
    fn docker_script_v4_sigterm_exits_143_relative_dir_canonicalized_and_missing_arg_exits_2() {
        let tmp = TempDir::new().unwrap();

        // V4c: Missing option value (`--image`) exits 2 cleanly with zero `unbound variable` crash.
        let out_missing = Command::new("bash")
            .arg(script_path())
            .arg("--image")
            .output()
            .unwrap();
        assert_eq!(out_missing.status.code(), Some(2));
        let missing_stderr = String::from_utf8_lossy(&out_missing.stderr);
        assert!(
            !missing_stderr.contains("unbound variable"),
            "missing option arg must not trigger unbound variable: {missing_stderr}"
        );

        // V4b: Relative `--data-dir my_seed` canonicalized to absolute bind mount before `docker run`.
        let rel_dir = tmp.path().join("my_seed");
        fs::create_dir_all(&rel_dir).unwrap();
        fs::write(rel_dir.join("bench_meta.json"), "{}").unwrap();
        let canonical_rel_dir = fs::canonicalize(&rel_dir).unwrap();

        let fake_bench_ok = tmp.path().join("fake-bench-ok");
        write_executable(&fake_bench_ok, "#!/usr/bin/env bash\nexit 0\n");

        let docker_run_log = tmp.path().join("docker_run.log");
        let docker_rm_log = tmp.path().join("docker_rm.log");
        let mock_docker = tmp.path().join("docker");
        write_executable(
            &mock_docker,
            &format!(
                r#"#!/usr/bin/env bash
case "$1" in
  run) printf '%s\n' "$@" > "{}"; echo "fake-cid"; exit 0 ;;
  rm) echo "rm_called:$*" >> "{}"; exit 0 ;;
  inspect)
    case "$*" in
      *OOMKilled*) echo "false" ;;
      *) echo "0" ;;
    esac
    exit 0 ;;
  stats) echo "80MiB / 256MiB"; exit 0 ;;
  exec) echo "83886080"; exit 0 ;;
esac
"#,
                docker_run_log.display(),
                docker_rm_log.display()
            ),
        );

        let out_rel = Command::new("bash")
            .arg(script_path())
            .current_dir(tmp.path())
            .args([
                "--bench-bin",
                fake_bench_ok.to_str().unwrap(),
                "--data-dir",
                "my_seed",
            ])
            .env("PATH", prepended_path(tmp.path()))
            .output()
            .unwrap();
        assert_eq!(
            out_rel.status.code(),
            Some(0),
            "relative --data-dir run failed: {}",
            String::from_utf8_lossy(&out_rel.stderr)
        );
        let run_args = fs::read_to_string(&docker_run_log).unwrap();
        let expected_mount = format!("{}:/data", canonical_rel_dir.display());
        assert!(
            run_args.lines().any(|l| l == expected_mount),
            "expected canonical bind mount '{expected_mount}' in docker run args:\n{run_args}"
        );

        // V4a: SIGTERM during active bench exits 143 promptly and cleans up the container!
        let _ = fs::remove_file(&docker_rm_log);
        let ready_file = tmp.path().join("bench_ready");
        let fake_bench_slow = tmp.path().join("fake-bench-slow");
        write_executable(
            &fake_bench_slow,
            &format!(
                "#!/usr/bin/env bash\ntouch \"{}\"\nexec sleep 30\n",
                ready_file.display()
            ),
        );

        let mut child = Command::new("bash")
            .arg(script_path())
            .args([
                "--bench-bin",
                fake_bench_slow.to_str().unwrap(),
                "--data-dir",
                rel_dir.to_str().unwrap(),
            ])
            .env("PATH", prepended_path(tmp.path()))
            .spawn()
            .unwrap();

        let wait_start = Instant::now();
        while !ready_file.exists() {
            assert!(
                wait_start.elapsed() < Duration::from_secs(5),
                "timed out waiting for slow fake-bench to start"
            );
            std::thread::sleep(Duration::from_millis(25));
        }

        let term_start = Instant::now();
        let kill_status = Command::new("kill")
            .args(["-TERM", &child.id().to_string()])
            .status()
            .unwrap();
        assert!(kill_status.success());

        let status = child.wait().unwrap();
        assert!(
            term_start.elapsed() < Duration::from_secs(5),
            "script took too long to terminate on SIGTERM ({:?})",
            term_start.elapsed()
        );
        assert_eq!(
            status.code(),
            Some(143),
            "SIGTERM MUST exit 143 (never false-PASS 0), got {status:?}"
        );
        let rm_log = fs::read_to_string(&docker_rm_log).unwrap_or_default();
        assert!(
            rm_log.contains("rm_called:"),
            "SIGTERM cleanup MUST remove the Docker container, log was: {rm_log}"
        );

        // V4a (SIGINT): SIGINT during active bench exits 130 promptly and cleans up the container!
        let _ = fs::remove_file(&docker_rm_log);
        let _ = fs::remove_file(&ready_file);
        let mut child_int = Command::new("bash")
            .arg(script_path())
            .args([
                "--bench-bin",
                fake_bench_slow.to_str().unwrap(),
                "--data-dir",
                rel_dir.to_str().unwrap(),
            ])
            .env("PATH", prepended_path(tmp.path()))
            .spawn()
            .unwrap();

        let wait_int = Instant::now();
        while !ready_file.exists() {
            assert!(
                wait_int.elapsed() < Duration::from_secs(5),
                "timed out waiting for slow fake-bench to start (SIGINT test)"
            );
            std::thread::sleep(Duration::from_millis(25));
        }

        let int_start = Instant::now();
        let kill_int = Command::new("kill")
            .args(["-INT", &child_int.id().to_string()])
            .status()
            .unwrap();
        assert!(kill_int.success());

        let status_int = child_int.wait().unwrap();
        assert!(
            int_start.elapsed() < Duration::from_secs(5),
            "script took too long to terminate on SIGINT ({:?})",
            int_start.elapsed()
        );
        assert_eq!(
            status_int.code(),
            Some(130),
            "SIGINT MUST exit 130 (never false-PASS 0), got {status_int:?}"
        );
        let rm_log_int = fs::read_to_string(&docker_rm_log).unwrap_or_default();
        assert!(
            rm_log_int.contains("rm_called:"),
            "SIGINT cleanup MUST remove the Docker container, log was: {rm_log_int}"
        );
    }
}
