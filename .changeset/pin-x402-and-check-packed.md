---
"@routedock/routedock": patch
---

Pin `@x402/core` and `@x402/stellar` to exact `2.9.0` in `@routedock/routedock` so npm consumers resolve a single `@stellar/stellar-sdk` (`^14.6.1`) copy, and document the Cloudflare Workers `axios` `cache: 'default'` workaround.
