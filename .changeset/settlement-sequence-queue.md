---
"@routedock/routedock": minor
---

Settle concurrent payments without sequence-number collisions (#834). Every submission a provider makes is now queued per source account and network across the whole process: x402 and mpp-charge settlements, mpp-session channel opens and closes, the `SessionReconciler` and the vault `session_settled` record. Concurrent x402 payments through one handler, and an x402 and an mpp-charge middleware sharing the payee key, no longer get a 402 for a valid payment.

New `settlementSigners` option on `routedock()`, `routedockFastify()` and `routedockHono()`: secret keys of funded accounts that submit settlements and pay fees, so N signers settle up to N payments per ledger. Payments still go to the manifest payee, and `payTo` and the signed manifest are unchanged. The x402 requirements list every signer in `extra.facilitatorAddresses`. It defaults to the payee key. Invalid or repeated keys fail at startup with a message that names the position, never the key.

A submission refused because the sequence number was taken is rebuilt on a fresh one and retried. If it still can't be submitted, the response is `503` with `Retry-After`, so the client resends the same signed payment. Invalid payments still get a 402. `settlementRetry` tunes the attempts and the queue timeouts. provider-a reads an optional `STELLAR_SETTLEMENT_SIGNERS` secret.
