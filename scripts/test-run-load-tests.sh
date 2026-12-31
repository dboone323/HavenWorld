#!/usr/bin/env bash
# Regression tests for scripts/run-load-tests.sh (fail-closed, run-scoped).
# Uses harmless fake k6 fixtures only; no network, Docker, or live load tests.
set -euo pipefail

SCRIPT="${SCRIPT:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/run-load-tests.sh}"
PASS_COUNT=0
FAIL_COUNT=0
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/load-runner-test.XXXXXX")"
RC=0

cleanup() { rm -rf "$TMP_ROOT"; }
trap cleanup EXIT

pass() { PASS_COUNT=$((PASS_COUNT + 1)); printf 'PASS: %s\n' "$*"; }
fail() { FAIL_COUNT=$((FAIL_COUNT + 1)); printf 'FAIL: %s\n' "$*"; }

make_fixture() {
  local root="$1"
  local name
  mkdir -p "$root/app/load-tests" "$root/bin"
  for name in ws-concurrent api-auth fishing-concurrent; do
    printf '// fixture\n' > "$root/app/load-tests/$name.js"
  done
  cat > "$root/bin/k6" <<'K6'
#!/usr/bin/env bash
set -u
out=""
original="$*"
fail_match="${FAKE_K6_FAIL:-}"
empty_match="${FAKE_K6_EMPTY:-}"
invalid_match="${FAKE_K6_INVALID:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --out) out="${2#json=}"; shift 2 ;;
    -e) shift 2 ;;
    *) shift ;;
  esac
done
if [ -n "$fail_match" ] && [[ "$original" == *"$fail_match"* ]]; then
  echo "fake k6: intentional failure for $fail_match" >&2
  exit 99
fi
if [ -n "$out" ]; then
  if [ -n "$invalid_match" ] && [[ "$original" == *"$invalid_match"* ]]; then
    printf 'not-json\n' > "$out"
  elif [ -n "$empty_match" ] && [[ "$original" == *"$empty_match"* ]]; then
    : > "$out"
  else
    printf '{"type":"Metric","metric":"fake","timestamp":0}\n{"type":"Point","metric":"fake","data":{"value":1}}\n' > "$out"
  fi
fi
exit 0
K6
  chmod +x "$root/bin/k6"
}

run_case() {
  local name="$1"
  local fail="$2"
  local empty="$3"
  local invalid="$4"
  local results_root="$5"
  local run_id="$6"
  local app="$TMP_ROOT/$name/app"
  local log="$TMP_ROOT/$name.log"

  make_fixture "$app"
  set +e
  env \
    APP_DIR="$app/app" \
    RESULTS_DIR="$results_root" \
    RUN_ID="$run_id" \
    K6_BIN="$app/bin/k6" \
    FAKE_K6_FAIL="$fail" \
    FAKE_K6_EMPTY="$empty" \
    FAKE_K6_INVALID="$invalid" \
    "$SCRIPT" >"$log" 2>&1
  RC=$?
  set -e
}

assert_rc() {
  local expected="$1"
  if [ "$RC" -ne "$expected" ]; then
    fail "expected exit $expected, got $RC"
    tail -n 40 "$TMP_ROOT/$name.log" || true
    return 1
  fi
  return 0
}

assert_log() {
  local pattern="$1"
  if ! grep -q -- "$pattern" "$TMP_ROOT/$name.log"; then
    fail "log does not contain /$pattern/"
    tail -n 40 "$TMP_ROOT/$name.log" || true
    return 1
  fi
  return 0
}

assert_json_count() {
  local dir="$1"
  local expected="$2"
  local actual
  actual=$(find "$dir" -maxdepth 1 -name '*.json' -type f 2>/dev/null | wc -l | tr -d ' ')
  if [ "$actual" -ne "$expected" ]; then
    fail "expected $expected JSON files in $dir, got $actual"
    return 1
  fi
  return 0
}

assert_json_absent() {
  local path="$1"
  if [ -e "$path" ]; then
    fail "unexpected file exists: $path"
    return 1
  fi
  return 0
}

assert_no_flat_json() {
  local root="$1"
  if find "$root" -maxdepth 1 -name '*.json' -print -quit | grep -q .; then
    fail "JSON leaked to the results root: $root"
    return 1
  fi
  return 0
}

# 1. Healthy run: exit 0, three valid outcomes, all under RUN_ID.
name="success"
results_root="$TMP_ROOT/success-results"
run_case "$name" "" "" "" "$results_root" "run-$name"
if assert_rc 0 && assert_log "3 passed, 0 failed" && \
   assert_json_count "$results_root/run-$name" 3 && assert_no_flat_json "$results_root"; then
  pass "success: exits 0 with three run-scoped outcomes"
fi

# 2. k6 nonzero exit: must fail and must not count the test as passed.
name="k6-failure"
results_root="$TMP_ROOT/failure-results"
run_case "$name" "api-auth" "" "" "$results_root" "run-$name"
if assert_rc 1 && assert_log "2 passed, 1 failed" && \
   assert_json_count "$results_root/run-$name" 2 && \
   assert_json_absent "$results_root/run-$name/api-auth.json"; then
  pass "k6-failure: nonzero k6 exit fails the run and omits the outcome"
fi

# 3. k6 exits 0 but writes no outcome: must still fail (missing outcome).
name="empty-outcome"
results_root="$TMP_ROOT/empty-results"
run_case "$name" "" "api-auth" "" "$results_root" "run-$name"
if assert_rc 1 && assert_log "missing or empty outcome" && \
   [ ! -s "$results_root/run-$name/api-auth.json" ]; then
  pass "empty-outcome: empty outcome is rejected even when k6 exits 0"
fi

# 4. Run isolation: a failed later run must not overwrite or mix with an
#    earlier successful run, and results must not leak to the results root.
results_root="$TMP_ROOT/isolation-results"
name="iso-a"
run_case "$name" "" "" "" "$results_root" "run-a"
iso_a_ok=0
if assert_rc 0 && assert_json_count "$results_root/run-a" 3; then
  iso_a_ok=1
fi

name="iso-b"
run_case "$name" "ws-concurrent" "" "" "$results_root" "run-b"
iso_b_ok=0
if assert_rc 1 && assert_json_count "$results_root/run-b" 2 && \
   assert_json_absent "$results_root/run-b/ws-concurrent.json"; then
  iso_b_ok=1
fi

if [ "$iso_a_ok" -eq 1 ] && [ "$iso_b_ok" -eq 1 ] && \
   assert_json_count "$results_root/run-a" 3 && assert_no_flat_json "$results_root"; then
  pass "isolation: earlier results intact, failed run isolated, no flat JSON"
fi

# 5. k6 exits 0 but writes malformed JSON: must still fail (invalid outcome).
name="invalid-json"
results_root="$TMP_ROOT/invalid-results"
run_case "$name" "" "" "api-auth" "$results_root" "run-$name"
if assert_rc 1 && assert_log "not valid NDJSON" && [ -s "$results_root/run-$name/api-auth.json" ]; then
  pass "invalid-json: malformed outcome is rejected"
fi

echo ""
echo "Load runner regression tests: $PASS_COUNT passed, $FAIL_COUNT failed"
[ "$FAIL_COUNT" -eq 0 ]
