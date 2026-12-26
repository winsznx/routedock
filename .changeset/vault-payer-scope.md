---
"@routedock/routedock": patch
---

Agent-vault and Nulth custody modes now treat the vault contract as the payer (#813). In vault modes the configured `wallet` is only the fee payer: the client skips the Horizon trustline check for the fee-payer key, simulates the asset SAC's `balance(vault)` before signing, and throws a typed `RouteDockInsufficientBalanceError` when the vault cannot cover the price (the local spend reservation is not consumed). The local spend cap is keyed on the vault contract rather than the fee-payer key, and `useRouteDockClient`'s default in-memory store is also keyed by the paying account, so agents sharing a fee payer but paying from different vaults keep separate caps and agents sharing a vault share one. Existing vault users get a fresh accumulator under the new payer-based scope key after upgrading. Plain-keypair mode keeps the existing trustline preflight and error text.
