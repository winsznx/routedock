-- ─── Distinguish refunded sessions from settled ones ──────────
--
-- SessionReconciler used to mark every channel that was already closed
-- on-chain as `closed`, even when the funder had reclaimed the deposit and the
-- provider was never paid. `public_dashboard_stats.total_settled` summed every
-- `closed` row, so refunds were reported as settled revenue.
--
-- Add a terminal `refunded` status for channels whose deposit went back to the
-- funder, and count only confirmed settlements (status closed plus a recorded
-- settlement transaction hash) in the dashboard total. The migration is
-- idempotent so `scripts/check-migrations.sh --reapply-new` can run it twice.

ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_status_check;
ALTER TABLE sessions
  ADD CONSTRAINT sessions_status_check
  CHECK (status IN ('open', 'closing', 'closed', 'failed', 'refunded'));

CREATE OR REPLACE VIEW public_dashboard_stats AS
  SELECT
    agg.active_sessions,
    agg.open_vouchers,
    agg.total_settled,
    latest.settlement_tx_hash AS last_settlement_tx_hash,
    latest.updated_at         AS last_settlement_at
  FROM (
    SELECT
      COUNT(*) FILTER (WHERE status = 'open')                                    AS active_sessions,
      COALESCE(SUM(voucher_count) FILTER (WHERE status = 'open'), 0)             AS open_vouchers,
      COALESCE(SUM(cumulative_amount) FILTER (
        WHERE status = 'closed' AND settlement_tx_hash IS NOT NULL
      ), 0)::text AS total_settled
    FROM sessions
  ) agg
  LEFT JOIN LATERAL (
    SELECT settlement_tx_hash, updated_at
    FROM sessions
    WHERE status = 'closed' AND settlement_tx_hash IS NOT NULL
    ORDER BY updated_at DESC
    LIMIT 1
  ) latest ON true;

REVOKE ALL ON public_dashboard_stats FROM anon, authenticated;
GRANT SELECT ON public_dashboard_stats TO anon, authenticated;
