---
"@routedock/routedock": patch
---

Accept a resent mpp-session voucher instead of ending the stream (#833). Since #712 the session client resends the exact voucher it signed when a request fails with a 5xx, a 429 or a dropped connection, but every provider refused it with a 402 because `@stellar/mpp` had already used its challenge. Express, Fastify and Hono now share a guard that remembers the 16 most recently verified vouchers, keyed by a SHA-256 of method, path and the Authorization header. A byte-identical resend within 60 seconds goes to the route again without being verified or recorded again, so the voucher count, the cumulative and `onVoucher` don't change. Each voucher can be resent at most 3 times, and only once after a response for it was delivered. A resend to another path or method, an expired one, and anything that isn't an exact match still get a 402. The state is kept in `sessionStore`, so with a durable store it survives a handler rebuild. A channel close clears it. Tune it with the new `sessionReplay` option.

Vouchers of a `stream({ concurrency })` that reach the provider out of order are now verified in cumulative order instead of ending the stream with a 402. A voucher that arrives early waits up to 2 seconds for the ones below it.
