---
"@routedock/routedock": patch
"@routedock/mcp-server": patch
---

Prevent silent fallback to unbound payments when the provider registry errors, times out, or exceeds 100 verified rows:
- Add `ProviderRegistry.findByOrigin()` returning `{ status: 'listed', record } | { status: 'unlisted' } | { status: 'unavailable', reason }` backed by a targeted Supabase origin query and `OnChainRegistry.listProvidersWithStatus()`, plus `ProviderRegistry.getHealth()`.
- Update MCP `pay_for_data` and `open_session` to cache only definitive (`listed`/`unlisted`) lookups, fail closed when the registry is `unavailable` (with an explicit `ROUTEDOCK_REGISTRY_FAIL_OPEN=true` opt-in), and surface `registry` health in `list_providers` and `get_spend_status`.
