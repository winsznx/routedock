---
"@routedock/routedock": patch
---

`routedockHono` now arms the mpp-session abort guard on every verified request instead of only the first one in a session, so a client that drops during a later voucher's response is reported to `onOrphaned` with `reason: 'connection-closed'`. Each listener is removed once its response finishes, so tearing down a completed request can no longer flag a live session.
