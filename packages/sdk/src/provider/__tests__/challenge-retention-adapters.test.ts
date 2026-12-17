/**
 * Challenge retention through the real adapters (issue #720, PR #753 review).
 *
 * The unit tests for `createChallengeRetention` pass even if the `wrappedStore`
 * wiring in `hono.ts` and `MppSessionHandler.ts` is reverted. These tests drive
 * the store the mppx channel verifier actually writes through, past the
 * retention window, and assert that only in-window
 * `stellar:channel:challenge:` keys are left — so removing the wrapper fails
 * them.
 *
 * '@stellar/mpp/channel/server' is mocked to capture the `store` handed to the
 * channel verifier and to record the store handed to the session handler, which
 * is the same object mppx writes challenge keys into.
 */

import { mock, describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import express from 'express'
import { createServer } from 'node:http'
import { Keypair } from '@stellar/stellar-sdk'
import type { RouteDockManifest } from '../../types.js'
import { CHALLENGE_KEY_PREFIX } from '../../internal/challengeRetention.js'

const payeeKeypair = Keypair.random()
const commitKeypair = Keypair.random()

const ASSET_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const CHANNEL_CONTRACT = 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH'

const VOUCHER_KEY = `routedock:session:voucher:${CHANNEL_CONTRACT}`
const CUMULATIVE_KEY = `stellar:channel:cumulative:${CHANNEL_CONTRACT}`

/** 6 minutes: above the 5 minute mppx expiry, so the clamp does not move it. */
const RETENTION_MS = 6 * 60 * 1000

interface MapStore {
  get(key: string): Promise<unknown>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
  update(key: string, fn: (prev: unknown) => unknown): Promise<unknown>
}

function mapStore(): MapStore & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>()
  return {
    map,
    async get(key) {
      return map.get(key)
    },
    async put(key, value) {
      map.set(key, value)
    },
    async delete(key) {
      map.delete(key)
    },
    async update(key, fn) {
      const next = fn(map.get(key))
      map.set(key, next)
      return next
    },
  }
}

/** Store the channel verifier writes into (hono: wrappedStore; express: same). */
let verifierStore: MapStore | null = null
/** Store handed to createMppSessionHandler on the Express path. */
let lastMemoryStore: ReturnType<typeof mapStore> | null = null

mock.module('@stellar/mpp/channel/server', {
  namedExports: {
    Store: {
      memory: () => {
        const s = mapStore()
        lastMemoryStore = s
        return s
      },
    },
    close: async () => 'mock-close-tx-hash',
    // `stellar` is the channel() method itself, and the namespace also exposes
    // it as `stellar.channel`; both adapters use one of the two.
    stellar: Object.assign(
      (opts: { store: MapStore }) => {
        verifierStore = opts.store
        return {
          name: 'stellar',
          intent: 'channel',
          verify: async () => ({ status: 200 }),
        }
      },
      {
        channel: (opts: { store: MapStore }) => {
          verifierStore = opts.store
          return {
            name: 'stellar',
            intent: 'channel',
            verify: async () => ({ status: 200 }),
          }
        },
      },
    ),
  },
})

const actualMppxServer = await import('mppx/server')
mock.module('mppx/server', {
  namedExports: {
    ...actualMppxServer,
    Mppx: {
      create: () => ({
        // No credential presented: report the challenge, which is the 402 the
        // handler turns into a response.
        channel: () => async () => ({
          status: 402,
          challenge: new Response('payment required', {
            status: 402,
            headers: { 'payment-required': 'mock' },
          }),
        }),
      }),
    },
  },
})

const { routedockHono } = await import('../hono.js')
const { routedock } = await import('../routedockMiddleware.js')

const manifest: RouteDockManifest = {
  routedock: '1.0',
  name: 'Retention Test Service',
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

function buildHonoApp(sessionStore: MapStore): Hono {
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
      sessionStore,
      challengeRetentionMs: RETENTION_MS,
    }),
  )
  app.get('/price', (c) => c.json({ price: '42' }))
  return app
}

