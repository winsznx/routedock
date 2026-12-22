/**
 * #833: a voucher the client resends after a 5xx, 429 or dropped connection
 * must reach the route again instead of ending the stream with a 402.
 *
 * Runs the real MppSessionClient against the real Express, Fastify and Hono
 * adapters, with real mppx and the real @stellar/mpp channel client and
 * server. Only the Soroban RPC is stubbed on `rpc.Server.prototype`:
 * `getAccount` returns an account and the `prepare_commitment` simulation
 * returns deterministic commitment bytes for (channel, amount), so the client
 * really signs them and the server really verifies the ed25519 signature.
 */

import { describe, it, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import express from 'express'
import Fastify from 'fastify'
import { Hono } from 'hono'
import {
  Account,
  Keypair,
  SorobanDataBuilder,
  scValToNative,
  xdr,
  rpc,
  type Transaction,
} from '@stellar/stellar-sdk'
import { Store } from '@stellar/mpp/channel/server'
import { MppSessionClient } from '../../client/MppSessionClient.js'
import { routedock } from '../routedockMiddleware.js'
import { routedockFastify } from '../fastify.js'
import { routedockHono } from '../hono.js'
import { createVoucherReplayGuard } from '../internal/voucherReplay.js'
import type { PaymentMode, RouteDockManifest } from '../../types.js'
import type { VoucherReplayOptions } from '../internal/voucherReplay.js'
import { manifestForOptions, TEST_CHANNEL_CONTRACT } from './helpers/manifestFixture.js'

// ---------------------------------------------------------------------------
// RPC stub: prepare_commitment returns sha256(channel | amount)
// ---------------------------------------------------------------------------

const proto = rpc.Server.prototype as unknown as Record<string, unknown>
proto.getAccount = async (address: string) => new Account(address, '1')
proto.simulateTransaction = async (tx: Transaction) => {
  const op = tx.operations[0] as unknown as { func: xdr.HostFunction }
  const invoke = op.func.invokeContract()
  const amount = scValToNative(invoke.args()[0]!) as bigint
  const contract = Buffer.from(invoke.contractAddress().contractId() as unknown as Uint8Array).toString('hex')
  const bytes = createHash('sha256').update(`${contract}|${amount}`).digest()
  return {
    id: '1',
    latestLedger: 1,
    events: [],
    _parsed: true,
    minResourceFee: '0',
    transactionData: new SorobanDataBuilder(),
    result: { auth: [], retval: xdr.ScVal.scvBytes(bytes) },
  }
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

const RATE = '0.0001'
const payee = Keypair.random()
const commitment = Keypair.random()

type Adapter = 'express' | 'fastify' | 'hono'

/** What the route does on each call (1-based), and what it saw. */
const route = {
  calls: 0,
  failOn: new Set<number>(),
  dropOn: new Set<number>(),
  authorizations: [] as string[],
  reset() {
    this.calls = 0
    this.failOn.clear()
    this.dropOn.clear()
    this.authorizations = []
  },
  /** 'ok', '503' or 'drop' for this call. */
  next(authorization: string | undefined): 'ok' | '503' | 'drop' {
    this.calls++
    if (authorization) this.authorizations.push(authorization)
    if (this.failOn.has(this.calls)) return '503'
    if (this.dropOn.has(this.calls)) return 'drop'
    return 'ok'
  },
}

let onVoucherCalls: Array<{ index: number; amount: string }> = []

function options(extra: { sessionReplay?: VoucherReplayOptions; sessionStore?: unknown } = {}) {
  const base = {
    modes: ['mpp-session'] as PaymentMode[],
    pricing: { 'mpp-session': { rate: RATE, channelFactory: TEST_CHANNEL_CONTRACT } },
    asset: 'USDC',
    payee: payee.publicKey(),
    network: 'testnet' as const,
    payeeSecretKey: payee.secret(),
    commitmentPublicKey: commitment.publicKey(),
    logger: () => {},
    onVoucher: async (_channel: string, index: number, amount: string) => {
      onVoucherCalls.push({ index, amount })
    },
    ...extra,
  }
  return { ...base, manifest: manifestForOptions({ ...base, name: 'Replay Test Service' }) }
}

const servers: Server[] = []
after(async () => {
  for (const server of servers) {
    server.closeAllConnections?.()
    await new Promise<void>((r) => server.close(() => r()))
  }
})

function listen(server: Server): Promise<string> {
  servers.push(server)
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      assert.ok(address && typeof address === 'object')
      resolve(`http://127.0.0.1:${address.port}`)
    }),
  )
}

async function startExpress(extra: Parameters<typeof options>[0] = {}): Promise<string> {
  const app = express()
  app.use(routedock(options(extra) as never))
  app.get('/stream', (req, res) => {
    const outcome = route.next(req.headers.authorization)
    if (outcome === 'drop') return void req.socket.destroy()
    if (outcome === '503') return void res.status(503).json({ error: 'busy' })
    res.json({ item: route.calls })
  })
  return listen(createServer(app))
}

