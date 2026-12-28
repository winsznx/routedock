-- ─── In-flight settlement deduplication (#832) ───────────────────────────────
--
-- The original idempotency store only records *completed* settlements. A retry
-- that arrives while the first request is still waiting on the ledger misses
-- the cache, races to settle, and receives a 402 — even though the payment
-- succeeded and the first request will record it moments later.
--
-- This migration adds a `pending` state to the `settlements` table and a
-- Postgres function that atomically grants one caller the in-flight claim for a
-- key. Any subsequent caller that calls `begin_settlement_claim` while the
-- claim is live gets back NULL (not an owner). The owning caller must either
-- write the completed record via `upsert` (migration 003) or call
-- `release_settlement_claim` to drop the claim so a corrected retry can proceed.
--
-- A `claimed_until` column gives every claim a TTL. After expiry any caller
-- can take over — a crashed isolate can never permanently block a payment.
-- The TTL is supplied by the SDK (`IN_FLIGHT_CLAIM_TTL_MS`; default 30 s).

ALTER TABLE settlements
  ADD COLUMN IF NOT EXISTS status       TEXT        NOT NULL DEFAULT 'settled'
                                                    CHECK (status IN ('pending', 'settled')),
  ADD COLUMN IF NOT EXISTS claimed_until TIMESTAMPTZ;

-- Callers that hold a claim must release or complete it before this index can
-- satisfy uniqueness; it also lets the cleanup sweep target expired claims.
CREATE INDEX IF NOT EXISTS idx_settlements_claimed_until
  ON settlements (claimed_until)
  WHERE status = 'pending';

-- ──────────────────────────────────────────────────────────────────────────────
-- begin_settlement_claim(p_key, p_ttl_ms)
--
-- Atomically insert a pending claim or take over an expired one.
-- Returns TRUE when the caller owns the claim, FALSE otherwise.
--
-- A completed record (`status = 'settled'`) is never replaced — the caller
-- should re-read with `SELECT` and replay the finished result.
-- ──────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION begin_settlement_claim(p_key text, p_ttl_ms integer)
RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  v_now TIMESTAMPTZ := now();
  v_until TIMESTAMPTZ := v_now + (p_ttl_ms || ' milliseconds')::interval;
  v_rows integer;
BEGIN
  -- Try to insert a fresh pending row (key not yet seen).
  INSERT INTO settlements (key, status, claimed_until, tx_hash, headers, created_at)
  VALUES (p_key, 'pending', v_until, NULL, NULL, v_now)
  ON CONFLICT (key) DO UPDATE
    SET status        = 'pending',
        claimed_until = v_until
    -- Only take over when the existing row is an *expired* pending claim.
    -- A settled row or a live pending claim must never be overwritten here.
    WHERE settlements.status = 'pending'
      AND settlements.claimed_until IS NOT NULL
      AND settlements.claimed_until < v_now;

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END;
$$;

-- ──────────────────────────────────────────────────────────────────────────────
-- release_settlement_claim(p_key)
--
-- Drop a pending claim so a corrected retry can proceed. No-op when the row
-- has already been completed or the key does not exist.
-- ──────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION release_settlement_claim(p_key text)
RETURNS void
LANGUAGE sql
AS $$
  DELETE FROM settlements WHERE key = p_key AND status = 'pending';
$$;

-- Restrict execution to the service role only.
REVOKE EXECUTE ON FUNCTION begin_settlement_claim(text, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION begin_settlement_claim(text, integer) FROM anon;
REVOKE EXECUTE ON FUNCTION begin_settlement_claim(text, integer) FROM authenticated;
GRANT  EXECUTE ON FUNCTION begin_settlement_claim(text, integer) TO service_role;

REVOKE EXECUTE ON FUNCTION release_settlement_claim(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION release_settlement_claim(text) FROM anon;
REVOKE EXECUTE ON FUNCTION release_settlement_claim(text) FROM authenticated;
GRANT  EXECUTE ON FUNCTION release_settlement_claim(text) TO service_role;
