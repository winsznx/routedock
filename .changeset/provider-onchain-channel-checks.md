---
"@routedock/routedock": minor
---

mpp-session providers now turn on `@stellar/mpp`'s on-chain channel check through a new `channelStateCheck` option, so vouchers above the channel balance or past the close-effective ledger get 402.

The check is enabled by default on mainnet, so upgrading turns it on with no config change; pass `channelStateCheck: { enabled: false }` to opt out. It fails closed: if the state read fails, the voucher gets 402 and the route does not run, so an RPC outage means a 402 on every paid request. A new `rpcUrl` option (Hono, Express, Fastify and `reconcileAbandonedSessions`) points the state check and every close RouteDock broadcasts at your own Soroban RPC instead of `@stellar/mpp`'s public default.

A detected refund dispute fires `onDisputeDetected` and closes the channel with the highest verified voucher, falling back to an `onOrphaned` flag with the new `'dispute'` reason. This happens once per channel, so later vouchers don't rebroadcast the close or re-flag the session. Every RouteDock close (DELETE, dispute, and the reconciler when given `store`) now writes `stellar:channel:closed:<channel>` so later vouchers are rejected.
