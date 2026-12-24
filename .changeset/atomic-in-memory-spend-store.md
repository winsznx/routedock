---
"@routedock/routedock": patch
---

Implement atomic `InMemorySpendStore.update()` so multiple `RouteDockClient` instances sharing one store cannot drop concurrent updates, and retain a per-`(network, wallet)` default `InMemorySpendStore` across `useRouteDockClient` rebuilds so rerenders preserve the daily spend accumulator.
