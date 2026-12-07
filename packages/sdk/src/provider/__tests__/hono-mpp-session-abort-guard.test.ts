/**
 * Hono mpp-session per-request abort guard (#777).
 *
 * mpp-session over HTTP is one request per voucher. Previously, armAbortGuard
 * attached a single 'abort' listener on the session's first verified request
 * and never detached it or re-armed for subsequent requests — so client
 * disconnects during vouchers 2..N were silently missed, while a runtime
 * aborting request 1's signal after normal completion would falsely orphan a
 * live session.
 *
 * These tests run against `@hono/node-server` over real localhost TCP sockets
 * (matching `mpp-session-orphan-close.test.ts` for Express/Fastify) plus a
 * direct post-completion signal-abort check.
 */

import { mock, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import { Hono } from 'hono'
import { serve } from '@hono/node-server'
import { Keypair } from '@stellar/stellar-sdk'
import { Credential, Challenge } from 'mppx'
import type { Method } from 'mppx'
import type { RouteDockManifest } from '../../types.js'

const payeeKeypair = Keypair.random()
const commitKeypair = Keypair.random()

const ASSET_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const CHANNEL_CONTRACT = 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH'

const BAD_SIGNATURE = 'bad-signature-sentinel'

let closeCalls: Array<{ amount: bigint; signature: Uint8Array }> = []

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
    close: async (opts: { amount: bigint; signature: Uint8Array }) => {
      closeCalls.push({ amount: opts.amount, signature: opts.signature })
      return 'mock-close-tx-hash'
    },
    stellar: (opts: {
      channel: string
      store: { put(key: string, value: unknown): Promise<void> }
    }): Method.AnyServer =>
      ({
        name: 'stellar',
        intent: 'channel',
        verify: async ({
          credential,
        }: {
          credential: { payload?: { signature?: unknown; amount?: unknown } }
        }) => {
          if (credential?.payload?.signature === BAD_SIGNATURE) {
            throw new Error('Commitment signature verification failed.')
          }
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

function buildVoucherHeader(
  payload: { amount: string; signature: string },
  source?: string,
): string {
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

const { routedockHono } = await import('../hono.js')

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

type Orphan = {
  cumulativeAmount: string
  lastSignature: string
  voucherCount: number
  reason: string
}

interface HonoHarness {
  app: Hono
  url: string
  orphans: Orphan[]
  held: Promise<void>
  holdNext: () => void
  close: () => Promise<void>
}

function holdState() {
  let hold = false
  const open: Array<() => void> = []
  let onHeld: () => void = () => {}
  let held = new Promise<void>((r) => { onHeld = r })
  return {
    shouldHold: () => { const h = hold; hold = false; return h },
    registerRelease: (fn: () => void) => { open.push(fn); onHeld() },
    holdNext: () => { hold = true; held = new Promise<void>((r) => { onHeld = r }) },
    getHeld: () => held,
    releaseAll: () => { while (open.length) open.pop()!() },
  }
}

async function makeHonoServer(): Promise<HonoHarness> {
  closeCalls = []
  const orphans: Orphan[] = []
  const hs = holdState()
  const encoder = new TextEncoder()

  const app = new Hono()
  app.use(
    '*',
    routedockHono({
      asset: 'USDC',
      assetContract: ASSET_CONTRACT,
      payee: payeeKeypair.publicKey(),
      network: 'testnet',
      payeeSecretKey: payeeKeypair.secret(),
      commitmentPublicKey: commitKeypair.publicKey(),
      manifest,
      modes: ['mpp-session'],
      pricing: { 'mpp-session': { rate: '0.0001', channelFactory: CHANNEL_CONTRACT } },
      onOrphaned: async (_id, info) => {
        orphans.push(info)
      },
    }),
  )

  app.get('/price', (c) => {
    if (hs.shouldHold()) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('partial'))
          let closed = false
          hs.registerRelease(() => {
            if (closed) return
            closed = true
            try { controller.close() } catch { /* already cancelled */ }
          })
        },
      })
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    }
    return c.json({ price: '42' })
  })

  let server!: Server
  const port = await new Promise<number>((resolve) => {
    server = serve(
      { fetch: app.fetch, hostname: '127.0.0.1', port: 0 },
      (info) => resolve(info.port),
    ) as Server
  })

  return {
    app,
    url: `http://127.0.0.1:${port}`,
    orphans,
    get held() { return hs.getHeld() },
    holdNext: hs.holdNext,
    close: async () => {
      hs.releaseAll()
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections()
      }
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

const settle = () => new Promise((r) => setTimeout(r, 100))

describe('Hono mpp-session per-request abort guard (#777)', () => {
  it('three sequential vouchers that complete normally produce zero onOrphaned calls on @hono/node-server', async () => {
    const h = await makeHonoServer()
    try {
      for (let i = 1; i <= 3; i++) {
        const header = buildVoucherHeader({
          amount: String(i * 1000),
          signature: 'ab'.repeat(64),
        })
        const res = await fetch(`${h.url}/price`, {
          headers: { authorization: header },
        })
        assert.equal(res.status, 200)
        const data = (await res.json()) as { price: string }
        assert.equal(data.price, '42')
        await settle()
      }
      assert.deepEqual(h.orphans, [])
    } finally {
      await h.close()
    }
  })

  it('aborting a finished request signal after normal completion does not flag a healthy session', async () => {
    const h = await makeHonoServer()
    try {
      const ac1 = new AbortController()
      const res1 = await h.app.request('/price', {
        method: 'GET',
        headers: {
          authorization: buildVoucherHeader({ amount: '1000', signature: '11'.repeat(64) }),
        },
        signal: ac1.signal,
      })
      assert.equal(res1.status, 200)
      await res1.text()

      // Simulate a runtime tearing down and aborting request 1's signal after
      // the response has already finished normally.
      ac1.abort()
      await settle()
      assert.deepEqual(h.orphans, [])
    } finally {
      await h.close()
    }
  })

  it('aborting the client during the third voucher response produces one onOrphaned with connection-closed', async () => {
    const h = await makeHonoServer()
    try {
      // Vouchers 1 and 2 complete normally.
      for (let i = 1; i <= 2; i++) {
        const res = await fetch(`${h.url}/price`, {
          headers: {
            authorization: buildVoucherHeader({
              amount: String(i * 1000),
              signature: 'ab'.repeat(64),
            }),
          },
        })
        assert.equal(res.status, 200)
        await res.text()
        await settle()
      }
      assert.deepEqual(h.orphans, [])

      // Voucher 3 streams a partial chunk and stays open; client disconnects mid-response.
      h.holdNext()
      const ac = new AbortController()
      const pending = fetch(`${h.url}/price`, {
        headers: {
          authorization: buildVoucherHeader({ amount: '3000', signature: 'cd'.repeat(64) }),
        },
        signal: ac.signal,
      })
        .then((r) => r.text())
        .catch(() => undefined)

      await h.held
      ac.abort()
      await pending
      await settle()

      const got: Orphan[] = [...h.orphans]
      assert.equal(got.length, 1)
      assert.equal(got[0]?.reason, 'connection-closed')
      assert.equal(got[0]?.cumulativeAmount, '0.0003000')
      assert.equal(got[0]?.voucherCount, 3)
    } finally {
      await h.close()
    }
  })

  it('aborting the client during the first voucher response still flags once (no regression)', async () => {
    const h = await makeHonoServer()
    try {
      h.holdNext()
      const ac = new AbortController()
      const pending = fetch(`${h.url}/price`, {
        headers: {
          authorization: buildVoucherHeader({ amount: '1000', signature: 'aa'.repeat(64) }),
        },
        signal: ac.signal,
      })
        .then((r) => r.text())
        .catch(() => undefined)

      await h.held
      ac.abort()
      await pending
      await settle()

      assert.equal(h.orphans.length, 1)
      assert.equal(h.orphans[0]?.reason, 'connection-closed')
      assert.equal(h.orphans[0]?.cumulativeAmount, '0.0001000')
      assert.equal(h.orphans[0]?.voucherCount, 1)
    } finally {
      await h.close()
    }
  })

  it('after a DELETE close and a new session on the same handler, a mid-response abort is flagged again', async () => {
    const h = await makeHonoServer()
    try {
      // Session 1: voucher 1 completes normally, then DELETE closes the channel cleanly.
      const s1v1 = await fetch(`${h.url}/price`, {
        headers: {
          authorization: buildVoucherHeader({ amount: '1000', signature: '11'.repeat(64) }),
        },
      })
      assert.equal(s1v1.status, 200)
      await s1v1.text()

      const delRes = await fetch(`${h.url}/price`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '1000', signature: '11'.repeat(64) }),
      })
      assert.equal(delRes.status, 200)
      const delJson = (await delRes.json()) as { closeTxHash: string }
      assert.equal(delJson.closeTxHash, 'mock-close-tx-hash')
      assert.equal(closeCalls.length, 1)
      await settle()
      assert.deepEqual(h.orphans, [])

      // Session 2 on the same handler: voucher 1 completes normally, then client aborts on voucher 2.
      const s2v1 = await fetch(`${h.url}/price`, {
        headers: {
          authorization: buildVoucherHeader({ amount: '1000', signature: '22'.repeat(64) }),
        },
      })
      assert.equal(s2v1.status, 200)
      await s2v1.text()
      await settle()
      assert.deepEqual(h.orphans, [])

      h.holdNext()
      const ac = new AbortController()
      const pending = fetch(`${h.url}/price`, {
        headers: {
          authorization: buildVoucherHeader({ amount: '2000', signature: '33'.repeat(64) }),
        },
        signal: ac.signal,
      })
        .then((r) => r.text())
        .catch(() => undefined)

      await h.held
      ac.abort()
      await pending
      await settle()

      const got: Orphan[] = [...h.orphans]
      assert.equal(got.length, 1)
      assert.equal(got[0]?.reason, 'connection-closed')
      assert.equal(got[0]?.cumulativeAmount, '0.0002000')
      assert.equal(got[0]?.voucherCount, 2)
    } finally {
      await h.close()
    }
  })
})
