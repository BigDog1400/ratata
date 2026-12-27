#!/usr/bin/env bash
# M6 Docker 256 MB RAM Hard-Limit Verification Script for Ratata
#
# Runs a built `ratata` Docker image under strict Fly.io-equivalent limits:
#   --memory=256m --memory-swap=256m --cpus=1
# against a pre-seeded (or freshly seeded) SQLite data volume, executes
# `ratata-bench burst --server-url ...`, verifies cgroup `memory.peak`
# strictly `< 150 MiB` (`157,286,400` B) and exact `OOMKilled == false`
# (failing closed on unreadable telemetry), and guarantees container,
# child-process, and temp-directory cleanup on exit or signal.

set -euo pipefail

IMAGE="${RATATA_DOCKER_IMAGE:-ratata:e2e}"
BENCH_BIN="${RATATA_BENCH_BIN:-./target/release/ratata-bench}"
DATA_DIR="${RATATA_DATA_DIR:-}"
SCALE="${RATATA_BENCH_SCALE:-full}"
PORT="${RATATA_DOCKER_PORT:-18080}"
TARGET_EPS="${RATATA_TARGET_EPS:-1000}"
WARMUP_SECS="${RATATA_WARMUP_SECS:-3}"
DURATION_SECS="${RATATA_DURATION_SECS:-30}"
MAX_RSS_BYTES="${RATATA_MAX_RSS_BYTES:-157286400}"
REPORT_JSON="${RATATA_REPORT_JSON:-}"
REPORT_MD="${RATATA_REPORT_MD:-}"

CONTAINER_NAME="ratata-bench-256mb-$$"
TEMP_DATA_DIR=""
CONTAINER_STARTED=0
BENCH_PID=""
CLEANED_UP=0

usage() {
  cat <<'EOF'
Usage: benches/run_docker_256mb.sh [options]

Options:
  --image <IMAGE>          Docker image tag (default: ratata:e2e)
  --bench-bin <PATH>       Path to ratata-bench binary (default: ./target/release/ratata-bench)
  --data-dir <DIR>         Pre-seeded SQLite directory (if omitted, seeds a temp dir and cleans up)
  --scale <full|quick>     Seed/burst scale preset (default: full)
  --port <PORT>            Host loopback port to map to container :8080 (default: 18080)
  --target-eps <N>         Target ingest burst events/sec (default: 1000)
  --warmup-secs <N>        Warmup seconds (default: 3)
  --duration-secs <N>      Measured burst seconds (default: 30)
  --max-rss-bytes <BYTES>  Hard cgroup memory.peak ceiling in bytes (default: 157286400 = 150 MiB)
  --report-json <FILE>     Optional JSON report output path
  --report-md <FILE>       Optional Markdown report output path
  -h, --help               Show this help
EOF
}

require_arg() {
  local opt="$1"
  local remaining="$2"
  if [ "$remaining" -lt 2 ]; then
    echo "ERROR: option $opt requires a value" >&2
    usage >&2
    exit 2
  fi
}

# Strictly validates a base-10 non-negative integer without any Bash arithmetic
# expansion (preventing array-subscript RCE and octal-zero surprises), enforces
# [min, max] bounds, and normalizes leading zeros back into the target variable.
validate_uint() {
  local var_name="$1"
  local label="$2"
  local min="$3"
  local max="${4:-}"
  local val="${!var_name}"

  if [[ ! "$val" =~ ^[0123456789]+$ ]]; then
    echo "ERROR: $label must be a base-10 integer (got '$val')" >&2
    exit 2
  fi

  local trimmed="${val#"${val%%[!0]*}"}"
  if [[ -z "$trimmed" ]]; then
    trimmed="0"
  fi

  if [ "${#trimmed}" -gt 18 ]; then
    echo "ERROR: $label exceeds supported 64-bit integer range (got '$val')" >&2
    exit 2
  fi

  if [ "$trimmed" -lt "$min" ]; then
    echo "ERROR: $label must be >= $min (got '$val')" >&2
    exit 2
  fi

  if [[ -n "$max" ]] && [ "$trimmed" -gt "$max" ]; then
    echo "ERROR: $label must be <= $max (got '$val')" >&2
    exit 2
  fi

  printf -v "$var_name" '%s' "$trimmed"
}

