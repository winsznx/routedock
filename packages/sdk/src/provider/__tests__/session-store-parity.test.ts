/**
 * #812: Express, Fastify and Hono mpp-session adapters share one durable
 * `sessionStore` contract and one DELETE close decision. A handler rebuilt
 * after a restart (or a request landing on another instance) must never close
 * below the highest verified voucher, and must refuse a client-supplied amount
 * when it has no verified state to check it against.
 *
 * This file mocks `@stellar/mpp/channel/server` and captures `commit` through
 * `mppCompatibility`, then runs the same restart-then-DELETE cases against all
 * three adapters.
 */

import { mock, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import Fastify from 'fastify'
import { Hono } from 'hono'
import { Keypair } from '@stellar/stellar-sdk'
import type { PaymentMode, RouteDockManifest } from '../../types.js'
import {
  manifestForOptions,
  TEST_ASSET_CONTRACT,
  TEST_CHANNEL_CONTRACT,
} from './helpers/manifestFixture.js'

const payeeKeypair = Keypair.random()
const commitKeypair = Keypair.random()
const payerKeypair = Keypair.random()

const CUMULATIVE_KEY = `stellar:channel:cumulative:${TEST_CHANNEL_CONTRACT}`
const RECORD_KEY = `routedock:session:voucher:${TEST_CHANNEL_CONTRACT}`

let closeCalls: Array<{ amount: bigint; signature: Uint8Array }> = []

interface MapStore {
  get: (key: string) => Promise<unknown>
  put: (key: string, value: unknown) => Promise<void>
  delete: (key: string) => Promise<void>
  map: Map<string, unknown>
}

function mapStore(): MapStore {
  const map = new Map<string, unknown>()
  return {
    map,
    async get(key) { return map.get(key) },
    async put(key, value) { map.set(key, value) },
    async delete(key) { map.delete(key) },
  }
}

const emptyChannel = () => [] as unknown
const stellarMock = Object.assign(emptyChannel, { channel: emptyChannel })

mock.module('@stellar/mpp/channel/server', {
  namedExports: {
    Store: { memory: () => mapStore() },
    close: async (opts: { amount: bigint; signature: Uint8Array }) => {
      closeCalls.push({ amount: opts.amount, signature: opts.signature })
      return 'mock-close-tx-hash'
    },
    stellar: stellarMock,
  },
})

const actualCompat = await import('../mppCompatibility.js')
type Commit = (credential: { payload?: unknown; source?: string }) => void | Promise<void>
let lastCommit: Commit | null = null
mock.module('../mppCompatibility.js', {
  namedExports: {
    channelAuthorizer: actualCompat.channelAuthorizer,
    withTypedChannelErrors: actualCompat.withTypedChannelErrors,
    formatMppError: actualCompat.formatMppError,
    onVerifiedCredential: (method: unknown, commit: Commit) => {
      lastCommit = commit
      return method
    },
  },
})

const { routedock } = await import('../routedockMiddleware.js')
const { routedockFastify } = await import('../fastify.js')
const { routedockHono } = await import('../hono.js')

type Adapter = 'hono' | 'express' | 'fastify'
const ADAPTERS: Adapter[] = ['hono', 'express', 'fastify']

function providerOptions(sessionStore: MapStore) {
  const base = {
    modes: ['mpp-session'] as PaymentMode[],
    pricing: {
      'mpp-session': { rate: '0.0001', channelFactory: TEST_CHANNEL_CONTRACT },
    },
    asset: 'USDC',
    assetContract: TEST_ASSET_CONTRACT,
    payee: payeeKeypair.publicKey(),
    network: 'testnet' as const,
    payeeSecretKey: payeeKeypair.secret(),
    commitmentPublicKey: commitKeypair.publicKey(),
    logger: () => {},
    sessionStore,
  }
  const manifest: RouteDockManifest = manifestForOptions({
    payee: base.payee,
    modes: base.modes,
    pricing: base.pricing,
    network: base.network,
    asset: base.asset,
    assetContract: base.assetContract,
    name: 'Session Store Parity Test',
  })
  return { ...base, manifest }
}

interface AdapterInstance {
  commit: Commit
  delete: (
    amount: string | null,
    signature?: string,
  ) => Promise<{ status: number; body: { closeTxHash?: unknown; error?: string } }>
  close: () => Promise<void>
}

/** Builds a fresh adapter + handler closure over `sessionStore` (a "rebuilt" instance). */
async function buildAdapter(adapter: Adapter, sessionStore: MapStore): Promise<AdapterInstance> {
  closeCalls = []
  const opts = providerOptions(sessionStore)

  if (adapter === 'hono') {
    const app = new Hono()
    app.use('*', routedockHono(opts))
    app.get('/price', (c) => c.json({ price: '42' }))
    if (!lastCommit) throw new Error('expected mppCompatibility mock to capture commit')
    const commit = lastCommit
    return {
      commit,
      delete: async (amount, signature = '') => {
        const res = await app.request('/price', {
          method: 'DELETE',
          ...(amount !== null
            ? {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ amount, signature }),
              }
            : {}),
        })
        return { status: res.status, body: (await res.json()) as { closeTxHash?: unknown; error?: string } }
      },
      close: async () => {},
    }
  }

  if (adapter === 'express') {
    const app = express()
    app.use(routedock(opts))
    app.get('/price', (_req, res) => { res.json({ price: '42' }) })
    const server: Server = createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as AddressInfo
    if (!lastCommit) throw new Error('expected mppCompatibility mock to capture commit')
    const commit = lastCommit
    return {
      commit,
      delete: async (amount, signature = '') => {
        const res = await fetch(`http://127.0.0.1:${port}/price`, {
          method: 'DELETE',
          ...(amount !== null
            ? {
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ amount, signature }),
              }
            : {}),
        })
        return { status: res.status, body: (await res.json()) as { closeTxHash?: unknown; error?: string } }
      },
      close: () => new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
    }
  }

  const app = Fastify()
  await app.register(routedockFastify(opts))
  app.get('/price', async () => ({ price: '42' }))
  await app.listen({ port: 0, host: '127.0.0.1' })
  const { port } = app.server.address() as AddressInfo
  if (!lastCommit) throw new Error('expected mppCompatibility mock to capture commit')
  const commit = lastCommit
  return {
    commit,
    delete: async (amount, signature = '') => {
      const res = await fetch(`http://127.0.0.1:${port}/price`, {
        method: 'DELETE',
        ...(amount !== null
          ? {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ amount, signature }),
            }
          : {}),
      })
      return { status: res.status, body: (await res.json()) as { closeTxHash?: unknown; error?: string } }
    },
    close: () => app.close(),
  }
}

