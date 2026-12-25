---
"@routedock/routedock": patch
---

Express and Fastify `mpp-session` providers now accept the same `sessionStore` option as Hono, so the last verified voucher record and mppx's cumulative entry survive restarts and are shared across instances (#812). DELETE uses one shared close decision on all three adapters: it refuses a close below the highest verified voucher with HTTP 409, refuses a positive client-supplied amount when no verified record or stored cumulative exists, and otherwise closes at the higher of the stored record and the client body, preferring the provider's verified signature. The README documents the durable Express and Fastify wiring and no longer describes voucher state as closure-only.