read_positive_uint_file() {
  local path="$1"
  if [[ -r "$path" ]]; then
    local raw=""
    raw="$(tr -d '[:space:]' < "$path" 2>/dev/null || true)"
    if [[ "$raw" =~ ^[1-9][0123456789]*$ ]] && [ "${#raw}" -le 18 ]; then
      printf '%s' "$raw"
      return 0
    fi
  fi
  return 1
}

# Distroless/scratch-safe cgroup peak memory lookup:
#   1. Host-side cgroup v2 (/proc/<pid>/cgroup + systemd/cgroupfs Docker paths)
#   2. Host-side cgroup v1 (/proc/<pid>/cgroup + systemd/cgroupfs Docker paths)
#   3. Container-side `docker exec cat` fallback
resolve_cgroup_peak_bytes() {
  local pid="$1"
  local cid="$2"
  local saved_v2_rel="$3"
  local saved_v1_rel="$4"
  local val=""

  local self_v2_rel=""
  local self_v1_rel=""
  if [[ -r "/proc/$$/cgroup" ]]; then
    self_v2_rel="$(awk -F: '$1 == "0" && $2 == "" { print $3; exit }' "/proc/$$/cgroup" 2>/dev/null || true)"
    self_v1_rel="$(awk -F: '("," $2 ",") ~ /,memory,/ { print $3; exit }' "/proc/$$/cgroup" 2>/dev/null || true)"
  fi

  # 1a. Host-side cgroup v2 via /proc/<pid>/cgroup ("0::/rel/path")
  local v2_rel="$saved_v2_rel"
  if [[ -z "$v2_rel" && "$pid" =~ ^[1-9][0123456789]*$ && -r "/proc/${pid}/cgroup" ]]; then
    v2_rel="$(awk -F: '$1 == "0" && $2 == "" { print $3; exit }' "/proc/${pid}/cgroup" 2>/dev/null || true)"
  fi
  if [[ -n "$v2_rel" && "$v2_rel" != "$self_v2_rel" ]]; then
    local v2_clean="${v2_rel#/}"
    if [[ -n "$v2_clean" ]]; then
      local v2_file="/sys/fs/cgroup/${v2_clean}/memory.peak"
      if val="$(read_positive_uint_file "$v2_file")"; then
        printf '%s' "$val"
        return 0
      fi
    fi
  fi

  # 1b. Host-side cgroup v2 well-known systemd & cgroupfs paths via Container ID
  if [[ "$cid" =~ ^[0-9a-fA-F]{12,64}$ ]]; then
    local candidate
    for candidate in \
      "/sys/fs/cgroup/system.slice/docker-${cid}.scope/memory.peak" \
      "/sys/fs/cgroup/docker/${cid}/memory.peak"; do
      if val="$(read_positive_uint_file "$candidate")"; then
        printf '%s' "$val"
        return 0
      fi
    done
  fi

  # 2a. Host-side cgroup v1 via /proc/<pid>/cgroup ("N:memory:/rel/path")
  local v1_rel="$saved_v1_rel"
  if [[ -z "$v1_rel" && "$pid" =~ ^[1-9][0123456789]*$ && -r "/proc/${pid}/cgroup" ]]; then
    v1_rel="$(awk -F: '("," $2 ",") ~ /,memory,/ { print $3; exit }' "/proc/${pid}/cgroup" 2>/dev/null || true)"
  fi
  if [[ -n "$v1_rel" && "$v1_rel" != "$self_v1_rel" ]]; then
    local v1_clean="${v1_rel#/}"
    if [[ -n "$v1_clean" ]]; then
      local v1_file="/sys/fs/cgroup/memory/${v1_clean}/memory.max_usage_in_bytes"
      if val="$(read_positive_uint_file "$v1_file")"; then
        printf '%s' "$val"
        return 0
      fi
    fi
  fi

  # 2b. Host-side cgroup v1 well-known paths via Container ID
  if [[ "$cid" =~ ^[0-9a-fA-F]{12,64}$ ]]; then
    local candidate
    for candidate in \
      "/sys/fs/cgroup/memory/system.slice/docker-${cid}.scope/memory.max_usage_in_bytes" \
      "/sys/fs/cgroup/memory/docker/${cid}/memory.max_usage_in_bytes"; do
      if val="$(read_positive_uint_file "$candidate")"; then
        printf '%s' "$val"
        return 0
      fi
    done
  fi

  # 3. Container-side fallback (for images containing `cat`; fails safely on scratch/distroless)
  local raw=""
  if raw="$(docker exec "$CONTAINER_NAME" cat /sys/fs/cgroup/memory.peak 2>/dev/null)"; then
    raw="$(printf '%s' "$raw" | tr -d '[:space:]')"
    if [[ "$raw" =~ ^[1-9][0123456789]*$ ]] && [ "${#raw}" -le 18 ]; then
      printf '%s' "$raw"
      return 0
    fi
  fi
  if raw="$(docker exec "$CONTAINER_NAME" cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes 2>/dev/null)"; then
    raw="$(printf '%s' "$raw" | tr -d '[:space:]')"
    if [[ "$raw" =~ ^[1-9][0123456789]*$ ]] && [ "${#raw}" -le 18 ]; then
      printf '%s' "$raw"
      return 0
    fi
  fi

  return 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --image) require_arg "$1" "$#"; IMAGE="$2"; shift 2 ;;
    --bench-bin) require_arg "$1" "$#"; BENCH_BIN="$2"; shift 2 ;;
    --data-dir) require_arg "$1" "$#"; DATA_DIR="$2"; shift 2 ;;
    --scale) require_arg "$1" "$#"; SCALE="$2"; shift 2 ;;
    --port) require_arg "$1" "$#"; PORT="$2"; shift 2 ;;
    --target-eps) require_arg "$1" "$#"; TARGET_EPS="$2"; shift 2 ;;
    --warmup-secs) require_arg "$1" "$#"; WARMUP_SECS="$2"; shift 2 ;;
    --duration-secs) require_arg "$1" "$#"; DURATION_SECS="$2"; shift 2 ;;
    --max-rss-bytes) require_arg "$1" "$#"; MAX_RSS_BYTES="$2"; shift 2 ;;
    --report-json) require_arg "$1" "$#"; REPORT_JSON="$2"; shift 2 ;;
    --report-md) require_arg "$1" "$#"; REPORT_MD="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$IMAGE" ]]; then
  echo "ERROR: --image must not be empty" >&2
  exit 2
