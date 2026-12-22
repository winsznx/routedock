---
"@routedock/routedock": patch
---

Stop in-flight HTTP voucher requests on `SessionHandle.close()`, guard `createGuardedCredential` against signing or charging spend after `close()`, and snapshot `currentCumulative` once per `close()` settlement so `prepare_commitment`, the `DELETE` payload, and `totalPaid` never diverge ([#810](https://github.com/winsznx/routedock/issues/810)).
