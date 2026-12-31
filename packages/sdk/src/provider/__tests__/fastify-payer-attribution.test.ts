/**
 * routedockFastify x402 — payer attribution (#730).
 *
 * The Fastify adapter shares the Express handler, but the issue asks for the
 * payer contract to be checked per adapter: the facilitator's payer must reach
 * `onSettled`, and be null when the facilitator omits it or returns something
 * that is not a Stellar account address.
 *
 * The facilitator is mocked (as in x402Handler-settle-failure.test.ts) because
 * it reports results as data. Runs in its own process, so fastify.test.ts is
 * unaffected.
 */

import { mock, describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { Keypair } from '@stellar/stellar-sdk'
import type { RouteDockManifest } from '../../types.js'
import type { RouteDockFastifyOptions } from '../fastify.js'

const payeeKeypair = Keypair.random()
const commitKeypair = Keypair.random()

const ASSET_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const PAYER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'

type SettleResponse = {
  success: boolean
  transaction: string
  payer?: string | undefined
  errorReason?: string
}

/** Scripted outcome of the next `settle` / `settlePayment` call. */
let settleResult: SettleResponse = { success: true, transaction: 'TX_HASH_1' }
let settleCalls = 0
let verifyResult: { isValid: boolean; invalidReason?: string } = { isValid: true }

mock.module('@x402/stellar/exact/facilitator', {
  namedExports: {
    ExactStellarScheme: class {
      async verify() {
        return verifyResult
      }
      async settle() {
        settleCalls++
        return settleResult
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
        return settleResult
      }
    },
  },
})

mock.module('@x402/core/http', {
  namedExports: {
    decodePaymentSignatureHeader: () => ({
      x402Version: 2,
      accepted: {},
      payload: { transaction: 'signed-xdr' },
    }),
    encodePaymentRequiredHeader: (value: unknown) => `requirements:${JSON.stringify(value)}`,
    encodePaymentResponseHeader: (value: unknown) => `response:${JSON.stringify(value)}`,
  },
})

const { routedockFastify } = await import('../fastify.js')

const manifest: RouteDockManifest = {
  routedock: '1.0',
  name: 'Fastify Payer Attribution Test',
  description: 'Unit test provider',
  modes: ['x402'],
  network: 'testnet',
  asset: 'USDC',
  asset_contract: ASSET_CONTRACT,
  payee: payeeKeypair.publicKey(),
  pricing: { x402: { amount: '0.001', per: 'request' } },
  endpoints: { price: { method: 'GET', path: '/price' } },
  tags: ['test'],
}

interface Harness {
  url: string
  settled: string[][]
  downstream: { called: boolean }
  close: () => Promise<void>
}

async function makeHarness(
  overrides: Partial<RouteDockFastifyOptions> = {},
): Promise<Harness> {
  const settled: string[][] = []
  const downstream = { called: false }

  const fastify = Fastify()
  await fastify.register(
    routedockFastify({
      modes: ['x402'],
      pricing: { x402: '0.001' },
      asset: 'USDC',
      assetContract: ASSET_CONTRACT,
      payee: payeeKeypair.publicKey(),
      network: 'testnet',
      payeeSecretKey: payeeKeypair.secret(),
      commitmentPublicKey: commitKeypair.publicKey(),
      seenTxStore: { get: () => undefined, set: () => {} },
      onSettled: async (txHash: string, amount: string, mode: string, payer: string | null) => {
        settled.push([txHash, amount, mode, String(payer)])
      },
      manifest: { ...manifest, network: overrides.network ?? 'testnet' },
      ...overrides,
    }),
  )
  fastify.get('/price', async () => {
    downstream.called = true
    return { price: '42' }
  })

  const url = await fastify.listen({ port: 0, host: '127.0.0.1' })

  return { url, settled, downstream, close: () => fastify.close() }
}

function paidRequest(url: string) {
  return fetch(`${url}/price`, { headers: { 'payment-signature': 'signed-payment' } })
}

beforeEach(() => {
  settleCalls = 0
  verifyResult = { isValid: true }
  settleResult = { success: true, transaction: 'TX_HASH_1' }
})

describe('routedockFastify x402 - payer attribution (#730)', () => {
  it('passes the facilitator payer to onSettled (local facilitator)', async () => {
    settleResult = { success: true, transaction: 'TX_HASH_1', payer: PAYER }
    const h = await makeHarness()
    try {
      const res = await paidRequest(h.url)
      assert.equal(res.status, 200)
      await new Promise((r) => setImmediate(r))
      assert.equal(h.settled.length, 1)
      assert.equal(h.settled[0]?.[3], PAYER)
    } finally {
      await h.close()
    }
  })

  it('passes the facilitator payer to onSettled (OZ settlePayment)', async () => {
    settleResult = { success: true, transaction: 'TX_HASH_1', payer: PAYER }
    const h = await makeHarness({ network: 'mainnet', facilitatorApiKey: 'test-key' })
    try {
      const res = await paidRequest(h.url)
      assert.equal(res.status, 200)
      await new Promise((r) => setImmediate(r))
      assert.equal(h.settled.length, 1)
      assert.equal(h.settled[0]?.[3], PAYER)
    } finally {
      await h.close()
    }
  })

  it('reports null when the facilitator omits or mangles the payer', async () => {
    for (const payer of [undefined, 'not-a-key']) {
      settleResult = { success: true, transaction: 'TX_HASH_1', payer }
      const h = await makeHarness()
      try {
        const res = await paidRequest(h.url)
        assert.equal(res.status, 200)
        await new Promise((r) => setImmediate(r))
        assert.equal(h.settled.length, 1)
        assert.equal(h.settled[0]?.[3], 'null')
      } finally {
        await h.close()
      }
    }
  })
})
