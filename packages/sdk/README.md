# @routedock/routedock
Unified payment execution layer for autonomous agents on Stellar. One SDK for x402, MPP charge, and MPP session — mode selected automatically from the provider's `routedock.json` manifest.

## Requirements

Node.js **22 or newer**, matching the supported runtime of all RouteDock npm packages.

## Install

```bash
npm install @routedock/routedock
```

## Agent Usage

```ts
import { RouteDockClient } from '@routedock/routedock/client'
import { Keypair } from '@stellar/stellar-sdk'

const client = new RouteDockClient({
  wallet: Keypair.fromSecret(process.env.AGENT_SECRET),
  network: 'testnet',
  spendCap: { daily: '1.00', asset: 'USDC' },
})

// Single call — SDK reads manifest, picks mode automatically
const result = await client.pay('https://provider.example.com/price')
// result.data   — response body
// result.txHash — settlement hash (or null for session vouchers)
// result.mode   — 'x402' | 'mpp-charge' | 'mpp-session'

// Sustained streaming access
const session = await client.openSession('https://provider.example.com/stream/orderbook')
for await (const update of session.stream()) {
  console.log(update)
  if (done) break
}
await session.close() // triggers on-chain settlement
```

### POST endpoints and custom headers

`pay()` sends a `GET` with no body by default. For endpoints that take input,
pass `request` with the method, headers and body to send:

```ts
const result = await client.pay('https://provider.example.com/infer', {
  request: {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-trace-id': 'trace-123' },
    body: JSON.stringify({ prompt: 'Explain MPP charge in one sentence' }),
  },
})
```

The same request is replayed on the unpaid 402 probe, the paid request and any
retry, so the body is buffered once (streams are drained up front). Payment
headers set by the SDK — `PAYMENT-SIGNATURE`/`X-PAYMENT` for x402 and
`Authorization` for MPP — always win over a caller header with the same name.
The method also scopes the per-endpoint sunset check, so a sunset `GET /infer`
no longer blocks an active `POST /infer`.

Sessions accept the same field per stream:

```ts
for await (const update of session.stream({
  request: { method: 'POST', body: JSON.stringify({ channel: 'XLM/USDC' }) },
})) {
  console.log(update)
}
```

### Spend cap and other assets

The cap is a single USDC total. If the asset selected for a payment is not
`spendCap.asset` (for example a provider that prices in XLM), `pay()` and
`openSession()` throw `RouteDockPolicyRejectError` with reason
`local_cap_asset_mismatch` before anything is paid, and nothing is added to the
USDC total. USDC-only providers are unaffected. See
`docs/MULTI_ASSET_SUPPORT.md`.

### Endpoint-scoped assets

For manifests with `assets[]`, `pay()` and `estimateCost()` select only modes
that have an eligible asset for the request URL. Default ordering, cost
optimization, and session preferences apply after this filtering. A forced
mode without an eligible asset throws `RouteDockNoSupportedModeError`.

`preflight(url)` returns only eligible modes and their costs. The payment
challenge must use the selected asset's contract; a root USDC contract cannot
replace an endpoint's scoped XLM contract. Single-asset manifests keep their
existing behavior. Standalone `selectMode(manifest, { endpoint: url })` uses
the same filtering; `pay()` and `estimateCost()` always use their actual URL.

### Durable spend cap

The `spendCap` is enforced via a pluggable `SpendStore` (`read()` / `write()`).
By default the client uses an in-memory store that resets on every process
restart — and logs a startup warning — so the cap is **not** durable. For
production, inject a persistent implementation so a crash or restart can't reset
the accumulator and bypass the cap:

```ts
import { RouteDockClient, type SpendStore, type DailySpend } from '@routedock/routedock/client'

const redisSpendStore: SpendStore = {
  async read(): Promise<DailySpend | null> {
    const raw = await redis.get('routedock:dailySpend')
    return raw ? (JSON.parse(raw) as DailySpend) : null
  },
  async write(state: DailySpend): Promise<void> {
    await redis.set('routedock:dailySpend', JSON.stringify(state))
  },
}

const client = new RouteDockClient({
  wallet: Keypair.fromSecret(process.env.AGENT_SECRET),
  network: 'mainnet',
  spendCap: { daily: '1.00', asset: 'USDC' },
  spendStore: redisSpendStore,
})
```

On Node you can use the file-backed store instead. It depends on `node:fs`, so it
lives in a Node-only entry point and is **not** exported from `/client`:

```ts
import os from 'node:os'
import path from 'node:path'
import { RouteDockClient } from '@routedock/routedock/client'
import { FileSpendStore } from '@routedock/routedock/node' // Node only (node:fs)

const client = new RouteDockClient({
  // ...
  spendStore: new FileSpendStore(path.join(os.homedir(), '.routedock', 'spend.json')),
})
```

**Sharing one store between processes.** The client serializes its own
read → check → write, but that only protects one `RouteDockClient`. If two
processes can use the same store (the MCP server and the example agent both
default to `~/.routedock/spend.json`), a plain `read()` / `write()` store can
lose updates and let the cap be exceeded. A shared store must implement the
optional atomic `update(fn, scope)` method, which the client uses automatically.
`FileSpendStore` implements it with an exclusive lock file
(`<file>.lock`, stale locks from crashed processes are broken after 10 s):

```ts
const store: SpendStore = {
  read, write,
  // fn(prev) returns the next state, or undefined to leave it unchanged.
  // Make the read, fn and write atomic (a transaction, CAS loop, lock, ...).
  async update(fn, scope) { /* ... */ },
}
```

