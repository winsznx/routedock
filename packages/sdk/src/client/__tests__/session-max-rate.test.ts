import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { Keypair } from '@stellar/stellar-sdk'
import { RouteDockClient } from '../RouteDockClient.js'
import { MppSessionClient } from '../MppSessionClient.js'
import { RouteDockPolicyRejectError } from '../../errors.js'
import { signManifest } from '../../manifest/sign.js'
import type { RouteDockManifest, SessionHandle } from '../../types.js'

const PAYEE = Keypair.random()
const CHANNEL_CONTRACT = 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH'
const ASSET_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const SESSION_URL = 'https://session-max-rate.test/stream/orderbook'

function manifest(rate: string): RouteDockManifest {
  return signManifest(
    {
      routedock: '1.0',
      name: 'Session Ceiling Provider',
      description: 'Signed manifest for session rate ceiling regressions',
      modes: ['mpp-session'],
      network: 'testnet',
      asset: 'USDC',
      asset_contract: ASSET_CONTRACT,
      payee: PAYEE.publicKey(),
      pricing: {
        'mpp-session': {
          rate,
          per: 'voucher',
          channel_factory: CHANNEL_CONTRACT,
          min_deposit: '0.10',
          refund_waiting_period_ledgers: 17280,
        },
      },
      endpoints: { stream: { method: 'GET', path: '/stream/orderbook' } },
      tags: ['test'],
    },
    PAYEE.secret(),
  )
}

function fakeHandle(rate: string): SessionHandle {
  return {
    channelId: CHANNEL_CONTRACT,
    openTxHash: null,
    stats: () => ({
      rate,
      vouchersIssued: 0,
      currentCumulative: '0.0000000',
      channelId: CHANNEL_CONTRACT,
      openTxHash: null,
    }),
  } as unknown as SessionHandle
}

function client(): RouteDockClient {
  return new RouteDockClient({
    wallet: Keypair.random(),
    network: 'testnet',
    commitmentSecret: Keypair.random().secret(),
  })
}

function mockManifestFetch(t: TestContext, manifestRate: string): void {
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(JSON.stringify(manifest(manifestRate)), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      }),
  )
}

test('openSession rejects maxRate below the manifest rate before opening a session', async (t) => {
  mockManifestFetch(t, '0.01')
  const opened = t.mock.method(MppSessionClient.prototype, 'openSession', async () => fakeHandle('0.01'))

  await assert.rejects(
    client().openSession(SESSION_URL, { maxRate: '0.001' }),
    (error: unknown) =>
      error instanceof RouteDockPolicyRejectError && error.reason === 'max_rate_exceeded',
  )
  assert.equal(opened.mock.callCount(), 0)
})

test('openSession accepts maxRate equal to the manifest rate and forwards it', async (t) => {
  mockManifestFetch(t, '0.01')
  const calls: unknown[][] = []
  const handle = fakeHandle('0.01')
  t.mock.method(MppSessionClient.prototype, 'openSession', async (...args: unknown[]) => {
    calls.push(args)
    return handle
  })

  const opened = await client().openSession(SESSION_URL, { maxRate: '0.0100000' })
  assert.equal(opened, handle)
  assert.equal(calls.length, 1)
  assert.equal((calls[0]![3] as { maxRate?: string }).maxRate, '0.0100000')
  assert.equal(opened.stats().rate, '0.01')
})

for (const [ceiling, expectedReason] of [
  ['abc', 'max_amount_invalid'],
  ['-1', 'max_amount_invalid'],
  ['0.00000001', 'max_amount_invalid'],
] as const) {
  test('openSession rejects malformed maxRate ' + ceiling, async (t) => {
    mockManifestFetch(t, '0.01')
    const opened = t.mock.method(MppSessionClient.prototype, 'openSession', async () => fakeHandle('0.01'))

    await assert.rejects(
      client().openSession(SESSION_URL, { maxRate: ceiling }),
      (error: unknown) =>
        error instanceof RouteDockPolicyRejectError && error.reason === expectedReason,
    )
    assert.equal(opened.mock.callCount(), 0)
  })
}
