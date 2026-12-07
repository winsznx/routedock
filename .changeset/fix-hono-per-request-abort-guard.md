---
"@routedock/routedock": patch
---

Arm the Hono `mpp-session` connection-closed abort guard per verified request instead of once per session, detaching the listener once each response finishes streaming cleanly so mid-response disconnects on later vouchers (and new sessions after DELETE close) are reliably flagged as orphaned while normal completions never trigger false orphan alerts.
