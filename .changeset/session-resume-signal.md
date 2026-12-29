---
"@routedock/routedock": minor
---

Emit `onSessionResumed(channelId, info)` once when a flagged `mpp-session` verifies another voucher across Express, Fastify, and Hono (#811), and add `minIdleMs` (default 30 minutes) to `reconcileAbandonedSessions` so recently active `closing` rows are not closed on-chain. Rows with `reconcile_attempts > 0` remain eligible for retries, and `provider-b` now resets `status` to `'open'` and `reconcile_attempts` to `0` on resume.