**The cap is per paying account, network and asset.** The client passes a scope
(`${network}:${payerAddress}:${asset}`) to the store, and `FileSpendStore`
keeps one daily accumulator per scope in the file. `payerAddress` is the wallet
public key normally, or the vault contract in `agent-vault` / `nulth` custody
modes. A testnet demo run therefore never counts against a mainnet budget, and
two payers sharing one file each get their own cap. A file written by an older
version (one bare accumulator) is adopted by the first client that reads it, so
today's total is kept. A custom `SpendStore` may ignore the optional `scope`
argument, but then it pools every client that uses it into one cap.

`FileSpendStore` expands a leading `~` to the home directory and resolves the
path to an absolute one (`store.filePath`), so `~/.routedock/spend.json` works
even when it comes from a `.env` file. Prefer an absolute path in code, as above,
so the location never depends on the working directory.

### Agent vault (on-chain spend policies)

Pay from an AgentVault contract account (`C...`) instead of a plain keypair, so the
vault's on-chain policies (daily cap, payee allowlist, session expiry, per-payee
and lifetime caps, freeze) apply to every payment:

```ts
const client = new RouteDockClient({
  wallet: feePayerKeypair,
  network: 'testnet',
  vault: {
    mode: 'agent-vault',
    vaultContract: 'C...',   // the deployed AgentVault
    agentSecret: 'S...',     // the ed25519 key registered on the vault as agent_pk
  },
})
```

- **`wallet` is the fee payer only.** The vault contract pays, so the balance
  preflight and the local spend cap follow the vault, not the fee-payer key. A
  funded fee-payer account with no USDC trustline is the normal setup; the
  client does not ask it to hold USDC. Before signing, it simulates the asset
  SAC's `balance(vault)` and throws `RouteDockInsufficientBalanceError` when the
  vault cannot cover the price, without consuming local spend budget.
- **Spend cap scope.** Existing vault users get a fresh accumulator under the
  new payer-based scope key (`${network}:${vaultContract}:${asset}`) after
  upgrading; earlier spend recorded under the fee-payer key is not carried over.
- **x402 only.** `mpp-charge` and `mpp-session` / `mpp-session-ws` throw a clear
  error: the session channel address is not on the vault allowlist and the vault
  rejects create-contract contexts.
- The provider's manifest must be on the same network and, if it declares a
  `vault`, declare `agent-vault`.
- The payment is simulated again after signing, which is when the vault runs its
  policies. A refusal surfaces as `RouteDockPolicyRejectError` with `reason`
  `vault_session_expired` (`#3`), `vault_daily_cap_exceeded` (`#4`),
  `vault_payee_not_allowed` (`#5`) or `vault_frozen` (`#9`).

**Which facilitators accept agent-vault payments.** The vault's `__check_auth`
publishes a `payment_authorized` event next to the asset's `transfer`, so the
simulation of a vault payment carries one event that is not a transfer.

| Facilitator | Vault payer (`C...`) |
| --- | --- |
| RouteDock local facilitator (testnet, or mainnet without `facilitatorApiKey`) | Accepted. Events emitted by the payer contract itself are ignored. Everything else is checked as before: exactly one `transfer`, emitted by the asset contract, with the expected from, to and amount. An event from any third contract is refused. |
| `@x402/stellar` `ExactStellarScheme` used directly | Refused: `invalid_exact_stellar_payload_event_not_transfer`. |
| OpenZeppelin hosted facilitator (`https://channels.openzeppelin.com/x402`, used on mainnet when `facilitatorApiKey` is set) | Refused: `invalid_exact_stellar_payload_event_not_transfer`. Its verifier refuses any non-transfer contract event (`relayer-plugin-x402-facilitator`, `src/stellar/utils.ts`, checked at commit `310480b`, 2026-11-03). |

A mainnet provider that wants to take vault payments has to leave
`facilitatorApiKey` unset, so the local facilitator settles with the payee key.

Fee limit: the local facilitator pays up to 50,000 stroops for a `G...` payer
(the upstream default, unchanged) and up to 1,000,000 stroops (0.1 XLM) for a
contract payer. Using mainnet's fee settings, a typical vault payment costs about
30,000 stroops. About once a month (every ~500,000 ledgers), one payment also
extends the vault instance's and the payee allowlist entry's TTL, and that
payment costs about 330,000 stroops. The 1,000,000 limit leaves room for rent
to rise as network state grows.

## Provider Usage

```ts
import express from 'express'
import { routedock } from '@routedock/routedock/provider'

const app = express()

app.use(routedock({
  modes: ['x402', 'mpp-charge'],
  pricing: { x402: '0.001', 'mpp-charge': '0.0008' },
  asset: 'USDC',
  assetContract: process.env.USDC_ASSET_CONTRACT,
  payee: process.env.STELLAR_PAYEE_ADDRESS,
  network: 'testnet',
  payeeSecretKey: process.env.STELLAR_PAYEE_SECRET,
  manifest,
  onSettled: async (txHash, amount, mode) => {
    console.log(`settled: ${mode} ${amount} USDC — ${txHash}`)
  },
}))
app.get('/price', (_req, res) => res.json({ price: '42' }))
```

Mount the middleware at the app root. Clients fetch `/.well-known/routedock.json` from the provider's origin, and the middleware only serves it when the request reaches it at that exact path. The Express middleware answers `/health` the same way. The Hono adapter has no `/health` route.

### Request bodies and response types

The payment middleware never reads the request body. It verifies the payment from the method, URL and headers only, and leaves the body stream untouched for whatever parses it next, so paid `POST` routes get their input whatever the mounting order:

- **Express:** `express.json()`, `express.raw()`, `multer` and other parsers work mounted before or after `routedock()`. Mounting them after it means unpaid requests are rejected without being parsed.
- **Fastify:** `routedockFastify` runs in an `onRequest` hook, before Fastify parses the body, so register content-type parsers as usual (`addContentTypeParser` included); the route sees `request.body` as it would without payments.
- **Hono:** read the body in the route with `c.req.json()`, `c.req.formData()` and so on.

