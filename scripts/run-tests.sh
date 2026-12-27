#!/usr/bin/env bash
# Run the whole project test suite:
#   - backend: every service/tests/test_*.py plain-assert script
#   - frontend: vitest (app/) one-shot
# Exit 0 only if everything passes. See library/TEST_PLAN.md.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PY="$ROOT/venv/bin/python"
fail=0
_runner_pid=""

_forward_sig() {
  local sig="$1"
  if [ -n "$_runner_pid" ]; then
    kill -"$sig" "$_runner_pid" 2>/dev/null || true
    wait "$_runner_pid" 2>/dev/null || true
  fi
  trap - "$sig"
  kill -"$sig" "$$"
}
trap '_forward_sig INT' INT
trap '_forward_sig TERM' TERM

echo "──────── Backend (service/tests/*.py) ────────"
if [ ! -x "$PY" ]; then
  echo "✗ venv python not found at $PY"; fail=1
else
  "$PY" "$ROOT/scripts/run_tests_parallel.py" "$ROOT/service/tests" --python "$PY" &
  _runner_pid=$!
  wait "$_runner_pid" || fail=1
  _runner_pid=""
fi

echo "──────── Frontend (vitest, app/) ────────"
if [ -f "$ROOT/app/vitest.config.ts" ] && [ -d "$ROOT/app/node_modules/vitest" ]; then
  ( cd "$ROOT/app" && pnpm test:run ) || fail=1
else
  echo "… vitest not installed yet (run T-TESTKIT); skipping frontend"
fi

echo "─────────────────────────────────────────────"
if [ "$fail" -eq 0 ]; then echo "✅ ALL TESTS PASSED"; else echo "❌ SOME TESTS FAILED"; fi
exit "$fail"
