/**
 * routedockHono mpp-session abort guard (#777).
 *
 * Each voucher is its own request, so every verified request needs its own
 * abort listener, and a request whose response already finished must no longer
 * be able to flag the session.
 *
 * The first suite runs on @hono/node-server with real sockets. The second calls
 * app.request(), which has no Node response object, to cover the path used by
 * Workers, Bun and Deno. Mock setup mirrors mpp-session-orphan-close.test.ts.
 */

import { mock, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { Keypair } from '@stellar/stellar-sdk'
import { Credential, Challenge } from 'mppx'
import type { Method } from 'mppx'
import type { RouteDockManifest } from '../../types.js'

const payeeKeypair = Keypair.random()
const commitKeypair = Keypair.random()
const payerKeypair = Keypair.random()

const ASSET_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const CHANNEL_CONTRACT = 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH'

let closeCalls: Array<{ amount: bigint; signature: Buffer }> = []

mock.module('@stellar/mpp/channel/server', {
  namedExports: {
    Store: {
      memory: () => {
        const m = new Map<string, unknown>()
        return {
          async get(k: string) { return m.get(k) },
          async put(k: string, v: unknown) { m.set(k, v) },
          async delete(k: string) { m.delete(k) },
          update(k: string, fn: (v: unknown) => unknown) { m.set(k, fn(m.get(k))) },
        }
      },
    },
    close: async (opts: { amount: bigint; signature: Buffer }) => {
      closeCalls.push({ amount: opts.amount, signature: opts.signature })
      return 'mock-close-tx-hash'
    },
    // hono.ts calls `stellar(...)` directly (Express uses `stellar.channel`).
    stellar: (opts: { channel: string; store: { put(key: string, value: unknown): Promise<void> } }): Method.AnyServer =>
      ({
        name: 'stellar',
        intent: 'channel',
        verify: async ({
          credential,
        }: {
          credential: { payload?: { signature?: unknown; amount?: unknown } }
        }) => {
          await opts.store.put(`stellar:channel:cumulative:${opts.channel}`, {
            amount: credential?.payload?.amount,
          })
          return { status: 'success' }
        },
      }) as unknown as Method.AnyServer,
  },
})

const actualMppxServer = await import('mppx/server')
mock.module('mppx/server', {
  namedExports: {
    ...actualMppxServer,
    Mppx: {
      create: (config: { methods: Method.AnyServer[] }) => {
        const channelMethod = config.methods[0]!
        return {
          channel:
            (_opts: { amount: string; description?: string }) =>
            async (request: globalThis.Request) => {
              const auth = request.headers.get('authorization')
              if (!auth) return { status: 402, challenge: buildChallengeResponse() }
              let credential
              try {
                credential = Credential.deserialize(auth)
              } catch {
                return { status: 402, challenge: buildChallengeResponse() }
              }
              try {
                await channelMethod.verify({ credential, request: {} } as Parameters<
                  Method.AnyServer['verify']
                >[0])
                return { status: 200 }
              } catch {
                return { status: 402, challenge: buildChallengeResponse() }
              }
            },
        }
      },
    },
  },
})

function buildChallengeResponse(): Response {
  const challenge = Challenge.from({
    id: 'test-challenge-id',
    realm: 'test-realm',
    method: 'stellar',
    intent: 'channel',
    request: {},
  })
  return new Response('Payment Required', {
    status: 402,
    headers: { 'www-authenticate': Challenge.serialize(challenge) },
  })
}

/** Builds a genuine `Payment ...` Authorization header via the real mppx Credential codec. */
function buildVoucherHeader(payload: { amount: string; signature: string }, source?: string): string {
  const challenge = Challenge.from({
    id: 'test-challenge-id',
    realm: 'test-realm',
    method: 'stellar',
    intent: 'channel',
    request: {},
  })
  const credential = Credential.from({
    challenge,
    payload,
    ...(source ? { source } : {}),
  })
  return Credential.serialize(credential)
}


const manifest: RouteDockManifest = {
  routedock: '1.0',
  name: 'Hono Abort Guard Test',
  description: 'Unit test provider',
  modes: ['mpp-session'],
  network: 'testnet',
  asset: 'USDC',
  asset_contract: ASSET_CONTRACT,
  payee: payeeKeypair.publicKey(),
  pricing: {
    'mpp-session': {
      rate: '0.0001',
      per: 'voucher',
      channel_factory: CHANNEL_CONTRACT,
      min_deposit: '0.10',
      refund_waiting_period_ledgers: 17280,
    },
  },
  endpoints: { price: { method: 'GET', path: '/price' } },
  tags: ['test'],
}

type Orphan = { cumulativeAmount: string; voucherCount: number; reason: string }

const providerOpts = (onOrphaned: (id: string, info: Orphan) => Promise<void>) =>
  ({
    asset: 'USDC',
    assetContract: ASSET_CONTRACT,
    payee: payeeKeypair.publicKey(),
    network: 'testnet',
    payeeSecretKey: payeeKeypair.secret(),
    commitmentPublicKey: commitKeypair.publicKey(),
    manifest,
    modes: ['mpp-session'],
    pricing: { 'mpp-session': { rate: '0.0001', channelFactory: CHANNEL_CONTRACT } },
    onOrphaned,
  }) as never

const { routedockHono } = await import('../hono.js')

const settle = () => new Promise((r) => setTimeout(r, 100))

let amount = 0
function voucher(): Record<string, string> {
  amount += 1000
  return { authorization: buildVoucherHeader({ amount: String(amount), signature: 'ab'.repeat(64) }) }
}

/** `/price` answers at once; `/held` writes a first chunk and stays open. */
function buildApp() {
  amount = 0
  const orphans: Orphan[] = []
  const signals: AbortSignal[] = []
  const releases: Array<() => void> = []
  const app = new Hono()
  app.use('*', routedockHono(providerOpts(async (_id, info) => { orphans.push(info) })))
  app.get('/price', (c) => {
    signals.push(c.req.raw.signal)
    return c.json({ price: '42' })
  })
  app.get('/held', () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('partial'))
          releases.push(() => {
            try { controller.close() } catch { /* already cancelled */ }
          })
        },
      }),
    ),
  )
  app.delete('/price', (c) => c.text('unreachable'))
  return { app, orphans, signals, release: () => releases.splice(0).forEach((fn) => fn()) }
}