The only header a settled payment adds to the route's response is `Payment-Receipt`. The route keeps full control of `Content-Type` and `Content-Length`: `res.json()` and Fastify's object serialization send `application/json`, and a route that sets its own type keeps it, on a first payment and on an idempotent replay alike.

The `mpp-session` close (`DELETE`) is answered by the middleware itself. It reads its `{ amount, signature }` JSON body from `req.body` when a parser ran first, or from the request stream when none did.

## Session Lifecycle Hooks

For `mpp-session` mode, the middleware exposes three hooks that fire at each stage of the payment channel lifecycle:

```ts
app.use(routedock({
  modes: ['mpp-session'],
  pricing: { 'mpp-session': { rate: '0.0001', channelContract: CHANNEL_CONTRACT } },
  asset: 'USDC',
  assetContract: USDC_ASSET_CONTRACT,
  payee: PAYEE_ADDRESS,
  network: 'testnet',
  payeeSecretKey: PAYEE_SECRET,
  manifest,
  commitmentPublicKey: COMMITMENT_PUBLIC_KEY,

  // Fires once when the first voucher is verified for a new session
  onSessionOpen: async (channelId) => {
    await db.from('sessions').insert({
      channel_id: channelId,
      status: 'open',
      voucher_count: 0,
    })
  },

  // Fires after each verified ed25519 commitment (off-chain, no tx fee)
  onVoucher: async (voucherIndex, cumulativeAmount) => {
    await db.from('sessions').update({
      voucher_count: voucherIndex,
      cumulative_amount: parseFloat(cumulativeAmount),
    }).eq('channel_id', channelId)
  },

  // Fires after the on-chain channel close settles the cumulative amount
  onSettled: async (txHash, totalPaid, mode) => {
    await db.from('sessions').update({
      status: 'closed',
      settlement_tx_hash: txHash,
    }).eq('channel_id', channelId)
  },
}))
app.get('/stream', (_req, res) => res.json({ price: '42' }))
```

| Hook | When it fires | On-chain? |
|---|---|---|
| `onSessionOpen(channelId)` | First verified voucher in a new session | No |
| `onVoucher(index, cumulativeAmount)` | Each verified ed25519 commitment | No |
| `onSettled(txHash, amount, mode)` | Channel close transaction confirmed | Yes |

## Running a provider in production

The defaults on every adapter — `routedockHono`, Express `routedock()`, and
`routedockFastify()` — are `InMemorySeenTxStore` for `seenTxStore` and
`Store.memory()` for `sessionStore`, and are only safe in a single long-lived
process. Any runtime that can route requests to different isolates or
processes (Cloudflare Workers, Deno Deploy, Lambda@Edge, or even a
multi-instance Node deployment) needs the durable stores below, or an agent
retry can settle a payment twice or lose voucher tracking mid-session.

### Settlement idempotency (`seenTxStore`)

`seenTxStore` guards against double-settlement when an agent retries the same
payment after a timeout. The in-memory default is per-handler and per-process,
so a retry landing in a fresh isolate misses the cache and settles again,
charging twice on-chain.

`SupabaseSeenTxStore` backs it with Postgres, which gives the read-your-writes
consistency this needs. **Don't use Workers KV here** — it's eventually
consistent, so a retry can outrun propagation and reintroduce the double
settle.

Requires the `settlements` table from migration `003_settlement_idempotency`
(see `supabase/migrations/003_settlement_idempotency.sql`; the follow-up
migration `004_settlement_retention.sql` adds cleanup for old rows). The store
needs two required methods, `get`/`set`, plus an optional `claimReplay`;
`SupabaseSeenTxStore` also needs `006_settlement_replay_limit.sql`. The
idempotency key is scoped to the method, path, amount and payee, and a cached
settlement is only replayed within a 60s window and a bounded number of times:

```ts
import { createClient } from '@supabase/supabase-js'
import { routedockHono, SupabaseSeenTxStore } from '@routedock/routedock/provider/hono'

const supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_KEY)
const seenTxStore = new SupabaseSeenTxStore(supabase)

app.use('*', routedockHono({
  modes: ['x402', 'mpp-charge'],
  pricing: { x402: '0.001', 'mpp-charge': '0.0008' },
  asset: 'USDC',
  assetContract: env.USDC_ASSET_CONTRACT,
  payee: env.STELLAR_PAYEE_ADDRESS,
  payeeSecretKey: env.STELLAR_PAYEE_SECRET,
  network: 'testnet',
  manifest,
  seenTxStore,
}))
```

On Cloudflare Workers, `InMemorySeenTxStore` logs a `console.warn` when
constructed so this isn't missed silently — but that check only detects the
Workers user agent, so Bun and Deno operators get no warning today. Don't rely
on it; wire a durable store explicitly.

### Concurrent settlements (`settlementSigners`)

Every x402 and mpp-charge settlement is a Stellar transaction built on the next sequence number of the account that submits it, and Soroban takes one transaction per source account per ledger (about 5 seconds). By default that account is the payee, so a provider settles roughly one payment per ledger.

Within one process, the adapters queue every submission per source account: x402 and mpp-charge settlements, mpp-session channel opens and closes, the `SessionReconciler` and the vault `session_settled` record all wait their turn on the account they submit from, across every middleware instance. Concurrent payments are therefore settled one after another, never refused for reusing a sequence number.

To settle several payments in the same ledger, give the adapter extra signer accounts:

```ts
app.use(routedock({
  // ...
  payeeSecretKey: process.env.STELLAR_PAYEE_SECRET,
  settlementSigners: process.env.STELLAR_SETTLEMENT_SIGNERS?.split(','),
}))
```

