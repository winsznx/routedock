---
"@routedock/routedock": patch
---

Treat a successful HTTP response with no payment challenge as unpaid in both payment clients. `X402Client` and `MppChargeClient` now set `paid: false` and return amount `0` when a 2xx answers without signing a payment, and `RouteDockClient.pay()` releases the spend reservation whenever `paid` is `false` — even if a payment-receipt header sets `txHash`. Non-JSON free responses (text, CSV, HTML) are returned as text with `contentType`. Fixes #817.
