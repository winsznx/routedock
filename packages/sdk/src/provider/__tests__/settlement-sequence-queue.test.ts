/**
 * #834: concurrent settlements from one provider must not collide on the
 * settlement account's sequence number.
 *
 * The RPC is stubbed on `rpc.Server.prototype` (one @stellar/stellar-sdk
 * instance serves the SDK, @x402/stellar and @stellar/mpp) with a ledger that
 * enforces sequence numbers the way the network does:
 *   - a transaction must use the source account's current sequence + 1,
 *     otherwise sendTransaction answers ERROR (txBadSeq);
 *   - one transaction per source account per ledger (Soroban), a second one
 *     answers TRY_AGAIN_LATER;
 *   - a ledger closes LEDGER_MS after its first transaction, applying it.
 *
 * x402 runs the real @x402/stellar facilitator `settle` (account read,
 * rebuild, sign, submit, poll); only its `verify`, which needs a real Soroban
 * simulation, is stubbed. mpp-charge runs real mppx; the @stellar/mpp charge
 * method keeps its schema and request hook, and its verify is replaced by the
 * same account-level steps the real one takes (read the fee payer account,
 * build on it, submit, poll) against the same ledger.
 */

import { mock, describe, it, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import express from 'express'
import { Hono } from 'hono'
import {
  Account,
  Address,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  type Transaction,
} from '@stellar/stellar-sdk'
import { Challenge, Credential, Receipt } from 'mppx'
import { encodePaymentSignatureHeader } from '@x402/core/http'
import { ExactStellarScheme as ExactStellarFacilitatorScheme } from '@x402/stellar/exact/facilitator'
import type { PaymentMode } from '../../types.js'
import { manifestForOptions, TEST_ASSET_CONTRACT } from './helpers/manifestFixture.js'

// ---------------------------------------------------------------------------
// Ledger stub
// ---------------------------------------------------------------------------

const LEDGER_MS = 300
const START_SEQUENCE = 1000n

interface Submission {
  source: string
  hash: string
  ledger: number
}

const ledger = {
  number: 1,
  sequences: new Map<string, bigint>(),
  pending: [] as Array<{ source: string; sequence: bigint; hash: string }>,
  applied: new Map<string, number>(),
  submissions: [] as Submission[],
  rejections: 0,
  timer: null as ReturnType<typeof setTimeout> | null,
  /** Answer every submission with txBadSeq, as if another process owned the account. */
  alwaysBadSequence: false,
  /** getAccount calls that never resolve (a stuck RPC). */
  hangGetAccount: 0,
  /** sendTransaction calls that throw (a dropped connection). */
  throwOnSend: 0,
  reset() {
    if (this.timer) clearTimeout(this.timer)
    this.number = 1
    this.sequences.clear()
    this.pending = []
    this.applied.clear()
    this.submissions = []
    this.rejections = 0
    this.timer = null
    this.alwaysBadSequence = false
    this.hangGetAccount = 0
    this.throwOnSend = 0
  },
  close() {
    for (const tx of this.pending) {
      this.sequences.set(tx.source, tx.sequence)
      this.applied.set(tx.hash, this.number)
      this.submissions.push({ source: tx.source, hash: tx.hash, ledger: this.number })
    }
    this.pending = []
    this.number++
    this.timer = null
  },
}

const proto = rpc.Server.prototype as unknown as Record<string, unknown>
proto.getAccount = async function (address: string) {
  if (ledger.hangGetAccount > 0) {
    ledger.hangGetAccount--
    return new Promise(() => {})
  }
  return new Account(address, String(ledger.sequences.get(address) ?? START_SEQUENCE))
}
proto.sendTransaction = async function (tx: Transaction | FeeBumpTransaction) {
  if (ledger.throwOnSend > 0) {
    ledger.throwOnSend--
    throw new Error('socket hang up')
  }
  const inner = tx instanceof FeeBumpTransaction ? tx.innerTransaction : tx
  const source = inner.source
  const sequence = BigInt(inner.sequence)
  const hash = tx.hash().toString('hex')
  const expected = (ledger.sequences.get(source) ?? START_SEQUENCE) + 1n
  if (ledger.alwaysBadSequence || sequence !== expected) {
    ledger.rejections++
    return { status: 'ERROR', hash, latestLedger: ledger.number }
  }
  if (ledger.pending.some((p) => p.source === source)) {
    ledger.rejections++
    return { status: 'TRY_AGAIN_LATER', hash, latestLedger: ledger.number }
  }
  ledger.pending.push({ source, sequence, hash })
  ledger.timer ??= setTimeout(() => ledger.close(), LEDGER_MS)
  return { status: 'PENDING', hash, latestLedger: ledger.number }
}
proto.getTransaction = async function (hash: string) {
  const applied = ledger.applied.get(hash)
  return applied === undefined
    ? { status: 'NOT_FOUND', latestLedger: ledger.number }
    : { status: 'SUCCESS', ledger: applied, latestLedger: ledger.number }
}

// The real verify needs a Soroban simulation of a payer-signed transfer; the
// settlement path under test starts after it. A payload marked `testInvalid`
// stands in for a payment that is really invalid.
;(ExactStellarFacilitatorScheme.prototype as unknown as Record<string, unknown>).verify = async function (
  payload: { payload?: { testInvalid?: boolean } },
) {
  if (payload.payload?.testInvalid) {
    return { isValid: false, invalidReason: 'invalid_exact_stellar_payload_bad_signature' }
  }
  return { isValid: true, payer: 'GPAYER' }
}

// ---------------------------------------------------------------------------
// mpp-charge: real schema and request hook, account-level verify
// ---------------------------------------------------------------------------

const actualCharge = await import('@stellar/mpp/charge/server')
type ChargeParameters = { feePayer?: { envelopeSigner: string } }
function chargeWithLedgerVerify(parameters: ChargeParameters) {
  const method = actualCharge.stellar.charge(parameters as never) as unknown as Record<string, unknown>
  const signer = Keypair.fromSecret(parameters.feePayer!.envelopeSigner)
  return {
    ...method,
    verify: async () => {
      const server = new rpc.Server('https://soroban-testnet.stellar.org')
      const account = await server.getAccount(signer.publicKey())
      const tx = buildInvokeTransaction(account, 1n)
      tx.sign(signer)
      const sent = await server.sendTransaction(tx)
      if (sent.status !== 'PENDING') {
        // Same message @stellar/mpp throws for a rejected broadcast.
        throw new Error(`[stellar:charge] Settlement failed: sendTransaction returned ${sent.status === 'ERROR' ? 'ERROR' : sent.status}.`)
      }
      for (;;) {
        const status = await server.getTransaction(sent.hash)
        if (status.status === 'SUCCESS') break
        await new Promise((r) => setTimeout(r, 100))
      }
      return Receipt.from({
        method: 'stellar',
        reference: sent.hash,
        status: 'success',
        timestamp: new Date().toISOString(),
      })
    },
  }
}
mock.module('@stellar/mpp/charge/server', {
  namedExports: {
    ...actualCharge,
    stellar: Object.assign((p: ChargeParameters) => chargeWithLedgerVerify(p), {
      charge: (p: ChargeParameters) => chargeWithLedgerVerify(p),
    }),
  },
})

const { routedock } = await import('../routedockMiddleware.js')
const { routedockHono } = await import('../hono.js')
const { RouteDockManifestError } = await import('../../errors.js')

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function buildInvokeTransaction(source: Account, amount: bigint): Transaction {
  const from = Keypair.random().publicKey()
  return new TransactionBuilder(source, { fee: '10000', networkPassphrase: Networks.TESTNET })
    .addOperation(
      Operation.invokeContractFunction({
        contract: TEST_ASSET_CONTRACT,
        function: 'transfer',
        args: [
          new Address(from).toScVal(),
          new Address(Keypair.random().publicKey()).toScVal(),
          nativeToScVal(amount, { type: 'i128' }),
        ],
      }),
    )
    .setSorobanData(new SorobanDataBuilder().build())
    .setTimeout(60)
    .build()
}

/** A distinct, correctly shaped x402 payment (the payer's own transaction). */
function x402Payment(options: { invalid?: boolean } = {}): string {
  const payer = Keypair.random()
  const tx = buildInvokeTransaction(new Account(payer.publicKey(), '1'), 10000n)
  return encodePaymentSignatureHeader({
    x402Version: 2,
    accepted: {
      scheme: 'exact',
      network: 'stellar:testnet',
      asset: TEST_ASSET_CONTRACT,
      amount: '10000',
      payTo: 'G',
      maxTimeoutSeconds: 60,
      extra: {},
    },
    payload: { transaction: tx.toXDR(), ...(options.invalid ? { testInvalid: true } : {}) },
  } as never)
}

function providerOptions(
  payee: Keypair,
  modes: PaymentMode[],
  extra: { settlementSigners?: string[]; settlementRetry?: Record<string, unknown> } = {},
) {
  const pricing: { x402?: string; 'mpp-charge'?: string } = {}
  if (modes.includes('x402')) pricing.x402 = '0.001'
  if (modes.includes('mpp-charge')) pricing['mpp-charge'] = '0.0008'
  const base = {
    modes,
    pricing,
    asset: 'USDC',
    assetContract: TEST_ASSET_CONTRACT,
    payee: payee.publicKey(),
    network: 'testnet' as const,
    payeeSecretKey: payee.secret(),
    logger: () => {},
    ...extra,
  }
  return { ...base, manifest: manifestForOptions({ ...base, name: 'Sequence Test Service' }) }
}

const servers: Server[] = []
after(async () => {
  for (const server of servers) {
    server.closeAllConnections?.()
    await new Promise<void>((r) => server.close(() => r()))
  }
  ledger.reset()
})

async function listen(app: express.Express): Promise<string> {
  const server = createServer(app)
  servers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

async function expressX402(payee: Keypair, extra: Parameters<typeof providerOptions>[2] = {}) {
  const app = express()
  app.use(routedock(providerOptions(payee, ['x402'], extra) as never))
  app.get('/price', (_req, res) => { res.json({ ok: 1 }) })
  return listen(app)
}

async function payX402(url: string, header: string, signal?: AbortSignal) {
  const res = await fetch(`${url}/price`, {
    headers: { 'payment-signature': header },
    signal: signal ?? AbortSignal.timeout(60_000),
  })
  return { status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.json() }
}

/** Takes the mppx challenge from a 402 and answers it with a charge credential. */
async function payCharge(url: string) {
  const unpaid = await fetch(url, { signal: AbortSignal.timeout(60_000) })
  assert.equal(unpaid.status, 402)
  await unpaid.arrayBuffer()
  const challenge = Challenge.fromResponse(unpaid)
  const authorization = Credential.serialize(
    Credential.from({ challenge, payload: { type: 'transaction', transaction: 'AAAA' } }),
  )
  const res = await fetch(url, { headers: { authorization }, signal: AbortSignal.timeout(60_000) })
  return { status: res.status, body: await res.json() }
}

function submissionsFrom(address: string): Submission[] {
  return ledger.submissions.filter((s) => s.source === address)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('#834 settlement sequence queue', () => {
  beforeEach(() => ledger.reset())

  it('Express x402: ten concurrent valid payments through one handler all settle', async () => {
    const payee = Keypair.random()
    const url = await expressX402(payee)
    const results = await Promise.all(Array.from({ length: 10 }, () => payX402(url, x402Payment())))
    assert.deepEqual(results.map((r) => r.status), Array(10).fill(200), JSON.stringify(results))
    assert.equal(ledger.rejections, 0, 'no sequence number was reused')
    assert.equal(submissionsFrom(payee.publicKey()).length, 10)
  })

  it('Hono x402: ten concurrent valid payments through one handler all settle', async () => {
    const payee = Keypair.random()
    const app = new Hono()
    app.use('*', routedockHono(providerOptions(payee, ['x402']) as never))
    app.get('/price', (c) => c.json({ ok: 1 }))
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.request('/price', { headers: { 'payment-signature': x402Payment() } }),
      ),
    )
    assert.deepEqual(responses.map((r) => r.status), Array(10).fill(200))
    assert.equal(ledger.rejections, 0, 'no sequence number was reused')
    assert.equal(submissionsFrom(payee.publicKey()).length, 10)
  })

  it('x402 and mpp-charge middleware sharing one payee key settle concurrently without a sequence rejection', async () => {
    const payee = Keypair.random()
    const app = express()
    app.use('/x', routedock(providerOptions(payee, ['x402']) as never))
    app.use('/m', routedock(providerOptions(payee, ['mpp-charge']) as never))
    app.get('/x/price', (_req, res) => { res.json({ ok: 1 }) })
    app.get('/m/price', (_req, res) => { res.json({ ok: 1 }) })
    const url = await listen(app)

    const x402 = Array.from({ length: 3 }, () =>
      fetch(`${url}/x/price`, {
        headers: { 'payment-signature': x402Payment() },
        signal: AbortSignal.timeout(60_000),
      }).then((r) => r.status),
    )
    const charges = Array.from({ length: 3 }, () => payCharge(`${url}/m/price`).then((r) => r.status))
    const statuses = await Promise.all([...x402, ...charges])
    assert.deepEqual(statuses, Array(6).fill(200))
    assert.equal(ledger.rejections, 0, 'x402 and mpp-charge never built on the same sequence')
    assert.equal(submissionsFrom(payee.publicKey()).length, 6)
  })

  it('three settlement signers settle three payments in one ledger, each from its own account, paid to the payee', async () => {
    const payee = Keypair.random()
    const signers = [Keypair.random(), Keypair.random(), Keypair.random()]
    const url = await expressX402(payee, { settlementSigners: signers.map((s) => s.secret()) })

    const unpaid = await fetch(`${url}/price`)
    assert.equal(unpaid.status, 402)
    const requirements = JSON.parse(
      Buffer.from(unpaid.headers.get('x-payment-requirements')!, 'base64').toString('utf8'),
    ) as { accepts: Array<{ payTo: string; extra: { facilitatorAddresses: string[] } }> }
    assert.equal(requirements.accepts[0]!.payTo, payee.publicKey(), 'payments still go to the payee')
    assert.deepEqual(
      [...requirements.accepts[0]!.extra.facilitatorAddresses].sort(),
      signers.map((s) => s.publicKey()).sort(),
    )

    const results = await Promise.all(Array.from({ length: 3 }, () => payX402(url, x402Payment())))
    assert.deepEqual(results.map((r) => r.status), [200, 200, 200])
    assert.equal(ledger.rejections, 0)
    assert.deepEqual(
      ledger.submissions.map((s) => s.source).sort(),
      signers.map((s) => s.publicKey()).sort(),
      'each payment settled from a different signer account',
    )
    assert.equal(new Set(ledger.submissions.map((s) => s.ledger)).size, 1, 'all three landed in one ledger')
    assert.equal(submissionsFrom(payee.publicKey()).length, 0, 'the payee account submitted nothing')
  })

  it('settlementSigners does not change the signed manifest', async () => {
    const payee = Keypair.random()
    const plain = await expressX402(payee)
    const withSigners = await expressX402(payee, { settlementSigners: [Keypair.random().secret()] })
    const a = await (await fetch(`${plain}/.well-known/routedock.json`)).json()
    const b = await (await fetch(`${withSigners}/.well-known/routedock.json`)).json()
    assert.deepEqual(b, a)
  })

  it('an unresolvable sequence rejection answers 503 with Retry-After; an invalid payment still answers 402', async () => {
    const payee = Keypair.random()
    const url = await expressX402(payee, { settlementRetry: { attempts: 2, delaysMs: [20] } })

    ledger.alwaysBadSequence = true
    const busy = await payX402(url, x402Payment())
    assert.equal(busy.status, 503, JSON.stringify(busy.body))
    assert.ok(Number(busy.retryAfter) > 0, 'Retry-After tells the client when to resend')
    assert.equal(ledger.rejections, 2, 'rebuilt on a fresh sequence before giving up')

    ledger.alwaysBadSequence = false
    const invalid = await payX402(url, x402Payment({ invalid: true }))
    assert.equal(invalid.status, 402)
    assert.equal((invalid.body as { reason?: string }).reason, 'invalid_exact_stellar_payload_bad_signature')
  })

  it('a sequence collision from outside the process is retried on a fresh sequence and settles', async () => {
    const payee = Keypair.random()
    const url = await expressX402(payee, { settlementRetry: { attempts: 3, delaysMs: [20] } })
    // Another process consumed the next sequence number between our account
    // read and our submission: the first attempt is refused, the rebuilt one lands.
    let once = true
    const originalGetAccount = proto.getAccount as (address: string) => Promise<Account>
    proto.getAccount = async function (address: string) {
      const account = await originalGetAccount.call(this, address)
      if (once) {
        once = false
        ledger.sequences.set(address, BigInt(account.sequenceNumber()) + 1n)
      }
      return account
    }
    try {
      const result = await payX402(url, x402Payment())
      assert.equal(result.status, 200, JSON.stringify(result.body))
      assert.equal(ledger.rejections, 1)
    } finally {
      proto.getAccount = originalGetAccount
    }
  })

  it('a failed settlement does not block the queue', async () => {
    const payee = Keypair.random()
    const url = await expressX402(payee)
    ledger.throwOnSend = 1
    const failed = await payX402(url, x402Payment())
    assert.equal(failed.status, 402, 'a dropped submission is reported, not retried blindly')
    const next = await payX402(url, x402Payment())
    assert.equal(next.status, 200)
  })

  it('a timed-out settlement does not block the queue', async () => {
    const payee = Keypair.random()
    const url = await expressX402(payee, { settlementRetry: { holdTimeoutMs: 300 } })
    ledger.hangGetAccount = 1
    const stuck = new AbortController()
    const stuckRequest = payX402(url, x402Payment(), stuck.signal).catch(() => 'aborted')
    await new Promise((r) => setTimeout(r, 50))
    const started = Date.now()
    const next = await payX402(url, x402Payment())
    assert.equal(next.status, 200)
    assert.ok(Date.now() - started < 10_000, 'the next payment did not wait for the stuck one')
    stuck.abort()
    assert.equal(await stuckRequest, 'aborted')
  })
})

describe('#834 settlementSigners validation', () => {
  const payee = Keypair.random()

  it('an invalid signer key fails at startup without echoing the key', () => {
    const valid = Keypair.random().secret()
    const corrupt = valid.slice(0, -1) + (valid.endsWith('A') ? 'B' : 'A')
    assert.throws(
      () => routedock(providerOptions(payee, ['x402'], { settlementSigners: [valid, corrupt] }) as never),
      (err: unknown) => {
        assert.ok(err instanceof RouteDockManifestError)
        assert.match(err.message, /settlementSigners\[1\] is not a valid Stellar secret key/)
        assert.ok(!err.message.includes(corrupt), 'the key is not in the message')
        assert.ok(!err.message.includes(valid), 'no key is in the message')
        assert.equal((err as { cause?: unknown }).cause, undefined, 'no cause that could carry the key')
        return true
      },
    )
  })

  it('a repeated signer and an empty list are refused', () => {
    const secret = Keypair.random().secret()
    assert.throws(
      () => routedock(providerOptions(payee, ['x402'], { settlementSigners: [secret, secret] }) as never),
      (err: unknown) => err instanceof Error && /settlementSigners\[1\] repeats/.test(err.message) && !err.message.includes(secret),
    )
    assert.throws(
      () => routedockHono(providerOptions(payee, ['x402'], { settlementSigners: [] }) as never),
      /settlementSigners must be a non-empty array/,
    )
  })
})
