---
"@routedock/routedock": patch
---

The session reconciler now reads the channel contract before marking an already-closed channel as settled (#820). On an "already closed" close error it simulates the contract's `withdrawn()` getter and looks up the settlement event, recording a confirmed payee settlement as `closed` with `settlement_tx_hash` when the event is available, and a deposit reclaimed by the funder as the new terminal `refunded` status. If the on-chain read fails, the row stays `closing` and follows the existing retry/attempt limit instead of being guessed closed. `ReconciliationStats` gains `refundedCount`, `public_dashboard_stats.total_settled` counts only `status = 'closed' AND settlement_tx_hash IS NOT NULL`, and the dashboard card and sessions table distinguish confirmed settlements and refunds. Migration `010_session_refunded_status.sql` extends the session status check and replaces the stats view idempotently.
