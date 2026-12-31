# RouteDock

**Unified payment execution layer for autonomous agents on Stellar**

[![npm](https://img.shields.io/npm/v/@routedock/routedock)](https://www.npmjs.com/package/@routedock/routedock) [![CI](https://github.com/winsznx/routedock/actions/workflows/ci.yml/badge.svg)](https://github.com/winsznx/routedock/actions/workflows/ci.yml) ![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg) ![Network: Stellar](https://img.shields.io/badge/network-Stellar%20testnet%20%2B%20mainnet-brightgreen)

---

## The Problem

Three payment protocols exist on Stellar for agent-to-service transactions: x402 (Coinbase), MPP charge (Stripe/Stellar), and MPP session channels (stellar-experimental). Each has a separate SDK, a separate integration path, and no discovery mechanism. The one-way-channel Soroban contract is unaudited and has no safe integration path. Every agent team hardcodes payment logic per endpoint.

## The Solution

```ts
import { RouteDockClient } from '@routedock/routedock'

const client = new RouteDockClient({ wallet, network: 'testnet' })
const result = await client.pay('https://provider.example.com/price')
// result.mode → 'x402' | 'mpp-charge' | 'mpp-session' | 'mpp-session-ws' (selected automatically)
```

One SDK. One function call. The mode is selected from the provider's `routedock.json` manifest. The agent writes nothing else.

---

## Architecture

```mermaid
graph LR
  Agent --> ModeRouter
  ModeRouter --> x402Client
  ModeRouter --> MppChargeClient
  ModeRouter --> MppSessionClient

  x402Client -->|mainnet| OZFacilitator["OZ Facilitator"]
  x402Client -->|testnet| LocalFacilitator["Local Facilitator"]
  OZFacilitator --> Stellar
  LocalFacilitator --> Stellar

  MppChargeClient --> StellarSAC["Stellar SAC transfer"]
  StellarSAC --> Stellar

  MppSessionClient --> ChannelContract["one-way-channel\nSoroban contract"]
  ChannelContract --> Stellar

  x402Client --> ProviderA["Provider A\n/price"]
  MppChargeClient --> ProviderA
  MppSessionClient --> ProviderB["Provider B\n/stream/orderbook"]
```

---

## Security Architecture

| Layer | Mechanism | Enforcement Point |
|---|---|---|
| Application | per-voucher challenge guard (channel, amount, cumulative) | `packages/sdk/src/client/MppSessionClient.ts:reserveNextCumulative` |
| Application | manifest schema validation (AJV draft-07) | `packages/sdk/src/client/ModeRouter.ts` |
| Database | monotonic cumulative trigger | `supabase/migrations/001_init.sql:37,50` |
| Database | RLS on sessions table | `supabase/migrations/001_init.sql:128-131` |
| Contract | daily USDC cap policy | `contracts/agent-vault/src/lib.rs:__check_auth` |
| Contract | endpoint allowlist policy | `contracts/agent-vault/src/lib.rs:__check_auth` |
| Contract | session key expiry | `contracts/agent-vault/src/lib.rs:__check_auth` |
| Contract | 17,280-ledger Wasm upgrade notice period | `contracts/agent-vault/src/lib.rs:propose_upgrade` / `execute_upgrade` |
| Contract | one-way-channel signature verification | [`CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH`](https://stellar.expert/explorer/testnet/contract/CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH) |

### Security Notice

The one-way-channel Soroban contract (`stellar-experimental/one-way-channel`) has **NOT been audited**. RouteDock wraps it with safe defaults (17280-ledger refund window, durable session store with monotonic invariant, DB-level trigger enforcement). Production mainnet use should await a formal audit.

**Audit Status:**
- Shortlisted auditors: [OtterSec](https://ottersec.com/), [Hacken](https://hacken.io/), [Trail of Bits](https://trailofbits.com/)
- SCF Audit Bank application: Submitted

The vault's single admin can still rotate agent keys and change caps, allowlists, and expiry. The upgrade timelock guarantees advance notice before the contract enforcement code itself is replaced; it does not make the admin trustless. Operators and governed payers should monitor `upgrade_proposed` and `upgrade_cancelled`, review every target Wasm hash, and use `pending_upgrade` to display the exact earliest execution ledger.

## Soroban Events

The `agent-vault` contract emits structured events that indexers and Stellar Expert can attest to without parsing tx state changes.

| Event | Topics | Data | When |
|---|---|---|---|
| `vault_initialized` | `(Symbol, admin: Address)` | `(agent_pk: BytesN<32>, daily_cap: i128, lifetime_cap: i128, expiry_ledger: u32, allowlist: Map<Address, i128>)` | Once, from `__constructor` at deploy. The vault's starting policy |
| `payment_authorized` | `(Symbol, payer: Address, payee: Address)` | `(amount: i128, asset: Address, daily_cumulative: i128)` | Each successful auth pass in `__check_auth` |
| `session_settled` | `(Symbol, channel_id: Address, payee: Address)` | `(payer: Address, cumulative_amount: i128, voucher_count: u32)` | After channel close, the provider calls `record_session_settlement` on the session's vault, authorized by its own allowlisted payee key. **`payer`, `cumulative_amount` and `voucher_count` are asserted by the payee and are not verified on-chain** (see below) |
| `cap_updated` | `(Symbol, scope: Symbol)` where `scope` is `daily` or `lifetime` | `(old_cap: i128, new_cap: i128)` | `set_daily_cap` / `set_lifetime_cap` |
| `allowlist_updated` | `(Symbol, payee: Address)` | `(previous_sub_cap: Option<i128>, new_sub_cap: Option<i128>)` | `add_to_allowlist` (`new_sub_cap` is `Some`; `previous_sub_cap` is `None` for a first listing) or `remove_from_allowlist` (`new_sub_cap` is `None`). Removing a payee that is not listed emits nothing |
| `expiry_updated` | `(Symbol, admin: Address)` | `(old_expiry: u32, new_expiry: u32)` | `set_expiry` |
| `agent_key_rotated` | `(Symbol)` | `(old_pk: BytesN<32>, new_pk: BytesN<32>)` | `set_agent_pubkey` |
| `admin_transfer_requested` | `(Symbol, admin: Address, new_admin: Address)` | `()` | `transfer_admin` |
| `admin_changed` | `(Symbol, old_admin: Address, new_admin: Address)` | `()` | `accept_admin` |
| `vault_frozen` | `(Symbol, admin: Address)` | `()` | `freeze`, only when the vault was not already frozen |
| `vault_unfrozen` | `(Symbol, admin: Address)` | `()` | `unfreeze`, only when the vault was frozen |
| `upgrade_proposed` | `(Symbol)` | `(new_wasm_hash: BytesN<32>, ready_at_ledger: u32)` | Admin schedules a Wasm change and starts the notice period |
| `upgrade_cancelled` | `(Symbol)` | `(new_wasm_hash: BytesN<32>, ready_at_ledger: u32)` | Admin cancels a scheduled Wasm change |
| `upgraded` | `(Symbol)` | `(new_wasm_hash: BytesN<32>)` | A ready Wasm proposal executes successfully |

> **Breaking change for event consumers.** `expiry_updated` data was `new_expiry: u32`; it is now `(old_expiry, new_expiry)`. `agent_key_rotated` data was `new_pk`; it is now `(old_pk, new_pk)`. `allowlist_updated` data was `Option<i128>` (the new sub-cap, or `None` on removal); it is now `(previous_sub_cap, new_sub_cap)`. `vault_frozen` and `vault_unfrozen` gained an `admin` topic. `vault_initialized` is new, and vaults deployed before it existed never emitted it.

> **Large allowlists.** `vault_initialized` carries the whole deploy-time allowlist, and Soroban caps the contract events of one transaction at about 16 KiB. At roughly 60 bytes per entry, a constructor with a few hundred payees cannot emit the event, so the deploy fails. Deploy with a smaller allowlist and add the remaining payees with `add_to_allowlist`.

### How a session finds its vault

An agent chooses the vault that should receive its `session_settled` record with the optional `settlementVault` setting on `openSession()`. The client signs a domain-separated binding of the network, channel contract and vault with the vault's agent keypair (or the wallet keypair when the wallet is the vault's registered agent key) and attaches it to the session-open voucher credential. The provider reads the named vault's `agent_pubkey()`, verifies that signature against it, and simulates `allowlist_sub_cap(payee)` before building the record transaction; if the session names no vault, the signature is invalid, or the provider's payee is not allowlisted, it skips the record with a debug log and sends no transaction.

`vaultSettlement.contract` (and the deprecated `AGENT_VAULT_CONTRACT` / `AGENT_VAULT_CONTRACT_ID` env fallback) is now an explicit **single-tenant override**, used only when a session names no vault. It does not override a vault named by the payer. Retried records are idempotent: `SettlementAlreadyRecorded` (error code 17) is treated as success rather than reported as a failure.

### Reconstructing vault state from events

Replay the vault's events in ledger order:

1. Start from `vault_initialized`: admin, agent key, daily cap, lifetime cap, expiry and the full deploy-time allowlist.
2. Apply `cap_updated`, `allowlist_updated`, `expiry_updated`, `agent_key_rotated` and `admin_changed` as they arrive. Each carries the previous value, so a gap in the stream is detectable: the `old`/`previous` value must equal what you hold.
3. Toggle frozen state on `vault_frozen` / `vault_unfrozen`. These only fire on a real change, so every event is a transition.
4. `admin_transfer_requested` is a pending request, not a change of admin; the admin only changes on `admin_changed`.

`payment_authorized` reflects spend the vault enforced; `session_settled` is asserted by the payee. A vault deployed before `vault_initialized` existed has no starting-state event, so read its storage (or its deploy transaction arguments) for the initial configuration.

```bash
stellar events --network testnet --start-ledger <LEDGER> --contract-id <VAULT_ID>
```

**`payment_authorized` vs `session_settled`.** `payment_authorized` is emitted from `__check_auth`, so it reflects spend the vault actually enforced. `session_settled` does not carry that guarantee: the vault only checks that the caller is an allowlisted payee that signed the call, that the amount is positive, that the vault is not frozen, and that this `channel_id` has not been recorded before. The `payer`, `cumulative_amount` and `voucher_count` fields are whatever the payee passed; they are not bound to the vault or to the channel contract's close. Check them against the channel close transaction before using them to reconcile spend.

`record_session_settlement` fails with `ContractFrozen` while the vault is frozen, and with `SettlementAlreadyRecorded` (error code 17) when the `channel_id` was already recorded; neither emits an event. The RouteDock provider treats error 17 as success on a retried record.

---

## Live Testnet Transactions

All produced by a single autonomous agent run against two live provider services. No mocks.

| Type | Tx Hash | Explorer |
|---|---|---|
| x402 settlement | `5f603387807faacdc02c71efb74b26091b1be67740f74dfd581d23d643e2db64` | [view](https://stellar.expert/explorer/testnet/tx/5f603387807faacdc02c71efb74b26091b1be67740f74dfd581d23d643e2db64) |
| Channel open (deploy) | `6ceba32ba2cfd7f3145090c2e6f741db65ae4e4116f3204f2c3173b5266b98ff` | [view](https://stellar.expert/explorer/testnet/tx/6ceba32ba2cfd7f3145090c2e6f741db65ae4e4116f3204f2c3173b5266b98ff) |
| Channel close (50 vouchers settled) | `234dcbb34cfb7a086f17474f57cacaa9edee8bc8dee873e8f2b851abc0a29a20` | [view](https://stellar.expert/explorer/testnet/tx/234dcbb34cfb7a086f17474f57cacaa9edee8bc8dee873e8f2b851abc0a29a20) |
| Policy rejection | NO TX — daily cap enforced locally before any broadcast | — |

**50 interactions. 2 on-chain transactions.** The channel close settled the cumulative amount for all 50 vouchers in a single Soroban invocation.

Contracts deployed on testnet:
- Agent vault: [`CAX5IDLC2XHGQSEA2YN3LPLZ7EXLMRXYX3HFJGKFXS6B7OQXBKWO44LT`](https://stellar.expert/explorer/testnet/contract/CAX5IDLC2XHGQSEA2YN3LPLZ7EXLMRXYX3HFJGKFXS6B7OQXBKWO44LT)
- One-way channel: [`CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH`](https://stellar.expert/explorer/testnet/contract/CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH)

---

## Install

```bash
npm install @routedock/routedock
```

## Quickstart

```bash
git clone https://github.com/winsznx/routedock && cd routedock
pnpm install

pnpm --filter @routedock/nulth-sdk build
pnpm --filter @routedock/routedock build

cp apps/provider-a/.dev.vars.example apps/provider-a/.dev.vars
# fill in a throwaway testnet key

pnpm --filter provider-a dev
```

> The build-order requirement (SDK builds before provider dev) is documented in [`CONTRIBUTING.md`](CONTRIBUTING.md).

Full demo (both providers + agent): see [`docs/AGENT_RUN_CHECKLIST.md`](docs/AGENT_RUN_CHECKLIST.md).

Mainnet rollout: see [`docs/MAINNET_DEPLOYMENT.md`](docs/MAINNET_DEPLOYMENT.md).

Redeploying `provider-a`/`provider-b`: read [`docs/PROVIDER_REDEPLOY_ORDERING.md`](docs/PROVIDER_REDEPLOY_ORDERING.md) first — a partial redeploy against the current npm SDK version breaks every live client.

---

## Examples

| Example | What it shows |
|---|---|
| [`price-oracle-agent`](examples/price-oracle-agent) | Fetches paid price quotes with one-shot x402 settlements. |
| [`inference-agent`](examples/inference-agent) | Runs a mock inference provider and pays each response with MPP charge. |
| [`agent-to-agent`](examples/agent-to-agent) | Has an orchestrator agent pay a specialist agent for each summary. |
| [`streaming-orderbook-agent`](examples/streaming-orderbook-agent) | Opens an MPP session, consumes 100 voucher-backed orderbook updates, and settles the channel on close. |

From a fresh clone, build the SDKs before starting any example:

```bash
pnpm install
pnpm --filter @routedock/nulth-sdk build
pnpm --filter @routedock/routedock build

cd examples/<name>
cp .env.example .env
# fill in .env
pnpm start
```

---

## Three Payment Modes

### x402 — Pay per request

Server returns HTTP 402. Agent signs a Soroban auth entry for a USDC SAC transfer. On mainnet, the OpenZeppelin facilitator verifies and broadcasts. On testnet, the provider runs a local facilitator (same x402 V2 protocol). One request, one settlement.

### MPP Charge — Pay per action

Agent sends a payment intent via the Stellar MPP charge protocol. USDC transfers natively via the SAC — no facilitator, lower fees. Server verifies and returns the response.

### MPP Session — Pay per time

Agent deposits USDC into a `stellar-experimental/one-way-channel` Soroban contract. For each unit of data consumed, the agent signs an off-chain ed25519 commitment (no RPC call, no transaction fee). The channel settles with one on-chain close transaction for the cumulative amount.

#### Dispute Resolution

If a server crashes mid-session, the agent can reclaim deposited funds using the dispute resolution API. Three methods handle the recovery flow:

- **`session.requestRefund()`** — initiates the refund process on the channel contract, starting the refund window (default 17,280 ledgers ≈24h)
- **`session.settleWithLatestVoucher()`** — server-side counter-mechanism to settle the cumulative amount before the refund window expires, using the highest signed voucher
- **`session.getDisputeStatus()`** — returns the channel state: `'open'`, `'in-refund-window'`, `'refundable'`, or `'settled'`

Raises: `RouteDockDisputeError`, `RouteDockChannelStateError`, `RouteDockRefundWindowError`

### Mode Selection

Deterministic, manifest-driven:

1. Sustained access requested + a session mode available → session
   (`mpp-session-ws` when the caller asks for a WebSocket transport and the
   provider advertises it, otherwise `mpp-session`)
2. `mpp-charge` available → charge (lower fees, no facilitator)
3. `x402` available → x402 (facilitator-backed)
4. Nothing available → throw

### `mpp-session-ws` — WebSocket streaming sessions

Open a channel, negotiate the voucher, then upgrade the HTTP connection to
WebSocket — the transport OpenAI/Anthropic/Google-style inference providers
speak natively, without an SSE wrapper:

```ts
const session = await client.openSession('https://provider.example.com/stream', {
  mode: 'mpp-session-ws',
})
for await (const chunk of session.stream()) {
  // each WebSocket frame, JSON-decoded
}
await session.close()
```

---

## Discovery: `routedock.json`

Every provider serves `/.well-known/routedock.json`. The SDK fetches and validates it (JSON Schema, AJV) before every call. Agents never hardcode payment logic.

```json
{
  "routedock": "1.0",
  "name": "Stellar DEX Price Feed",
  "modes": ["x402", "mpp-charge"],
  "network": "testnet",
  "asset": "USDC",
  "asset_contract": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  "assets": [
    {
      "asset": "USDC",
      "asset_contract": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      "modes": ["x402"]
    },
    {
      "asset": "XLM",
      "asset_contract": "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      "modes": ["mpp-charge"]
    }
  ],
  "payee": "G...",
  "pricing": {
    "x402": { "amount": "0.001", "per": "request" },
    "mpp-charge": { "amount": "0.0008", "per": "request" }
  },
  "endpoints": { "price": "GET /price" },
  "tags": ["price", "stellar", "dex", "orderbook"]
}
```

Manifests support optional multi-asset scoping via `assets` while preserving root `asset` / `asset_contract` for backward compatibility. See [Multi-Asset Support](docs/MULTI_ASSET_SUPPORT.md) for full details on asset normalization, endpoint-aware selection, and client preflight.

> **Compatibility Notice:** Because the manifest schema uses `additionalProperties: false`, clients older than the multi-asset release will reject manifests containing the new `assets` field. Providers must not emit `assets` until clients have upgraded.

The Supabase `providers` table indexes manifests with `pg_trgm` trigram search — agents query by capability, not by URL.

---

## Provider Integration

### Express

```ts
import { routedock } from '@routedock/routedock/provider'

app.use(routedock({
  modes: ['x402', 'mpp-charge'],
  pricing: { x402: '0.001', 'mpp-charge': '0.0008' },
  asset: 'USDC',
  assetContract: process.env.USDC_ASSET_CONTRACT,
  payee: process.env.STELLAR_PAYEE_ADDRESS,
  payeeSecretKey: process.env.STELLAR_PAYEE_SECRET,
  network: process.env.STELLAR_NETWORK,
  facilitatorApiKey: process.env.OPENZEPPELIN_API_KEY, // mainnet only
  manifest,
}))
app.get('/price', (_req, res) => res.json({ price: '42' }))
```

### Hono (Cloudflare Workers, Bun, Deno Deploy)

```ts
import { Hono } from 'hono'
import { routedockHono } from '@routedock/routedock/provider/hono'

const app = new Hono()

app.use('*', routedockHono({
  modes: ['x402', 'mpp-charge'],
  pricing: { x402: '0.001', 'mpp-charge': '0.0008' },
  asset: 'USDC',
  assetContract: process.env.USDC_ASSET_CONTRACT,
  payee: process.env.STELLAR_PAYEE_ADDRESS,
  payeeSecretKey: process.env.STELLAR_PAYEE_SECRET,
  network: process.env.STELLAR_NETWORK,
  facilitatorApiKey: process.env.OPENZEPPELIN_API_KEY, // mainnet only
  manifest,
}))
app.get('/price', (c) => c.json({ price: '42' }))

export default app
```

One middleware. Handles x402, MPP charge, and MPP session. Serves `routedock.json`. Verifies payments. Settles on-chain.
Mount the middleware at the app root. Clients fetch `/.well-known/routedock.json` from the provider's origin, and the middleware only serves it when the request reaches it at that exact path. The Express middleware answers `/health` the same way. The Hono adapter has no `/health` route.

This example uses in-memory defaults for settlement idempotency and session
state, which aren't safe once requests can land on different isolates or
processes (Cloudflare Workers, Deno Deploy, or any multi-instance deployment).
See [Running a provider in production](packages/sdk/README.md#running-a-provider-in-production)
for the durable stores, cron reconciliation, and `mpp-session-ws` upgrade
route a serverless provider needs.

### Testing your settlement callbacks

Provider authors wiring `onSettled` (e.g. a Supabase write) shouldn't have to mock the whole middleware chain or sign real payments to test that callback. `@routedock/routedock/testing` is the `msw`-equivalent for RouteDock providers: a mock middleware that drives your callbacks with synthetic data.

```ts
import express from 'express'
import request from 'supertest'
import { createMockRoutedockMiddleware } from '@routedock/routedock/testing'

const onSettled = vi.fn() // your real Supabase-writing callback under test

const app = express()
app.use('/price', createMockRoutedockMiddleware({ mode: 'x402', payment: 'auto-pass', onSettled }))
app.get('/price', (_req, res) => res.json({ price: '42' }))

await request(app).get('/price').expect(200)
expect(onSettled).toHaveBeenCalledWith(
  expect.any(String),
  '0.001',
  'x402',
  expect.any(String), // payer
)
```

- `payment: 'auto-pass'` (default) invokes the callbacks with synthetic data, then runs your route handler. `'auto-fail'` responds `402` and skips both — exactly like a rejected payment.
- `mode: 'mpp-session'` and `mode: 'mpp-session-ws'` both drive the full `onSessionOpen → onVoucher* → onSettled` sequence; `onSettled` reports the transport it ran.
- The callbacks receive the same arguments as the real adapter, including `payer` (a Stellar `G...` account by default, or `null`).
- Override synthetic values via `synthetic: { txHash, amount, channelId, rate, voucherCount, payer }`.
- To test a callback with no HTTP server at all, call `runMockSettlement(opts)` directly — it returns the synthetic settlement record.

---

## Monorepo Structure

```
routedock/
├── packages/sdk/            # @routedock/routedock — npm
├── packages/mcp-server/     # @routedock/mcp-server — MCP server for LLM agents
├── apps/web/                # Next.js 16 dashboard + landing — Cloudflare Workers
├── apps/provider-a/         # Cloudflare Worker price endpoint (x402 + MPP charge)
├── apps/provider-b/         # Cloudflare Worker orderbook endpoint (MPP session)
├── contracts/agent-vault/   # Soroban contract account — Stellar
├── agent/                   # Reference autonomous agent
└── supabase/                # Schema + RLS + trigram indexes + Realtime
```

---

## Capabilities

| Capability | Detail |
|---|---|
| x402 settlement (testnet) | Local `ExactStellarFacilitatorScheme` — no third-party dependency |
| x402 settlement (mainnet) | OZ hosted facilitator at `channels.openzeppelin.com/x402` with Bearer auth |
| MPP charge settlement | Server-side broadcast via `@stellar/mpp` pull mode |
| MPP session: off-chain vouchers | 50 vouchers verified — each signed as ed25519 commitment, no on-chain tx per voucher |
| MPP session: on-chain close | Single Soroban `close(amount, signature)` settles the cumulative amount |
| Contract account policy enforcement | `__check_auth` daily cap rejects overspend at the Soroban level |
| Dashboard Realtime | Supabase `postgres_changes` subscriptions on `sessions` and `tx_log` |
| Discovery registry | `providers` table with `pg_trgm` trigram indexes for fuzzy capability search |
| npm package | [`@routedock/routedock@0.1.0`](https://www.npmjs.com/package/@routedock/routedock) |
| MCP server | [`@routedock/mcp-server`](packages/mcp-server) — LLM agent integration via Model Context Protocol |
| Network support | `STELLAR_NETWORK=testnet|mainnet` — single env var switches all code paths |

---

## Deployed Services

| Service | URL | Status |
|---|---|---|
| npm package | [`@routedock/routedock`](https://www.npmjs.com/package/@routedock/routedock) | published |
| Agent vault | `CAX5IDLC2XHGQSEA2YN3LPLZ7EXLMRXYX3HFJGKFXS6B7OQXBKWO44LT` | live (testnet) |
| Channel contract | `CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH` | live (testnet) |
| Dashboard | [routedock.xyz](https://www.routedock.xyz) | live |
| Provider A (price endpoint) | [api-a.routedock.xyz](https://api-a.routedock.xyz) | live |
| Provider B (orderbook endpoint) | [api-b.routedock.xyz](https://api-b.routedock.xyz) | live |

---

## Full Technical Brief

For a detailed walkthrough of the architecture, protocol conformance, security model, and design decisions, see the [Submission Brief](https://github.com/winsznx/routedock/blob/main/docs/SUBMISSION_ONEPAGER.md).

---

## What's next

RouteDock is a **chain-agnostic agent payment protocol with Stellar as its canonical home.** The protocols it unifies aren't Stellar-bound — x402, which RouteDock wraps, was designed multi-chain and already settles on EVM.

The [**Multi-Chain Roadmap**](docs/MULTICHAIN_ROADMAP.md) sketches a `ChainAdapter` interface with the existing Stellar clients as the reference implementation and **EVM (via x402) as the first extension target** — keeping the single-call agent experience (`client.pay(url)`) identical across chains. The plan is additive: the manifest's `chain` field is optional and defaults to `stellar`, so every existing provider and agent keeps working.

---

## License

MIT
