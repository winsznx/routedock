---
'@routedock/routedock': patch
'@routedock/mcp-server': patch
---

Preserve settlement proof on non-2xx paid responses. x402 and mpp-charge now throw a non-retryable `RouteDockPaidResponseError` with the settlement tx hash and status when a route returns 4xx/5xx after settling, so the spend-cap reservation is committed instead of rolled back. MCP `pay_for_data` reports `paid: true` with the tx hash and status. A 402 `Payment already used` replay answer is also treated as paid (#809).
