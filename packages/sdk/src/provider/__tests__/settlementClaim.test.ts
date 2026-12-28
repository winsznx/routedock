/**
 * A payment retry arriving while the first settlement is still in flight must
 * wait for and replay that settlement instead of settling again and getting a
 * 402 (#832).
 *
 * Payment libraries are mocked with controllable delays so two requests can
 * overlap without a chain. This file runs in its own process (same pattern as
 * seenTxStoreWriteFailure.test.ts).
 */

import { mock, describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import express from 'express'
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express'
import { Hono } from 'hono'
import { Keypair } from '@stellar/stellar-sdk'
import type { RouteDockManifest } from '../../types.js'
import { InMemorySeenTxStore, SETTLEMENT_RETRY_AFTER_SECONDS } from '../SeenTxStore.js'

const payeeKeypair = Keypair.random()
const commitKeypair = Keypair.random()

const ASSET_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
const RECEIPT_REFERENCE = 'CLAIM_RECEIPT_REF'
const RECEIPT_HEADER = Buffer.from(JSON.stringify({ reference: RECEIPT_REFERENCE })).toString('base64')

let settleDelayMs = 0
let settleCalls = 0
let settleSucceeds = true
let mppDelayMs = 0
let mppChargeCalls = 0
let mppSucceeds = true

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

mock.module('@x402/stellar/exact/facilitator', {
  namedExports: {
    ExactStellarScheme: class {
      async verify() {
        return { isValid: true }
      }
      async settle() {
        settleCalls++
        if (settleDelayMs) await sleep(settleDelayMs)
        return settleSucceeds
          ? { success: true, transaction: 'SETTLED_TX', network: 'stellar:testnet' }
          : { success: false, errorReason: 'settle_exact_stellar_transaction_submission_failed' }
      }
    },
  },
})

mock.module('@x402/core/server', {
  namedExports: {
    HTTPFacilitatorClient: class {},
    x402ResourceServer: class {
      register() {}
      async createPaymentRequiredResponse() {
        return { x402Version: 2, accepts: [] }
      }
      async settlePayment() {
        settleCalls++
        if (settleDelayMs) await sleep(settleDelayMs)
        return settleSucceeds
          ? { success: true, transaction: 'SETTLED_TX', network: 'stellar:testnet' }
          : { success: false, errorReason: 'settle_exact_stellar_transaction_submission_failed' }
      }
    },
  },
})

mock.module('@x402/core/http', {
  namedExports: {
    decodePaymentSignatureHeader: () => ({
      authorization: { credentials: [{ publicKey: PAYER }] },
    }),
    encodePaymentRequiredHeader: (value: unknown) => `requirements:${JSON.stringify(value)}`,
    encodePaymentResponseHeader: (value: unknown) => `response:${JSON.stringify(value)}`,
  },
})

mock.module('mppx/server', {
  namedExports: {
    Expires: {},
    Store: {},
    Request: { fromNodeListener: () => new Request('http://localhost/price') },
    Response: {},
    Transport: {},
    NodeListener: {},
    stripe: {},
    tempo: {},
    Mppx: {
      create: () => ({
        'stellar/charge': () => async () => {
          mppChargeCalls++
          if (mppDelayMs) await sleep(mppDelayMs)
          if (!mppSucceeds) {
            return { status: 402, challenge: new Response('payment required', { status: 402 }) }
          }
          return {
            status: 200,
            withReceipt: (r: Response) =>
              new Response(r.body, { headers: { 'payment-receipt': RECEIPT_HEADER } }),
          }
        },
      }),
    },
  },
})

const { routedockHono } = await import('../hono.js')
const { routedock } = await import('../routedockMiddleware.js')

const manifest: RouteDockManifest = {
  routedock: '1.0',
  name: 'Claim Test Service',
  description: 'Unit test provider',
  modes: ['x402', 'mpp-charge'],
  network: 'testnet',
  asset: 'USDC',
  asset_contract: ASSET_CONTRACT,
  payee: payeeKeypair.publicKey(),
  pricing: {
    x402: { amount: '0.001', per: 'request' },
    'mpp-charge': { amount: '0.0008', per: 'request' },
  },
  endpoints: { price: { method: 'GET', path: '/price' } },
  tags: ['test'],
}

const BASE_OPTS = {
  modes: ['x402', 'mpp-charge'] as ('x402' | 'mpp-charge')[],
  pricing: { x402: '0.001', 'mpp-charge': '0.0008' },
  asset: 'USDC',
  assetContract: ASSET_CONTRACT,
  payee: payeeKeypair.publicKey(),
  network: 'testnet' as const,
  payeeSecretKey: payeeKeypair.secret(),
  commitmentPublicKey: commitKeypair.publicKey(),
  manifest,
}

const X402_HEADERS = { 'payment-signature': 'identical-signed-payment' }
const MPP_HEADERS = { authorization: 'Payment identical-credential' }

function makeHono(overrides: Record<string, unknown> = {}) {
  const settled: string[][] = []
  let downstreamRuns = 0
  const app = new Hono()
  app.use(
    '*',
    routedockHono({
      ...BASE_OPTS,
      seenTxStore: new InMemorySeenTxStore({ warn: false }),
      onSettled: async (txHash, amount, mode, payer) => {
        settled.push([txHash, amount, mode, String(payer)])
      },
      ...overrides,
    } as Parameters<typeof routedockHono>[0]),
  )
  app.get('/price', (c) => {
    downstreamRuns++
    return c.json({ price: '42' })
  })
  return { app, settled, runs: () => downstreamRuns }
}

async function makeExpress(overrides: Record<string, unknown> = {}) {
  const settled: string[][] = []
  let downstreamRuns = 0
  const app = express()
  app.use(
    routedock({
      ...BASE_OPTS,
      seenTxStore: new InMemorySeenTxStore({ warn: false }),
      onSettled: async (txHash, amount, mode, payer) => {
        settled.push([txHash, amount, mode, String(payer)])
      },
      ...overrides,
    } as Parameters<typeof routedock>[0]),
  )
  app.get('/price', (_req: ExpressRequest, res: ExpressResponse) => {
    downstreamRuns++
    res.json({ price: '42' })
  })
  const { url, close } = await new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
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
  return { url, close, settled, runs: () => downstreamRuns }
}

beforeEach(() => {
  settleDelayMs = 250
  settleCalls = 0
  settleSucceeds = true
  mppDelayMs = 250
  mppChargeCalls = 0
  mppSucceeds = true
})

describe('settlement claim — concurrent duplicate requests', () => {
  it('Hono x402: both return 200 with the same header, settle and onSettled run once', async () => {
    const h = makeHono()
    const first = h.app.request('/price', { headers: X402_HEADERS })
    await sleep(30)
    const second = h.app.request('/price', { headers: X402_HEADERS })
    const [r1, r2] = await Promise.all([first, second])

    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.ok(r1.headers.get('x-payment-response'))
    assert.equal(r2.headers.get('x-payment-response'), r1.headers.get('x-payment-response'))
    assert.equal(settleCalls, 1)
    assert.equal(h.runs(), 2)
    await sleep(20)
    assert.deepEqual(h.settled.map(([hash]) => hash), ['SETTLED_TX'])
  })

  it('Express x402: both return 200 with the same header, settle and onSettled run once', async () => {
    const h = await makeExpress()
    try {
      const first = fetch(`${h.url}/price`, { headers: X402_HEADERS })
      await sleep(30)
      const second = fetch(`${h.url}/price`, { headers: X402_HEADERS })
      const [r1, r2] = await Promise.all([first, second])

      assert.equal(r1.status, 200)
      assert.equal(r2.status, 200)
      assert.ok(r1.headers.get('x-payment-response'))
      assert.equal(r2.headers.get('x-payment-response'), r1.headers.get('x-payment-response'))
      assert.equal(settleCalls, 1)
      assert.equal(h.runs(), 2)
      await sleep(20)
      assert.deepEqual(h.settled.map(([hash]) => hash), ['SETTLED_TX'])
    } finally {
      await h.close()
    }
  })

  it('Hono mpp-charge: both return 200 with the same receipt, settle and onSettled run once', async () => {
    const h = makeHono()
    const first = h.app.request('/price', { headers: MPP_HEADERS })
    await sleep(30)
    const second = h.app.request('/price', { headers: MPP_HEADERS })
    const [r1, r2] = await Promise.all([first, second])

    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.equal(r2.headers.get('payment-receipt'), r1.headers.get('payment-receipt'))
    assert.equal(r1.headers.get('payment-receipt'), RECEIPT_HEADER)
    assert.equal(mppChargeCalls, 1)
    assert.equal(h.runs(), 2)
    await sleep(20)
    assert.deepEqual(h.settled.map(([hash]) => hash), [RECEIPT_REFERENCE])
  })

  it('Express mpp-charge: both return 200 with the same receipt, settle and onSettled run once', async () => {
    const h = await makeExpress()
    try {
      const first = fetch(`${h.url}/price`, { headers: MPP_HEADERS })
      await sleep(30)
      const second = fetch(`${h.url}/price`, { headers: MPP_HEADERS })
      const [r1, r2] = await Promise.all([first, second])

      assert.equal(r1.status, 200)
      assert.equal(r2.status, 200)
      assert.equal(r2.headers.get('payment-receipt'), r1.headers.get('payment-receipt'))
      assert.equal(r1.headers.get('payment-receipt'), RECEIPT_HEADER)
      assert.equal(mppChargeCalls, 1)
      assert.equal(h.runs(), 2)
      await sleep(20)
      assert.deepEqual(h.settled.map(([hash]) => hash), [RECEIPT_REFERENCE])
    } finally {
      await h.close()
    }
  })
})

describe('settlement claim — wait limit and failure release', () => {
  it('answers 503 with Retry-After when the first settlement outlives the wait limit', async () => {
    settleDelayMs = 500
    const h = makeHono({ settlementWaitTimeoutMs: 80 })
    const first = h.app.request('/price', { headers: X402_HEADERS })
    await sleep(20)
    const second = await h.app.request('/price', { headers: X402_HEADERS })

    assert.equal(second.status, 503)
    assert.equal(second.headers.get('retry-after'), String(SETTLEMENT_RETRY_AFTER_SECONDS))
    assert.notEqual(second.status, 402)

    const firstRes = await first
    assert.equal(firstRes.status, 200)
    assert.equal(settleCalls, 1)
  })

  it('mpp-charge answers 503 with Retry-After instead of 402', async () => {
    mppDelayMs = 500
    const h = await makeExpress({ settlementWaitTimeoutMs: 80 })
    try {
      const first = fetch(`${h.url}/price`, { headers: MPP_HEADERS })
      await sleep(20)
      const second = await fetch(`${h.url}/price`, { headers: MPP_HEADERS })

      assert.equal(second.status, 503)
      assert.equal(second.headers.get('retry-after'), String(SETTLEMENT_RETRY_AFTER_SECONDS))

      const firstRes = await first
      assert.equal(firstRes.status, 200)
      assert.equal(mppChargeCalls, 1)
    } finally {
      await h.close()
    }
  })

  it('x402 releases the claim when settlement fails so a later request settles', async () => {
    settleDelayMs = 10
    settleSucceeds = false
    const h = makeHono()
    const failed = await h.app.request('/price', { headers: X402_HEADERS })
    assert.equal(failed.status, 402)
    assert.equal(settleCalls, 1)

    settleSucceeds = true
    const retried = await h.app.request('/price', { headers: X402_HEADERS })
    assert.equal(retried.status, 200)
    assert.equal(settleCalls, 2)
    assert.equal(h.runs(), 1)
  })

  it('mpp-charge releases the claim when verification fails so a later request settles', async () => {
    mppDelayMs = 10
    mppSucceeds = false
    const h = makeHono()
    const failed = await h.app.request('/price', { headers: MPP_HEADERS })
    assert.equal(failed.status, 402)
    assert.equal(mppChargeCalls, 1)

    mppSucceeds = true
    const retried = await h.app.request('/price', { headers: MPP_HEADERS })
    assert.equal(retried.status, 200)
    assert.equal(mppChargeCalls, 2)
    assert.equal(h.runs(), 1)
  })
})
