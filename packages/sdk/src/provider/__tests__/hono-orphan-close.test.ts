/**
 * Hono mpp-session: a failed channel close must leave orphan state armed so
 * the reconciler can still recover the session (issue #148).
 *
 * This file mocks `@stellar/mpp/channel/server` (Store, close, stellar) and
 * runs in its own process, so the real hono.test.ts is unaffected.
 */

import { mock, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { Keypair } from '@stellar/stellar-sdk'
import type { RouteDockManifest } from '../../types.js'

const payeeKeypair = Keypair.random()
const commitKeypair = Keypair.random()

const ASSET_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const CHANNEL_CONTRACT = 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH'

type WrappedStore = { put: (key: string, value: unknown) => Promise<void> }
let capturedStore: WrappedStore | null = null
let closeError: Error | null = new Error('rpc outage')

mock.module('@stellar/mpp/channel/server', {
  namedExports: {
    Store: {
      memory: () => {
        const m = new Map<string, unknown>()
        return {
          async get(k: string) {
            return m.get(k)
          },
          async put(k: string, v: unknown) {
            m.set(k, v)
          },
          async delete(k: string) {
            m.delete(k)
          },
          update(k: string, fn: (v: unknown) => unknown) {
            m.set(k, fn(m.get(k)))
          },
        }
      },
    },
    // channelClose broadcast fails by default — RPC outage / bad sig / fee failure.
    close: async () => {
      if (closeError) throw closeError
      return 'mock-close-tx-hash'
    },
    // mppChannel: capture the wrapped store so the test can still reach it,
    // and return no methods (the orphan/close paths never use mppx methods).
    stellar: (opts: { store: unknown }) => {
      capturedStore = opts.store as WrappedStore
      return []
    },
  },
})

// hono.ts now commits voucher state only after mppCompatibility's
// onVerifiedCredential confirms mppx's verify succeeded — a direct store.put
// (the old way this test fed in a voucher) no longer opens the session or
// arms the idle timer. Capture the real `commit` callback so the test can
// invoke it directly, simulating a verified voucher without needing a full
// signed credential.
const actualCompat = await import('../mppCompatibility.js')
let capturedCommit: ((credential: unknown) => void | Promise<void>) | null = null
mock.module('../mppCompatibility.js', {
  namedExports: {
    channelAuthorizer: actualCompat.channelAuthorizer,
    withTypedChannelErrors: actualCompat.withTypedChannelErrors,
    formatMppError: actualCompat.formatMppError,
    onVerifiedCredential: (method: unknown, commit: (credential: unknown) => void | Promise<void>) => {
      capturedCommit = commit
      return method
    },
  },
})

const { routedockHono } = await import('../hono.js')

const manifest: RouteDockManifest = {
  routedock: '1.0',
  name: 'Test Service',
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('routedockHono — orphan recovery on failed channel close', () => {
  it('leaves orphan state armed and fires onOrphaned when channelClose rejects', async () => {
    let resolveOrphaned!: () => void
    const orphaned = new Promise<void>((resolve) => {
      resolveOrphaned = resolve
    })
    let orphanInfo: { reason: string } | undefined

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
        idleTimeoutMs: 50,
        onOrphaned: async (_channelId, info) => {
          orphanInfo = info
          resolveOrphaned()
        },
      }),
    )

    // Feed a live (verified) voucher so the session is open and the idle
    // timer is armed — via the captured `commit` callback, which is only
    // ever invoked by onVerifiedCredential after a real verify succeeds.
    assert.ok(capturedStore, 'stellar mock should have captured the wrapped store')
    assert.ok(capturedCommit, 'onVerifiedCredential mock should have captured commit')
    await capturedCommit!({ payload: { amount: '1', signature: 'deadbeef' } })

    // DELETE with a mocked close broadcast that always fails → 500, and the
    // orphan state must remain armed (settledCleanly must NOT be set).
    const res = await app.request('/price', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '1', signature: 'deadbeef' }),
    })
    assert.equal(res.status, 500)

    // The idle timer is still armed, so the reconciler must be notified.
    await Promise.race([
      orphaned,
      sleep(2000).then(() => {
        assert.fail('onOrphaned never fired after a failed channel close')
      }),
    ])
    assert.equal(orphanInfo?.reason, 'idle-timeout')
  })

  it('fires onSessionResumed once when a voucher arrives after an idle-timeout orphan flag', async () => {
    closeError = new Error('rpc outage')
    const orphans: Array<{ reason: string }> = []
    const resumed: Array<{ cumulativeAmount: string; lastSignature: string; voucherCount: number }> = []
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
        idleTimeoutMs: 60,
        onOrphaned: async (_channelId, info) => { orphans.push(info) },
        onSessionResumed: async (_channelId, info) => { resumed.push(info) },
      }),
    )
    await app.request('/price')

    assert.ok(capturedCommit)
    await capturedCommit!({ payload: { amount: '1000', signature: 'aa' } })
    await Promise.race([
      (async () => {
        const start = Date.now()
        while (orphans.length === 0) {
          if (Date.now() - start > 2000) throw new Error('orphan never fired')
          await sleep(10)
        }
      })(),
    ])
    assert.equal(orphans[0]?.reason, 'idle-timeout')

    await capturedCommit!({ payload: { amount: '2000', signature: 'bb' } })
    const startResume = Date.now()
    while (resumed.length === 0) {
      if (Date.now() - startResume > 2000) assert.fail('onSessionResumed never fired')
      await sleep(10)
    }
    assert.equal(resumed.length, 1)
    assert.equal(resumed[0]?.cumulativeAmount, '0.0002000')
    assert.equal(resumed[0]?.voucherCount, 2)

    await capturedCommit!({ payload: { amount: '3000', signature: 'cc' } })
    await sleep(20)
    assert.equal(resumed.length, 1, 'resume signal fires exactly once')
  })

  it('returns a typed body for an already-closed channel close and repeats safely', async () => {
    closeError = new Error('channel has been closed')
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
      }),
    )
    await app.request('/price')
    await capturedCommit!({ payload: { amount: '1000000', signature: 'aa' } })

    const del = await app.request('/price', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '1000000', signature: 'aa' }),
    })
    assert.equal(del.status, 200)
    const body = await del.json() as { alreadyClosed?: boolean; closed?: boolean; closeTxHash?: unknown }
    assert.equal(body.alreadyClosed, true)
    assert.equal(body.closed, true)
    assert.equal(body.closeTxHash, null)

    const again = await app.request('/price', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: '1000000', signature: 'aa' }),
    })
    assert.equal(again.status, 200)
  })
})
