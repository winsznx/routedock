---
"@routedock/routedock": patch
---

Seed `currentCumulative`, `reservedCumulative`, and `SessionStats.resumedCumulative` at `openSession` time when `options.store` is provided so resumed sessions report and close with the stored cumulative even before signing a new voucher.