fi
if [[ -z "$BENCH_BIN" ]]; then
  echo "ERROR: --bench-bin must not be empty" >&2
  exit 2
fi
if [[ "$SCALE" != "full" && "$SCALE" != "quick" ]]; then
  echo "ERROR: --scale must be 'full' or 'quick' (got '$SCALE')" >&2
  exit 2
fi

validate_uint PORT "--port / RATATA_DOCKER_PORT" 1 65535
validate_uint TARGET_EPS "--target-eps / RATATA_TARGET_EPS" 1
validate_uint WARMUP_SECS "--warmup-secs / RATATA_WARMUP_SECS" 0
validate_uint DURATION_SECS "--duration-secs / RATATA_DURATION_SECS" 1
validate_uint MAX_RSS_BYTES "--max-rss-bytes / RATATA_MAX_RSS_BYTES" 1

cleanup() {
  if [ "$CLEANED_UP" -eq 1 ]; then
    return 0
  fi
  CLEANED_UP=1
  trap - EXIT INT TERM
  if [ "$CONTAINER_STARTED" -eq 1 ]; then
    docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  fi
  if [[ -n "$TEMP_DATA_DIR" && -d "$TEMP_DATA_DIR" ]]; then
    rm -rf "$TEMP_DATA_DIR" || true
  fi
}

on_exit() {
  local rc=$?
  cleanup
  exit "$rc"
}

