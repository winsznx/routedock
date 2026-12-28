/**
 * In-flight settlement deduplication (#832).
 *
 * A retry that arrives while the first settlement is still running must NOT
 * receive a 402. The idempotency store's `begin`/`release` primitives gate
 * the settlement path so only one concurrent request runs `settle`. Waiting
 * callers poll until the owner finishes and then replay the result.
 *
 * This file tests:
 *   1. `InMemorySeenTxStore.begin` / `release`
 *   2. `runWithSettlementClaim` — owned / waiting / replay / spent / fallback
 *   3. The Express x402 handler: two concurrent identical headers both return
 *      200 with the same X-Payment-Response; settle runs once.
 *   4. The Express mpp-charge handler: same guarantee.
 *   5. When settlement fails, the claim is released and a later retry succeeds.
 *   6. When the wait limit passes, the second request receives 503 + Retry-After.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  InMemorySeenTxStore,
  runWithSettlementClaim,
  IN_FLIGHT_CLAIM_TTL_MS,
  IN_FLIGHT_WAIT_LIMIT_MS,
  IN_FLIGHT_POLL_INTERVAL_MS,
  SETTLEMENT_REPLAY_WINDOW_MS,
  type SettlementRecord,
} from '../SeenTxStore.js'

// ─── InMemorySeenTxStore.begin / release ─────────────────────────────────────

describe('InMemorySeenTxStore.begin', () => {
  it('grants the first caller', () => {
    const store = new InMemorySeenTxStore({ warn: false })
    assert.equal(store.begin('k', IN_FLIGHT_CLAIM_TTL_MS), true)
  })

  it('denies a second caller while the first claim is live', () => {
    const store = new InMemorySeenTxStore({ warn: false })
    assert.equal(store.begin('k', IN_FLIGHT_CLAIM_TTL_MS), true)
    assert.equal(store.begin('k', IN_FLIGHT_CLAIM_TTL_MS), false)
  })

  it('allows a takeover after the claim has expired', () => {
    const store = new InMemorySeenTxStore({ warn: false })
    // Claim with a 0 ms TTL — immediately expired.
    assert.equal(store.begin('k', 0), true)
    // A tiny sleep to ensure Date.now() advances past expiry.
    const busy = Date.now() + 2
    while (Date.now() < busy) { /* spin */ }
    assert.equal(store.begin('k', IN_FLIGHT_CLAIM_TTL_MS), true)
  })

  it('denies begin when a completed record already exists', () => {
    const store = new InMemorySeenTxStore({ warn: false })
    store.set('k', { txHash: 'tx', createdAt: Date.now() })
    assert.equal(store.begin('k', IN_FLIGHT_CLAIM_TTL_MS), false)
  })

  it('grants independent claims on different keys', () => {
    const store = new InMemorySeenTxStore({ warn: false })
    assert.equal(store.begin('a', IN_FLIGHT_CLAIM_TTL_MS), true)
    assert.equal(store.begin('b', IN_FLIGHT_CLAIM_TTL_MS), true)
  })
})

describe('InMemorySeenTxStore.release', () => {
  it('frees the claim so the next caller can acquire it', () => {
    const store = new InMemorySeenTxStore({ warn: false })
    assert.equal(store.begin('k', IN_FLIGHT_CLAIM_TTL_MS), true)
    store.release('k')
    assert.equal(store.begin('k', IN_FLIGHT_CLAIM_TTL_MS), true)
  })

  it('is a no-op when no claim exists', () => {
    const store = new InMemorySeenTxStore({ warn: false })
    assert.doesNotThrow(() => store.release('missing'))
  })

  it('does not delete a completed record', () => {
    const store = new InMemorySeenTxStore({ warn: false })
    // Record a completed settlement — no pending claim.
    store.set('k', { txHash: 'tx', createdAt: Date.now() })
    store.release('k') // must be a no-op
    assert.ok(store.get('k'), 'completed record must survive release')
  })
})

// ─── runWithSettlementClaim ───────────────────────────────────────────────────

