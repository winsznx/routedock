#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATIONS_DIR="$ROOT/supabase/migrations"
SEED_FILE="$ROOT/supabase/seed.sql"

: "${DATABASE_URL:?set DATABASE_URL to a disposable Postgres database}"

run_sql() {
  local label="$1"
  shift
  echo "==> $label"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q "$@"
}

bootstrap_supabase() {
  run_sql "Bootstrapping Supabase roles and publication" <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'CREATE ROLE anon NOLOGIN NOINHERIT';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'CREATE ROLE authenticated NOLOGIN NOINHERIT';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    EXECUTE 'CREATE PUBLICATION supabase_realtime';
  END IF;
END
$$;
SQL
}

assert_schema() {
  run_sql "Verifying migration results" <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'tx_log'
  ) THEN
    RAISE EXCEPTION 'tx_log is missing from supabase_realtime';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'sessions'
  ) THEN
    RAISE EXCEPTION 'sessions must not be in supabase_realtime';
  END IF;
  IF to_regclass('public.settlements') IS NULL THEN
    RAISE EXCEPTION 'settlements table is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sessions'
      AND column_name = 'reconcile_attempts'
  ) THEN
    RAISE EXCEPTION 'sessions.reconcile_attempts is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'settlements'
      AND column_name = 'claim_expires_at'
  ) THEN
    RAISE EXCEPTION 'settlements.claim_expires_at is missing';
  END IF;
  IF to_regprocedure('public.begin_settlement(text, integer)') IS NULL THEN
    RAISE EXCEPTION 'begin_settlement(text, integer) is missing';
  END IF;
  IF to_regprocedure('public.release_settlement(text)') IS NULL THEN
    RAISE EXCEPTION 'release_settlement(text) is missing';
  END IF;
END
$$;
SQL

  run_sql "Verifying public_dashboard_stats counts confirmed settlements only" <<'SQL'
DO $$
DECLARE
  baseline numeric;
  updated numeric;
BEGIN
  SELECT total_settled::numeric INTO baseline FROM public_dashboard_stats;

  INSERT INTO sessions (
    channel_id, payee, payer, cumulative_amount, status, channel_contract,
    network, settlement_tx_hash
  )
  VALUES
    ('CMIGRATION_UNCONFIRMED', 'GPAYEE', 'GAGENT', 4.5, 'closed', 'CMIGRATION_UNCONFIRMED', 'testnet', NULL),
    ('CMIGRATION_CONFIRMED', 'GPAYEE', 'GAGENT', 2.5, 'closed', 'CMIGRATION_CONFIRMED', 'testnet', 'tx-confirmed'),
    ('CMIGRATION_REFUNDED', 'GPAYEE', 'GAGENT', 9.0, 'refunded', 'CMIGRATION_REFUNDED', 'testnet', NULL);

  SELECT total_settled::numeric INTO updated FROM public_dashboard_stats;

  DELETE FROM sessions
  WHERE channel_id IN ('CMIGRATION_UNCONFIRMED', 'CMIGRATION_CONFIRMED', 'CMIGRATION_REFUNDED');

  IF updated IS DISTINCT FROM baseline + 2.5 THEN
    RAISE EXCEPTION 'public_dashboard_stats.total_settled expected %, got %',
      baseline + 2.5, updated;
  END IF;
END
$$;
SQL
}

assert_settlement_claim() {
  local key="__routedock_claim_check_$$"
  local out1 out2 owners second reclaimed takeover settled_claim

  run_sql "Verifying settlement claim atomicity" <<SQL
DELETE FROM settlements WHERE key LIKE '__routedock_claim_check_%';
SQL

  # Two truly concurrent claims on one key: exactly one caller may own it.
  out1="$(mktemp)"
  out2="$(mktemp)"
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qtA \
    -c "SELECT pg_sleep(0.05)" \
    -c "SELECT begin_settlement('${key}', 60000)" >"$out1" &
  local p1=$!
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qtA \
    -c "SELECT pg_sleep(0.05)" \
    -c "SELECT begin_settlement('${key}', 60000)" >"$out2" &
  local p2=$!
  wait "$p1"
  wait "$p2"
  owners="$(cat "$out1" "$out2" | grep -c '^t$' || true)"
  rm -f "$out1" "$out2"
  if [[ "$owners" -ne 1 ]]; then
    echo "expected exactly one settlement claim owner, got $owners" >&2
    exit 1
  fi

  second="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qtAc \
    "SELECT begin_settlement('${key}', 60000)")"
  if [[ "$second" != "f" ]]; then
    echo "a live settlement claim was handed to a second caller" >&2
    exit 1
  fi

  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qtAc \
    "SELECT release_settlement('${key}')" >/dev/null
  reclaimed="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qtAc \
    "SELECT begin_settlement('${key}', 60000)")"
  if [[ "$reclaimed" != "t" ]]; then
    echo "release_settlement did not free the claim" >&2
    exit 1
  fi

  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qtAc \
    "SELECT release_settlement('${key}')" >/dev/null
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qtAc \
    "SELECT begin_settlement('${key}', 50)" >/dev/null
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qtAc "SELECT pg_sleep(0.15)" >/dev/null
  takeover="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qtAc \
    "SELECT begin_settlement('${key}', 60000)")"
  if [[ "$takeover" != "t" ]]; then
    echo "an expired settlement claim was not recoverable" >&2
    exit 1
  fi

  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qtAc \
    "INSERT INTO settlements (key, tx_hash, status) VALUES ('${key}_settled', 'tx', 'settled')
     ON CONFLICT (key) DO UPDATE SET status = 'settled', tx_hash = 'tx'" >/dev/null
  settled_claim="$(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qtAc \
    "SELECT begin_settlement('${key}_settled', 60000)")"
  if [[ "$settled_claim" != "f" ]]; then
    echo "a completed settlement was claimable" >&2
    exit 1
  fi

  run_sql "Cleaning up settlement claim checks" <<SQL
DELETE FROM settlements WHERE key LIKE '__routedock_claim_check_%';
SQL
}

apply_all() {
  bootstrap_supabase
  for migration in "$MIGRATIONS_DIR"/*.sql; do
    run_sql "Applying $(basename "$migration")" -f "$migration"
  done
  run_sql "Applying seed.sql" -f "$SEED_FILE"
  assert_schema
  assert_settlement_claim
}

reapply_new() {
  local base="${1:-}"
  if [[ -z "$base" || "$base" =~ ^0+$ ]]; then
    base="$(git rev-parse HEAD~1 2>/dev/null || git rev-parse HEAD)"
  fi
  git rev-parse --verify "$base^{commit}" >/dev/null

  local diff_output migration relative
  diff_output="$(git diff --name-only --diff-filter=A "$base" HEAD -- supabase/migrations)"

  local added=()
  while IFS= read -r relative; do
    if [[ -n "$relative" ]]; then
      added+=("$ROOT/$relative")
    fi
  done <<< "$diff_output"

  bootstrap_supabase
  if (( ${#added[@]} == 0 )); then
    echo "==> No new migration files to re-apply"
  else
    for migration in "${added[@]}"; do
      run_sql "Re-applying $(basename "$migration")" -f "$migration"
    done
  fi
  assert_schema
  assert_settlement_claim
}

case "${1:-}" in
  "")
    apply_all
    ;;
  --reapply-new)
    shift
    reapply_new "${1:-}"
    ;;
  *)
    echo "usage: $0 [--reapply-new BASE_REF]" >&2
    exit 2
    ;;
esac