on_sigint() {
  if [[ -n "$BENCH_PID" ]]; then
    # POSIX non-interactive `&` children inherit SIG_IGN for SIGINT; send SIGTERM
    # so both `ratata-bench` (which traps SIGTERM cleanly) and child helpers exit promptly.
    kill -TERM "$BENCH_PID" 2>/dev/null || true
    wait "$BENCH_PID" 2>/dev/null || true
    BENCH_PID=""
  fi
  cleanup
  exit 130
}

on_sigterm() {
  if [[ -n "$BENCH_PID" ]]; then
    kill -TERM "$BENCH_PID" 2>/dev/null || true
    wait "$BENCH_PID" 2>/dev/null || true
    BENCH_PID=""
  fi
  cleanup
  exit 143
}

trap on_exit EXIT
trap on_sigint INT
trap on_sigterm TERM

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: docker CLI not found in PATH" >&2
  exit 1
fi

if [[ ! -x "$BENCH_BIN" ]]; then
  echo "ERROR: ratata-bench binary not found or not executable at: $BENCH_BIN" >&2
  echo "Build it first with: cargo build --release -p ratata-benches --locked" >&2
  exit 1
fi

if [[ -z "$DATA_DIR" ]]; then
  TEMP_DATA_DIR="$(mktemp -d -t ratata-docker-256mb-XXXXXX)"
  chmod 755 "$TEMP_DATA_DIR"
  DATA_DIR="$(cd -- "$TEMP_DATA_DIR" && pwd -P)"
  TEMP_DATA_DIR="$DATA_DIR"
  echo "[1/4] Seeding temporary volume at $DATA_DIR (scale=$SCALE)..."
  SEED_RC=0
  "$BENCH_BIN" seed --scale "$SCALE" --keep-data "$DATA_DIR" &
  BENCH_PID=$!
  wait "$BENCH_PID" || SEED_RC=$?
  BENCH_PID=""
  if [ "$SEED_RC" -ne 0 ]; then
    exit "$SEED_RC"
  fi
else
  if [[ ! -d "$DATA_DIR" ]]; then
    echo "ERROR: --data-dir does not exist or is not a directory: $DATA_DIR" >&2
    exit 1
  fi
  DATA_DIR="$(cd -- "$DATA_DIR" && pwd -P)"
  if [[ ! -f "$DATA_DIR/bench_meta.json" ]]; then
    echo "ERROR: $DATA_DIR/bench_meta.json not found; seed $DATA_DIR first." >&2
    exit 1
  fi
fi

ENC_KEY="$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')"

echo "[2/4] Starting container $CONTAINER_NAME ($IMAGE) with --memory=256m --memory-swap=256m --cpus=1..."
CONTAINER_STARTED=1
docker run -d \
  --name "$CONTAINER_NAME" \
  --memory=256m \
  --memory-swap=256m \
  --cpus=1 \
  -p "127.0.0.1:${PORT}:8080" \
  -v "${DATA_DIR}:/data" \
  -e MIMALLOC_PURGE_DELAY=100 \
  -e RATATA_BIND=0.0.0.0:8080 \
  -e RATATA_DATA_DIR=/data \
  -e RATATA_ADMIN_EMAIL=bench@ratata.local \
  -e RATATA_ADMIN_PASSWORD=bench-password-12345 \
  -e RATATA_ENCRYPTION_KEY="$ENC_KEY" \
  -e RUST_LOG=warn \
  "$IMAGE" serve >/dev/null

CONTAINER_ID=""
if CID_RAW="$(docker inspect --format '{{.Id}}' "$CONTAINER_NAME" 2>/dev/null)"; then
  CONTAINER_ID="$(printf '%s' "$CID_RAW" | tr -d '[:space:]')"
fi
CONTAINER_PID=""
if PID_RAW="$(docker inspect --format '{{.State.Pid}}' "$CONTAINER_NAME" 2>/dev/null)"; then
  CONTAINER_PID="$(printf '%s' "$PID_RAW" | tr -d '[:space:]')"
fi

