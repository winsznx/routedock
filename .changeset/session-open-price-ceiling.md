---
"@routedock/routedock": patch
"@routedock/mcp-server": patch
---

Sessions now require an explicit per-voucher price ceiling (issue #822). `RouteDockClient.openSession()` accepts `SessionOptions.maxRate` and rejects with `RouteDockPolicyRejectError('max_rate_exceeded')` before opening a channel or signing a voucher when the manifest rate is above it; a malformed ceiling rejects with `max_amount_invalid`. `SessionStats.rate` exposes the active per-voucher price.

The MCP `open_session` tool now requires a positive `max_rate` decimal string, forwards it as `maxRate` alongside the registered `expectedPayee`, rejects a provider rate above the ceiling without opening a channel, and returns `rate`. `stream_session` now reports `rate`, `spent_this_call`, and `total_spent` on both success and partial-failure results.