async function startFastify(extra: Parameters<typeof options>[0] = {}): Promise<string> {
  const app = Fastify()
  await app.register(routedockFastify(options(extra) as never))
  app.get('/stream', async (request, reply) => {
    const outcome = route.next(request.headers.authorization)
    if (outcome === 'drop') {
      request.raw.socket.destroy()
      return reply.hijack()
    }
    if (outcome === '503') return reply.code(503).send({ error: 'busy' })
    return { item: route.calls }
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  servers.push(app.server)
  const address = app.server.address()
  assert.ok(address && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

function honoApp(extra: Parameters<typeof options>[0] = {}): Hono {
  const app = new Hono()
  app.use('*', routedockHono(options(extra) as never))
  app.get('/stream', (c) => {
    const outcome = route.next(c.req.header('authorization'))
    if (outcome === 'drop') return c.json({}, 200, { 'x-test-drop': '1' })
    if (outcome === '503') return c.json({ error: 'busy' }, 503)
    return c.json({ item: route.calls })
  })
  return app
}

/** Serves a Hono app over HTTP; `x-test-drop` makes the bridge cut the connection. */
async function serveHono(holder: { app: Hono }): Promise<string> {
  const server = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const headers = new Headers()
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!)
    const body = chunks.length > 0 ? new Uint8Array(Buffer.concat(chunks)) : undefined
    const response = await holder.app.fetch(
      new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method!,
        headers,
        ...(body && req.method !== 'GET' && req.method !== 'HEAD' ? { body } : {}),
      }),
    )
    if (response.headers.get('x-test-drop')) return void req.socket.destroy()
    const out: Record<string, string> = {}
    response.headers.forEach((v, k) => { out[k] = v })
    res.writeHead(response.status, out)
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  return listen(server)
}

async function start(adapter: Adapter, extra: Parameters<typeof options>[0] = {}): Promise<string> {
  if (adapter === 'express') return startExpress(extra)
  if (adapter === 'fastify') return startFastify(extra)
  return serveHono({ app: honoApp(extra) })
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

const agent = Keypair.random()

async function openSession(url: string) {
  const client = new MppSessionClient(
    agent,
    'testnet',
    { maxAttempts: 4, baseDelayMs: 5, maxDelayMs: 20 },
    undefined,
    () => {},
  )
  const manifest = options().manifest as RouteDockManifest
  return client.openSession(`${url}/stream`, manifest, commitment.secret())
}

async function take(url: string, count: number, concurrency = 1) {
  const session = await openSession(url)
  const items: unknown[] = []
  for await (const item of session.stream({ concurrency })) {
    items.push(item)
    if (items.length === count) break
  }
  return { items, stats: session.stats() }
}

const cumulativeFor = (vouchers: number) => ((vouchers * Number(RATE) * 1e7) / 1e7).toFixed(7)

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  route.reset()
  onVoucherCalls = []
})

for (const adapter of ['express', 'fastify', 'hono'] as const) {
  describe(`#833 ${adapter}: resent voucher`, () => {
    it('a route that answers 503 once mid-stream still yields every item', async () => {
      const url = await start(adapter)
      route.failOn.add(3)
      const { items, stats } = await take(url, 5)
      assert.equal(items.length, 5)
      assert.equal(stats.vouchersIssued, 5, 'one voucher per item')
      assert.equal(stats.currentCumulative, cumulativeFor(5), 'cumulative = items x rate')
      assert.equal(route.calls, 6, 'the resent voucher reached the route')
      assert.deepEqual(onVoucherCalls.map((v) => v.index), [1, 2, 3, 4, 5], 'onVoucher once per distinct voucher')
      assert.equal(onVoucherCalls.at(-1)!.amount, cumulativeFor(5))
    })

    it('a connection destroyed before the response still yields every item', async () => {
      const url = await start(adapter)
      route.dropOn.add(3)
      const { items, stats } = await take(url, 5)
      assert.equal(items.length, 5)
      assert.equal(stats.vouchersIssued, 5)
      assert.equal(stats.currentCumulative, cumulativeFor(5))
      assert.deepEqual(onVoucherCalls.map((v) => v.index), [1, 2, 3, 4, 5])
    })

    it('stream({ concurrency: 4 }) survives a 503 on one in-flight voucher', async () => {
      const url = await start(adapter)
      route.failOn.add(2)
      const { items, stats } = await take(url, 8, 4)
      assert.equal(items.length, 8)
      assert.equal(stats.currentCumulative, cumulativeFor(stats.vouchersIssued))
      // Stopping the stream aborts the vouchers still prefetched; let the
      // provider finish whichever of them it already received.
      await new Promise((r) => setTimeout(r, 300))
      const indices = onVoucherCalls.map((v) => v.index)
      assert.deepEqual(indices, indices.map((_, i) => i + 1), 'each voucher committed once, none twice')
      assert.ok(indices.length >= items.length && indices.length <= stats.vouchersIssued)
    })

    it('a resend to a different path or method, or past the limit, gets a 402', async () => {
      const url = await start(adapter)
      await take(url, 1)
      const authorization = route.authorizations.at(-1)!

      const otherPath = await fetch(`${url}/stream/other`, { headers: { authorization } })
      assert.equal(otherPath.status, 402)
      const otherMethod = await fetch(`${url}/stream`, { method: 'POST', headers: { authorization } })
      assert.equal(otherMethod.status, 402)

      // Its response was delivered, so one resend (a response lost in
      // transit) is accepted, and no more.
      const first = await fetch(`${url}/stream`, { headers: { authorization } })
      assert.equal(first.status, 200)
      const second = await fetch(`${url}/stream`, { headers: { authorization } })
      assert.equal(second.status, 402)
      assert.equal(onVoucherCalls.length, 1, 'no replay was committed as a new voucher')
    })

    it('a resend outside the window gets a 402', async () => {
      const url = await start(adapter, { sessionReplay: { windowMs: 50 } })
      await take(url, 1)
      const authorization = route.authorizations.at(-1)!
      await new Promise((r) => setTimeout(r, 120))
      const late = await fetch(`${url}/stream`, { headers: { authorization } })
      assert.equal(late.status, 402)
    })
  })
}