- **What they do.** Signer accounts only submit the transaction and pay its fee. Payments still go to the manifest payee, `payTo` doesn't change, and the manifest is still signed by the payee key. The x402 payment requirements list every signer in `extra.facilitatorAddresses`.
- **Funding.** Each signer needs enough XLM for the base reserve plus fees: at most 0.005 XLM per x402 settlement (0.1 XLM when the payer is an agent vault), and whatever the charge transaction bids for mpp-charge. Signers need no USDC trustline.
- **How many.** Each signer settles one payment per ledger, and holds its account until the transaction is confirmed (about one ledger). For a peak of N payments arriving within one ledger, create N signers. Requests beyond that queue, and they answer 503 only after waiting 30 seconds.
- **Retries.** If a submission is refused because the sequence number was taken (another process using the same account), the payment is rebuilt on a fresh sequence number and retried. Every attempt has to get an account within the same 30 seconds. If it still can't be submitted, the response is `503` with `Retry-After`. Nothing reached the chain, so the client resends the same signed payment, which `RouteDockClient` does automatically. A payment that is really invalid still gets a 402.
- **Validation.** Invalid or repeated signer keys fail at startup. The error names the position in the list, never the key.
- **Mainnet with `facilitatorApiKey`.** The hosted OpenZeppelin facilitator settles x402 from its own accounts. `settlementSigners` then applies to mpp-charge only.

**Workers and multiple processes.** The queue lives in memory, so separate processes and Cloudflare Workers isolates can't see each other's submissions. Several isolates can run at once, and each one picks among free signers at random, so give the provider enough signers that two isolates rarely take the same account in the same ledger: at least twice the number of isolates you expect to settle at the same moment. Accounts shared with other services (a wallet, a deploy script) can also take a sequence number unexpectedly. Keep signer accounts for settlement only. When a collision does happen, the retry and the 503 above recover the payment. In `apps/provider-a`, set the comma-separated list with `wrangler secret put STELLAR_SETTLEMENT_SIGNERS`.

### Session state (`sessionStore`)

`sessionStore` backs the `mpp-session` channel store (voucher monotonicity
tracking). The in-memory default doesn't survive isolate eviction, and
`MppSessionClient` issues one HTTP request per voucher — so voucher N and
voucher N+1 can land in different isolates entirely.

> **Note:** this `sessionStore` option takes a `@stellar/mpp` `Store.Store`.
> That's a different thing from this SDK's own `SessionStore` /
> `SupabaseSessionStore` (in `packages/sdk/src/store/SessionStore.ts`), which
> is a separate interface over the Supabase `sessions` table used for
> dashboards and reconciliation. Don't confuse the two.

All three adapters accept the same option. For a multi-instance Node
deployment, pass one shared durable store to every Express and Fastify
instance:

```ts
import express from 'express'
import Fastify from 'fastify'
import { routedock } from '@routedock/routedock/provider'
import { routedockFastify } from '@routedock/routedock/provider/fastify'
import { Store } from '@stellar/mpp/channel/server'

// durableStore is your strongly consistent backend (Postgres, Redis, ...).
const sessionStore = Store.from({
  get: (key) => durableStore.get(key),
  put: (key, value) => durableStore.put(key, value),
  delete: (key) => durableStore.delete(key),
})

const app = express()
app.use(routedock({ ...providerOptions, sessionStore }))

const fastify = Fastify()
await fastify.register(routedockFastify({ ...providerOptions, sessionStore }))
```

mppx's channel store expects read-your-writes consistency, so use a strongly
consistent backend (Postgres, Redis, or a Durable Object) rather than
eventually consistent object storage.

On Cloudflare Workers, back it with a Durable Object per channel so voucher
reads and writes serialize through one instance:

```ts
import { DurableObject } from 'cloudflare:workers'
import { Hono } from 'hono'
import { routedockHono } from '@routedock/routedock/provider/hono'
import { Store } from '@stellar/mpp/channel/server'

// The provider needs @stellar/mpp as a direct dependency for Store.

export class ChannelSession extends DurableObject<Env> {
  private app: Hono | null = null

  private buildApp(): Hono {
    const env = this.env
    const sessionStore = Store.from({
      get: (key: string) => this.ctx.storage.get(key),
      put: (key: string, value: unknown) => this.ctx.storage.put(key, value),
      delete: async (key: string) => {
        await this.ctx.storage.delete(key)
      },
    })

    const app = new Hono()
    app.use('*', routedockHono({
      modes: ['mpp-session'],
      pricing: {
        'mpp-session': { rate: '0.0001', channelFactory: env.CHANNEL_CONTRACT_ID },
      },
      asset: 'USDC',
      assetContract: env.USDC_ASSET_CONTRACT,
      payee: env.STELLAR_PAYEE_ADDRESS,
      payeeSecretKey: env.STELLAR_PAYEE_SECRET,
      network: 'testnet',
      commitmentPublicKey: env.COMMITMENT_PUBLIC_KEY!,
      sessionStore,
      manifest,
    }))
    return app
  }

  override async fetch(request: Request): Promise<Response> {
    this.app ??= this.buildApp()
    return this.app.fetch(request)
  }
}
```

Route all requests for a given channel to the same object, keyed by channel
contract, so vouchers for one channel always serialize through one instance:

```ts
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const id = env.CHANNEL_SESSION.idFromName(env.CHANNEL_CONTRACT_ID)
    return env.CHANNEL_SESSION.get(id).fetch(request)
  },
}
```

Wire the binding and migration in `wrangler.jsonc`:

```jsonc
{
  "durable_objects": {
    "bindings": [{ "name": "CHANNEL_SESSION", "class_name": "ChannelSession" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["ChannelSession"] }]
}
```

### Restart and DELETE close safety

