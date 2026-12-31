#!/usr/bin/env bash
# HavenWorld — k6 load test runner (Oracle VM)
#
# Runs every load test into a run-scoped results directory and fails closed if
# any test exits nonzero or its k6 JSON outcome is missing/invalid. The workflow
# passes a unique RUN_ID per GitHub Actions run so artifacts cannot mix runs.
#
# Environment overrides (used by tests and the workflow):
#   APP_DIR                  app root (default /opt/havenworld)
#   RESULTS_DIR              results root (default $APP_DIR/load-test-results)
#   RUN_ID                   run identifier (default UTC timestamp + PID)
#   K6_BIN                   k6 executable (default k6)
#   LOAD_TESTS_DIR           load-tests directory (default $APP_DIR/load-tests)
#   LOAD_TEST_KEEP_DAYS      prune run dirs older than this (default 30; 0 disables)
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/havenworld}"
RESULTS_ROOT="${RESULTS_DIR:-${RESULTS_ROOT:-$APP_DIR/load-test-results}}"
RUN_ID="${RUN_ID:-$(date -u +%Y%m%dT%H%M%SZ)-$$}"
K6_BIN="${K6_BIN:-k6}"
LOAD_TESTS_DIR="${LOAD_TESTS_DIR:-$APP_DIR/load-tests}"
KEEP_DAYS="${LOAD_TEST_KEEP_DAYS:-30}"

case "$RUN_ID" in
  ""|.|..|*/*)
    echo "Invalid RUN_ID: $RUN_ID" >&2
    exit 2
    ;;
esac

RUN_DIR="$RESULTS_ROOT/$RUN_ID"
if [ -e "$RUN_DIR" ] && [ -n "$(ls -A "$RUN_DIR" 2>/dev/null)" ]; then
  echo "Run ID already has results: $RUN_DIR" >&2
  exit 2
fi
mkdir -p "$RUN_DIR"

# Prune runs older than the retention window, but never the current run.
if [ "$KEEP_DAYS" -gt 0 ] 2>/dev/null; then
  find "$RESULTS_ROOT" -mindepth 1 -maxdepth 1 -type d \
    ! -path "$RUN_DIR" -mtime +"$KEEP_DAYS" -exec rm -rf {} + 2>/dev/null || true
fi

ok=0
fail=0

run_test() {
  local label="$1"
  local script="$2"
  local extra="${3:-}"
  local out="$RUN_DIR/$label.json"
  local log="$RUN_DIR/$label.stdout"
  local k6_rc=0

  echo ""
  echo "==> Running: $label"
  # shellcheck disable=SC2086
  if "$K6_BIN" run $extra --out "json=$out" "$LOAD_TESTS_DIR/$script" >"$log" 2>&1; then
    k6_rc=0
  else
    k6_rc=$?
  fi
  cat "$log" || true

  if [ "$k6_rc" -ne 0 ]; then
    fail=$((fail + 1))
    echo "    FAIL: $label (k6 exit $k6_rc; see $log)"
    return
  fi

  if [ ! -s "$out" ]; then
    fail=$((fail + 1))
    echo "    FAIL: $label (missing or empty outcome: $out)"
    return
  fi

  # k6 JSON output is newline-delimited JSON. Validate it when python3 is
  # available so an empty/non-JSON file is not mistaken for a good result.
  if command -v python3 >/dev/null 2>&1; then
    if ! python3 - "$out" <<'PY'
import json
import sys

path = sys.argv[1]
with open(path, encoding="utf-8") as fh:
    lines = [line for line in fh if line.strip()]
if not lines:
    sys.exit(2)
for line in lines:
    json.loads(line)
PY
    then
      fail=$((fail + 1))
      echo "    FAIL: $label (outcome is not valid NDJSON: $out)"
      return
    fi
  fi

  ok=$((ok + 1))
  echo "    PASS: $label"
}

run_test "ws-concurrent"      "ws-concurrent.js" ""
run_test "api-auth"           "api-auth.js" "-e BASE_URL=http://localhost:3000"
run_test "fishing-concurrent" "fishing-concurrent.js" ""

echo ""
echo "Load test summary: ${ok} passed, ${fail} failed"
echo "Results in: $RUN_DIR"

if [ "$fail" -gt 0 ]; then
  exit 1
fi
