---
"@routedock/routedock": patch
---

`hexToBytes` now throws on a character outside `[0-9a-fA-F]` instead of silently decoding it to a wrong byte.