All three adapters persist the last voucher they verified to `sessionStore`
under `routedock:session:voucher:<channelFactory>`: amount, signature, payer,
voucher count and session-open flag. That write happens only after mppx has
verified the voucher, so a crafted header cannot overwrite it. After a
restart, a rebuilt handler reloads the record from the shared store instead of
starting empty.

The `DELETE` close path is shared across `routedockHono`, Express `routedock()`
and `routedockFastify()`, and never broadcasts below the highest verified
voucher:

- mppx's own cumulative entry (`stellar:channel:cumulative:<channelFactory>`)
  in `sessionStore` is a hard floor. A `DELETE` below it gets HTTP 409 and no
  `channelClose` call, even when the routedock voucher record is missing.
- Otherwise the handler closes at the higher of the stored verified record and
  the client-supplied amount, preferring the provider's verified signature.
- When neither a verified voucher record nor a stored cumulative entry exists,
  a positive client-supplied amount is refused with HTTP 409 instead of being
  trusted. Reconcile the highest signed voucher (for example from
  `sessions.last_signature`) before closing, or configure a durable
  `sessionStore` so verified state survives restarts. A body-less `DELETE`
  with no prior vouchers still answers `{ closeTxHash: null }`.

### Orphaned sessions and reconciliation

Without recovery wiring, a session abandoned mid-stream (client disconnects,
goes idle) just sits open forever with funds locked in the channel. Two pieces
are required together:

`onOrphaned` writes the session row as `status: 'closing'` (the `sessions`
table comes from migration `001_init.sql`) so the reconciler can find it.

`idleTimeoutMs` has to be set explicitly. Without it no idle timer is armed,
and an idle (as opposed to disconnected) session is never flagged orphaned.

