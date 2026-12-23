-- ─── Settlement claim (pending settlement) ────────────────────
--
-- A payment retry can arrive while the first settlement is still waiting on
-- the ledger. Without an in-flight marker the retry misses the store, settles
-- again, fails, and answers 402 for a payment that is about to succeed.
--
-- `begin_settlement` atomically inserts a pending row or takes over one whose
-- claim TTL has lapsed, so exactly one caller owns a given payment key. A
-- completed settlement (`status = 'settled'`) is never claimable. A crashed
-- isolate's claim expires and can be recovered by a later request.

ALTER TABLE settlements
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'settled';

ALTER TABLE settlements
  ADD COLUMN IF NOT EXISTS claim_expires_at TIMESTAMPTZ;

-- Existing settlement replay counter must not touch an in-flight claim.
CREATE OR REPLACE FUNCTION claim_settlement_replay(p_key text)
RETURNS integer
LANGUAGE sql
AS $$
  UPDATE settlements
  SET replay_count = replay_count + 1
  WHERE key = p_key AND status = 'settled'
  RETURNING replay_count;
$$;

CREATE OR REPLACE FUNCTION begin_settlement(p_key text, p_ttl_ms integer)
RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_rows integer;
BEGIN
  IF p_ttl_ms <= 0 THEN
    RAISE EXCEPTION 'p_ttl_ms must be positive';
  END IF;

  INSERT INTO settlements (key, tx_hash, headers, created_at, status, claim_expires_at)
  VALUES (p_key, NULL, NULL, v_now, 'pending', v_now + (p_ttl_ms * interval '1 millisecond'))
  ON CONFLICT (key) DO UPDATE
    SET status = 'pending',
        claim_expires_at = EXCLUDED.claim_expires_at,
        created_at = v_now,
        tx_hash = NULL,
        headers = NULL,
        replay_count = 0
    WHERE settlements.status = 'pending'
      AND (settlements.claim_expires_at IS NULL OR settlements.claim_expires_at <= v_now);

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END;
$$;

CREATE OR REPLACE FUNCTION release_settlement(p_key text)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  DELETE FROM settlements
  WHERE key = p_key AND status = 'pending';
END;
$$;

REVOKE EXECUTE ON FUNCTION claim_settlement_replay(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION claim_settlement_replay(text) FROM anon;
REVOKE EXECUTE ON FUNCTION claim_settlement_replay(text) FROM authenticated;
GRANT EXECUTE ON FUNCTION claim_settlement_replay(text) TO service_role;

REVOKE EXECUTE ON FUNCTION begin_settlement(text, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION begin_settlement(text, integer) FROM anon;
REVOKE EXECUTE ON FUNCTION begin_settlement(text, integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION begin_settlement(text, integer) TO service_role;

REVOKE EXECUTE ON FUNCTION release_settlement(text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION release_settlement(text) FROM anon;
REVOKE EXECUTE ON FUNCTION release_settlement(text) FROM authenticated;
GRANT EXECUTE ON FUNCTION release_settlement(text) TO service_role;
