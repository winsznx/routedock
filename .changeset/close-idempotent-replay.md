---
"@routedock/routedock": patch
---

Make MPP session channel closure idempotent across providers. A retried DELETE after a settled close replays the original `closeTxHash` without calling `channelClose` or `onSettled` again, and a DELETE against a channel already closed on-chain returns a typed HTTP 409 (`channel_closed`). `MppSessionClient.close()` treats 409 as terminal, and `SessionReconciler` now uses the shared already-closed detection.
