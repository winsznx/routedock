import { mock, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { Keypair, StrKey } from '@stellar/stellar-sdk'
import type { RouteDockManifest } from '../../types.js'
import type { RouteDockHonoOptions } from '../hono.js'

const payeeKeypair = Keypair.random()
const commitKeypair = Keypair.random()
const payerKeypair = Keypair.random()

const ASSET_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const CHANNEL_CONTRACT = 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH'
const VAULT_CONTRACT = StrKey.encodeContract(Keypair.random().rawPublicKey())

let settleCalls = 0

mock.module('@x402/stellar/exact/facilitator', {
  namedExports: {
    ExactStellarScheme: class {
      async verify() {
        return { isValid: true }
      }
      async settle() {
        settleCalls++
        return { success: true, transaction: `TX_${settleCalls}` }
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
        return { success: true, transaction: `TX_${settleCalls}` }
      }
    },
  },
})

mock.module('@x402/core/http', {
  namedExports: {
    decodePaymentSignatureHeader: () => ({
      x402Version: 2,
      accepted: {
        scheme: 'exact',
        network: 'stellar:testnet',
        asset: ASSET_CONTRACT,
        amount: '10000',
        payTo: payeeKeypair.publicKey(),
        maxTimeoutSeconds: 60,
        extra: { areFeesSponsored: true },
      },
      payload: { transaction: 'AAAA' },
    }),
    encodePaymentRequiredHeader: (value: unknown) => `requirements:${JSON.stringify(value)}`,
    encodePaymentResponseHeader: (value: unknown) => `response:${JSON.stringify(value)}`,
  },
})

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
    close: async () => 'CLOSE_TX',
    stellar: () => [],
  },
})

const actualMppxServer = await import('mppx/server')
type Commit = (credential: { payload?: unknown; source?: string }) => void | Promise<void>
let capturedCommit: Commit | null = null
let sessionCredential: { payload?: unknown; source?: string } | null = null
const verifyHandlers = new Map<
  string,
  () => Promise<{ payload?: unknown; source?: string } | null>
>()

mock.module('mppx/server', {
  namedExports: {
    ...actualMppxServer,
    Mppx: {
      create: () => ({
        channel: () => async (req: Request) => {
          const auth = req.headers.get('authorization') ?? ''
          const handler = verifyHandlers.get(auth)
          const cred = handler ? await handler() : sessionCredential
          if (cred) await capturedCommit!(cred)
          return { status: 200 }
        },
      }),
    },
  },
})

let vaultSettlementHandler: (() => Promise<void>) | null = null
mock.module('../internal/vaultSettlement.js', {
  namedExports: {
    recordSessionSettlement: async () => {
      if (vaultSettlementHandler) await vaultSettlementHandler()
    },
  },
})

const actualCompat = await import('../mppCompatibility.js')
mock.module('../mppCompatibility.js', {
  namedExports: {
    channelAuthorizer: actualCompat.channelAuthorizer,
    withTypedChannelErrors: actualCompat.withTypedChannelErrors,
    formatMppError: actualCompat.formatMppError,
    onVerifiedCredential: (method: unknown, commit: Commit) => {
      capturedCommit = commit
      return method
    },
  },
})

const { routedockHono } = await import('../hono.js')

