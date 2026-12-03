/**
 * onPolicyReject: payments refused by policy never reach the chain, so the
 * client reports each one to an optional callback that cannot change the
 * outcome.
 *
 * Run with: pnpm --filter @routedock/routedock test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { Keypair } from '@stellar/stellar-sdk'
import { RouteDockClient, type PolicyRejectEvent } from '../RouteDockClient.js'
import { X402Client } from '../x402Client.js'
import { RouteDockManifestError, RouteDockPolicyRejectError } from '../../errors.js'
import { signManifest } from '../../manifest/sign.js'
import { InMemorySpendStore } from '../../store/SpendStore.js'
import type { PaymentResult, RouteDockManifest } from '../../types.js'

const PAYEE = Keypair.random()

const USDC_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const XLM_CONTRACT = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC'

function manifest(amount: string, opts: { asset?: 'USDC' | 'XLM'; session?: boolean } = {}): RouteDockManifest {
  const asset = opts.asset ?? 'USDC'
  const pricing: RouteDockManifest['pricing'] = opts.session
    ? {
        'mpp-session': {
          rate: amount,
          per: 'voucher',
          channel_factory: 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH',
          min_deposit: '0.10',
          refund_waiting_period_ledgers: 17280,
        },
      }
    : { x402: { amount, per: 'request', facilitator: 'https://facilitator.test' } }
  return signManifest({
    routedock: '1.0',
    name: 'Policy Reject Provider',
    description: 'Signed manifest for onPolicyReject tests',
    modes: opts.session ? ['mpp-session'] : ['x402'],
    network: 'testnet',
    asset,
    asset_contract: asset === 'XLM' ? XLM_CONTRACT : USDC_CONTRACT,
    payee: PAYEE.publicKey(),
    pricing,
    endpoints: { data: { method: 'GET', path: '/data' } },
    tags: ['test'],
  }, PAYEE.secret())
}

function serveManifest(t: test.TestContext, m: RouteDockManifest): void {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(m), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  }))
}

function skipTrustline(t: test.TestContext, client: RouteDockClient): void {
  t.mock.method(client as unknown as { _checkTrustline: () => Promise<void> }, '_checkTrustline', async () => {})
}

const paid = (amount: string): PaymentResult =>
  ({ mode: 'x402', amount, txHash: 'PAID_TX', timestamp: Date.now(), data: { ok: true } })

const isReject = (reason: string) => (error: unknown) =>
  error instanceof RouteDockPolicyRejectError && error.reason === reason

test('reports a daily cap rejection once, with what the payment would have spent', async (t) => {
  // #given: a 0.001 USDC daily cap and a 0.01 USDC endpoint.
  const events: PolicyRejectEvent[] = []
  const client = new RouteDockClient({
    wallet: Keypair.random(),
    network: 'testnet',
    spendCap: { daily: '0.001', asset: 'USDC' },
    spendStore: new InMemorySpendStore({ warn: false }),
    onPolicyReject: (event) => { events.push(event) },
  })
  serveManifest(t, manifest('0.01'))
  skipTrustline(t, client)
  const payment = t.mock.method(X402Client.prototype, 'pay', async () => paid('0.01'))

  // #when: the agent tries to pay.
  const url = 'https://cap.test/data'
  await assert.rejects(client.pay(url), isReject('local_daily_cap_exceeded'))

  // #then: nothing was paid and the callback saw the refused payment.
  assert.equal(payment.mock.callCount(), 0)
  assert.equal(events.length, 1)
  const [event] = events
  assert.ok(event)
  assert.deepEqual(
    { reason: event.reason, url: event.url, operation: event.operation, mode: event.mode, amount: event.amount, asset: event.asset },
    { reason: 'local_daily_cap_exceeded', url, operation: 'pay', mode: 'x402', amount: '0.01', asset: 'USDC' },
  )
  assert.ok(!Number.isNaN(Date.parse(event.at)))
})

test('reports maxAmount and preSignHook rejections', async (t) => {
  const events: PolicyRejectEvent[] = []
  const client = new RouteDockClient({
    wallet: Keypair.random(),
    network: 'testnet',
    onPolicyReject: (event) => { events.push(event) },
  })
  serveManifest(t, manifest('0.01'))
  skipTrustline(t, client)
  t.mock.method(X402Client.prototype, 'pay', async () => {
    throw new RouteDockPolicyRejectError('pre_sign_rejected')
  })

  await assert.rejects(client.pay('https://ceiling.test/data', { maxAmount: '0.001' }), isReject('max_amount_exceeded'))
  await assert.rejects(client.pay('https://hook.test/data'), isReject('pre_sign_rejected'))

  assert.deepEqual(events.map((e) => [e.reason, e.operation]), [
    ['max_amount_exceeded', 'pay'],
    ['pre_sign_rejected', 'pay'],
  ])
})

test('does not report errors that are not policy rejections, or successful payments', async (t) => {
  const events: PolicyRejectEvent[] = []
  const client = new RouteDockClient({
    wallet: Keypair.random(),
    network: 'testnet',
    onPolicyReject: (event) => { events.push(event) },
  })
  serveManifest(t, manifest('0.01'))
  skipTrustline(t, client)
  const pay = t.mock.method(X402Client.prototype, 'pay', async () => paid('0.01'))

  await client.pay('https://ok.test/data')
  pay.mock.mockImplementation(async () => { throw new RouteDockManifestError('provider broke') })
  await assert.rejects(client.pay('https://broken.test/data'), RouteDockManifestError)

  assert.equal(events.length, 0)
})

test('a throwing or rejecting handler never changes the payment result', async (t) => {
  const warnings: string[] = []
  const logger = (level: string, message: string) => { if (level === 'warn') warnings.push(message) }
  for (const onPolicyReject of [
    () => { throw new Error('sync boom') },
    async () => { throw new Error('async boom') },
  ]) {
    const client = new RouteDockClient({ wallet: Keypair.random(), network: 'testnet', logger, onPolicyReject })
    serveManifest(t, manifest('0.01'))
    skipTrustline(t, client)

    // #then: the caller still gets the policy rejection, not the handler's error.
    await assert.rejects(client.pay('https://boom.test/data', { maxAmount: '0.001' }), isReject('max_amount_exceeded'))
    t.mock.restoreAll()
  }
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(warnings.filter((w) => w.includes('onPolicyReject handler failed')).length, 2)
})

function sessionClient(daily: string, events: PolicyRejectEvent[]): RouteDockClient {
  return new RouteDockClient({
    wallet: Keypair.random(),
    network: 'testnet',
    commitmentSecret: Keypair.random().secret(),
    spendCap: { daily, asset: 'USDC' },
    spendStore: new InMemorySpendStore({ warn: false }),
    onPolicyReject: (event) => { events.push(event) },
  })
}

test('reports a cap asset mismatch from openSession before any channel opens', async (t) => {
  // #given: a USDC cap and a session provider priced in XLM.
  const events: PolicyRejectEvent[] = []
  const client = sessionClient('1', events)
  serveManifest(t, manifest('0.0001', { asset: 'XLM', session: true }))
  let opened = false
  ;(client as unknown as { session: { openSession: () => Promise<unknown> } }).session.openSession =
    async () => { opened = true; return {} }

  await assert.rejects(client.openSession('https://session.test/stream'), isReject('local_cap_asset_mismatch'))

  assert.equal(opened, false)
  assert.equal(events.length, 1)
  const [event] = events
  assert.ok(event)
  assert.equal(event.operation, 'open-session')
  assert.equal(event.mode, 'mpp-session')
})

test('reports a voucher refused by the cap once, even when it also aborts openSession', async (t) => {
  // #given: a cap below one voucher, and a session that signs its first voucher while opening.
  const events: PolicyRejectEvent[] = []
  const client = sessionClient('0.00005', events)
  serveManifest(t, manifest('0.0001', { session: true }))
  type OnSpend = (amount: string) => Promise<void>
  ;(client as unknown as { session: { openSession: (...args: unknown[]) => Promise<unknown> } }).session.openSession =
    async (...args: unknown[]) => { await (args[4] as OnSpend)('0.0001'); return {} }

  await assert.rejects(client.openSession('https://session.test/stream'), isReject('local_daily_cap_exceeded'))

  assert.equal(events.length, 1)
  const [event] = events
  assert.ok(event)
  assert.deepEqual(
    { operation: event.operation, amount: event.amount, asset: event.asset },
    { operation: 'session-voucher', amount: '0.0001', asset: 'USDC' },
  )
})