async function makeNodeServer() {
  const built = buildApp()
  let server!: ReturnType<typeof serve>
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: built.app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => resolve(info.port))
  })
  const url = `http://127.0.0.1:${port}`

  return {
    ...built,
    async pay(): Promise<void> {
      const res = await fetch(`${url}/price`, { headers: voucher() })
      assert.equal(res.status, 200)
      await res.text()
      await settle()
    },
    async payAndAbort(): Promise<void> {
      const ac = new AbortController()
      const res = await fetch(`${url}/held`, { headers: voucher(), signal: ac.signal })
      assert.equal(res.status, 200)
      // Headers and the first chunk are in: the response is in flight.
      await res.body!.getReader().read()
      ac.abort()
      await settle()
    },
    async closeSession(): Promise<void> {
      const res = await fetch(`${url}/price`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ amount: String(amount), signature: 'ab'.repeat(64) }),
      })
      assert.deepEqual(await res.json(), { closeTxHash: 'mock-close-tx-hash' })
    },
    async close(): Promise<void> {
      built.release()
      const node = server as unknown as { closeAllConnections(): void }
      node.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    },
  }
}

describe('routedockHono abort guard on @hono/node-server (#777)', () => {
  it('three completed vouchers never flag, even if their signals abort on teardown', async () => {
    const h = await makeNodeServer()
    try {
      for (let i = 0; i < 3; i++) await h.pay()
      assert.deepEqual(h.orphans, [])
      // A runtime that aborts a signal while tearing down a finished request.
      for (const signal of h.signals) signal.dispatchEvent(new Event('abort'))
      await settle()
      assert.deepEqual(h.orphans, [])
    } finally {
      await h.close()
    }
  })

  it('aborting during the third voucher flags exactly once', async () => {
    const h = await makeNodeServer()
    try {
      await h.pay()
      await h.pay()
      await h.payAndAbort()
      assert.equal(h.orphans.length, 1)
      assert.equal(h.orphans[0]?.reason, 'connection-closed')
      assert.equal(h.orphans[0]?.cumulativeAmount, '0.0003000')
    } finally {
      await h.close()
    }
  })

  // Regression guard: this one also passes without the fix.
  it('aborting during the first voucher flags exactly once', async () => {
    const h = await makeNodeServer()
    try {
      await h.payAndAbort()
      assert.equal(h.orphans.length, 1)
      assert.equal(h.orphans[0]?.reason, 'connection-closed')
    } finally {
      await h.close()
    }
  })

  it('flags a mid-response abort in a new session after a DELETE close', async () => {
    const h = await makeNodeServer()
    try {
      await h.pay()
      await h.closeSession()
      await h.pay()
      await h.payAndAbort()
      assert.equal(h.orphans.length, 1)
      assert.equal(h.orphans[0]?.reason, 'connection-closed')
    } finally {
      await h.close()
    }
  })
})

describe('routedockHono abort guard without a Node response (#777)', () => {
  it('ignores aborts that arrive after each body was consumed', async () => {
    const h = buildApp()
    const controllers: AbortController[] = []
    for (let i = 0; i < 3; i++) {
      const ac = new AbortController()
      controllers.push(ac)
      const res = await h.app.request('/price', { headers: voucher(), signal: ac.signal })
      assert.deepEqual(await res.json(), { price: '42' })
    }
    for (const ac of controllers) ac.abort()
    await settle()
    assert.deepEqual(h.orphans, [])
  })

  it('flags an abort while a later response body is still streaming', async () => {
    const h = buildApp()
    const first = await h.app.request('/price', { headers: voucher() })
    await first.text()

    const ac = new AbortController()
    const res = await h.app.request('/held', { headers: voucher(), signal: ac.signal })
    const reader = res.body!.getReader()
    await reader.read()
    ac.abort()
    await reader.cancel()
    await settle()
    assert.equal(h.orphans.length, 1)
    assert.equal(h.orphans[0]?.reason, 'connection-closed')
  })
})
