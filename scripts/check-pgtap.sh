#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TESTS_DIR="$ROOT/supabase/tests"

: "${DATABASE_URL:?set DATABASE_URL to a disposable Postgres database with migrations applied}"

shopt -s nullglob
test_files=("$TESTS_DIR"/*.sql)
if (( ${#test_files[@]} == 0 )); then
  echo "No pgTAP test files found in $TESTS_DIR" >&2
  exit 1
fi

for test_file in "${test_files[@]}"; do
  echo "==> Running $(basename "$test_file")"
  output="$(psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -At -f "$test_file" 2>&1)" || {
    printf '%s\n' "$output"
    echo "pgTAP test file failed to run: $(basename "$test_file")" >&2
    exit 1
  }
  printf '%s\n' "$output"

  if grep -qE '^not ok' <<< "$output"; then
    echo "pgTAP assertion failed in $(basename "$test_file")" >&2
    exit 1
  fi
  if grep -qE '^ok ' <<< "$output"; then
    :
  else
    echo "pgTAP test file produced no TAP assertions: $(basename "$test_file")" >&2
    exit 1
  fi
done

echo "==> All pgTAP test files passed"