SAVED_CGROUP_V2_REL=""
SAVED_CGROUP_V1_REL=""
if [[ "$CONTAINER_PID" =~ ^[1-9][0123456789]*$ && -r "/proc/${CONTAINER_PID}/cgroup" ]]; then
  SAVED_CGROUP_V2_REL="$(awk -F: '$1 == "0" && $2 == "" { print $3; exit }' "/proc/${CONTAINER_PID}/cgroup" 2>/dev/null || true)"
  SAVED_CGROUP_V1_REL="$(awk -F: '("," $2 ",") ~ /,memory,/ { print $3; exit }' "/proc/${CONTAINER_PID}/cgroup" 2>/dev/null || true)"
fi

echo "[3/4] Running ratata-bench burst against http://127.0.0.1:${PORT}..."
BURST_ARGS=(
  burst
  --scale "$SCALE"
  --data-dir "$DATA_DIR"
  --server-url "http://127.0.0.1:${PORT}"
  --target-eps "$TARGET_EPS"
  --warmup-secs "$WARMUP_SECS"
  --duration-secs "$DURATION_SECS"
  --max-rss-bytes "$MAX_RSS_BYTES"
)
if [[ "$CONTAINER_PID" =~ ^[1-9][0123456789]*$ && -r "/proc/${CONTAINER_PID}/status" ]]; then
  BURST_ARGS+=(--server-pid "$CONTAINER_PID")
fi
if [[ -n "$REPORT_JSON" ]]; then
  BURST_ARGS+=(--report-json "$REPORT_JSON")
fi
if [[ -n "$REPORT_MD" ]]; then
  BURST_ARGS+=(--report-md "$REPORT_MD")
fi

BENCH_RC=0
"$BENCH_BIN" "${BURST_ARGS[@]}" &
BENCH_PID=$!
wait "$BENCH_PID" || BENCH_RC=$?
BENCH_PID=""

echo "[4/4] Reading Docker cgroup memory.peak & OOM status..."
OOM_KILLED=""
if OOM_RAW="$(docker inspect --format '{{.State.OOMKilled}}' "$CONTAINER_NAME" 2>/dev/null)"; then
  OOM_KILLED="$(printf '%s' "$OOM_RAW" | tr -d '[:space:]')"
fi
DOCKER_STATS="$(docker stats --no-stream --format '{{.MemUsage}} ({{.MemPerc}})' "$CONTAINER_NAME" 2>/dev/null || echo "n/a")"
CGROUP_PEAK_BYTES="$(resolve_cgroup_peak_bytes "$CONTAINER_PID" "$CONTAINER_ID" "$SAVED_CGROUP_V2_REL" "$SAVED_CGROUP_V1_REL" || true)"

echo "Container OOMKilled : ${OOM_KILLED:-<unreadable>}"
echo "Container MemUsage  : $DOCKER_STATS"

if [[ "$OOM_KILLED" != "false" ]]; then
  echo "FAIL: container OOMKilled must be exact 'false' (got '${OOM_KILLED:-<empty>}')" >&2
  exit 1
fi

if [[ ! "$CGROUP_PEAK_BYTES" =~ ^[1-9][0123456789]*$ ]] || [ "${#CGROUP_PEAK_BYTES}" -gt 18 ]; then
  echo "FAIL: could not read valid positive cgroup memory.peak (got '${CGROUP_PEAK_BYTES:-<empty>}'); refusing to pass unverified RAM SLA" >&2
  exit 1
fi

PEAK_MIB="$(awk -v b="$CGROUP_PEAK_BYTES" 'BEGIN { printf "%.2f", b / 1048576.0 }')"
LIMIT_MIB="$(awk -v b="$MAX_RSS_BYTES" 'BEGIN { printf "%.2f", b / 1048576.0 }')"
echo "Container cgroup memory.peak: ${PEAK_MIB} MiB (${CGROUP_PEAK_BYTES} B, limit < ${LIMIT_MIB} MiB)"

if [ "$CGROUP_PEAK_BYTES" -ge "$MAX_RSS_BYTES" ]; then
  echo "FAIL: cgroup memory.peak (${CGROUP_PEAK_BYTES} B) >= ceiling (${MAX_RSS_BYTES} B)" >&2
  exit 1
fi

exit "$BENCH_RC"
