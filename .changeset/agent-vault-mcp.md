---
"@routedock/routedock": patch
"@routedock/mcp-server": patch
---

Add AgentVault custody to the MCP server and typed vault policy failures:
- Map every AgentVault refusal code (`payee`, `lifetime`, `invalid amount`, `unauthorized function`, `storage migration`) to a stable `vault_*` reason in `RouteDockPolicyRejectError`, and clamp `AgentVaultStellarScheme` `maxTimeoutSeconds` to 300 seconds.
- Add the read-only `RouteDockClient.custodyMode` getter.
- Configure `ROUTEDOCK_VAULT_CONTRACT` and `ROUTEDOCK_AGENT_SECRET` together in the MCP server so `pay_for_data` pays from the vault; the wallet only pays fees. Vault policy rejections return a "vault refused" tool error that says not to retry, and `open_session` / `stream_session` return a tool error in vault custody.
