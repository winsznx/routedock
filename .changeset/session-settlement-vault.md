---
"@routedock/routedock": patch
---

Providers now choose the agent vault for `session_settled` per session (#821). `MppSessionClient` accepts `SessionOptions.settlementVault` and sends a payer-signed binding of the network, channel and vault on the session-open credential. The provider verifies that binding against the session payer and simulates `allowlist_sub_cap(payee)` before recording, skipping with a debug log when the session names no vault, the signature is invalid, or the payee is not allowlisted. `vaultSettlement.contract` is now an explicit single-tenant override used only when a session names no vault, and `SettlementAlreadyRecorded` (error code 17) is treated as idempotent success.