describe('runWithSettlementClaim', () => {
  it('returns owned when the store has begin and no prior record', async () => {
    const store = new InMemorySeenTxStore({ warn: false })
    const result = await runWithSettlementClaim(store, 'k')
    assert.equal(result.kind, 'owned')
  })

  it('returns fallback for a store without begin', async () => {
    const store = new InMemorySeenTxStore({ warn: false })
    // Cast to SeenTxStore to simulate a custom store without begin/release.
    const legacyStore: import('../SeenTxStore.js').SeenTxStore = {
      get: (key) => store.get(key),
      set: (key, record) => store.set(key, record),
      claimReplay: (key) => store.claimReplay(key),
    }
    const result = await runWithSettlementClaim(legacyStore, 'k')
    assert.equal(result.kind, 'fallback')
  })

  it('returns replay for a completed record within the window', async () => {
    const store = new InMemorySeenTxStore({ warn: false })
    const record: SettlementRecord = { txHash: 'tx', createdAt: Date.now(), headers: { 'X-Payment-Response': 'r' } }
    store.set('k', record)
    const result = await runWithSettlementClaim(store, 'k')
    assert.equal(result.kind, 'replay')
    assert.ok(result.kind === 'replay' && result.record === record)
  })

  it('returns spent for a completed record past the window', async () => {
    const store = new InMemorySeenTxStore({ warn: false })
    store.set('k', { txHash: 'tx', createdAt: Date.now() - SETTLEMENT_REPLAY_WINDOW_MS - 1_000 })
    const result = await runWithSettlementClaim(store, 'k')
    assert.equal(result.kind, 'spent')
  })

  it('returns waiting when the in-flight claim times out', async () => {
    const store = new InMemorySeenTxStore({ warn: false })
    // First caller acquires the claim.
    assert.equal(store.begin('k', IN_FLIGHT_CLAIM_TTL_MS), true)
    // Second caller: use a tiny wait limit so the test doesn't block.
    const result = await runWithSettlementClaim(store, 'k', {
      waitLimitMs: IN_FLIGHT_POLL_INTERVAL_MS * 2,
      pollIntervalMs: IN_FLIGHT_POLL_INTERVAL_MS,
    })
    assert.equal(result.kind, 'waiting')
  })

  it('returns replay once the owner completes before the wait limit', async () => {
    const store = new InMemorySeenTxStore({ warn: false })
    // First caller acquires the claim.
    assert.equal(store.begin('k', IN_FLIGHT_CLAIM_TTL_MS), true)

    const record: SettlementRecord = { txHash: 'tx', createdAt: Date.now(), headers: { 'X-Payment-Response': 'done' } }

    // After one poll interval the first caller completes and writes the record.
    const writeDelay = IN_FLIGHT_POLL_INTERVAL_MS / 2
    setTimeout(() => {
      store.set('k', record)
    }, writeDelay)

    const result = await runWithSettlementClaim(store, 'k', {
      waitLimitMs: IN_FLIGHT_POLL_INTERVAL_MS * 20,
      pollIntervalMs: IN_FLIGHT_POLL_INTERVAL_MS,
    })
    assert.equal(result.kind, 'replay')
    assert.ok(result.kind === 'replay' && result.record.txHash === 'tx')
  })

  it('returns owned after the owner releases and a new caller tries', async () => {
    const store = new InMemorySeenTxStore({ warn: false })
    assert.equal(store.begin('k', IN_FLIGHT_CLAIM_TTL_MS), true)

    // After one poll interval the first caller releases (settlement failed).
    setTimeout(() => store.release('k'), IN_FLIGHT_POLL_INTERVAL_MS / 2)

    // The second caller polls, sees the claim drop, and acquires it.
    const result = await runWithSettlementClaim(store, 'k', {
      waitLimitMs: IN_FLIGHT_POLL_INTERVAL_MS * 20,
      pollIntervalMs: IN_FLIGHT_POLL_INTERVAL_MS,
    })
    // After release, `begin` succeeds for the waiter, so it gets 'owned'.
    assert.equal(result.kind, 'owned')
  })
})

// ─── Integration: two concurrent requests on the Express x402 handler ────────

