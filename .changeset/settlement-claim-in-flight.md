---
"@routedock/routedock": patch
---

Deduplicate a payment retry that arrives while the first settlement is still in flight. `SeenTxStore` gains optional atomic `begin(key, ttlMs)` / `release(key)` claim methods: the first request owns the settlement, and a duplicate waits for the result and replays the same response header instead of settling again and answering 402. If the wait limit passes, the provider answers 503 with `Retry-After`; a failed settlement releases the claim, and an expired claim can be taken over. `InMemorySeenTxStore` and `SupabaseSeenTxStore` implement the claim (new migration `010_settlement_claim.sql`), existing `get`/`set`-only stores keep working, and the Express/Hono x402 and mpp-charge handlers now share one settlement flow.