for (const adapter of ADAPTERS) {
  describe(`#812 ${adapter} — sessionStore survives a handler rebuild`, () => {
    it('refuses a DELETE below the stored cumulative floor with 409 and no channelClose', async () => {
      const store = mapStore()
      await store.put(CUMULATIVE_KEY, { amount: '5000' })

      const instance = await buildAdapter(adapter, store)
      try {
        const res = await instance.delete('1000', 'deadbeef')
        assert.equal(res.status, 409, JSON.stringify(res.body))
        assert.equal(res.body.closeTxHash, null)
        assert.match(res.body.error ?? '', /below the highest verified voucher/)
        assert.equal(closeCalls.length, 0, 'a close below the floor must never broadcast')
      } finally {
        await instance.close()
      }
    })

    it('a rebuilt handler closes at the persisted highest voucher when the client sends a lower amount', async () => {
      const store = mapStore()

      // A previous instance verified a 5000-stroop voucher and persisted both
      // its own record and mppx's cumulative entry before being evicted.
      const original = await buildAdapter(adapter, store)
      await original.commit({
        payload: { amount: '5000', signature: 'ca'.repeat(32) },
        source: payerKeypair.publicKey(),
      })
      await store.put(CUMULATIVE_KEY, { amount: '5000' })
      await original.close()

      assert.ok(store.map.has(RECORD_KEY), 'verified voucher record should be in the shared store')

      const rebuilt = await buildAdapter(adapter, store)
      try {
        const res = await rebuilt.delete('1000', 'de'.repeat(32))
        assert.equal(res.status, 200, JSON.stringify(res.body))
        assert.equal(res.body.closeTxHash, 'mock-close-tx-hash')
        assert.equal(closeCalls.length, 1)
        assert.equal(closeCalls[0]!.amount, 5000n, 'must close at the stored voucher, not the lower body amount')
        assert.deepEqual(Array.from(closeCalls[0]!.signature), Array.from(Buffer.from('ca'.repeat(32), 'hex')))
      } finally {
        await rebuilt.close()
      }
    })

    it('refuses a positive client body when neither a record nor a stored cumulative exists', async () => {
      const store = mapStore()
      const instance = await buildAdapter(adapter, store)
      try {
        const res = await instance.delete('1000', 'ab'.repeat(32))
        assert.equal(res.status, 409, JSON.stringify(res.body))
        assert.equal(res.body.closeTxHash, null)
        assert.match(res.body.error ?? '', /cannot confirm this close/)
        assert.equal(closeCalls.length, 0)
      } finally {
        await instance.close()
      }
    })

    it('still answers { closeTxHash: null } for a body-less DELETE with no prior vouchers', async () => {
      const store = mapStore()
      const instance = await buildAdapter(adapter, store)
      try {
        const res = await instance.delete(null)
        assert.equal(res.status, 200, JSON.stringify(res.body))
        assert.equal(res.body.closeTxHash, null)
        assert.equal(closeCalls.length, 0)
      } finally {
        await instance.close()
      }
    })
  })
}

// Compile-time coverage for the acceptance criterion that routedock() and
// routedockFastify() (and routedockHono()) accept the same sessionStore option.
// Runtime forwarding is exercised by the restart cases above.
const sessionStoreOptionTypeCheck = (store: MapStore) => {
  const express: Partial<Parameters<typeof routedock>[0]> = { sessionStore: store }
  const fastify: Partial<Parameters<typeof routedockFastify>[0]> = { sessionStore: store }
  const hono: Partial<Parameters<typeof routedockHono>[0]> = { sessionStore: store }
  return [express, fastify, hono]
}

describe('#812 sessionStore option type', () => {
  it('all three adapter option types accept the durable store', () => {
    const args = sessionStoreOptionTypeCheck(mapStore())
    assert.equal(args.length, 3)
    for (const opts of args) assert.ok(opts.sessionStore)
  })
})
