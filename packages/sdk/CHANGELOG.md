# @routedock/routedock

## 0.7.0

### Minor Changes

- [#773](https://github.com/winsznx/routedock/pull/773) [`3b472ea`](https://github.com/winsznx/routedock/commit/3b472eae9092765d0e909d481b2d68bd6f4c0d0f) Thanks [@Yerimahjr](https://github.com/Yerimahjr)! - Wire `ProviderRegistry` into the MCP server and fix its correctness gaps ([#762](https://github.com/winsznx/routedock/issues/762)).

  - `ProviderRegistry.listProviders()` queries Supabase and the on-chain registry and merges by normalized origin (Supabase metadata wins), instead of using on-chain only when Supabase is empty. Supabase rows are ordered by `registered_at` with a configurable `limit`, and query failures go to an optional `logger`.
  - `deriveNetwork` / `onChain.network`: only the two public Horizon hosts are inferred; any other Horizon URL must pass `network` instead of silently becoming mainnet.
  - On-chain tags keep only string entries. New `registerOnChain({ secret, endpoint, tags, network })` writes the data entries and refuses values over Stellar's 64-byte limit. `ProviderRecord` gains an optional `assets`.
  - `listProviders({ includeUnverified, tags })`: by default only operator-verified Supabase rows are returned; `includeUnverified` also returns self-registered rows flagged `verified: false` (ordered verified first, then `last_seen_at`), and `tags` filters inside the Supabase query, before the row limit.
  - `estimateCost`, `pay` and `openSession` accept a per-call `expectedPayee` that overrides the client-wide one ([#729](https://github.com/winsznx/routedock/issues/729)), so one agent can bind each provider to its own payee and the payment itself rejects a manifest signed by another key.
  - MCP `list_providers` is backed by the registry (set `ROUTEDOCK_REGISTRY_ACCOUNTS`, with or without Supabase), keeps unverified providers in the listing (flagged `verified: false`) and returns each provider's `payee` and `source`.
  - MCP `pay_for_data` and `open_session` pass the registered payee of a verified, registry-listed origin as the per-call `expectedPayee`, so a manifest signed by a different payee is rejected with `RouteDockSignatureError` before anything is paid or signed, even if the provider serves different manifests per request. Registry lookups are cached for 30 seconds.

### Patch Changes

- [#747](https://github.com/winsznx/routedock/pull/747) [`85d3ec5`](https://github.com/winsznx/routedock/commit/85d3ec583a3b7c3d38105cc4c65b5b2ead1d06d0) Thanks [@Olalolo22](https://github.com/Olalolo22)! - Bind manifest asset tickers to their derived Stellar Asset Contract (SAC) addresses across client payment, session, cost estimation, preflight, trustline, and challenge checks, and support optional `asset_issuer` on manifests and `AssetConfig` ([#711](https://github.com/winsznx/routedock/issues/711)).

- [#759](https://github.com/winsznx/routedock/pull/759) [`4fcb828`](https://github.com/winsznx/routedock/commit/4fcb828a8a9e70319dbd2cd7dc083e0c511802b1) Thanks [@DevScoopee](https://github.com/DevScoopee)! - Key `useRouteDockClient` memoization on every `RouteDockClientConfig` field (`expectedPayee`, `spendCap.endpointCaps`, `spendStore`, `preSignHook`, `logger`, `manifestTimeoutMs`, `retryPolicy` scalars/callbacks, and both `nulth` and `agent-vault` `vault` configurations).

## 0.6.0

### Minor Changes

- [#772](https://github.com/winsznx/routedock/pull/772) [`f52ee74`](https://github.com/winsznx/routedock/commit/f52ee743184fe9955dd3ba2dfa18de4e22d3e85e) Thanks [@Yerimahjr](https://github.com/Yerimahjr)! - Scope the local spend accumulator by network, wallet and asset, and expand `~` in `FileSpendStore` paths ([#763](https://github.com/winsznx/routedock/issues/763)).

  - `RouteDockClient` now passes a scope (`${network}:${walletPublicKey}:${asset}`) to `SpendStore.read`/`write`/`update`. `FileSpendStore` stores one accumulator per scope (`{ version: 2, scopes }`), so clients on different networks or wallets can share one file without sharing a cap. `SpendStore` gains an optional `scope` argument, so custom stores keep compiling; a store that ignores it pools all clients into one cap.
  - `FileSpendStore` validates every scope record, and a legacy single record, with the [#760](https://github.com/winsznx/routedock/issues/760) validators and throws `RouteDockPolicyRejectError('local_spend_state_invalid')` for a malformed one (negative or non-integer total, bad date) instead of resetting the cap. `getSpendStatus()` reads the client's scope.
  - A pre-scope spend file is adopted by the first scope that reads it, so today's total is not lost, and a one-time info line is logged.
  - `new FileSpendStore('~/…')` expands a leading `~` with `os.homedir()` and resolves to an absolute path, exposed as `filePath`. Previously the file landed in a directory literally named `~` under the working directory.
  - Exports `spendScopeKey` and `resolveSpendFilePath`.

### Patch Changes

- [#740](https://github.com/winsznx/routedock/pull/740) [`0b7407c`](https://github.com/winsznx/routedock/commit/0b7407cc93ec166db29a4fe9deba7690656fde35) Thanks [@joydeelish](https://github.com/joydeelish)! - Check maxAmount against the payment manifest before reserving spend and against the unsigned x402 or MPP charge challenge before signing. Pass MCP max_amount directly to pay so provider repricing cannot bypass the per-call limit.

## 0.5.1

### Patch Changes

- [#743](https://github.com/winsznx/routedock/pull/743) [`9f2f5b6`](https://github.com/winsznx/routedock/commit/9f2f5b63df00b1cfd66c201832783bb10875c511) Thanks [@TS-mfon](https://github.com/TS-mfon)! - Honor endpoint-scoped assets in client mode selection, cost estimates, preflight, and payment challenge validation.

## 0.5.0

### Minor Changes

- [#771](https://github.com/winsznx/routedock/pull/771) [`8a3aa4a`](https://github.com/winsznx/routedock/commit/8a3aa4ab15bb2b31ca4a22021dda01daff24b47a) Thanks [@KingDavid9999](https://github.com/KingDavid9999)! - Add `agent-vault` custody mode ([#721](https://github.com/winsznx/routedock/issues/721)). `RouteDockClient` accepts `vault: { mode: 'agent-vault', vaultContract, agentSecret }` and pays x402 endpoints from the AgentVault contract account, signing the auth entry with the agent key as the raw 64-byte signature the vault's `__check_auth` expects (`agentVaultAuthorizeEntry`, `AgentVaultStellarScheme`). Vault policy refusals found while simulating (`[#3](https://github.com/winsznx/routedock/issues/3)` expired, `[#4](https://github.com/winsznx/routedock/issues/4)` daily cap, `[#5](https://github.com/winsznx/routedock/issues/5)` payee not allowed, `[#9](https://github.com/winsznx/routedock/issues/9)` frozen) surface as `RouteDockPolicyRejectError`. `mpp-charge` and sessions are rejected with a clear error in this mode.

- [#774](https://github.com/winsznx/routedock/pull/774) [`06a79e8`](https://github.com/winsznx/routedock/commit/06a79e834df6d46fbfbc9154d77e39cb1abdefb7) Thanks [@Yerimahjr](https://github.com/Yerimahjr)! - `pay()` and `estimateCost()` now throw `RouteDockManifestError` when the manifest declares the request path but not the request method, before mode selection and signing ([#761](https://github.com/winsznx/routedock/issues/761)). Previously the client signed a payment for a method the manifest never advertised, which a payment middleware would settle before the route answered 404.

  The `agent-to-agent` and `inference-agent` examples are fixed accordingly: the manifest declares `POST`, the mock servers register POST routes and read the JSON body the client sends, and both export their app builders (`main()` only runs when the file is executed directly) so a new CI route test can exercise them without funds.

- [#767](https://github.com/winsznx/routedock/pull/767) [`b29fc6b`](https://github.com/winsznx/routedock/commit/b29fc6ba6d951f3b2ebb5a527294a1bfc62998c3) Thanks [@KingDavid9999](https://github.com/KingDavid9999)! - Add `RouteDockClient.getSpendStatus()`, which reports the asset, daily cap, spend so far today, remaining budget and per-endpoint caps from the spend store without making a payment. The read goes through the spend mutex, counts payments in flight, excludes rolled-back ones, and returns `null` caps when no `spendCap` is configured.

### Patch Changes

- [#757](https://github.com/winsznx/routedock/pull/757) [`f020624`](https://github.com/winsznx/routedock/commit/f02062476b308d434e47a175390b664705591d68) Thanks [@DevScoopee](https://github.com/DevScoopee)! - Fix Express provider handlers resolving endpoint-scoped assets from the mount-relative `req.path`, which made middleware mounted with `app.use('/path', routedock(...))` charge an unscoped asset or fail with "No eligible assets". The x402 and mpp-charge handlers now use the full request path (and the same path for idempotency), matching the Hono and Fastify adapters.

- [#766](https://github.com/winsznx/routedock/pull/766) [`29610f0`](https://github.com/winsznx/routedock/commit/29610f0e9644892e61c814549115816c62299742) Thanks [@KingDavid9999](https://github.com/KingDavid9999)! - Fix Express and Fastify `mpp-session` calling `onOrphaned` after every voucher. The disconnect detector now listens on the response `close` event and only flags a response that did not finish, instead of the request `close` event, which Node fires on normal completion.

- [#751](https://github.com/winsznx/routedock/pull/751) [`1a747fb`](https://github.com/winsznx/routedock/commit/1a747fbdd4c4de1415a6a019e3ea701535db17fe) Thanks [@DanbabaJr](https://github.com/DanbabaJr)! - Nulth signer now refuses auth entries whose `signatureExpirationLedger` is outside the session policy (`auth_expiry_out_of_policy`), and `NulthStellarScheme` clamps provider `maxTimeoutSeconds` to 300.

- [#739](https://github.com/winsznx/routedock/pull/739) [`e79465e`](https://github.com/winsznx/routedock/commit/e79465ebdcef293cae7add1f597064a32d0ab797) Thanks [@joydeelish](https://github.com/joydeelish)! - Preserve settled payments when provider responses are not JSON. Return raw text and content type, retain spend reservations on unreadable paid bodies, and expose paid settlement metadata to MCP callers so agents do not retry a completed payment.

- [#750](https://github.com/winsznx/routedock/pull/750) [`99430bd`](https://github.com/winsznx/routedock/commit/99430bd065e883002ecb34247629e4da6caad733) Thanks [@Olalolo22](https://github.com/Olalolo22)! - Make `SessionHandle.close()` idempotent across duplicate, concurrent, and post-auto-close calls (while allowing retries after failure), reject `mpp-session-ws` `stream()` calls after `close()` before spending or probing, and close active WebSockets with code `1000` on `close()` ([#726](https://github.com/winsznx/routedock/issues/726)).

- [#737](https://github.com/winsznx/routedock/pull/737) [`d6fdac3`](https://github.com/winsznx/routedock/commit/d6fdac32113cb139352f7e577cfde820d550369c) Thanks [@storm-beyndtech](https://github.com/storm-beyndtech)! - Session vouchers are now signed once per item. A retried voucher request replays the credential it already signed instead of answering a fresh 402 with a higher cumulative, and a fresh 402 on the replay surfaces as `RouteDockChannelStateError`. The local spend cap is charged at the point of signing, so a request that fails before a voucher is signed no longer burns cap, and `stats().vouchersIssued` always matches `currentCumulative / rate`.

- [#775](https://github.com/winsznx/routedock/pull/775) [`c4d5912`](https://github.com/winsznx/routedock/commit/c4d591258345637c764b2bbdb408ffdf061a8f94) Thanks [@Yerimahjr](https://github.com/Yerimahjr)! - Validate spend-cap state read from a `SpendStore`. A record that is `null`-shaped, `{}`, an array, or has a missing, non-string, non-integer or negative `totalMicros`/endpoint total now rejects the payment with `RouteDockPolicyRejectError('local_spend_state_invalid')` instead of resetting the cap or raising its headroom, and `FileSpendStore` fails closed on wrong-shape files (left untouched). Rollbacks clamp at zero and log a warning.

- [#754](https://github.com/winsznx/routedock/pull/754) [`c05040b`](https://github.com/winsznx/routedock/commit/c05040b85f5fca8e0fbe195fb25409e9a1d838d8) Thanks [@Olalolo22](https://github.com/Olalolo22)! - Support `SessionOptions` forwarding (`mode`, `maxDurationMs`, `store`), live streaming `vouchers`/`cumulative` updates via `stream()` and `refreshStats()`, and `session:timeout` / `session:closed` / `session:close-failed` lifecycle handling in `useSession` ([#728](https://github.com/winsznx/routedock/issues/728)).

- Updated dependencies [[`1a747fb`](https://github.com/winsznx/routedock/commit/1a747fbdd4c4de1415a6a019e3ea701535db17fe)]:
  - @routedock/nulth-sdk@0.3.1

## 0.4.1

### Patch Changes

- [#660](https://github.com/winsznx/routedock/pull/660) [`b66288a`](https://github.com/winsznx/routedock/commit/b66288ac384c18f57cf9afa15b7426aeeae06b75) Thanks [@Melanin-jojo](https://github.com/Melanin-jojo)! - The package root now exports `MppSessionClient` (and its `WebSocketFactory` / `WebSocketLike` types), so `import { MppSessionClient } from '@routedock/routedock'` works instead of only `@routedock/routedock/client`. A new entry-export parity test fails if the two entries' runtime exports drift apart again, and `RouteDockClient` stores its commitment secret once instead of twice.

## 0.4.0

### Minor Changes

- [#468](https://github.com/winsznx/routedock/pull/468) [`03b8313`](https://github.com/winsznx/routedock/commit/03b8313610038944de30f9ba3f4dc8e62b2c6c54) Thanks [@TheWeirdDee](https://github.com/TheWeirdDee)! - `requestRefund()` and `settleWithLatestVoucher()` now wait for on-chain confirmation and return the hash only on SUCCESS. They reject with `RouteDockDisputeError` on FAILED, TRY_AGAIN_LATER or a confirmation timeout, and accept optional `{ timeoutMs, intervalMs }`.

- [#638](https://github.com/winsznx/routedock/pull/638) [`5d5aa72`](https://github.com/winsznx/routedock/commit/5d5aa72ab7fd52c2676be563e1f22a0d376f1634) Thanks [@chykason77-blip](https://github.com/chykason77-blip)! - `X402Client` now selects the payment scheme from the signer it is given: a Nulth
  signer (carrying `NULTH_SIGNER_MARKER`) goes through the new `NulthStellarScheme`,
  which assembles the USDC transfer, binds the `zk-v1` proof into the authorization
  entry with `nulthAuthorizeEntry` and re-simulates before returning the transaction,
  while a keypair signer keeps using `ExactStellarScheme`. Previously a Nulth vault
  swap reached a scheme that signs with an ed25519 key, so `client.pay()` with
  `vault: 'nulth'` failed before the proof was ever built. `selectStellarScheme` is
  exported for callers that build an x402 client by hand.

- [#585](https://github.com/winsznx/routedock/pull/585) [`03e6aa2`](https://github.com/winsznx/routedock/commit/03e6aa28e63bbb86bc23b252470dc694e3cae1e7) Thanks [@KingDavid9999](https://github.com/KingDavid9999)! - Add an optional `preSignHook` (`RouteDockClientConfig` / `X402Client`) that runs once before an x402 payment is signed. Rejecting or throwing aborts with `RouteDockPolicyRejectError`. Off by default.

- [#600](https://github.com/winsznx/routedock/pull/600) [`6564e7c`](https://github.com/winsznx/routedock/commit/6564e7cd9b56cedfab996eed63bdcd79aec34164) Thanks [@DanbabaJr](https://github.com/DanbabaJr)! - Add `request` to `client.pay()` options and `SessionHandle.stream()` so POST endpoints can be paid: the caller's method, headers and body are replayed on the unpaid 402 probe, the paid request and every retry (bodies are buffered once for replay). SDK payment headers override caller headers, and the endpoint sunset check is now scoped to the request's HTTP method.

- [#618](https://github.com/winsznx/routedock/pull/618) [`8f2dd0c`](https://github.com/winsznx/routedock/commit/8f2dd0c05ea105cb0010d6b32718d553e94c1bc2) Thanks [@Yerimahjr](https://github.com/Yerimahjr)! - Make rejected x402 payments diagnosable. The Hono, Express and Fastify providers now answer a failed payment verification with `402` plus a fresh `X-Payment-Requirements` header and the facilitator's `reason` (previously `401` with no requirements), matching the settlement-failure response. `X402Client` and `MppChargeClient` now throw a new `RouteDockPaymentRejectedError` (`code: 'PAYMENT_REJECTED'`, with `status` and the provider's `reason`) when the paid request is refused with a 4xx, instead of a `RouteDockManifestError`. `RouteDockManifestError` is kept for real manifest problems.

- [#584](https://github.com/winsznx/routedock/pull/584) [`822845f`](https://github.com/winsznx/routedock/commit/822845f5a53db280b714c8d8bdbe4f498134bff7) Thanks [@KingDavid9999](https://github.com/KingDavid9999)! - Add `client.preflight(url)`: fetches and validates a provider's manifest and returns the supported modes, an estimated cost per mode, and deprecation/sunset compliance flags, with no money movement and no trustline check. The existing `preflight(manifest, mode?, endpoint?)` form is unchanged.

- [#635](https://github.com/winsznx/routedock/pull/635) [`2ab829b`](https://github.com/winsznx/routedock/commit/2ab829b95571cc30750ea20cd6a906406eb78404) Thanks [@Times-stack](https://github.com/Times-stack)! - `routedockHono`, `routedock` (Express) and `routedockFastify` now validate `opts.manifest` against `routedock.schema.json` when they are constructed, and check it against the options they charge from. They throw `RouteDockManifestError`, naming the adapter and the field, if the served modes differ from `manifest.modes`, an x402 / mpp-charge price or a session rate or channel factory differs from the manifest (compared in base units, so `'0.001'` equals `'0.0010'`), `assetContract`, `asset` or `network` differ, or `payeeSecretKey` / `payee` do not match `manifest.payee`. Previously a drifted config served 402 challenges that the signed manifest contradicted. Existing providers whose options and manifest already agree are unaffected. `assertManifestValid` is still exported from `@routedock/routedock` and `@routedock/routedock/client`.

- [#617](https://github.com/winsznx/routedock/pull/617) [`13fcf55`](https://github.com/winsznx/routedock/commit/13fcf55d7824b823fb501b76ea1a3f138e7fb7e1) Thanks [@Yerimahjr](https://github.com/Yerimahjr)! - Make the `client`, `react` and `provider/hono` entry points runtime-neutral (no `node:fs`, `node:crypto` or `Buffer`). `FileSpendStore` moves to the Node-only `@routedock/routedock/node` entry point (still exported from the root entry), `manifestDigest()` now returns a `Uint8Array`, and SHA-256/512 use `@noble/hashes`. CI now checks the built bundles for Node built-ins.

- [#586](https://github.com/winsznx/routedock/pull/586) [`a5395fe`](https://github.com/winsznx/routedock/commit/a5395feb57332117151fc549dfd14c8425e943bc) Thanks [@KingDavid9999](https://github.com/KingDavid9999)! - `reconcileAbandonedSessions` no longer retries permanently failing closes forever. Failed closes now record `reconcile_attempts` and `last_reconcile_error` and move to the back of the queue; after `maxReconcileAttempts` (default 5) a session is set to the new terminal `failed` status. A "channel already closed" error now marks the session `closed` instead of retrying. `ReconciliationStats` gains `alreadyClosedCount` and `terminalCount`.

- [#663](https://github.com/winsznx/routedock/pull/663) [`4bd75a5`](https://github.com/winsznx/routedock/commit/4bd75a5033f7f4d273900a8c4427e2e743a98f0e) Thanks [@vrse-vrde](https://github.com/vrse-vrde)! - Add a Workers-safe `@routedock/routedock/network` entry point that holds the canonical USDC issuer table, the testnet USDC SAC contract, the Horizon URL table and the shared provider helpers (`resolveNetwork`, `resolveAssetContract`, `findStellarConfigProblems`, `fetchXlmUsdcOrderBook`). provider-a, provider-b and the mcp server now import these instead of keeping their own copies, so a mainnet constant change lands in exactly one place ([#578](https://github.com/winsznx/routedock/issues/578)).

- [#620](https://github.com/winsznx/routedock/pull/620) [`8047934`](https://github.com/winsznx/routedock/commit/8047934217d4276c55f6ac2123c09c2cf531a0d2) Thanks [@Yerimahjr](https://github.com/Yerimahjr)! - The local spend cap now fails closed on non-USDC assets. When `spendCap` is configured and the selected payment asset is not `spendCap.asset`, `pay()` and `openSession()` throw `RouteDockPolicyRejectError('local_cap_asset_mismatch')` before any trustline check, payment or channel deposit, instead of counting the amount as USDC. USDC-only manifests are unchanged.

- [#619](https://github.com/winsznx/routedock/pull/619) [`4fd2446`](https://github.com/winsznx/routedock/commit/4fd24465f222e6e9d089a91196e85b8d888c245c) Thanks [@Yerimahjr](https://github.com/Yerimahjr)! - Make the daily spend cap safe when several processes share one `FileSpendStore` file (the MCP server and the example agent do by default). `SpendStore` gains an optional atomic `update(fn)`; `FileSpendStore` implements it with an exclusive lock file (stale-lock recovery, fails closed on timeout), writes through a unique tmp file per write so concurrent writers no longer clobber each other or hit `ENOENT` on rename, and `RouteDockClient` uses `update` for reserve and rollback whenever the store provides it. Stores shared across processes must implement `update`.

- [#642](https://github.com/winsznx/routedock/pull/642) [`12dbfba`](https://github.com/winsznx/routedock/commit/12dbfba49ea763a647ce45bc86b6d0dbac68fb1e) Thanks [@Azintar](https://github.com/Azintar)! - Record `session_settled` on the agent vault from every adapter, and stop reading `process.env` inside the provider handlers.

  The Hono adapter never recorded vault settlements at all — only the Express path did, reading the process-wide `AGENT_VAULT_CONTRACT` env var (unavailable on Workers without `nodejs_compat`), hardcoding the RPC URL, and silently ignoring `sendTransaction` results. All adapters (`routedock`, `routedockFastify`, `routedockHono`) now accept an explicit `vaultSettlement?: { contract: string; rpcUrl?: string }` option and share one `recordSessionSettlement` helper that builds, prepares, signs, sends, and polls the transaction until it is included or fails. Every failure is logged with the transaction hash and reason and reported through `onCallbackError`, and can never throw into the channel-close response. `routedockHono` also accepts `waitUntil` so Workers can keep the isolate alive for the settlement record; without it the record runs as a background promise.

  For one release, adapters fall back to the `AGENT_VAULT_CONTRACT` and `AGENT_VAULT_CONTRACT_ID` environment variables when the option is unset, with a deprecation warning — the option wins. The docs have always told operators to set `AGENT_VAULT_CONTRACT_ID`, which no SDK code read; provider-b now reads that same variable.

### Patch Changes

- [#673](https://github.com/winsznx/routedock/pull/673) [`444616f`](https://github.com/winsznx/routedock/commit/444616f4156f5292af2d9e56acf034b3baddf609) Thanks [@winsznx](https://github.com/winsznx)! - Accept Express 5 as a peer dependency alongside Express 4.

- [#587](https://github.com/winsznx/routedock/pull/587) [`8610b92`](https://github.com/winsznx/routedock/commit/8610b92562f385bb6f24f7b2e7d14ed09dac6040) Thanks [@KingDavid9999](https://github.com/KingDavid9999)! - Hono `mpp-charge` and `mpp-session` / `mpp-session-ws` handlers now log unexpected errors through the configured `logger` and return a JSON `{ error }` 500, matching the x402 handler, instead of rethrowing to Hono's plain-text default error handler. `RouteDockManifestError` is still rethrown, and a failed `channelClose` on DELETE is now caught as well.

- [#664](https://github.com/winsznx/routedock/pull/664) [`5a8337a`](https://github.com/winsznx/routedock/commit/5a8337ad3f5a236bdf0f3997a12bfe38281d98d5) Thanks [@Azintar](https://github.com/Azintar)! - Floor the Hono mpp-session DELETE close at the highest voucher mppx verified.

  A rebuilt `routedockHono` (a Durable Object that was evicted or redeployed) can reach the close path with no routedock voucher record: the session opened before the record was persisted, or the record write failed. The close then had nothing to compare the client's amount against. It now reads mppx's stored cumulative entry for the channel and answers `409` instead of broadcasting a close below it; the entry is mppx's own and is left untouched, so a later session on the same channel still sees it.

- [#640](https://github.com/winsznx/routedock/pull/640) [`7fef310`](https://github.com/winsznx/routedock/commit/7fef310df21da12e5ef39446d14198194e787f6b) Thanks [@Olalolo22](https://github.com/Olalolo22)! - Persist `voucherCount` and `sessionOpened` in `routedockHono` and `createMppSessionHandler` so Durable Object and isolate rebuilds preserve session bookkeeping ([#556](https://github.com/winsznx/routedock/issues/556)).

- [#654](https://github.com/winsznx/routedock/pull/654) [`96c36ce`](https://github.com/winsznx/routedock/commit/96c36ce0de8e280f20628a1e98e03dc36b59a2c9) Thanks [@vrse-vrde](https://github.com/vrse-vrde)! - Concurrent `fetchManifest` misses for the same origin now share one request.

- [#590](https://github.com/winsznx/routedock/pull/590) [`5f99643`](https://github.com/winsznx/routedock/commit/5f99643e4f0ce27bf0deb7d57f2b136f9da64df5) Thanks [@melanindebbie](https://github.com/melanindebbie)! - Refuse a manifest whose `routedock` schema major version is newer than the SDK supports. `fetchManifest` now throws `RouteDockClientVersionError` (`CLIENT_VERSION_TOO_OLD`) for majors above 1 on both the fresh-fetch and cache-hit paths, and never caches a rejected manifest. Any minor of a supported major (`1.1`, `1.3`) keeps working, since minor bumps are additive. Previously a 1.x client read a `2.0` or `9.0` manifest with 1.x field meanings and routed payments on it, unless the provider also happened to set `min_client_version`.

- [#636](https://github.com/winsznx/routedock/pull/636) [`a4fee9e`](https://github.com/winsznx/routedock/commit/a4fee9ee551213e3194de90442cec7d666156971) Thanks [@Times-stack](https://github.com/Times-stack)! - Malformed provider manifests are now refused with typed errors at fetch/preflight time instead of a raw `TypeError`, `Error` or `RangeError` later in `pay()` or `estimateCost()`. `assertManifestValid` now also requires a `pricing` entry for every mode in `modes`, requires every `deprecated_modes` entry to be in `modes`, and checks that every `amount`, `rate` and `min_deposit` is a valid decimal (at most 7 fractional digits). `routedock.schema.json` now enforces Stellar address patterns on `payee`, `pricing.*.payee`, `asset_contract` and `channel_factory`, and a decimal pattern on prices. `verifyManifestSignature` throws `RouteDockSignatureError` for a malformed `payee` instead of a bare `Error`. Providers whose manifests used placeholder addresses or amounts will now be rejected by clients.

- [#593](https://github.com/winsznx/routedock/pull/593) [`4a14cb7`](https://github.com/winsznx/routedock/commit/4a14cb749dc056fed06590f6973502f42b9db362) Thanks [@Bosskandy1](https://github.com/Bosskandy1)! - mpp-charge `pay()` now returns the settlement `txHash` from the `Payment-Receipt` header, and `null` when the header is missing or malformed.

- [#625](https://github.com/winsznx/routedock/pull/625) [`aa99d8d`](https://github.com/winsznx/routedock/commit/aa99d8d4980f95fd373c029957780cfc1baa57f5) Thanks [@chiomailekuba](https://github.com/chiomailekuba)! - Enable npm provenance for releases and include repository, homepage, and issue links in package metadata.

- [#630](https://github.com/winsznx/routedock/pull/630) [`461ca6a`](https://github.com/winsznx/routedock/commit/461ca6afd0231259343d647bada89994f5bc9b11) Thanks [@chiomailekuba](https://github.com/chiomailekuba)! - Declare Node.js 22 as the minimum supported runtime, add npm discovery keywords, and document the testnet-only Nulth SDK API and mock prover limitations. Align the MCP build target with the declared runtime.

- [#639](https://github.com/winsznx/routedock/pull/639) [`9f51484`](https://github.com/winsznx/routedock/commit/9f514848dcc56642aa46fefad4ffd74f36f8452d) Thanks [@Times-stack](https://github.com/Times-stack)! - `withRetry` now caps every retry sleep at `maxDelayMs` (default 30s), including a server `Retry-After` hint. Previously a 429/503 carrying `Retry-After: 86400` made `pay()` and `fetchManifest()` sleep 24 hours before each retry. Hints below the cap are still honored exactly, `onRetry` receives the clamped delay, and the error's `retryAfterMs` still holds the raw server value.

- [#637](https://github.com/winsznx/routedock/pull/637) [`d3f5b59`](https://github.com/winsznx/routedock/commit/d3f5b590e77674ddb65703f5cd193d0f242a5799) Thanks [@Times-stack](https://github.com/Times-stack)! - A failing `SeenTxStore.set` after on-chain settlement no longer turns a paid request into a 500. The x402 and mpp-charge handlers (Hono, Express and Fastify) now log the failure, report it through `onCallbackError(err, 'seenTxStore.set')`, and carry on to `onSettled` and the route, since the funds have already moved. A failed settle, a failed verify and a failed pre-settle `seenTxStore.get` behave as before.

- [#589](https://github.com/winsznx/routedock/pull/589) [`e16df60`](https://github.com/winsznx/routedock/commit/e16df603eee29a0dcbbbcfacade3f6a3923e6c67) Thanks [@TS-mfon](https://github.com/TS-mfon)! - Use the shared Nulth client, proof and signer implementation in RouteDock while
  preserving manifest errors and configurable SDK logging. Add typed Nulth
  configuration errors and an optional logger with a silent standalone default.

- [#632](https://github.com/winsznx/routedock/pull/632) [`9d53c25`](https://github.com/winsznx/routedock/commit/9d53c2535b8c7d34b66f1c9e044923496274571e) Thanks [@chykason77-blip](https://github.com/chykason77-blip)! - `X402Client.pay` now reads the provider's `X-Payment-Response` through the same
  settle-result check the provider adapters use, so a settle that reported
  `success: false`, or carried an empty transaction hash, yields `txHash: null`
  instead of passing an empty string through as if it were a transaction hash. The
  unpaid probe status, the paid request, the free non-402 path and every header
  outcome are emitted at debug level through the client logger, with the
  facilitator's `errorReason` when the settle failed.
- Updated dependencies [[`aa99d8d`](https://github.com/winsznx/routedock/commit/aa99d8d4980f95fd373c029957780cfc1baa57f5), [`5d5aa72`](https://github.com/winsznx/routedock/commit/5d5aa72ab7fd52c2676be563e1f22a0d376f1634), [`461ca6a`](https://github.com/winsznx/routedock/commit/461ca6afd0231259343d647bada89994f5bc9b11), [`13fcf55`](https://github.com/winsznx/routedock/commit/13fcf55d7824b823fb501b76ea1a3f138e7fb7e1), [`e16df60`](https://github.com/winsznx/routedock/commit/e16df603eee29a0dcbbbcfacade3f6a3923e6c67)]:
  - @routedock/nulth-sdk@0.3.0

## 0.3.1

### Patch Changes

- [#546](https://github.com/winsznx/routedock/pull/546) [`cd645d5`](https://github.com/winsznx/routedock/commit/cd645d564d95cb836288ad62b03df4d58143c1bf) Thanks [@anifast-123](https://github.com/anifast-123)! - Fix `paymentContextFromManifest` in both the SDK and `@routedock/nulth-sdk` ignoring a per-mode payee override. Both helpers always returned the top-level `manifest.payee`, while providers pay out to `resolvePayee(manifest, mode)` (`pricing.<mode>.payee ?? manifest.payee`). For any manifest using treasury separation the Nulth allowlist therefore checked an address that never received the payment: an agent allowlisting the real recipient was rejected with `payee_not_allowed`, while one allowlisting only the top-level payee got a signature for funds sent elsewhere. Each helper's parameter type now accepts an optional `payee` and returns `pricing.payee ?? manifest.payee`, mirroring `resolvePayee`.

- [#483](https://github.com/winsznx/routedock/pull/483) [`4a324a9`](https://github.com/winsznx/routedock/commit/4a324a975d426053f45220459ad36158fc96a602) Thanks [@anifast-123](https://github.com/anifast-123)! - The Nulth vault path now parses the daily cap and manifest prices with the validated `usdcToStroops`, so negative, empty and over-precise amounts throw `RangeError` instead of being accepted or truncated.

- Updated dependencies [[`cd645d5`](https://github.com/winsznx/routedock/commit/cd645d564d95cb836288ad62b03df4d58143c1bf)]:
  - @routedock/nulth-sdk@0.2.2

## 0.3.0

### Minor Changes

- [#527](https://github.com/winsznx/routedock/pull/527) [`4c69763`](https://github.com/winsznx/routedock/commit/4c69763dde284c04d80592738f1fc2405d9c1cdc) Thanks [@softnationz](https://github.com/softnationz)! - Multi-asset manifest support: adds optional `assets` array to manifests for fine-grained per-mode and per-endpoint asset scoping, runtime endpoint-aware asset selection in Express, Fastify, and Hono provider adapters, client trustline preflight against eligible assets, and strict validation rejecting mismatched primary assets.

- [#525](https://github.com/winsznx/routedock/pull/525) [`dc56f20`](https://github.com/winsznx/routedock/commit/dc56f20a559cab655d3da4b3fd2e550a52645f9b) Thanks [@kathy-ai-art](https://github.com/kathy-ai-art)! - Route every SDK diagnostic through an injectable `RouteDockLogger` instead of writing straight to `console`. Provider adapters (Express, Fastify, Hono) accept a `logger` option, and the client reads it too: `RouteDockClientConfig.logger` is forwarded to the retry diagnostics, `MppSessionClient`, the default `InMemorySpendStore`, and the client's own trustline-preflight warning. `createConsoleLogger`, `consoleLogger`, `noopLogger`, and `resolveLogger` are exported, and the default remains console-backed so behaviour is unchanged when no logger is supplied.

  **Breaking (runtime, type-compatible):** `RouteDockLogger` changes from `(message: string) => void` to `(level, message, fields?) => void`. An existing `(message) => …` callback still type-checks — TypeScript accepts a shorter parameter list — but it now receives the level as its first argument, so its log line silently changes. Move the message to the second parameter (or use the new signature) when upgrading. `runStartupReconciliation`'s second parameter is now a `RouteDockLogger`, so callers passing the old `(message) => void` shape are affected the same way. `RouteDockLogLevel` and `RouteDockLogFields` are exported alongside it.

- [#517](https://github.com/winsznx/routedock/pull/517) [`6d95ccd`](https://github.com/winsznx/routedock/commit/6d95ccd5804d48c114c5bf8a8edf36a365b3027e) Thanks [@chykason77-blip](https://github.com/chykason77-blip)! - Scope settlement idempotency to the resource and bound replays. `paymentIdempotencyKey` now takes a `{ method, path, amount, payTo }` scope and hashes it with the payment header, so a payment settled for one route can never replay against another route even when one store is shared. The x402 and mpp-charge handlers now go through `checkSettlementReplay`, which replays a cached response at most `MAX_SETTLEMENT_REPLAYS` (1) times within `SETTLEMENT_REPLAY_WINDOW_MS` (60s) and responds 402 `Payment already used` beyond that.

  `SeenTxStore.claimReplay` and `SettlementRecord.createdAt` are **optional**, so an existing custom `SeenTxStore` that implements only `get`/`set` keeps compiling and does not need a breaking release. Such a store keeps working: records carrying `createdAt` are limited by the 60s window, and a store that supplies neither a timestamp nor `claimReplay` replays exactly as it did before, so nothing that works today starts returning 402. Implement `claimReplay` and record `createdAt` to get the full one-replay, 60s bound. The Supabase implementation calls the new `claim_settlement_replay` function from `supabase/migrations/006_settlement_replay_limit.sql`. Custom adapters that call `paymentIdempotencyKey` directly must now pass a `{ method, path, amount, payTo }` scope: the function is exported from `@routedock/routedock/provider` and the second `scope` argument is required, so that call site stops compiling until it is updated. Adapters built on the SDK's own `x402Handler`/`MppChargeHandler` need no change.

- [#524](https://github.com/winsznx/routedock/pull/524) [`8216cd6`](https://github.com/winsznx/routedock/commit/8216cd699ce85b975323212dc6a6d041749d936a) Thanks [@kathy-ai-art](https://github.com/kathy-ai-art)! - Align `@routedock/routedock/testing` with the real provider callbacks. `MockRoutedockCallbacks` is now derived from `RouteDockMiddlewareOptions`, so it cannot drift again: `onSettled` receives `payer` as its 4th argument and `onSessionOpen` as its 2nd. `SyntheticPayment.payer` defaults to a valid Stellar account and preserves an explicit `null` for the address-unavailable path, and `mpp-session-ws` now runs the full session sequence (open, vouchers, close) with `onSettled` reporting its transport as `mode`.

### Patch Changes

- [#472](https://github.com/winsznx/routedock/pull/472) [`7b54060`](https://github.com/winsznx/routedock/commit/7b54060fed748f6bb2a5af24558463c976913a9d) Thanks [@Promessa1](https://github.com/Promessa1)! - `pay()` releases the local spend-cap reservation when an x402 endpoint answers 200 without a 402 challenge, so free responses no longer count against `spendCap.daily` or endpoint caps.

- [#522](https://github.com/winsznx/routedock/pull/522) [`8185ad3`](https://github.com/winsznx/routedock/commit/8185ad30b730afce922c1599b1ce835e403cb2e9) Thanks [@kathy-ai-art](https://github.com/kathy-ai-art)! - Fail closed when an x402 facilitator reports a failed settlement. A settle result now counts as successful only when it returns `success: true` with a non-empty transaction hash; a `{ success: false, errorReason }` result (or `success: true` with an empty transaction) returns 402 carrying the payment requirements header instead of serving the resource. The failed branch never writes the idempotency record, never fires `onSettled`, and never reaches the protected route, and the Hono adapter and the shared Express/Fastify x402 handler use the same check so they cannot drift.

- [#442](https://github.com/winsznx/routedock/pull/442) [`56e9711`](https://github.com/winsznx/routedock/commit/56e9711b061aee16af5b01244062f2b46a9deb17) Thanks [@Yerimahjr](https://github.com/Yerimahjr)! - Document running a provider in production: durable `seenTxStore` and `sessionStore`, orphaned-session reconciliation, discovery registration and serving `mpp-session-ws`. Fix the `SupabaseSeenTxStore` example import to `@routedock/routedock/provider/hono`.

- [#537](https://github.com/winsznx/routedock/pull/537) [`e591dd7`](https://github.com/winsznx/routedock/commit/e591dd7b2a25bb027c89b28a470fe90453f8d925) Thanks [@vrse-vrde](https://github.com/vrse-vrde)! - Bind the payment challenge to the signed manifest before anything is signed. The client verified the manifest signature and then signed whatever the unsigned 402 asked for, so a dishonest provider could publish a manifest priced at 0.0001 USDC and demand 1000 USDC to any address in any SAC token. `X402Client` and `MppChargeClient` now compare the challenge's network, payee, asset and amount against the manifest and throw `RouteDockPolicyRejectError` with a `challenge_*` reason before any signer is called. `PaymentResult.amount` reports the amount actually signed, which may be less than the manifest price, and `stroopsToUsdc` is exported from `@routedock/nulth-sdk` as the inverse of `usdcToStroops`.

- [#493](https://github.com/winsznx/routedock/pull/493) [`d6da43e`](https://github.com/winsznx/routedock/commit/d6da43e7eefb5a6488647c17240d356cac961da6) Thanks [@chiomailekuba](https://github.com/chiomailekuba)! - Classify mppx signing and challenge failures as non-retryable `RouteDockSignatureError` instead of retryable `RouteDockNetworkError`.

- [#492](https://github.com/winsznx/routedock/pull/492) [`70fbcd5`](https://github.com/winsznx/routedock/commit/70fbcd55f55180c1162de33225a7568a1925409f) Thanks [@chiomailekuba](https://github.com/chiomailekuba)! - Reject negative `amountStroops` and non-safe-integer or negative `ledgerSequence` in nulth policy enforcement with `RangeError`.

- [#523](https://github.com/winsznx/routedock/pull/523) [`fad93c8`](https://github.com/winsznx/routedock/commit/fad93c8d3b9b8705ff10e6434fb7c00e36cdc74e) Thanks [@kathy-ai-art](https://github.com/kathy-ai-art)! - Run the nulth vault path through the local spend reservation. `RouteDockClient.pay()` returned into `_payWithNulthVault()` before `_checkAndReserveSpend()`, so `spendCap.daily` and `spendCap.endpointCaps` did not apply to vault payments and vault spend was never recorded for later payments. The reservation is now taken before either mode dispatches, inside the same `try` block, so it commits on success and rolls back on failure — including the vault mode/prover validation errors that previously escaped unaccounted.

- [#536](https://github.com/winsznx/routedock/pull/536) [`ddb2cbe`](https://github.com/winsznx/routedock/commit/ddb2cbe455e7b7940a402a9e49943cebbb191765) Thanks [@vrse-vrde](https://github.com/vrse-vrde)! - Sign at most one payment per `pay()` call. `X402Client.pay` and `MppChargeClient.pay` used to wrap their whole payment flow in `withRetry`, so every retry sent a fresh unpaid probe, received a fresh 402 and signed a fresh payment — one `client.pay()` against a flaky route could settle up to `maxAttempts` on-chain payments while the spend cap recorded one. The unpaid probe is now retried on its own, the payment (x402 payload, mpp-charge credential) is created exactly once, and only the paid request is retried, resending the byte-identical headers so the provider's idempotency store can replay the cached settlement instead of charging again.

- Updated dependencies [[`e591dd7`](https://github.com/winsznx/routedock/commit/e591dd7b2a25bb027c89b28a470fe90453f8d925), [`70fbcd5`](https://github.com/winsznx/routedock/commit/70fbcd55f55180c1162de33225a7568a1925409f)]:
  - @routedock/nulth-sdk@0.2.1

## 0.2.0

### Minor Changes

- [#180](https://github.com/winsznx/routedock/pull/180) [`4da4b78`](https://github.com/winsznx/routedock/commit/4da4b78729b0a31866cef1c99539f54152734293) Thanks [@Jaydearcadian](https://github.com/Jaydearcadian)! - Restore the public npm release pipeline, build every publishable package before publication, and prepare the RouteDock packages for their 0.2.0 releases.

- [#181](https://github.com/winsznx/routedock/pull/181) [`e0eea65`](https://github.com/winsznx/routedock/commit/e0eea652e4893373e147f785344987e19f66cac6) Thanks [@Jaydearcadian](https://github.com/Jaydearcadian)! - Enforce manifest and payment-mode deprecation, reject sunset manifests including cached entries, and expose per-endpoint deprecation metadata.

- [#477](https://github.com/winsznx/routedock/pull/477) [`772106d`](https://github.com/winsznx/routedock/commit/772106de701d782447df93a0c017699b41f1bf15) Thanks [@Mayor-Isaac](https://github.com/Mayor-Isaac)! - Enforce the per-endpoint `deprecated` and `sunset_at` metadata. `pay()`, `estimateCost()` and `openSession()` now refuse a URL whose matching endpoint descriptor has passed its `sunset_at` with a `RouteDockManifestSunsetError`, and log a `[RouteDock] WARNING:` line before paying a deprecated endpoint.

- [#240](https://github.com/winsznx/routedock/pull/240) [`5c6b01f`](https://github.com/winsznx/routedock/commit/5c6b01ff33117688f65ef3bcc1d6e40e20a4e7d8) Thanks [@chiomailekuba](https://github.com/chiomailekuba)! - Secure manifest signatures with versioned recursive canonicalization so nested pricing, endpoint, channel, SLA, and capability fields cannot be modified without invalidating the signature.

- [#439](https://github.com/winsznx/routedock/pull/439) [`28716eb`](https://github.com/winsznx/routedock/commit/28716eb373d9a575b7e8b1f650b532373cfccd20) Thanks [@Cerome360](https://github.com/Cerome360)! - Validate every `mpp-session` / `mpp-session-ws` 402 challenge against the signed manifest before anything is signed. The provider authors the challenge and the channel client signed its `cumulativeAmount` verbatim, so one voucher could commit the whole channel deposit (and the daily cap, which reserves `pricing.rate`, never saw it). Challenges are now rejected with `RouteDockChannelStateError` when they name a different channel than `channel_factory`, when `request.amount` differs from `pricing.rate`, or when `methodDetails.cumulativeAmount` is malformed or above the locally reserved baseline; the signed value is always the client's own arithmetic. New `SessionOptions.store` (an mppx `Store`) seeds that baseline across sessions — without one, a session fails closed on a challenge reporting a non-zero cumulative instead of trusting it.

- [#506](https://github.com/winsznx/routedock/pull/506) [`59b0fc9`](https://github.com/winsznx/routedock/commit/59b0fc9fb3b95c9a22f8aeb1c73d332c9398412a) Thanks [@Cerome360](https://github.com/Cerome360)! - Stop `MppSessionClient.stream()` from issuing vouchers after the session closes. `close()` set an internal `closed` flag that only the `maxDurationMs` timer read, so a consumer that kept pulling the iterator ran `checkSpend()` and `mppx.fetch()` again — signing cumulative amounts above the one `close()` settles on-chain. The sequential loop and the pipelined window refill now check the flag first and end the stream with `RouteDockChannelStateError: session closed`, so a manual `close()` and the lifetime guard both halt voucher issuance immediately.

- [#449](https://github.com/winsznx/routedock/pull/449) [`f36fd32`](https://github.com/winsznx/routedock/commit/f36fd329e4cfaaf73466b5e501f2c2e8325c253c) Thanks [@TS-mfon](https://github.com/TS-mfon)! - SupabaseSessionStore now writes channel_contract and network, which fixes the NOT NULL failure on every upsert. SessionState gains two required fields, channel_contract and network. SessionStore gains setStatus(channelId, status, settlementTxHash?) for status changes that must not touch cumulative_amount, and close() now delegates to it.

- [#231](https://github.com/winsznx/routedock/pull/231) [`291afa5`](https://github.com/winsznx/routedock/commit/291afa5a1f443136a62f59eea360ac35f6191d4b) Thanks [@melanindebbie](https://github.com/melanindebbie)! - Respect `Cache-Control: max-age` / `Expires` response headers for per-entry manifest cache TTL, and expose `RouteDockClient.invalidateManifest(url)` for explicit eviction so provider manifest updates take effect before the default TTL expires.

- [#227](https://github.com/winsznx/routedock/pull/227) [`d291a14`](https://github.com/winsznx/routedock/commit/d291a14ef40faa9daca60d514569a4abc4d26a64) Thanks [@melanindebbie](https://github.com/melanindebbie)! - Add `mpp-session-ws`: a WebSocket transport variant of `mpp-session` that opens the channel, negotiates the voucher over HTTP, then upgrades the connection to WebSocket for push-based streaming from inference providers. Includes Hono provider support (shared channel store across both session transports), manifest schema, and mode selection via a `transport: 'websocket'` option.

- [#437](https://github.com/winsznx/routedock/pull/437) [`527ab9a`](https://github.com/winsznx/routedock/commit/527ab9a55cbc48671b8f71fe0e3a69f90a0adcbd) Thanks [@Cerome360](https://github.com/Cerome360)! - Emit `session:close-failed` when the `maxDurationMs` auto-close rejects, carrying the rejection and the elapsed budget, and report it through `console.warn`. Previously the failure was swallowed with no event and no log, so a caller could not tell that the channel collateral was still locked. `SessionHandle.on()` now narrows listener payloads per event through `SessionEventPayloadMap`.

### Patch Changes

- [#469](https://github.com/winsznx/routedock/pull/469) [`34a1a79`](https://github.com/winsznx/routedock/commit/34a1a7961b9aa61a006a654ea8c1835b0529002e) Thanks [@joydeelish](https://github.com/joydeelish)! - Point the require condition in exports at the emitted .d.cts declarations so CJS consumers on node16/nodenext get CJS types.

- [#241](https://github.com/winsznx/routedock/pull/241) [`d9ac7f4`](https://github.com/winsznx/routedock/commit/d9ac7f4fbf095f47acb2b9d9fc305f4157b12ee3) Thanks [@chiomailekuba](https://github.com/chiomailekuba)! - Preserve typed Stellar MPP channel verification failures and make provider-side channel envelope authorization explicit during close and recovery operations.

- [#496](https://github.com/winsznx/routedock/pull/496) [`b9f4fd6`](https://github.com/winsznx/routedock/commit/b9f4fd615019fe2b85903478eca9b6b4e195de6c) Thanks [@Olalolo22](https://github.com/Olalolo22)! - Fix Fastify provider adapter reply hijacking before payment handler execution so paid requests do not hang after settlement.

- [#452](https://github.com/winsznx/routedock/pull/452) [`8a69faf`](https://github.com/winsznx/routedock/commit/8a69faf805c9638fba44350913d43d85940f500f) Thanks [@Times-stack](https://github.com/Times-stack)! - Normalize `spendCap.endpointCaps` keys to their URL origin in `RouteDockClient`, so a trailing slash, uppercase host, or explicit default port no longer silently disables that endpoint's cap. A key that isn't a valid URL, includes a path/query/hash, or normalizes to the same origin as another key now throws a `RouteDockManifestError` at construction instead of the cap being dropped without warning.

- [#495](https://github.com/winsznx/routedock/pull/495) [`11b531f`](https://github.com/winsznx/routedock/commit/11b531fa799082d70645a3d07f7e29a2ff16553c) Thanks [@oscarj007](https://github.com/oscarj007)! - Fix the React docs to warn that browser-side RouteDockClient usage exposes any wallet secret, and replace the public-secret example with a throwaway testnet key plus a server-side example using AGENT_SECRET.

- [#441](https://github.com/winsznx/routedock/pull/441) [`98fc671`](https://github.com/winsznx/routedock/commit/98fc671b25d858010a5bc52c451b936852028be7) Thanks [@Yerimahjr](https://github.com/Yerimahjr)! - Nulth signers now decode the Soroban auth entry before signing and reject it with `NulthPolicyError` code `auth_entry_mismatch` unless it is a single `transfer` on `assetContract` from the Nulth account to `paymentContext.payee` for exactly `paymentContext.amountStroops`, with no sub-invocations. `assertAuthEntryMatchesContext` is exported from `@routedock/nulth-sdk`.

- [#518](https://github.com/winsznx/routedock/pull/518) [`a9872e0`](https://github.com/winsznx/routedock/commit/a9872e0a59b0b2055cf5cb6e20be60a6445e23b6) Thanks [@chykason77-blip](https://github.com/chykason77-blip)! - Reject a malformed `budget_per_request` with `RouteDockPolicyRejectError('invalid_budget_per_request')` instead of treating it as no ceiling, and compare the ceiling against mode prices as integer stroops rather than floats. A value like `'abc'` previously parsed to `NaN`, which read as an unlimited budget, so `optimize: 'cost'` ignored the caller's cap and could select the cheapest mode at any price.

- [#470](https://github.com/winsznx/routedock/pull/470) [`665ace7`](https://github.com/winsznx/routedock/commit/665ace7d45422c7190b3331196316ba63b181243) Thanks [@joydeelish](https://github.com/joydeelish)! - A 200 response with a non-JSON body now rejects with `RouteDockManifestError` on mpp-charge and `RouteDockChannelStateError` on session voucher and close, instead of a raw `SyntaxError`.

- [#480](https://github.com/winsznx/routedock/pull/480) [`b9d8b7e`](https://github.com/winsznx/routedock/commit/b9d8b7ef84f9cf3b484efc4b56d06de93dd193be) Thanks [@Mayor-Isaac](https://github.com/Mayor-Isaac)! - Make the Nulth mainnet guard fail closed. `NulthClient` construction now throws unless `network` is `'testnet'`, and throws on any prover other than `'mock'`, so a missing or misspelled network (for example `'pubnet'`), a network read from env or JSON, or a legacy `prover: 'wasm'` setting can no longer produce a mock-proof client on a non-testnet network.

- [#447](https://github.com/winsznx/routedock/pull/447) [`e22f931`](https://github.com/winsznx/routedock/commit/e22f9314e9176eee5452cf7eb6ae2fafbba00760) Thanks [@simonpeters298](https://github.com/simonpeters298)! - Honor `OnChainRegistry`'s `timeoutMs` so a stalled Horizon no longer hangs `listProviders()` indefinitely: account loads now time out, run concurrently, and clear their timers on every path. `ProviderRegistryConfig.onChain` gains an optional `timeoutMs` (default 10000 ms per account) that is forwarded to the registry.

- [#530](https://github.com/winsznx/routedock/pull/530) [`2f44845`](https://github.com/winsznx/routedock/commit/2f448451c6e419ff75b45280ceb4d3b4518d52c0) Thanks [@DanbabaJr](https://github.com/DanbabaJr)! - Stop reading the vault admin secret env var. The `record_session_settlement` call on the
  agent vault is now authorized by the allowlisted payee's own key, which is also the
  transaction source, so providers no longer need — and must no longer be given — the
  vault admin secret. `payee.require_auth()` on the contract enforces this; the admin
  key keeps guarding `upgrade`, `set_agent_pubkey` and the cap/allowlist setters.

  The `AGENT_VAULT_CONTRACT` env var is still the only variable that enables the vault
  record. Transaction construction moved into a testable
  `buildSessionSettlementTransaction` helper in `provider/internal/vaultSettlement.ts`.

  Already-deployed vaults keep the admin-gated function until their admin uploads the
  new wasm and calls `upgrade`; against those vaults this call fails and is logged,
  leaving the channel close response unaffected.

- [#260](https://github.com/winsznx/routedock/pull/260) [`e571dd4`](https://github.com/winsznx/routedock/commit/e571dd4f0b6b4f9058235eca0bb0d5ecf262e047) Thanks [@Olalolo22](https://github.com/Olalolo22)! - Add registerProvider helper to verify manifest signature and upsert into Supabase provider registry on startup.

- [#467](https://github.com/winsznx/routedock/pull/467) [`155e610`](https://github.com/winsznx/routedock/commit/155e610d1a2cd0a8419b3169e484183a342dd666) Thanks [@joydeelish](https://github.com/joydeelish)! - Publish only dist/ and README.md from each package.

- [#508](https://github.com/winsznx/routedock/pull/508) [`20d6e82`](https://github.com/winsznx/routedock/commit/20d6e829be31d84860e9e706c1d19afb76cdd640) Thanks [@odarome132](https://github.com/odarome132)! - Abandoned MPP session recovery now selects only the rows it can actually settle. The reconciler filters on the configured `network` and on the payee public key, requires a non-null `last_signature` (an unsigned row cannot be closed and no longer consumes a slot in the batch), and orders by `updated_at` ascending before `limit(100)`. Previously a mixed-network or mixed-payee backlog could fill the whole batch with rows this provider would skip, so older recoverable sessions were starved and never settled.

- [#237](https://github.com/winsznx/routedock/pull/237) [`2eac983`](https://github.com/winsznx/routedock/commit/2eac983f738b83fecbc259b94e55d27c4b9dd7d7) Thanks [@TS-mfon](https://github.com/TS-mfon)! - Block the insecure Nulth mock prover on mainnet and stop advertising an unimplemented WASM backend.

- [#450](https://github.com/winsznx/routedock/pull/450) [`4d89d36`](https://github.com/winsznx/routedock/commit/4d89d36099a71d652b4b15f515af398d502eccd7) Thanks [@TS-mfon](https://github.com/TS-mfon)! - Handle queued in-flight voucher fetch rejections in MppSessionClient.stream() pipelined mode

- [#451](https://github.com/winsznx/routedock/pull/451) [`6ae3ff5`](https://github.com/winsznx/routedock/commit/6ae3ff506bcf7c969d928821dd0aa1d89240b17c) Thanks [@Times-stack](https://github.com/Times-stack)! - Fix mpp-session provider adapters (Hono and Express) committing an unverified Payment header's signature and payer to session state before mppx verified the credential. Voucher state is now written only from a credential onVerifiedCredential has confirmed mppx actually verified, so a crafted, unverified header can no longer poison the signature or payer a later close or orphan-recovery uses.

  Also: in the Hono adapter, the verified voucher record now survives handler-instance eviction (e.g. a Cloudflare Durable Object recycling) by reloading it from the session store before it's needed.

- [#261](https://github.com/winsznx/routedock/pull/261) [`890c491`](https://github.com/winsznx/routedock/commit/890c4918567a1124569fd99246d4983142f440fd) Thanks [@Olalolo22](https://github.com/Olalolo22)! - Export SessionReconciler helpers and types from the SDK and provider hono entrypoints for automated session reconciliation.

- [#443](https://github.com/winsznx/routedock/pull/443) [`8b9b431`](https://github.com/winsznx/routedock/commit/8b9b431edd705c3ecc704f701fd11b109e8a18cb) Thanks [@Yerimahjr](https://github.com/Yerimahjr)! - Honor `Cache-Control: no-store` and `no-cache` in the manifest cache so those responses are never reused.

- [#440](https://github.com/winsznx/routedock/pull/440) [`69bd6bf`](https://github.com/winsznx/routedock/commit/69bd6bfb920e6e9aaea23259fb1d9e3c07e3b4d1) Thanks [@TS-mfon](https://github.com/TS-mfon)! - Trustline preflight now requires the expected USDC issuer, and the testnet USDC issuer is corrected to GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5.

- [#509](https://github.com/winsznx/routedock/pull/509) [`5df718e`](https://github.com/winsznx/routedock/commit/5df718ef257a33587a0e9319fc87ca7d009a1339) Thanks [@odarome132](https://github.com/odarome132)! - Trustline onboarding and trustline remediation now share one source of truth for USDC issuers. `USDC_ISSUERS` is exported from `internal/usdc.ts` and the client's preflight reads it instead of keeping a second copy, so the `change-trust` command inside a `RouteDockTrustlineError` can no longer drift from the issuer the client actually accepts. The `agent-to-agent`, `inference-agent` and `price-oracle-agent` READMEs now include the missing trustline step (and Circle's testnet faucet) that the payment paths require before the first run.

- [#445](https://github.com/winsznx/routedock/pull/445) [`457f462`](https://github.com/winsznx/routedock/commit/457f46258f29d53fe4188583abf47677594dc80a) Thanks [@melanindebbie](https://github.com/melanindebbie)! - A 200 manifest response with a non-JSON body now rejects with a non-retryable `RouteDockManifestError`. A malformed 402 `X-Payment-Requirements` header now rejects with `RouteDockManifestError` carrying the decode error as `cause`. `ProviderRegistry` filters Supabase providers by its configured network.

- [#482](https://github.com/winsznx/routedock/pull/482) [`5d6f6b1`](https://github.com/winsznx/routedock/commit/5d6f6b1f412b24d5eaf3112c8d1936f97bad7b42) Thanks [@oscarj007](https://github.com/oscarj007)! - `mpp-session-ws` streams now call the local spend-cap hook before each signed voucher, and `vouchersIssued` counts one voucher per signed connection instead of one per frame.

- Updated dependencies [[`34a1a79`](https://github.com/winsznx/routedock/commit/34a1a7961b9aa61a006a654ea8c1835b0529002e), [`4da4b78`](https://github.com/winsznx/routedock/commit/4da4b78729b0a31866cef1c99539f54152734293), [`98fc671`](https://github.com/winsznx/routedock/commit/98fc671b25d858010a5bc52c451b936852028be7), [`b9d8b7e`](https://github.com/winsznx/routedock/commit/b9d8b7ef84f9cf3b484efc4b56d06de93dd193be), [`155e610`](https://github.com/winsznx/routedock/commit/155e610d1a2cd0a8419b3169e484183a342dd666), [`2eac983`](https://github.com/winsznx/routedock/commit/2eac983f738b83fecbc259b94e55d27c4b9dd7d7)]:
  - @routedock/nulth-sdk@0.2.0