On Cloudflare Workers it doesn't help yet. The idle timer is a `setTimeout`
inside the Durable Object, and Cloudflare evicts an idle object after roughly
70 to 140 seconds, so the timer never fires. provider-b has the same gap, see
[#314](https://github.com/winsznx/routedock/issues/314).

The status and cumulative-amount fields need to be written separately.
Writing `cumulative_amount` in the same update as `status: 'closing'` can
collide with the `monotonic_cumulative` trigger (`supabase/migrations/001_init.sql:40,48-50`),
which rejects any update where the new amount isn't strictly greater than the
stored one — and `onVoucher` has usually already stored that exact amount, so
the combined update silently fails and the row never reaches `closing`. This
is the same bug tracked as [#338](https://github.com/winsznx/routedock/issues/338):

```ts
app.use('*', routedockHono({
  // ...
  idleTimeoutMs: 5 * 60_000,
  onOrphaned: async (channelId, info) => {
    await supabase.from('sessions')
      .update({ status: 'closing' })
      .eq('channel_id', channelId)
    await supabase.from('sessions')
      .update({
        cumulative_amount: info.cumulativeAmount,
        last_signature: info.lastSignature || null,
        voucher_count: info.voucherCount,
      })
      .eq('channel_id', channelId)
      .lt('cumulative_amount', info.cumulativeAmount)
  },
}))
```

Then schedule `reconcileAbandonedSessions` to actually settle those `closing`
sessions with their latest voucher:

```ts
import { reconcileAbandonedSessions } from '@routedock/routedock/provider/hono'

export default {
  async scheduled(_controller: unknown, env: Env): Promise<void> {
    await reconcileAbandonedSessions({
      supabase,
      network: 'testnet',
      payeeSecretKey: env.STELLAR_PAYEE_SECRET,
      // Only rows untouched for this long are treated as abandoned. Keep it
      // above the largest idleTimeoutMs you set. Default 30 minutes.
      minIdleMs: 30 * 60_000,
      onRecovered: async (channelId, txHash, totalPaid) => {
        console.log(`[reconcile] recovered ${channelId}: ${txHash} (${totalPaid} USDC)`)
      },
    })
  },
}
```

Trigger it on a schedule in `wrangler.jsonc`:

```jsonc
{
  "triggers": {
    "crons": ["*/15 * * * *"]
  }
}
```

A flagged session can still come back. The agent's connection drops, it retries,
and the same channel pays again — so a `closing` row is not proof of
abandonment. Two things keep a live session from being settled underneath the
agent: `onSessionResumed` moves the row back to `open` (and resets
`reconcile_attempts` so it gets the full grace window if re-flagged), and
`minIdleMs` stops the reconciler from closing a row that was touched recently.

```ts
app.use('*', routedockHono({
  // ...
  idleTimeoutMs: 5 * 60_000,
  onSessionResumed: async (channelId, info) => {
    // Never carry cumulative_amount in the same update (see the monotonic
    // trigger above), and the `status` filter is what keeps closed / failed /
    // refunded rows untouched.
    await supabase.from('sessions')
      .update({ status: 'open', reconcile_attempts: 0 })
      .eq('channel_id', channelId)
      .eq('status', 'closing')
  },
}))
```

`onSessionResumed` fires once per orphan flag, on the first verified voucher
after it, and before `onVoucher` for that voucher. `cumulativeAmount` and
`lastSignature` describe the resuming voucher, `voucherCount` includes it, and `reason` is what had flagged the
session (`'connection-closed'` or `'idle-timeout'`). Wired but not handled, a
throwing callback is logged and reported through `onCallbackError`, and the
paid request still succeeds.

When `close()` reports that the channel is already closed on-chain, the
reconciler reads the channel's `withdrawn()` state and settlement events through
the same Soroban RPC instead of trusting the error wording. A channel that paid
this payee is marked `closed`, with `settlement_tx_hash` filled when the
settlement event is still inside RPC event retention. A channel the funder
refunded is marked `refunded` (migration `010_session_refunded_status.sql`) and
is not counted as revenue. If the on-chain read fails, the row stays `closing`
and follows the normal retry/attempt limit. `public_dashboard_stats.total_settled`
counts only `closed` rows with a non-null `settlement_tx_hash`.

### Registering in discovery

A provider doesn't show up in the discovery registry unless it registers
itself. Sign the manifest, then call `registerProvider` inside
`ctx.waitUntil(...)` with a `.catch` so a registry hiccup never blocks serving
a request:

```ts
import { registerProvider, signManifest } from '@routedock/routedock/provider/hono'

const signed = signManifest(manifest, env.STELLAR_PAYEE_SECRET)
ctx.waitUntil(
  registerProvider({
    supabase,
    manifest: signed,
    baseUrl: 'https://your-provider.example.com',
  }).catch((err) => {
    console.error('[registry] failed to register provider:', err)
  }),
)
```

This writes to the `providers` table from migration `001_init.sql`, plus the
columns added by `009_providers_verified_guard.sql`.

Registering never marks a provider verified. `registerProvider` does not send
`verified`, new rows start unverified, and a database trigger rejects any change
to `providers.verified` unless the session is a member of the `routedock_admin`
role (the service key your provider uses is not). An operator verifies a
provider by hand; the `verified` option is deprecated and ignored.

If the stored manifest digest already matches, `registerProvider` skips the
write, and refreshes `last_seen_at` at most once per `touchIntervalMs`
(default one hour).

### On-chain registry

Providers can also be listed on Stellar itself, so discovery keeps working when
Supabase is down. A provider writes two data entries on its payee account:
`routedock_endpoint` (the origin) and `routedock_tags` (a JSON array of
strings). `registerOnChain` does it and refuses values a data entry cannot hold:

```ts
import { registerOnChain } from '@routedock/routedock'

// Use the key that signs the manifest: the account becomes the registered payee.
await registerOnChain({
  secret: env.STELLAR_PAYEE_SECRET,
  endpoint: 'https://api.example.com',
  tags: ['price', 'dex'],
  network: 'mainnet',
})
```

> [!NOTE]
> A Stellar data entry value is limited to **64 bytes**, so the endpoint URL
> (and the encoded tags) must fit in 64 bytes. `registerOnChain` throws before
> touching the network if they do not.

### Discovering providers (`ProviderRegistry`)

`ProviderRegistry` reads both sources and merges them by normalized origin:
Supabase metadata wins for an origin both list, and on-chain accounts fill in
the rest, so an on-chain provider is returned even when Supabase has rows.

```ts
import { ProviderRegistry } from '@routedock/routedock'

const registry = new ProviderRegistry({
  supabase, // optional
  logger, // optional: receives Supabase errors instead of failing silently
  limit: 100, // optional: Supabase rows read, ordered by registered_at
  onChain: {
    horizonUrl: 'https://horizon.stellar.org',
    knownAccounts: ['G...'], // payee accounts that ran registerOnChain
    // network: 'testnet' | 'mainnet' is required for any other Horizon URL
    // (futurenet, standalone, localhost); only the two public hosts are inferred.
  },
})

const providers = await registry.listProviders()
// Optional: { includeUnverified: true } also returns self-registered rows
// (flagged verified:false), { tags: ['price'] } filters inside the query.

// Bind the payment itself to the registered payee, per call:
const provider = providers[0]!
await client.pay(`${provider.base_url}/price`, { expectedPayee: provider.payee })
```

By default only operator-verified Supabase rows are returned. Each record
carries the registered `payee`. Pass it as the per-call `expectedPayee` of
`estimateCost`, `pay` or `openSession` (it overrides the client-wide
`expectedPayee`): the manifest that call fetches must be signed by that key, or
`RouteDockSignatureError` is thrown before anything is paid or signed, even if
the provider serves a different manifest to each request. The MCP server does
this automatically (see its README). `fetchProviderManifest(record)` remains
available for a standalone bound fetch.

### Serving `mpp-session-ws`

`mpp-session-ws` upgrades the HTTP connection to a WebSocket after the
handshake's payment is verified. Hono's `upgradeWebSocket` calls its callback
before it looks at the `Upgrade` header, so a guard placed only inside that
callback (throwing when `mppSessionWsVerified(c)` is false) also fires — and
throws — for an ordinary `mpp-session` GET on the same route, which has
nothing to do with a WebSocket handshake. Check the header in a separate
middleware ahead of the upgrade route instead, and let a second, plain route
serve `mpp-session` requests once the payment middleware has verified them:

```ts
import { upgradeWebSocket } from 'hono/cloudflare-workers'
import { routedockHono, mppSessionWsVerified } from '@routedock/routedock/provider/hono'

app.use('*', routedockHono({
  modes: ['mpp-session', 'mpp-session-ws'],
  pricing: {
    'mpp-session': { rate: '0.0001', channelFactory: env.CHANNEL_CONTRACT_ID },
    'mpp-session-ws': { rate: '0.0001', channelFactory: env.CHANNEL_CONTRACT_ID },
  },
  asset: 'USDC',
  assetContract: env.USDC_ASSET_CONTRACT,
  payee: env.STELLAR_PAYEE_ADDRESS,
  payeeSecretKey: env.STELLAR_PAYEE_SECRET,
  network: 'testnet',
  commitmentPublicKey: env.COMMITMENT_PUBLIC_KEY!,
  manifest,
}))

app.get(
  '/stream',
  async (c, next) => {
    const isUpgrade = c.req.header('upgrade')?.toLowerCase() === 'websocket'
    if (isUpgrade && !mppSessionWsVerified(c)) {
      return c.json({ error: 'refusing unverified WebSocket handshake' }, 403)
    }
    await next()
  },
  upgradeWebSocket(() => ({
    onMessage: (_evt, ws) => {
      ws.send(JSON.stringify({ type: 'ack' }))
    },
  })),
)

// mpp-session (HTTP) requests land here after the middleware verified the voucher.
app.get('/stream', (c) => c.json({ data: '...' }))
```

### Workers-safe imports

Every snippet above imports from `@routedock/routedock/provider/hono`, which
re-exports `routedockHono`, `mppSessionWsVerified`, `registerProvider`,
`signManifest`, `SupabaseSeenTxStore` and `reconcileAbandonedSessions`. Don't
import from `@routedock/routedock/provider` in a Workers snippet — that's the
Node-only Express entry point and pulls in dependencies (like `express`) that
don't run on Workers.

### Runtime-neutral entry points

`@routedock/routedock/client`, `/react` and `/provider/hono` use only
Web-standard APIs. They run in browsers, Cloudflare Workers (no `nodejs_compat`
needed for this package), Bun, Deno and Node, and contain no `node:*` imports or
`Buffer` references. CI enforces this (`node scripts/check-runtime-neutral.mjs`)
against the built output.

Anything that needs Node built-ins is kept out of those entries:

| Import | Runtime | Notes |
| --- | --- | --- |
| `@routedock/routedock/client`, `/react`, `/provider/hono` | any | runtime-neutral |
| `@routedock/routedock/node` | Node only | `FileSpendStore` (`node:fs`) |
| `@routedock/routedock/provider`, `/provider/fastify` | Node only | Express/Fastify adapters |
| `@routedock/routedock` | Node | full SDK, includes `FileSpendStore` |

Third-party dependencies are outside this guarantee: for example `mppx` imports
`node:util`, so a Worker that uses it can still need `nodejs_compat`.

## React Integration

> **Warning:** These hooks create a RouteDockClient in the browser, so the wallet secret and any commitmentSecret are readable by anyone who loads the page.
>
> Next.js inlines every `NEXT_PUBLIC_*` variable into the client bundle at build time, so never put a Stellar secret in one.
>
> Only use these hooks with a dedicated, low-balance testnet key, and spendCap does not protect a key that has leaked.
>
> For production or mainnet, keep RouteDockClient on the server (a route handler or server action) and read the key from a non-public variable such as `AGENT_SECRET`, as the Agent Usage section does.

`@routedock/routedock/react` provides hooks for client construction, payments, sessions, and live tx log subscription. Wrap your app with `RouteDockProvider`:

```tsx
import { RouteDockProvider, useRouteDockClient } from '@routedock/routedock/react'
import { createClient } from '@supabase/supabase-js'

// Dedicated throwaway testnet key. Never a funded or mainnet key.
const THROWAWAY_TESTNET_SECRET = 'S...'

function App({ children }: { children: React.ReactNode }) {
  const client = useRouteDockClient({
    wallet: THROWAWAY_TESTNET_SECRET,
    network: 'testnet',
    spendCap: { daily: '1.00', asset: 'USDC' },
  })
  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
  )
  return (
    <RouteDockProvider client={client} supabase={supabase}>
      {children}
    </RouteDockProvider>
  )
}
```

### Paying from the server

```ts
// app/api/price/route.ts (runs on the server only)
import { RouteDockClient } from '@routedock/routedock/client'

const client = new RouteDockClient({
  wallet: process.env.AGENT_SECRET!,
  network: 'testnet',
  spendCap: { daily: '1.00', asset: 'USDC' },
})

export async function POST() {
  const result = await client.pay('https://provider.example.com/price')
  return Response.json({ mode: result.mode, txHash: result.txHash, data: result.data })
}
```

### `usePay(url, options?)`

```tsx
import { usePay } from '@routedock/routedock/react'

function PriceButton() {
  const { pay, result, loading, error } = usePay('https://provider.example.com/price')
  if (error) return <span>Error: {error.message}</span>
  return (
    <button onClick={pay} disabled={loading}>
      {loading ? 'Paying…' : result ? `Paid: ${result.txHash}` : 'Pay 0.001 USDC'}
    </button>
  )
}
```

### `useSession(url, options?)`

```tsx
import { useEffect } from 'react'
import { useSession } from '@routedock/routedock/react'

function StreamingFeed() {
  const { open, stream, close, status, vouchers, cumulative } = useSession(
    'https://provider.example.com/stream/orderbook',
    { mode: 'mpp-session-ws', maxDurationMs: 60_000 },
  )
  useEffect(() => {
    void (async () => {
      const handle = await open()
      if (!handle) return
      for await (const tick of stream()) {
        console.log(tick)
      }
    })()
  }, [open, stream])
  return (
    <div>
      <p>Status: {status} — vouchers: {vouchers} — paid: {cumulative} USDC</p>
      <button onClick={close} disabled={status !== 'open'}>Close & settle</button>
    </div>
  )
}
```

Pass `SessionOptions` (`mode`, `maxDurationMs`, `store`) as the second argument to pick `mpp-session-ws`, adjust the lifetime guard, or persist channel state. Iterating through the hook's `stream(streamOptions?)` wrapper updates `vouchers` and `cumulative` live as each item arrives (or call `refreshStats()` when iterating `session.stream()` directly). The hook subscribes to `session:timeout`, `session:closed`, and `session:close-failed` so auto-close transitions `status` cleanly without double-closing on manual `close()` or unmount, and automatically fires `session.close()` in the background on unmount while a session is still open (best-effort settlement).

### `useTxLog(filter?)`

```tsx
import { useTxLog } from '@routedock/routedock/react'

function ActivityFeed({ channelId }: { channelId: string }) {
  const txLog = useTxLog({ channelId, limit: 25 })
  return (
    <ul>
      {txLog.map((row) => (
        <li key={row.id}>{row.mode} — {row.amount} USDC — {row.tx_hash}</li>
      ))}
    </ul>
  )
}
```

| Hook | Returns | Requires from `RouteDockProvider` |
|---|---|---|
| `useRouteDockClient(config)` | Memoized `RouteDockClient`; rebuilt when any config field changes (scalars by value, functions/stores by identity) | — (creator hook) |
| `usePay(url, options?)` | `{ pay, result, loading, error }` | `client` |
| `useSession(url, options?)` | `{ session, status, vouchers, cumulative, error, open, close, stream, refreshStats }` | `client` (with `commitmentSecret`) |
| `useTxLog(filter?)` | `TxLogRow[]` (newest first) | `supabase` |

For `useRouteDockClient`, scalar config (including `expectedPayee`, `spendCap.endpointCaps`, `retryPolicy` and `vault` string/scalar values) is compared by value; `preSignHook`, `spendStore`, `logger`, `retryPolicy.onRetry`, `retryPolicy.logger` and `vault.agentSecret` (when passed as a `Keypair`) are keyed by identity, so memoize those in the caller to keep the client stable across renders.

When `spendStore` is omitted, `useRouteDockClient` retains a default `InMemorySpendStore` per `(network, wallet)` across client rebuilds within the mounted hook, so changing `expectedPayee`, `logger`, or `endpointCaps` preserves today's accumulated spend. The default cap is still **in-memory per page load**: reloading the page or mounting a separate client tree resets it to zero, so inject a durable `spendStore` (or enforce limits on-chain with `AgentVault`) for anything stronger.

React is a peer dependency — install `react@^18` (or `^19`) in your app.

---

## Error Handling

All SDK failures extend `RouteDockError` with a stable `code`, `retryable` flag, and optional `cause`. Transient failures (network timeouts, facilitator 5xx, Horizon RPC errors) are retried automatically with exponential backoff unless you disable retries.

```ts
import {
  RouteDockClient,
  RouteDockError,
  RouteDockFacilitatorError,
  RouteDockManifestError,
  RouteDockPaymentRejectedError,
  RouteDockPolicyRejectError,
} from '@routedock/routedock/client'

const client = new RouteDockClient({
  wallet: process.env.AGENT_SECRET!,
  network: 'testnet',
  retryPolicy: { maxAttempts: 4, baseDelayMs: 250 },
})

try {
  const result = await client.pay('https://provider.example.com/price')
  console.log(result.mode, result.txHash)
} catch (err) {
  if (err instanceof RouteDockPolicyRejectError) {
    console.error('Spend cap exceeded:', err.reason)
  } else if (err instanceof RouteDockPaymentRejectedError) {
    // The provider refused the signed payment; `reason` is its explanation.
    console.error(`Payment rejected (HTTP ${err.status}):`, err.reason ?? err.providerError)
  } else if (err instanceof RouteDockFacilitatorError) {
    console.error(`Facilitator HTTP ${err.status} (retryable=${err.retryable})`)
  } else if (err instanceof RouteDockManifestError) {
    console.error('Manifest or config problem:', err.message)
  } else if (err instanceof RouteDockError) {
    console.error(`[${err.code}] ${err.message} (retryable=${err.retryable})`)
  } else {
    throw err
  }
}
```

| Error | `retryable` | Typical cause |
|---|---|---|
| `RouteDockManifestError` | no | Invalid manifest, missing pricing fields |
| `RouteDockNoSupportedModeError` | no | Provider has no compatible payment mode |
| `RouteDockFacilitatorError` | yes | Facilitator/provider 429 or 5xx |
| `RouteDockPaymentRejectedError` | no | Provider refused the signed paid request (HTTP 401/402/other 4xx); `status` and `reason` carry why |
| `RouteDockNetworkError` | yes | Timeouts, connection failures |
| `RouteDockSignatureError` | no | Signing or commitment failure |
| `RouteDockVoucherMonotonicityError` | no | Non-increasing voucher amount |
| `RouteDockPolicyRejectError` | no | Local spend cap exceeded |
| `RouteDockInsufficientBalanceError` | no | Vault contract cannot cover the payment amount |
| `RouteDockChannelStateError` | no | Channel simulate/close invariant violation |

## Mode Selection Logic

The `ModeRouter` uses this decision tree (deterministic, no randomness):

1. If `{ sustained: true }` passed AND manifest supports `mpp-session` → session
2. Else if manifest supports `mpp-charge` AND network is Stellar → MPP charge (lower fees)
3. Else if manifest supports `x402` → x402 with facilitator
4. Else throw `RouteDockNoSupportedModeError`

Override with `{ forceMode: 'x402' }` to bypass auto-selection.

## Dispute Resolution

For `mpp-session` mode, the session handle exposes three methods to handle server unavailability or crashes:

```ts
const session = await client.openSession('https://provider.example.com/stream')

// Check the current dispute status (open, in-refund-window, refundable, settled)
const status = await session.getDisputeStatus()

// If server is unresponsive, request a refund (starts the refund window)
const refundTxHash = await session.requestRefund()

// Server-side: settle with the latest signed voucher before refund window expires
const settleTxHash = await session.settleWithLatestVoucher()
```

| Method | Purpose | Requires | Returns |
|--------|---------|----------|---------|
| `getDisputeStatus()` | Query channel state | None | `'open' \| 'in-refund-window' \| 'refundable' \| 'settled'` |
| `requestRefund()` | Initiate refund process | Signed agent keypair | Transaction hash (string) |
| `settleWithLatestVoucher()` | Server counter-settle | Latest voucher signature | Transaction hash (string) |

Raises: `RouteDockDisputeError`, `RouteDockChannelStateError`, `RouteDockRefundWindowError`

## Security

The `one-way-channel` Soroban contract wrapped by `MppSessionClient` is **unaudited** (`stellar-experimental/one-way-channel`). Safe defaults are enforced: 17280 ledger refund window, monotonic cumulative enforcement at application, database, and contract layers. Production mainnet use should await a formal audit.

## License

MIT
