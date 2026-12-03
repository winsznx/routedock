---
'@routedock/routedock': minor
---

Add an optional `onPolicyReject` callback to `RouteDockClientConfig`, called once for every `RouteDockPolicyRejectError` from `pay()`, `openSession()` and the per-voucher cap check in an open session.

- Payments refused by policy never reach the chain, so this gives an operator one place to record them (an audit log, a budget report). The event carries `reason`, `url`, `operation`, `at`, and `mode`, `amount` and `asset` when known.
- The handler cannot change the outcome: the payment still throws, a returned promise is not awaited, and a throwing or rejecting handler is logged as a warning.
- A voucher rejection that also aborts `openSession()` is reported once.
- Exports `PolicyRejectEvent` and `PolicyRejectHandler`.
