---
"@routedock/mcp-server": patch
---

Read `open_session`'s manifest through the SDK's verified `fetchManifest` with the registered payee bound and compare `initial_deposit` against `min_deposit` in exact stroops. A manifest signed by another key, an unavailable manifest, or a malformed `min_deposit` is rejected with a tool error before endpoint resolution. A `min_deposit` of `0` means no minimum.
