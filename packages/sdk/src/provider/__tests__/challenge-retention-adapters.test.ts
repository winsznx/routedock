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
import { Challenge, Credential } from 'mppx'
import type { Method } from 'mppx'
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

/**
 * Replay protection the way mppx's channel verifier implements it: the first
 * successful verify writes `stellar:channel:challenge:<id>`, and verifying the
 * same challenge again finds that key and fails. Deleting the key while the
 * challenge can still be replayed would accept the replay again — exactly what
 * an over-eager retention window would do.
 */
function makeVerify(store: MapStore) {
  return async ({ credential }: { credential: { challenge: { id: string } } }) => {
    const key = `${CHALLENGE_KEY_PREFIX}${credential.challenge.id}`
    if (await store.get(key)) throw new Error('Challenge already used')
    await store.put(key, { usedAt: new Date(Date.now()).toISOString() })
    return { status: 'success' }
  }
}

/** A 402 carrying a real serialized mppx challenge. */
function challengeResponse(): Response {
  const challenge = Challenge.from({
    id: 'mock-challenge',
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

/** A genuine `Payment ...` header built with the real mppx Credential codec. */
function buildCredentialHeader(challengeId: string, amount: string): string {
  const challenge = Challenge.from({
    id: challengeId,
    realm: 'test-realm',
    method: 'stellar',
    intent: 'channel',
    request: {},
  })
  return Credential.serialize(
    Credential.from({ challenge, payload: { amount, signature: 'aa'.repeat(64) } }),
  )
}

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
        return { name: 'stellar', intent: 'channel', verify: makeVerify(opts.store) }
      },
      {
        channel: (opts: { store: MapStore }) => {
          verifierStore = opts.store
          return { name: 'stellar', intent: 'channel', verify: makeVerify(opts.store) }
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
      create: (config: { methods: Method.AnyServer[] }) => {
        const channelMethod = config.methods[0]!
        return {
          channel:
            (_opts: { amount: string; description?: string }) =>
            async (request: globalThis.Request) => {
              // No credential presented: report the challenge, which is the
              // 402 the handler turns into a response.
              const auth = request.headers.get('authorization')
              if (!auth) return { status: 402, challenge: challengeResponse() }
              let credential
              try {
                credential = Credential.deserialize(auth)
              } catch {
                return { status: 402, challenge: challengeResponse() }
              }
              try {
                // Real deserialize, then straight into the wrapped channel
                // method's verify, exactly as production code does.
                await channelMethod.verify({ credential, request: {} } as Parameters<
                  Method.AnyServer['verify']
                >[0])
                return { status: 200 }
              } catch {
                return { status: 402, challenge: challengeResponse() }
              }
            },
        }
      },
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

  it('replays the same verified credential inside the window and gets 402, not a second 200', async () => {
    const inner = mapStore()
    const app = buildHonoApp(inner)

    // A request with no credential is challenged.
    const first = await app.request('/price')
    assert.equal(first.status, 402, 'first request must be challenged')

    const header = buildCredentialHeader('challenge-A', '1000')
    const paid = await app.request('/price', { headers: { authorization: header } })
    const paidBody = await paid.clone().text()
    assert.equal(paid.status, 200, `a verified credential must be served, got body: ${paidBody}`)

    const key = `${CHALLENGE_KEY_PREFIX}challenge-A`
    assert.equal(inner.map.has(key), true, 'the verified challenge must be recorded in the store')

    const replay = await app.request('/price', { headers: { authorization: header } })
    const replayBody = await replay.clone().text()
    assert.equal(
      replay.status,
      402,
      `replaying an already-verified credential inside the window must be rejected, got body: ${replayBody}`,
    )

    // A second, different verified credential lands later inside the same
    // window, so the prune pass runs while `challenge-A` is still replayable.
    // A window that pruned in-window keys would make the replay below a 200.
    mock.timers.tick(Math.floor(RETENTION_MS / 2))
    const second = await app.request('/price', {
      headers: { authorization: buildCredentialHeader('challenge-B', '2000') },
    })
    assert.equal(second.status, 200, 'a second distinct verified credential must be served')
    assert.equal(inner.map.has(key), true, 'an in-window challenge key must survive another write')

    const replayAgain = await app.request('/price', { headers: { authorization: header } })
    const replayAgainBody = await replayAgain.clone().text()
    assert.equal(
      replayAgain.status,
      402,
      `a replay after another in-window write must still be rejected, got body: ${replayAgainBody}`,
    )
  })
})