const manifestFor = (modes: RouteDockManifest['modes']): RouteDockManifest => ({
  routedock: '1.0',
  name: 'Background Callback Test',
  description: 'Unit test provider',
  modes,
  network: 'testnet',
  asset: 'USDC',
  asset_contract: ASSET_CONTRACT,
  payee: payeeKeypair.publicKey(),
  pricing: {
    x402: { amount: '0.001', per: 'request' },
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
})

function fakeCtx() {
  const promises: Promise<unknown>[] = []
  return {
    promises,
    waitUntil(promise: Promise<unknown>) { promises.push(promise) },
    passThroughOnException() {},
  }
}

function makeX402App(overrides: Partial<RouteDockHonoOptions> = {}): Hono {
  const app = new Hono()
  app.use(
    '*',
    routedockHono({
      modes: ['x402'],
      pricing: { x402: '0.001' },
      asset: 'USDC',
      assetContract: ASSET_CONTRACT,
      payee: payeeKeypair.publicKey(),
      network: 'testnet',
      payeeSecretKey: payeeKeypair.secret(),
      manifest: manifestFor(['x402']),
      ...overrides,
    }),
  )
  app.get('/price', (c) => c.json({ ok: true }))
  return app
}

function makeSessionApp(overrides: Partial<RouteDockHonoOptions> = {}): Hono {
  const app = new Hono()
  app.use(
    '*',
    routedockHono({
      modes: ['mpp-session'],
      pricing: { 'mpp-session': { rate: '0.0001', channelFactory: CHANNEL_CONTRACT } },
      asset: 'USDC',
      assetContract: ASSET_CONTRACT,
      payee: payeeKeypair.publicKey(),
      network: 'testnet',
      payeeSecretKey: payeeKeypair.secret(),
      commitmentPublicKey: commitKeypair.publicKey(),
      manifest: manifestFor(['mpp-session']),
      ...overrides,
    }),
  )
  app.get('/price', (c) => c.json({ ok: true }))
  return app
}

describe('routedockHono background callbacks', () => {
  it('hands each x402 onSettled promise to that request executionCtx', async () => {
    settleCalls = 0
    const settled: string[] = []
    const app = makeX402App({
      onSettled: async (txHash) => { settled.push(txHash) },
    })

    const ctx1 = fakeCtx()
    const ctx2 = fakeCtx()
    const first = await app.request(
      '/price',
      { headers: { 'payment-signature': 'first' } },
      undefined,
      ctx1 as never,
    )
    const second = await app.request(
      '/price',
      { headers: { 'payment-signature': 'second' } },
      undefined,
      ctx2 as never,
    )

    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.equal(ctx1.promises.length, 1)
    assert.equal(ctx2.promises.length, 1)
    assert.notEqual(ctx1.promises[0], ctx2.promises[0])

    await Promise.all(ctx1.promises)
    await Promise.all(ctx2.promises)
    assert.deepEqual(settled, ['TX_1', 'TX_2'])
  })

  it('prefers an explicit waitUntil over executionCtx', async () => {
    settleCalls = 0
    const explicit: Promise<unknown>[] = []
    const ctx = fakeCtx()
    const app = makeX402App({
      waitUntil: (p) => { explicit.push(p) },
      onSettled: async () => {},
    })

    const res = await app.request(
      '/price',
      { headers: { 'payment-signature': 'explicit' } },
      undefined,
      ctx as never,
    )
    assert.equal(res.status, 200)
    assert.equal(explicit.length, 1)
    assert.equal(ctx.promises.length, 0)
    await Promise.all(explicit)
  })

  it('leaves callbacks floating without throwing when there is no executionCtx', async () => {
    settleCalls = 0
    const settled: string[] = []
    const app = makeX402App({
      onSettled: async (txHash) => { settled.push(txHash) },
    })

    const res = await app.request('/price', { headers: { 'payment-signature': 'node' } })
    assert.equal(res.status, 200)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(settled, ['TX_1'])
  })

  it('runs first-voucher onVoucher after onSessionOpen resolves and waits on both', async () => {
    const events: string[] = []
    let releaseOpen!: () => void
    const openGate = new Promise<void>((resolve) => { releaseOpen = resolve })

    const app = makeSessionApp({
      onSessionOpen: async () => {
        events.push('open-start')
        await openGate
        events.push('open-end')
      },
      onVoucher: async () => { events.push('voucher') },
    })
    assert.ok(capturedCommit)

    sessionCredential = {
      payload: { amount: '1000', signature: 'aa'.repeat(32) },
      source: payerKeypair.publicKey(),
    }
    const ctx = fakeCtx()
    const res = await app.request(
      '/price',
      { headers: { authorization: 'Payment credential' } },
      undefined,
      ctx as never,
    )
    sessionCredential = null

    assert.equal(res.status, 200)
    assert.equal(ctx.promises.length, 2)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(events, ['open-start'])

    releaseOpen()
    await Promise.all(ctx.promises)
    assert.deepEqual(events, ['open-start', 'open-end', 'voucher'])
  })

  it('registers each overlapping session request callbacks on its own executionCtx', async () => {
    const seenVouchers: Array<{ index: number; amount: string }> = []
    const voucherGates = new Map<number, () => void>()
    const voucherPromises = new Map<number, Promise<void>>()

    const app = makeSessionApp({
      onSessionOpen: async () => {},
      onVoucher: async (_channelId, voucherIndex, cumulativeAmount) => {
        seenVouchers.push({ index: voucherIndex, amount: cumulativeAmount })
        await (voucherPromises.get(voucherIndex) ?? Promise.resolve())
      },
    })

    voucherPromises.set(1, new Promise<void>((resolve) => { voucherGates.set(1, resolve) }))
    voucherPromises.set(2, new Promise<void>((resolve) => { voucherGates.set(2, resolve) }))

    let enteredA!: () => void
    const enteredAPromise = new Promise<void>((resolve) => { enteredA = resolve })
    let releaseA!: () => void
    const gateA = new Promise<void>((resolve) => { releaseA = resolve })

    let enteredB!: () => void
    const enteredBPromise = new Promise<void>((resolve) => { enteredB = resolve })
    let releaseB!: () => void
    const gateB = new Promise<void>((resolve) => { releaseB = resolve })

    verifyHandlers.set('Payment req-a', async () => {
      enteredA()
      await gateA
      return {
        payload: { amount: '1000', signature: 'aa'.repeat(32) },
        source: payerKeypair.publicKey(),
      }
    })
    verifyHandlers.set('Payment req-b', async () => {
      enteredB()
      await gateB
      return {
        payload: { amount: '2000', signature: 'bb'.repeat(32) },
        source: payerKeypair.publicKey(),
      }
    })

    try {
      const ctxA = fakeCtx()
      const ctxB = fakeCtx()

      const reqA = app.request(
        '/price',
        { headers: { authorization: 'Payment req-a' } },
        undefined,
        ctxA as never,
      )
      await enteredAPromise

      const reqB = app.request(
        '/price',
        { headers: { authorization: 'Payment req-b' } },
        undefined,
        ctxB as never,
      )
      await enteredBPromise

      releaseA()
      const resA = await reqA
      releaseB()
      const resB = await reqB

      assert.equal(resA.status, 200)
      assert.equal(resB.status, 200)
      assert.equal(ctxA.promises.length, 2)
      assert.equal(ctxB.promises.length, 1)
      assert.ok(!ctxB.promises.includes(ctxA.promises[0]!))
      assert.ok(!ctxB.promises.includes(ctxA.promises[1]!))

      let aDone = false
      let bDone = false
      void Promise.all(ctxA.promises).then(() => { aDone = true })
      void Promise.all(ctxB.promises).then(() => { bDone = true })
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(aDone, false)
      assert.equal(bDone, false)

      voucherGates.get(1)!()
      await Promise.all(ctxA.promises)
      assert.equal(aDone, true)
      assert.equal(bDone, false)

      voucherGates.get(2)!()
      await Promise.all(ctxB.promises)
      assert.equal(bDone, true)
      assert.deepEqual(seenVouchers, [
        { index: 1, amount: '0.0001000' },
        { index: 2, amount: '0.0002000' },
      ])
    } finally {
      verifyHandlers.clear()
    }
  })

  it('registers onOrphaned on the session request executionCtx when connection aborts', async () => {
    let releaseOrphan!: () => void
    let orphanDone = false
    let orphanReason: string | undefined
    const orphanGate = new Promise<void>((resolve) => { releaseOrphan = resolve })

    const app = makeSessionApp({
      onOrphaned: async (_channelId, info) => {
        orphanReason = info.reason
        await orphanGate
        orphanDone = true
      },
    })

    sessionCredential = {
      payload: { amount: '1000', signature: 'cc'.repeat(32) },
      source: payerKeypair.publicKey(),
    }
    const controller = new AbortController()
    const ctx = fakeCtx()
    const res = await app.request(
      '/price',
      { headers: { authorization: 'Payment abort-test' }, signal: controller.signal },
      undefined,
      ctx as never,
    )
    sessionCredential = null

    assert.equal(res.status, 200)
    assert.equal(ctx.promises.length, 0)

    controller.abort()
    await new Promise((resolve) => setImmediate(resolve))

    assert.equal(ctx.promises.length, 1)
    assert.equal(orphanReason, 'connection-closed')
    assert.equal(orphanDone, false)

    releaseOrphan()
    await Promise.all(ctx.promises)
    assert.equal(orphanDone, true)
  })

  it('registers DELETE onSettled and vault settlement record on the DELETE executionCtx', async () => {
    let releaseSettled!: () => void
    let settledDone = false
    const settledGate = new Promise<void>((resolve) => { releaseSettled = resolve })

    let releaseVault!: () => void
    let vaultDone = false
    const vaultGate = new Promise<void>((resolve) => { releaseVault = resolve })
    vaultSettlementHandler = async () => {
      await vaultGate
      vaultDone = true
    }

    try {
      const app = makeSessionApp({
        vaultSettlement: { contract: VAULT_CONTRACT },
        onSettled: async () => {
          await settledGate
          settledDone = true
        },
      })

      sessionCredential = {
        payload: { amount: '5000', signature: 'dd'.repeat(32) },
        source: payerKeypair.publicKey(),
      }
      const ctxSession = fakeCtx()
      const openRes = await app.request(
        '/price',
        { headers: { authorization: 'Payment open-for-delete' } },
        undefined,
        ctxSession as never,
      )
      sessionCredential = null
      assert.equal(openRes.status, 200)

      const ctxDelete = fakeCtx()
      const delRes = await app.request(
        '/price',
        {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ amount: '5000', signature: 'dd'.repeat(32) }),
        },
        undefined,
        ctxDelete as never,
      )

      assert.equal(delRes.status, 200)
      assert.equal(ctxDelete.promises.length, 2)
      assert.equal(settledDone, false)
      assert.equal(vaultDone, false)

      releaseSettled()
      releaseVault()
      await Promise.all(ctxDelete.promises)
      assert.equal(settledDone, true)
      assert.equal(vaultDone, true)
    } finally {
      vaultSettlementHandler = null
    }
  })

  it('logs a warning when waitUntil throws instead of swallowing it', async () => {
    settleCalls = 0
    const warnings: Array<{ level: string; message: string }> = []
    const logger = (level: string, message: string) => {
      if (level === 'warn') warnings.push({ level, message })
    }

    const appWithOptsWaitUntil = makeX402App({
      logger,
      waitUntil: () => {
        throw new Error('opts waitUntil failed')
      },
      onSettled: async () => {},
    })
    const res1 = await appWithOptsWaitUntil.request(
      '/price',
      { headers: { 'payment-signature': 'warn-1' } },
    )
    assert.equal(res1.status, 200)
    assert.equal(warnings.length, 1)

    const appWithCtxWaitUntil = makeX402App({
      logger,
      onSettled: async () => {},
    })
    const throwingCtx = {
      waitUntil() {
        throw new Error('ctx waitUntil failed')
      },
      passThroughOnException() {},
    }
    const res2 = await appWithCtxWaitUntil.request(
      '/price',
      { headers: { 'payment-signature': 'warn-2' } },
      undefined,
      throwingCtx as never,
    )
    assert.equal(res2.status, 200)
    assert.equal(warnings.length, 2)
  })
})