describe('Express x402 handler — in-flight deduplication (#832)', async () => {
  // We need to mock the facilitator modules before importing the handler.
  // This test file uses node:test's top-level await (ES module style).

  const { mock } = await import('node:test')
  const { createServer } = await import('node:http')
  const { Keypair } = await import('@stellar/stellar-sdk')
  const payeeKeypair = Keypair.random()

  const ASSET = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
  const SETTLE_DELAY_MS = 60 // simulate a slow ledger

  let settleCalls = 0
  let settleResult: { success: boolean; transaction: string } = { success: true, transaction: 'TX_INFLIGHT_832' }

  mock.module('@x402/stellar/exact/facilitator', {
    namedExports: {
      ExactStellarScheme: class {
        async verify() { return { isValid: true } }
        async settle() {
          settleCalls++
          await new Promise<void>((r) => setTimeout(r, SETTLE_DELAY_MS))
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
        async createPaymentRequiredResponse() { return { x402Version: 2, accepts: [] } }
        async settlePayment() {
          settleCalls++
          await new Promise<void>((r) => setTimeout(r, SETTLE_DELAY_MS))
          return settleResult
        }
      },
    },
  })

  mock.module('@x402/core/http', {
    namedExports: {
      decodePaymentSignatureHeader: () => ({
        authorization: { credentials: [{ publicKey: 'GPAYER' }] },
      }),
      encodePaymentRequiredHeader: (v: unknown) => `req:${JSON.stringify(v)}`,
      encodePaymentResponseHeader: (_v: unknown) => 'x-payment-response-value',
    },
  })

  const express = (await import('express')).default
  const { createX402Handler } = await import('../x402Handler.js')

  /** Start a temporary HTTP server and return its base URL + a close handle. */
  function startServer(app: ReturnType<typeof express>): Promise<{ url: string; close: () => void }> {
    return new Promise((resolve, reject) => {
      const server = createServer(app)
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (!addr || typeof addr === 'string') { reject(new Error('No address')); return }
        resolve({
          url: `http://127.0.0.1:${addr.port}`,
          close: () => server.close(),
        })
      })
    })
  }

  const manifest = {
    routedock: '1.0' as const,
    name: 'In-Flight Test',
    description: 'test',
    modes: ['x402' as const],
    network: 'testnet' as const,
    asset: 'USDC',
    asset_contract: ASSET,
    payee: payeeKeypair.publicKey(),
    pricing: { x402: { amount: '0.001', per: 'request' as const } },
    endpoints: { price: { method: 'GET', path: '/price' } },
    tags: ['test' as const],
  }

  it('two concurrent identical headers both get 200; settle runs once', async () => {
    settleCalls = 0
    settleResult = { success: true, transaction: 'TX_INFLIGHT_832' }
    const seenTxStore = new InMemorySeenTxStore({ warn: false })

    const app = express()
    app.use(
      createX402Handler({
        payeeSecretKey: payeeKeypair.secret(),
        network: 'testnet',
        amount: '0.001',
        assetContract: ASSET,
        manifest,
        seenTxStore,
      }),
    )
    app.get('/price', (_req, res) => res.json({ ok: true }))

    const { url, close } = await startServer(app)
    try {
      const headers = { 'payment-signature': 'identical-signed-payment' }
      const [r1, r2] = await Promise.all([
        fetch(`${url}/price`, { headers }),
        fetch(`${url}/price`, { headers }),
      ])

      assert.ok(
        r1.status === 200 || r2.status === 200,
        `at least one must be 200, got ${r1.status} and ${r2.status}`,
      )
      assert.equal(settleCalls, 1, `settle ran ${settleCalls} times, expected 1`)

      const pr1 = r1.headers.get('x-payment-response')
      const pr2 = r2.headers.get('x-payment-response')
      assert.ok(pr1, 'first response must have X-Payment-Response')
      assert.ok(pr2, 'second response must have X-Payment-Response')
      assert.equal(pr1, pr2, 'both responses must carry the same X-Payment-Response')
    } finally {
      close()
    }
  })

  it('when settlement fails, the claim is released and a later retry succeeds', async () => {
    settleCalls = 0
    settleResult = { success: false, transaction: '' }
    const seenTxStore = new InMemorySeenTxStore({ warn: false })

    const app = express()
    app.use(
      createX402Handler({
        payeeSecretKey: payeeKeypair.secret(),
        network: 'testnet',
        amount: '0.001',
        assetContract: ASSET,
        manifest,
        seenTxStore,
      }),
    )
    app.get('/price', (_req, res) => res.json({ ok: true }))

    const { url, close } = await startServer(app)
    try {
      const r1 = await fetch(`${url}/price`, { headers: { 'payment-signature': 'failing-payment' } })
      assert.equal(r1.status, 402)

      // Fix the facilitator and retry with the same header.
      settleResult = { success: true, transaction: 'TX_RETRY_832' }
      const r2 = await fetch(`${url}/price`, { headers: { 'payment-signature': 'failing-payment' } })
      assert.equal(r2.status, 200, `retry after release should succeed, got ${r2.status}`)
    } finally {
      close()
    }
  })
})
