/**
 * Hono mpp-session disconnect detection on real Node HTTP sockets (#777).
 */

import { mock, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createAdaptorServer } from '@hono/node-server'
import { Hono } from 'hono'
import { Keypair } from '@stellar/stellar-sdk'
import type { RouteDockManifest } from '../../types.js'

const payeeKeypair = Keypair.random()
const commitKeypair = Keypair.random()

const ASSET_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const CHANNEL_CONTRACT = 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH'

mock.module('@stellar/mpp/channel/server', {
  namedExports: {
    Store: {
      memory: () => {
        const values = new Map<string, unknown>()
        return {
          async get(key: string) { return values.get(key) },
          async put(key: string, value: unknown) { values.set(key, value) },
          async delete(key: string) { values.delete(key) },
          update(key: string, fn: (value: unknown) => unknown) {
            values.set(key, fn(values.get(key)))
          },
        }
      },
    },
    close: async () => 'mock-close-tx-hash',
    stellar: (opts: {
      channel: string
      store: { put(key: string, value: unknown): Promise<void> }
    }) => ({
      name: 'stellar',
      intent: 'channel',
      async verify({ credential }: { credential: { payload?: { amount?: string } } }) {
        await opts.store.put(`stellar:channel:cumulative:${opts.channel}`, {
          amount: credential.payload?.amount,
        })
        return { status: 'success' }
      },
    }),
  },
})

mock.module('mppx/server', {
  namedExports: {
    Expires: {},
    Store: {},
    Request: {},
    Response: {},
    Transport: {},
    NodeListener: {},
    stripe: {},
    tempo: {},
    Mppx: {
      create: (config: {
        methods: Array<{
          verify(parameters: { credential: { payload: { amount: string; signature: string } }; request: Request }): Promise<unknown>
        }>
      }) => ({
        channel: () => async (request: Request) => {
          const authorization = request.headers.get('authorization')
          if (!authorization) {
            return { status: 402, challenge: new Response('Payment Required') }
          }
          const credential = { payload: JSON.parse(authorization) as { amount: string; signature: string } }
          try {
            await config.methods[0]!.verify({ credential, request })
            return { status: 200 }
          } catch {
            return { status: 402, challenge: new Response('Payment Required') }
          }
        },
      }),
    },
  },
})

const actualCompatibility = await import('../mppCompatibility.js')
mock.module('../mppCompatibility.js', {
  namedExports: {
    ...actualCompatibility,
  },
})

const { routedockHono } = await import('../hono.js')

const manifest: RouteDockManifest = {
  routedock: '1.0',
  name: 'Hono Orphan Connection Test',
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

function createHold() {
  let releasePull: (() => void) | undefined
  let canceled = false
  let notifyHeld!: () => void
  const held = new Promise<void>((resolve) => { notifyHeld = resolve })
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('partial'))
    },
    pull(controller) {
      notifyHeld()
      return new Promise<void>((resolve) => {
        releasePull = () => {
          if (!canceled) controller.close()
          resolve()
        }
      })
    },
    cancel() {
      canceled = true
      releasePull?.()
    },
  }))
  return {
    response,
    held,
    release: () => releasePull?.(),
  }
}

async function makeServer() {
  const orphans: Orphan[] = []
  let nextHold: ReturnType<typeof createHold> | null = null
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
      onOrphaned: async (_id, info) => { orphans.push(info) },
    }),
  )
  app.get('/price', () => {
    const hold = nextHold
    nextHold = null
    return hold?.response ?? new Response('complete')
  })

  const server = createAdaptorServer({ fetch: app.fetch })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}`

  return {
    url,
    orphans,
    holdNext: () => {
      const hold = createHold()
      nextHold = hold
      return hold
    },
    close: async () => {
      nextHold?.release()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function voucher(amount: number): string {
  return JSON.stringify({ amount: String(amount * 1000), signature: amount.toString(16).padStart(2, '0').repeat(64) })
}

async function pay(url: string, amount: number): Promise<void> {
  const response = await fetch(`${url}/price`, {
    headers: { authorization: voucher(amount) },
  })
  assert.equal(response.status, 200)
  await response.text()
}

async function abortVoucher(
  h: Awaited<ReturnType<typeof makeServer>>,
  amount: number,
): Promise<void> {
  const hold = h.holdNext()
  const controller = new AbortController()
  const response = await fetch(`${h.url}/price`, {
    headers: { authorization: voucher(amount) },
    signal: controller.signal,
  })
  await hold.held
  controller.abort()
  await response.text().catch(() => undefined)
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 100))

describe('routedockHono — real-socket mpp-session orphan detection (#777)', () => {
  it('does not flag three sequential responses that complete normally', async () => {
    const h = await makeServer()
    try {
      await pay(h.url, 1)
      await pay(h.url, 2)
      await pay(h.url, 3)
      await settle()
      assert.deepEqual(h.orphans, [])
    } finally {
      await h.close()
    }
  })

  it('flags a disconnect during the first voucher response', async () => {
    const h = await makeServer()
    try {
      await abortVoucher(h, 1)
      await settle()
      assert.equal(h.orphans.length, 1)
      assert.equal(h.orphans[0]?.reason, 'connection-closed')
      assert.equal(h.orphans[0]?.cumulativeAmount, '0.0001000')
    } finally {
      await h.close()
    }
  })

  it('flags a disconnect during the third voucher response exactly once', async () => {
    const h = await makeServer()
    try {
      await pay(h.url, 1)
      await pay(h.url, 2)
      await abortVoucher(h, 3)
      await settle()
      assert.equal(h.orphans.length, 1)
      assert.equal(h.orphans[0]?.reason, 'connection-closed')
      assert.equal(h.orphans[0]?.cumulativeAmount, '0.0003000')
    } finally {
      await h.close()
    }
  })

  it('flags a new session after a DELETE close', async () => {
    const h = await makeServer()
    try {
      await pay(h.url, 1)
      const signature = '01'.repeat(64)
      const closed = await fetch(`${h.url}/price`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ amount: '1000', signature }),
      })
      assert.equal(closed.status, 200)

      await abortVoucher(h, 2)
      await settle()
      assert.equal(h.orphans.length, 1)
      assert.equal(h.orphans[0]?.reason, 'connection-closed')
      assert.equal(h.orphans[0]?.cumulativeAmount, '0.0002000')
    } finally {
      await h.close()
    }
  })
})
