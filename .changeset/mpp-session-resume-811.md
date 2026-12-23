---
'@routedock/routedock': patch
---

Resume orphaned MPP sessions reliably. Add the `onSessionResumed(channelId, info)` callback to the Express, Fastify and Hono integrations (fires once when a verified voucher arrives after an orphan flag), persist the orphan flag with the voucher record, and teardown an already-closed channel close idempotently with a typed 200 body. `reconcileAbandonedSessions` now takes `minIdleMs` (default 10 minutes) and skips `closing` rows updated more recently, so a resumed session is not closed mid-stream (#811).
