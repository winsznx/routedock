---
"@routedock/routedock": patch
---

Fix docs examples to mount RouteDock middleware at the app root (`app.use(routedock({` instead of `app.use('/price', routedock({`). Clients fetch `/.well-known/routedock.json` from the provider origin, so mounting under a path like `/price` breaks discovery and causes every `client.pay()` to fail with `RouteDockManifestError`.