async function buildExpressServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const app = express()
  app.use(
    routedock({
      asset: 'USDC',
      assetContract: ASSET_CONTRACT,
      payee: payeeKeypair.publicKey(),
      network: 'testnet',
      payeeSecretKey: payeeKeypair.secret(),
      commitmentPublicKey: commitKeypair.publicKey(),
      manifest,
      modes: ['mpp-session'],
      pricing: { 'mpp-session': { rate: '0.0001', channelFactory: CHANNEL_CONTRACT } },
      challengeRetentionMs: RETENTION_MS,
    }),
  )
  app.get('/price', (_req, res) => {
    res.json({ price: '42' })
  })
  return new Promise((resolve) => {
    const server = createServer(app)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((res) => server.close(() => res())),
      })
    })
  })
}

describe('challenge retention through the adapters (#720)', () => {
  beforeEach(() => {
    verifierStore = null
    lastMemoryStore = null
    mock.timers.enable({ apis: ['Date'], now: 0 })
  })

  afterEach(() => {
    mock.timers.reset()
  })

  it('routedockHono keeps only in-window challenge keys after the window passes', async () => {
    const inner = mapStore()
    buildHonoApp(inner)
    assert.ok(verifierStore, 'the channel verifier must receive a store')
    const store = verifierStore!

    // Keys written through routedock's own path first: never pruned.
    await store.put(VOUCHER_KEY, { amount: '1000' })
    await store.put(CUMULATIVE_KEY, { amount: '1000' })

    await store.put(`${CHALLENGE_KEY_PREFIX}old`, { usedAt: new Date(0).toISOString() })
    mock.timers.tick(RETENTION_MS + 60_000)
    await store.put(`${CHALLENGE_KEY_PREFIX}new`, { usedAt: new Date(Date.now()).toISOString() })

    assert.equal(inner.map.has(`${CHALLENGE_KEY_PREFIX}old`), false, 'stale challenge key must be pruned')
    assert.equal(inner.map.has(`${CHALLENGE_KEY_PREFIX}new`), true, 'in-window challenge key must survive')
    assert.equal(inner.map.has(VOUCHER_KEY), true, 'voucher records are never pruned')
    assert.equal(inner.map.has(CUMULATIVE_KEY), true, 'cumulative channel state is never pruned')
  })

  it('the Express handler keeps only in-window challenge keys after the window passes', async () => {
    const server = await buildExpressServer()
    try {
      assert.ok(verifierStore, 'the channel verifier must receive a store')
      const store = verifierStore!

      await store.put(VOUCHER_KEY, { amount: '1000' })
      await store.put(CUMULATIVE_KEY, { amount: '1000' })

      await store.put(`${CHALLENGE_KEY_PREFIX}old`, { usedAt: new Date(0).toISOString() })
      mock.timers.tick(RETENTION_MS + 60_000)
      await store.put(`${CHALLENGE_KEY_PREFIX}new`, { usedAt: new Date(Date.now()).toISOString() })

      const inner = lastMemoryStore!
      assert.equal(inner.map.has(`${CHALLENGE_KEY_PREFIX}old`), false, 'stale challenge key must be pruned')
      assert.equal(inner.map.has(`${CHALLENGE_KEY_PREFIX}new`), true, 'in-window challenge key must survive')
      assert.equal(inner.map.has(VOUCHER_KEY), true, 'voucher records are never pruned')
      assert.equal(inner.map.has(CUMULATIVE_KEY), true, 'cumulative channel state is never pruned')
    } finally {
      await server.close()
    }
  })

  it('a challenge replayed inside the window is still rejected: the key is retained and the endpoint still demands payment', async () => {
    const inner = mapStore()
    const app = buildHonoApp(inner)

    // First request issues a challenge (no payment header -> 402).
    const first = await app.request('/price')
    assert.equal(first.status, 402, 'first request must be challenged')

    const store = verifierStore!
    await store.put(`${CHALLENGE_KEY_PREFIX}replayed`, { usedAt: new Date(Date.now()).toISOString() })

    // Half the window later the key must still be present, so mppx can still
    // see the challenge and reject a second use of it.
    mock.timers.tick(Math.floor(RETENTION_MS / 2))
    await store.put(`${CHALLENGE_KEY_PREFIX}fresh`, { usedAt: new Date(Date.now()).toISOString() })
    assert.equal(
      inner.map.has(`${CHALLENGE_KEY_PREFIX}replayed`),
      true,
      'a challenge inside the window must stay recorded to keep replay rejection working',
    )

    const replay = await app.request('/price')
    const replayBody = await replay.clone().text()
    assert.equal(replay.status, 402, `a request without a verified voucher must still get 402, got body: ${replayBody}`)
  })
})
