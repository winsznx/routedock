---
"@routedock/routedock": patch
---

fix(seenTxStore): prevent 402 for in-flight settlement retries (#832)

A retry that arrives while the first settlement is still running (ledger
confirmation in progress) could slip past the idempotency store, attempt
to settle the same payment a second time, and return 402 — even though
the original payment was about to succeed. The payer then received
`RouteDockPaymentRejectedError` with no tx hash, the daily spend cap
undercounted the real spend, and the provider made an extra on-chain
settle attempt.

**Root cause.** `SeenTxStore` only records *completed* settlements. The
sequence "look up → settle on-chain → write key" leaves a window where
a concurrent retry finds nothing in the store and races the first request
to the ledger.

**Fix.** Add optional `begin(key, ttlMs)` and `release(key)` methods to
the `SeenTxStore` interface. `begin` atomically marks a key as in-flight;
`release` drops a failed claim so a corrected retry can proceed. A new
helper, `runWithSettlementClaim`, gates every settlement path:

- the first request calling `begin` gets `owned` and proceeds to settle;
- a concurrent request finds the claim taken and polls until the owner
  finishes, then receives `replay` (200, cached headers) or `waiting`;
- `waiting` responses carry `503 + Retry-After: 1` so the client
  resends the same signed header rather than signing a new payment;
- on settlement failure the claim is released via `releaseSettlementClaim`
  so the next identical retry re-enters the owner path.

Both primitives are optional. A custom store that only implements
`get`/`set` (or `get`/`set`/`claimReplay`) still compiles unchanged;
`runWithSettlementClaim` returns `fallback` and the handler degrades to
the original check-then-settle order.

**Changes.**

- `SeenTxStore`: add optional `begin` and `release` methods.
- `InMemorySeenTxStore`: implement `begin` and `release` with per-key
  expiry tracking; expired claims can be taken over (crash safety).
- `SupabaseSeenTxStore`: implement `begin` and `release` backed by new
  Postgres functions from migration `010_settlement_in_flight`.
- New migration `010_settlement_in_flight.sql`: adds a `pending` state
  and `claimed_until` column to the `settlements` table; defines
  `begin_settlement_claim(key, ttl_ms)` (atomic insert-or-takeover) and
  `release_settlement_claim(key)` (pending-row delete), both restricted
  to `service_role`.
- New helpers: `runWithSettlementClaim`, `releaseSettlementClaim`
  (exported from `SeenTxStore.ts`).
- New constants: `IN_FLIGHT_CLAIM_TTL_MS` (30 s), `IN_FLIGHT_WAIT_LIMIT_MS`
  (20 s), `IN_FLIGHT_POLL_INTERVAL_MS` (50 ms).
- All four settlement handlers updated: Express x402, Hono x402,
  Hono mpp-charge, Express/Fastify mpp-charge.
- New test file `in-flight-settlement.test.ts` covering `begin`/`release`,
  `runWithSettlementClaim`, and the Express x402 end-to-end scenario
  (two concurrent identical headers → both 200, settle runs once; failed
  settlement releases the claim; retry succeeds).
