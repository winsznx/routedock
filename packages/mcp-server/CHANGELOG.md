# @routedock/mcp-server

## 0.4.2

### Patch Changes

- Updated dependencies [[`b5ae491`](https://github.com/winsznx/routedock/commit/b5ae49127249a620f89a59a488f0d6f894a6297a), [`976c866`](https://github.com/winsznx/routedock/commit/976c866312066f9406dc5fadd4d989fad328e53a), [`045e796`](https://github.com/winsznx/routedock/commit/045e796c4011de69a6a09aefaf49ee7c567729c4)]:
  - @routedock/routedock@0.8.0

## 0.4.1

### Patch Changes

- [#847](https://github.com/winsznx/routedock/pull/847) [`fdc109a`](https://github.com/winsznx/routedock/commit/fdc109a3ba487211e7621d28d5c6c5080208b377) Thanks [@steve-gitcode](https://github.com/steve-gitcode)! - Add AgentVault custody to the MCP server and typed vault policy failures:

  - Map every AgentVault refusal code (`payee`, `lifetime`, `invalid amount`, `unauthorized function`, `storage migration`) to a stable `vault_*` reason in `RouteDockPolicyRejectError`, and clamp `AgentVaultStellarScheme` `maxTimeoutSeconds` to 300 seconds.
  - Add the read-only `RouteDockClient.custodyMode` getter.
  - Configure `ROUTEDOCK_VAULT_CONTRACT` and `ROUTEDOCK_AGENT_SECRET` together in the MCP server so `pay_for_data` pays from the vault; the wallet only pays fees. Vault policy rejections return a "vault refused" tool error that says not to retry, and `open_session` / `stream_session` return a tool error in vault custody.

- [#839](https://github.com/winsznx/routedock/pull/839) [`d6196eb`](https://github.com/winsznx/routedock/commit/d6196eb5e014e51e3c9d45974c31826e689d7a9e) Thanks [@Olalolo22](https://github.com/Olalolo22)! - Prevent silent fallback to unbound payments when the provider registry errors, times out, or exceeds 100 verified rows:

  - Add `ProviderRegistry.findByOrigin()` returning `{ status: 'listed', record } | { status: 'unlisted' } | { status: 'unavailable', reason }` backed by a targeted Supabase origin query and `OnChainRegistry.listProvidersWithStatus()`, plus `ProviderRegistry.getHealth()`.
  - Update MCP `pay_for_data` and `open_session` to cache only definitive (`listed`/`unlisted`) lookups, fail closed when the registry is `unavailable` (with an explicit `ROUTEDOCK_REGISTRY_FAIL_OPEN=true` opt-in), and surface `registry` health in `list_providers` and `get_spend_status`.

- [#845](https://github.com/winsznx/routedock/pull/845) [`a47e971`](https://github.com/winsznx/routedock/commit/a47e97128ba41ca29d9cd3160c8adfcbd5b368e8) Thanks [@steve-gitcode](https://github.com/steve-gitcode)! - Read `open_session`'s manifest through the SDK's verified `fetchManifest` with the registered payee bound and compare `initial_deposit` against `min_deposit` in exact stroops. A manifest signed by another key, an unavailable manifest, or a malformed `min_deposit` is rejected with a tool error before endpoint resolution. A `min_deposit` of `0` means no minimum.

- Updated dependencies [[`fdc109a`](https://github.com/winsznx/routedock/commit/fdc109a3ba487211e7621d28d5c6c5080208b377), [`2a71ea3`](https://github.com/winsznx/routedock/commit/2a71ea37b76452d66e1c71c4ce52909deac829c2), [`461b155`](https://github.com/winsznx/routedock/commit/461b1551cfeceb173bd6aa4f685ea6144cb89c02), [`15df23a`](https://github.com/winsznx/routedock/commit/15df23a5c84c0c84d6c42551fccb5dd4771ecd42), [`98ff742`](https://github.com/winsznx/routedock/commit/98ff742d8325a0710733fecc13106c71d6776fd7), [`bc83195`](https://github.com/winsznx/routedock/commit/bc83195cdd3415e31c863d481c281ee5b045e397), [`7077926`](https://github.com/winsznx/routedock/commit/70779260d7f846963abacdbd2cee13af1c7b4cd2), [`d6196eb`](https://github.com/winsznx/routedock/commit/d6196eb5e014e51e3c9d45974c31826e689d7a9e), [`837f31d`](https://github.com/winsznx/routedock/commit/837f31d231f859ea6928f5dfb9c2b66c5e5bb888), [`865a0fc`](https://github.com/winsznx/routedock/commit/865a0fc9fd4949855a0bc60d595af374c7f45846), [`43ad680`](https://github.com/winsznx/routedock/commit/43ad6808d5af166ffb6a1da14679289d9c098462), [`e6ce60e`](https://github.com/winsznx/routedock/commit/e6ce60edf6417c63c3cdf0fccd835e28087959d9), [`4e59b0a`](https://github.com/winsznx/routedock/commit/4e59b0ae89d7227eb54d188bbe331430428b28db), [`313ae9b`](https://github.com/winsznx/routedock/commit/313ae9b79fd5949371c1ff4f3b151f198975b19b)]:
  - @routedock/routedock@0.7.1

## 0.4.0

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

- Updated dependencies [[`85d3ec5`](https://github.com/winsznx/routedock/commit/85d3ec583a3b7c3d38105cc4c65b5b2ead1d06d0), [`4fcb828`](https://github.com/winsznx/routedock/commit/4fcb828a8a9e70319dbd2cd7dc083e0c511802b1), [`3b472ea`](https://github.com/winsznx/routedock/commit/3b472eae9092765d0e909d481b2d68bd6f4c0d0f)]:
  - @routedock/routedock@0.7.0

## 0.3.1

### Patch Changes

- [#740](https://github.com/winsznx/routedock/pull/740) [`0b7407c`](https://github.com/winsznx/routedock/commit/0b7407cc93ec166db29a4fe9deba7690656fde35) Thanks [@joydeelish](https://github.com/joydeelish)! - Check maxAmount against the payment manifest before reserving spend and against the unsigned x402 or MPP charge challenge before signing. Pass MCP max_amount directly to pay so provider repricing cannot bypass the per-call limit.

- Updated dependencies [[`0b7407c`](https://github.com/winsznx/routedock/commit/0b7407cc93ec166db29a4fe9deba7690656fde35), [`f52ee74`](https://github.com/winsznx/routedock/commit/f52ee743184fe9955dd3ba2dfa18de4e22d3e85e)]:
  - @routedock/routedock@0.6.0

## 0.3.0

### Minor Changes

- [#767](https://github.com/winsznx/routedock/pull/767) [`b29fc6b`](https://github.com/winsznx/routedock/commit/b29fc6ba6d951f3b2ebb5a527294a1bfc62998c3) Thanks [@KingDavid9999](https://github.com/KingDavid9999)! - Add `quote_provider` (per-mode prices and compliance flags without paying) and `get_spend_status` (daily cap usage). `pay_for_data` now accepts optional `method`, `headers` and `body` (max 64 KiB) so POST providers can be paid; `Authorization` and `x-payment*` headers are rejected. Every tool now carries MCP `annotations`: the read-only tools are marked `readOnlyHint`, and the four spending tools are marked destructive, non-idempotent and open-world.

### Patch Changes

- [#739](https://github.com/winsznx/routedock/pull/739) [`e79465e`](https://github.com/winsznx/routedock/commit/e79465ebdcef293cae7add1f597064a32d0ab797) Thanks [@joydeelish](https://github.com/joydeelish)! - Preserve settled payments when provider responses are not JSON. Return raw text and content type, retain spend reservations on unreadable paid bodies, and expose paid settlement metadata to MCP callers so agents do not retry a completed payment.

- Updated dependencies [[`8a3aa4a`](https://github.com/winsznx/routedock/commit/8a3aa4ab15bb2b31ca4a22021dda01daff24b47a), [`06a79e8`](https://github.com/winsznx/routedock/commit/06a79e834df6d46fbfbc9154d77e39cb1abdefb7), [`f020624`](https://github.com/winsznx/routedock/commit/f02062476b308d434e47a175390b664705591d68), [`29610f0`](https://github.com/winsznx/routedock/commit/29610f0e9644892e61c814549115816c62299742), [`1a747fb`](https://github.com/winsznx/routedock/commit/1a747fbdd4c4de1415a6a019e3ea701535db17fe), [`e79465e`](https://github.com/winsznx/routedock/commit/e79465ebdcef293cae7add1f597064a32d0ab797), [`99430bd`](https://github.com/winsznx/routedock/commit/99430bd065e883002ecb34247629e4da6caad733), [`d6fdac3`](https://github.com/winsznx/routedock/commit/d6fdac32113cb139352f7e577cfde820d550369c), [`c4d5912`](https://github.com/winsznx/routedock/commit/c4d591258345637c764b2bbdb408ffdf061a8f94), [`b29fc6b`](https://github.com/winsznx/routedock/commit/b29fc6ba6d951f3b2ebb5a527294a1bfc62998c3), [`c05040b`](https://github.com/winsznx/routedock/commit/c05040b85f5fca8e0fbe195fb25409e9a1d838d8)]:
  - @routedock/routedock@0.5.0

## 0.2.3

### Patch Changes

- [#662](https://github.com/winsznx/routedock/pull/662) [`6b8d8dc`](https://github.com/winsznx/routedock/commit/6b8d8dc280ee2abb397bdfc98e56faf51b6a873e) Thanks [@Melanin-jojo](https://github.com/Melanin-jojo)! - `check_balance` no longer lets an asset code pick the balance: with `asset_issuer` omitted, `USDC` is matched to the canonical Circle issuer for the configured network (same-coded assets from other issuers are ignored), and any other code held from several issuers is returned as `ambiguous` with every `{ issuer, balance }` pair instead of whichever one Horizon listed first. The issuer table is read from the shared `@routedock/routedock/network` entry, so the MCP server and the SDK's trustline preflight keep one source of truth for Circle's issuers.

- [#661](https://github.com/winsznx/routedock/pull/661) [`f7459c5`](https://github.com/winsznx/routedock/commit/f7459c5b5d5ee2e5dba201d090a7e88d09e9b6fd) Thanks [@Melanin-jojo](https://github.com/Melanin-jojo)! - `list_providers` now returns the assets a provider actually accepts (projected from the registry's `manifest` JSONB, where `asset` used to come out `undefined`) together with its `verified` flag, scopes the query to the server's own `STELLAR_NETWORK` unless the caller names one, and bounds the result set to 50 rows with an optional `limit` argument, ordered verified-first then newest registration.

- Updated dependencies [[`b66288a`](https://github.com/winsznx/routedock/commit/b66288ac384c18f57cf9afa15b7426aeeae06b75)]:
  - @routedock/routedock@0.4.1

## 0.2.2

### Patch Changes

- [#634](https://github.com/winsznx/routedock/pull/634) [`eedb5fd`](https://github.com/winsznx/routedock/commit/eedb5fdad6ac4b4352fb5430376ad6fa22bf052e) Thanks [@TS-mfon](https://github.com/TS-mfon)! - Require the patched MCP SDK and refresh the workspace dependency graph to address published security advisories.

- [#580](https://github.com/winsznx/routedock/pull/580) [`7502381`](https://github.com/winsznx/routedock/commit/750238105902815376f38d94885d815990cf264a) Thanks [@TheWeirdDee](https://github.com/TheWeirdDee)! - `open_session` now resolves a bare provider origin to the streaming endpoint published in the provider's manifest (`endpoints.stream`, or the only endpoint), instead of sending vouchers and the closing `DELETE` to the origin itself, where they were paid for and then returned HTTP 404. The resolved URL must be `GET` and on the same origin. If none qualifies, the call fails without opening a session and lists the manifest's endpoints. The success payload now includes `endpoint_url`, and the `url` schema description and docs ask for the full streaming endpoint.

- [#581](https://github.com/winsznx/routedock/pull/581) [`59c72e7`](https://github.com/winsznx/routedock/commit/59c72e7416b68d1fff8e3e9eed9cbacf0bd89ceb) Thanks [@TheWeirdDee](https://github.com/TheWeirdDee)! - `pay_for_data` now rejects a missing, empty, non-string, zero, negative or non-numeric `max_amount` (for example `"$0.01"`) before contacting the provider. Previously these parsed to `NaN`, the price comparison was always false, and the payment went through with no per-request ceiling. Price and `max_amount` are now compared exactly in stroops instead of as floats.

- [#601](https://github.com/winsznx/routedock/pull/601) [`b129d34`](https://github.com/winsznx/routedock/commit/b129d344cf3ee33069372417972f7b42be73ac48) Thanks [@Olalolo22](https://github.com/Olalolo22)! - Gracefully close open MPP sessions with bounded timeout on SIGINT, SIGTERM, and stdio transport close ([#565](https://github.com/winsznx/routedock/issues/565)).

- [#599](https://github.com/winsznx/routedock/pull/599) [`295c372`](https://github.com/winsznx/routedock/commit/295c37203d9c599528bf0df2e0edba5bebd6ad35) Thanks [@Olalolo22](https://github.com/Olalolo22)! - Report current package version from package.json and validate STELLAR_NETWORK at startup ([#568](https://github.com/winsznx/routedock/issues/568)).

- [#625](https://github.com/winsznx/routedock/pull/625) [`aa99d8d`](https://github.com/winsznx/routedock/commit/aa99d8d4980f95fd373c029957780cfc1baa57f5) Thanks [@chiomailekuba](https://github.com/chiomailekuba)! - Enable npm provenance for releases and include repository, homepage, and issue links in package metadata.

- [#630](https://github.com/winsznx/routedock/pull/630) [`461ca6a`](https://github.com/winsznx/routedock/commit/461ca6afd0231259343d647bada89994f5bc9b11) Thanks [@chiomailekuba](https://github.com/chiomailekuba)! - Declare Node.js 22 as the minimum supported runtime, add npm discovery keywords, and document the testnet-only Nulth SDK API and mock prover limitations. Align the MCP build target with the declared runtime.

- Updated dependencies [[`03b8313`](https://github.com/winsznx/routedock/commit/03b8313610038944de30f9ba3f4dc8e62b2c6c54), [`444616f`](https://github.com/winsznx/routedock/commit/444616f4156f5292af2d9e56acf034b3baddf609), [`8610b92`](https://github.com/winsznx/routedock/commit/8610b92562f385bb6f24f7b2e7d14ed09dac6040), [`5a8337a`](https://github.com/winsznx/routedock/commit/5a8337ad3f5a236bdf0f3997a12bfe38281d98d5), [`7fef310`](https://github.com/winsznx/routedock/commit/7fef310df21da12e5ef39446d14198194e787f6b), [`96c36ce`](https://github.com/winsznx/routedock/commit/96c36ce0de8e280f20628a1e98e03dc36b59a2c9), [`5f99643`](https://github.com/winsznx/routedock/commit/5f99643e4f0ce27bf0deb7d57f2b136f9da64df5), [`a4fee9e`](https://github.com/winsznx/routedock/commit/a4fee9ee551213e3194de90442cec7d666156971), [`4a14cb7`](https://github.com/winsznx/routedock/commit/4a14cb749dc056fed06590f6973502f42b9db362), [`aa99d8d`](https://github.com/winsznx/routedock/commit/aa99d8d4980f95fd373c029957780cfc1baa57f5), [`5d5aa72`](https://github.com/winsznx/routedock/commit/5d5aa72ab7fd52c2676be563e1f22a0d376f1634), [`03e6aa2`](https://github.com/winsznx/routedock/commit/03e6aa28e63bbb86bc23b252470dc694e3cae1e7), [`461ca6a`](https://github.com/winsznx/routedock/commit/461ca6afd0231259343d647bada89994f5bc9b11), [`6564e7c`](https://github.com/winsznx/routedock/commit/6564e7cd9b56cedfab996eed63bdcd79aec34164), [`8f2dd0c`](https://github.com/winsznx/routedock/commit/8f2dd0c05ea105cb0010d6b32718d553e94c1bc2), [`822845f`](https://github.com/winsznx/routedock/commit/822845f5a53db280b714c8d8bdbe4f498134bff7), [`2ab829b`](https://github.com/winsznx/routedock/commit/2ab829b95571cc30750ea20cd6a906406eb78404), [`9f51484`](https://github.com/winsznx/routedock/commit/9f514848dcc56642aa46fefad4ffd74f36f8452d), [`13fcf55`](https://github.com/winsznx/routedock/commit/13fcf55d7824b823fb501b76ea1a3f138e7fb7e1), [`d3f5b59`](https://github.com/winsznx/routedock/commit/d3f5b590e77674ddb65703f5cd193d0f242a5799), [`a5395fe`](https://github.com/winsznx/routedock/commit/a5395feb57332117151fc549dfd14c8425e943bc), [`4bd75a5`](https://github.com/winsznx/routedock/commit/4bd75a5033f7f4d273900a8c4427e2e743a98f0e), [`e16df60`](https://github.com/winsznx/routedock/commit/e16df603eee29a0dcbbbcfacade3f6a3923e6c67), [`8047934`](https://github.com/winsznx/routedock/commit/8047934217d4276c55f6ac2123c09c2cf531a0d2), [`4fd2446`](https://github.com/winsznx/routedock/commit/4fd24465f222e6e9d089a91196e85b8d888c245c), [`12dbfba`](https://github.com/winsznx/routedock/commit/12dbfba49ea763a647ce45bc86b6d0dbac68fb1e), [`9d53c25`](https://github.com/winsznx/routedock/commit/9d53c2535b8c7d34b66f1c9e044923496274571e)]:
  - @routedock/routedock@0.4.0

## 0.2.1

### Patch Changes

- Updated dependencies [[`7b54060`](https://github.com/winsznx/routedock/commit/7b54060fed748f6bb2a5af24558463c976913a9d), [`8185ad3`](https://github.com/winsznx/routedock/commit/8185ad30b730afce922c1599b1ce835e403cb2e9), [`56e9711`](https://github.com/winsznx/routedock/commit/56e9711b061aee16af5b01244062f2b46a9deb17), [`e591dd7`](https://github.com/winsznx/routedock/commit/e591dd7b2a25bb027c89b28a470fe90453f8d925), [`d6da43e`](https://github.com/winsznx/routedock/commit/d6da43e7eefb5a6488647c17240d356cac961da6), [`4c69763`](https://github.com/winsznx/routedock/commit/4c69763dde284c04d80592738f1fc2405d9c1cdc), [`70fbcd5`](https://github.com/winsznx/routedock/commit/70fbcd55f55180c1162de33225a7568a1925409f), [`fad93c8`](https://github.com/winsznx/routedock/commit/fad93c8d3b9b8705ff10e6434fb7c00e36cdc74e), [`ddb2cbe`](https://github.com/winsznx/routedock/commit/ddb2cbe455e7b7940a402a9e49943cebbb191765), [`dc56f20`](https://github.com/winsznx/routedock/commit/dc56f20a559cab655d3da4b3fd2e550a52645f9b), [`6d95ccd`](https://github.com/winsznx/routedock/commit/6d95ccd5804d48c114c5bf8a8edf36a365b3027e), [`8216cd6`](https://github.com/winsznx/routedock/commit/8216cd699ce85b975323212dc6a6d041749d936a)]:
  - @routedock/routedock@0.3.0

## 0.2.0

### Minor Changes

- [#180](https://github.com/winsznx/routedock/pull/180) [`4da4b78`](https://github.com/winsznx/routedock/commit/4da4b78729b0a31866cef1c99539f54152734293) Thanks [@Jaydearcadian](https://github.com/Jaydearcadian)! - Restore the public npm release pipeline, build every publishable package before publication, and prepare the RouteDock packages for their 0.2.0 releases.

### Patch Changes

- [#519](https://github.com/winsznx/routedock/pull/519) [`125ec27`](https://github.com/winsznx/routedock/commit/125ec27cdb8663254d79c7bf03e99472e26d75ee) Thanks [@chykason77-blip](https://github.com/chykason77-blip)! - `stream_session` now returns the messages it already paid for when a later voucher in the batch fails (local spend cap reached, provider 4xx/5xx) instead of replacing the whole result with a bare error, and reports `count` and `stats` alongside them. `max_messages` is bounded to an integer from 1 to 50, and the per-call stream generator is closed so it does not linger between calls.

- [#467](https://github.com/winsznx/routedock/pull/467) [`155e610`](https://github.com/winsznx/routedock/commit/155e610d1a2cd0a8419b3169e484183a342dd666) Thanks [@joydeelish](https://github.com/joydeelish)! - Publish only dist/ and README.md from each package.

- Updated dependencies [[`34a1a79`](https://github.com/winsznx/routedock/commit/34a1a7961b9aa61a006a654ea8c1835b0529002e), [`4da4b78`](https://github.com/winsznx/routedock/commit/4da4b78729b0a31866cef1c99539f54152734293), [`e0eea65`](https://github.com/winsznx/routedock/commit/e0eea652e4893373e147f785344987e19f66cac6), [`d9ac7f4`](https://github.com/winsznx/routedock/commit/d9ac7f4fbf095f47acb2b9d9fc305f4157b12ee3), [`772106d`](https://github.com/winsznx/routedock/commit/772106de701d782447df93a0c017699b41f1bf15), [`5c6b01f`](https://github.com/winsznx/routedock/commit/5c6b01ff33117688f65ef3bcc1d6e40e20a4e7d8), [`b9f4fd6`](https://github.com/winsznx/routedock/commit/b9f4fd615019fe2b85903478eca9b6b4e195de6c), [`8a69faf`](https://github.com/winsznx/routedock/commit/8a69faf805c9638fba44350913d43d85940f500f), [`11b531f`](https://github.com/winsznx/routedock/commit/11b531fa799082d70645a3d07f7e29a2ff16553c), [`28716eb`](https://github.com/winsznx/routedock/commit/28716eb373d9a575b7e8b1f650b532373cfccd20), [`98fc671`](https://github.com/winsznx/routedock/commit/98fc671b25d858010a5bc52c451b936852028be7), [`a9872e0`](https://github.com/winsznx/routedock/commit/a9872e0a59b0b2055cf5cb6e20be60a6445e23b6), [`665ace7`](https://github.com/winsznx/routedock/commit/665ace7d45422c7190b3331196316ba63b181243), [`b9d8b7e`](https://github.com/winsznx/routedock/commit/b9d8b7ef84f9cf3b484efc4b56d06de93dd193be), [`e22f931`](https://github.com/winsznx/routedock/commit/e22f9314e9176eee5452cf7eb6ae2fafbba00760), [`2f44845`](https://github.com/winsznx/routedock/commit/2f448451c6e419ff75b45280ceb4d3b4518d52c0), [`e571dd4`](https://github.com/winsznx/routedock/commit/e571dd4f0b6b4f9058235eca0bb0d5ecf262e047), [`155e610`](https://github.com/winsznx/routedock/commit/155e610d1a2cd0a8419b3169e484183a342dd666), [`20d6e82`](https://github.com/winsznx/routedock/commit/20d6e829be31d84860e9e706c1d19afb76cdd640), [`2eac983`](https://github.com/winsznx/routedock/commit/2eac983f738b83fecbc259b94e55d27c4b9dd7d7), [`59b0fc9`](https://github.com/winsznx/routedock/commit/59b0fc9fb3b95c9a22f8aeb1c73d332c9398412a), [`f36fd32`](https://github.com/winsznx/routedock/commit/f36fd329e4cfaaf73466b5e501f2c2e8325c253c), [`4d89d36`](https://github.com/winsznx/routedock/commit/4d89d36099a71d652b4b15f515af398d502eccd7), [`291afa5`](https://github.com/winsznx/routedock/commit/291afa5a1f443136a62f59eea360ac35f6191d4b), [`6ae3ff5`](https://github.com/winsznx/routedock/commit/6ae3ff506bcf7c969d928821dd0aa1d89240b17c), [`890c491`](https://github.com/winsznx/routedock/commit/890c4918567a1124569fd99246d4983142f440fd), [`8b9b431`](https://github.com/winsznx/routedock/commit/8b9b431edd705c3ecc704f701fd11b109e8a18cb), [`d291a14`](https://github.com/winsznx/routedock/commit/d291a14ef40faa9daca60d514569a4abc4d26a64), [`69bd6bf`](https://github.com/winsznx/routedock/commit/69bd6bfb920e6e9aaea23259fb1d9e3c07e3b4d1), [`5df718e`](https://github.com/winsznx/routedock/commit/5df718ef257a33587a0e9319fc87ca7d009a1339), [`527ab9a`](https://github.com/winsznx/routedock/commit/527ab9a55cbc48671b8f71fe0e3a69f90a0adcbd), [`457f462`](https://github.com/winsznx/routedock/commit/457f46258f29d53fe4188583abf47677594dc80a), [`5d6f6b1`](https://github.com/winsznx/routedock/commit/5d6f6b1f412b24d5eaf3112c8d1936f97bad7b42)]:
  - @routedock/routedock@0.2.0
