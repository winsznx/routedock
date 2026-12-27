---
"@routedock/routedock": patch
---

Log a warning in `registerProvider` when a manifest update targets a currently verified provider, noting that the database guard (migration `011_invalidate_verified_provider_changes.sql`) will clear `providers.verified` until an operator re-verifies it (#807).
