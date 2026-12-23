---
'@routedock/routedock': patch
---

Protect verified provider identity: migration `010` resets `providers.verified` to false when a non-admin changes `base_url`, `payee`, `network` or the manifest of a verified row, and `registerProvider` now warns when its write will drop verification. Add pgTAP tests for the guard and run `supabase/tests/*.sql` in CI (#807).