describe('#833 hono: replay state lives in sessionStore', () => {
  it('a handler rebuilt on the same sessionStore still accepts a resend of the last voucher', async () => {
    const sessionStore = Store.memory()
    const holder = { app: honoApp({ sessionStore }) }
    const url = await serveHono(holder)
    await take(url, 2)
    const authorization = route.authorizations.at(-1)!
    assert.equal(onVoucherCalls.length, 2)

    holder.app = honoApp({ sessionStore }) // a Durable Object restart
    const replay = await fetch(`${url}/stream`, { headers: { authorization } })
    assert.equal(replay.status, 200)
    assert.equal(onVoucherCalls.length, 2, 'the rebuilt handler did not commit the voucher again')
  })
})

describe('#833 voucher replay guard', () => {
  function guard(opts: VoucherReplayOptions = {}, clock = { now: 1_000 }) {
    const store = Store.memory()
    return { clock, store, g: createVoucherReplayGuard(store, 'k', opts, () => clock.now) }
  }

  it('accepts up to maxReplays resends of an undelivered voucher, then refuses', async () => {
    const { g } = guard({ maxReplays: 3 })
    const key = (await g.keyFor('Payment abc', 'GET', '/s'))!
    assert.equal(await g.claim(key), false, 'nothing verified yet')
    await g.remember(key)
    for (let i = 0; i < 3; i++) {
      assert.equal(await g.claim(key), true)
      await g.settle(key, 503)
    }
    assert.equal(await g.claim(key), false)
  })

  it('allows a single resend once a response was delivered', async () => {
    const { g } = guard()
    const key = (await g.keyFor('Payment abc', 'GET', '/s'))!
    await g.remember(key)
    await g.settle(key, 200)
    assert.equal(await g.claim(key), true)
    await g.settle(key, 200)
    assert.equal(await g.claim(key), false)
  })

  it('scopes the key to method and path and ignores non-Payment headers', async () => {
    const { g } = guard()
    const a = await g.keyFor('Payment abc', 'GET', '/s')
    assert.notEqual(a, await g.keyFor('Payment abc', 'POST', '/s'))
    assert.notEqual(a, await g.keyFor('Payment abc', 'GET', '/t'))
    assert.notEqual(a, await g.keyFor('Payment abd', 'GET', '/s'))
    assert.equal(await g.keyFor('Bearer abc', 'GET', '/s'), null)
    assert.equal(await g.keyFor(undefined, 'GET', '/s'), null)
  })

  it('forgets vouchers outside the window and beyond the window size', async () => {
    const { g, clock } = guard({ windowMs: 100, size: 2 })
    const keys = await Promise.all(['a', 'b', 'c'].map((v) => g.keyFor(`Payment ${v}`, 'GET', '/s')))
    for (const key of keys) await g.remember(key!)
    assert.equal(await g.claim(keys[0]!), false, 'evicted by the window size')
    assert.equal(await g.claim(keys[2]!), true)
    clock.now += 101
    assert.equal(await g.claim(keys[1]!), false, 'outside the time window')
  })

  it('clear() forgets everything (channel closed)', async () => {
    const { g } = guard()
    const key = (await g.keyFor('Payment abc', 'GET', '/s'))!
    await g.remember(key)
    await g.clear()
    assert.equal(await g.claim(key), false)
  })
})
