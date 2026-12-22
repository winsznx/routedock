---
"@routedock/routedock": patch
---

Keep the route's request body and response type intact after an MPP payment settles (#830). The Express and Fastify adapters no longer hand the live request stream to mppx, so `express.json()` works mounted before or after `routedock()`, Fastify parses paid `POST` bodies instead of hanging, and raw or multipart uploads reach the route unchanged. A settled `mpp-charge` copies only `Payment-Receipt` onto the response (Express, Fastify and Hono); a replay never re-applies a stored Content-Type, so Fastify no longer answers a paid route with `500 FST_ERR_REP_INVALID_PAYLOAD_TYPE` and Express `res.json()` goes out as `application/json`. The `mpp-session` close reads its JSON body from the stream when no parser ran first.
