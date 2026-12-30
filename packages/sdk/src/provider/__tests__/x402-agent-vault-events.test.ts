/**
 * Agent-vault payers through the local x402 facilitator (#831).
 *
 * The facilitator is the real `@x402/stellar` `ExactStellarScheme`, wrapped by
 * `createLocalFacilitator`. Only Soroban RPC (and the Horizon ledger-time probe)
 * is stubbed: the simulation returns the contract events a test chooses, so the
 * vault's own `payment_authorized` event can sit next to the asset `transfer`
 * exactly as the AgentVault publishes it (contracts/agent-vault/src/lib.rs).
 *
 * The vault credential is the SDK's `agentVaultAuthorizeEntry`; a `G...` payer
 * signs with stellar-sdk's `authorizeEntry`.
 */

import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import express from 'express'
import Fastify from 'fastify'
import { Hono } from 'hono'
import {
  Account,
  Address,
  Horizon,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  rpc,
  xdr,
} from '@stellar/stellar-sdk'
import { ExactStellarScheme } from '@x402/stellar/exact/facilitator'
import { createEd25519Signer } from '@x402/stellar'
import { encodePaymentSignatureHeader } from '@x402/core/http'
import { agentVaultAuthorizeEntry } from '../../client/AgentVault.js'
import { routedock } from '../routedockMiddleware.js'
import { routedockHono } from '../hono.js'
import { routedockFastify } from '../fastify.js'
import {
  ACCOUNT_PAYER_MAX_FEE_STROOPS,
  CONTRACT_PAYER_MAX_FEE_STROOPS,
  contractPayerOf,
  createLocalFacilitator,
  withoutPayerContractEvents,
} from '../internal/localFacilitator.js'
import { manifestForOptions, TEST_ASSET_CONTRACT } from './helpers/manifestFixture.js'

const ASSET = TEST_ASSET_CONTRACT
const VAULT = 'CAX5IDLC2XHGQSEA2YN3LPLZ7EXLMRXYX3HFJGKFXS6B7OQXBKWO44LT'
const OTHER_CONTRACT = 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH'
const OTHER_ASSET = StrKey.encodeContract(Buffer.alloc(32, 3))
const payeeKeypair = Keypair.random()
const commitKeypair = Keypair.random()
const agent = Keypair.random()
const gPayer = Keypair.random()
const PAYEE = payeeKeypair.publicKey()
const PRICE = '0.001'
const AMOUNT = 10_000n // 0.001 USDC in 7-decimal base units
const LEDGER = 1_000
const EXPIRATION = LEDGER + 5

// ── Payload ──────────────────────────────────────────────────────────────────

function transferInvocation(from: string): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(ASSET).toScAddress(),
        functionName: 'transfer',
        args: transferArgs(from),
      }),
    ),
    subInvocations: [],
  })
}

function transferArgs(from: string): xdr.ScVal[] {
  return [
    nativeToScVal(from, { type: 'address' }),
    nativeToScVal(PAYEE, { type: 'address' }),
    nativeToScVal(AMOUNT, { type: 'i128' }),
  ]
}

function unsignedEntry(from: string): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(from).toScAddress(),
        nonce: xdr.Int64.fromString('42'),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: transferInvocation(from),
  })
}

async function signedEntry(payer: 'vault' | 'account'): Promise<xdr.SorobanAuthorizationEntry> {
  return payer === 'vault'
    ? agentVaultAuthorizeEntry(unsignedEntry(VAULT), agent, EXPIRATION, Networks.TESTNET)
    : authorizeEntry(unsignedEntry(gPayer.publicKey()), gPayer, EXPIRATION, Networks.TESTNET)
}

const payerAddress = (payer: 'vault' | 'account') => (payer === 'vault' ? VAULT : gPayer.publicKey())

/** The transaction a client puts in the x402 payload (source is not a facilitator key). */
async function paymentTransaction(payer: 'vault' | 'account', fee = '20000'): Promise<string> {
  const source = new Account(Keypair.random().publicKey(), '1')
  const tx = new TransactionBuilder(source, { fee, networkPassphrase: Networks.TESTNET })
    .setSorobanData(new SorobanDataBuilder().build())
    .addOperation(
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(ASSET).toScAddress(),
            functionName: 'transfer',
            args: transferArgs(payerAddress(payer)),
          }),
        ),
        auth: [await signedEntry(payer)],
      }),
    )
    .setTimeout(60)
    .build()
  return tx.toXDR()
}

const requirements = (network: 'stellar:testnet' = 'stellar:testnet') => ({
  scheme: 'exact' as const,
  network,
  asset: ASSET,
  amount: AMOUNT.toString(),
  payTo: PAYEE,
  maxTimeoutSeconds: 60,
  extra: { areFeesSponsored: true },
})

async function paymentPayload(payer: 'vault' | 'account', fee?: string) {
  return {
    x402Version: 2,
    resource: { url: 'http://127.0.0.1/price', description: 'test' },
    accepted: requirements(),
    payload: { transaction: await paymentTransaction(payer, fee) },
  }
}

async function paymentHeader(payer: 'vault' | 'account', fee?: string): Promise<string> {
  return encodePaymentSignatureHeader(
    (await paymentPayload(payer, fee)) as Parameters<typeof encodePaymentSignatureHeader>[0],
  )
}

// ── Simulated events ─────────────────────────────────────────────────────────

function contractEvent(contract: string, topics: xdr.ScVal[], data: xdr.ScVal): xdr.DiagnosticEvent {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: true,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: StrKey.decodeContract(contract) as never,
      type: xdr.ContractEventType.contract(),
      body: new xdr.ContractEventBody(0, new xdr.ContractEventV0({ topics, data })),
    }),
  })
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s)
const addr = (a: string) => nativeToScVal(a, { type: 'address' })

/** The SAC `transfer` event: topics (transfer, from, to, asset name), data amount. */
function transferEvent(from: string, asset = ASSET, amount = AMOUNT): xdr.DiagnosticEvent {
  return contractEvent(
    asset,
    [sym('transfer'), addr(from), addr(PAYEE), xdr.ScVal.scvString('USDC:issuer')],
    nativeToScVal(amount, { type: 'i128' }),
  )
}

/** The AgentVault event, as lib.rs publishes it from `__check_auth`. */
function paymentAuthorizedEvent(emitter = VAULT): xdr.DiagnosticEvent {
  return contractEvent(
    emitter,
    [sym('payment_authorized'), addr(VAULT), addr(PAYEE)],
    xdr.ScVal.scvVec([
      nativeToScVal(AMOUNT, { type: 'i128' }),
      addr(ASSET),
      nativeToScVal(AMOUNT, { type: 'i128' }),
    ]),
  )
}

/** A diagnostic (non-contract) event such as fn_call, which every check skips. */
function diagnosticEvent(): xdr.DiagnosticEvent {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: true,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: null,
      type: xdr.ContractEventType.diagnostic(),
      body: new xdr.ContractEventBody(0, new xdr.ContractEventV0({ topics: [sym('fn_call')], data: xdr.ScVal.scvVoid() })),
    }),
  })
}

// ── RPC stub ─────────────────────────────────────────────────────────────────

let simulatedEvents: xdr.DiagnosticEvent[] = []
let minResourceFee = '10000'
let sent = 0
let sentFrom: string[] = []

const proto = rpc.Server.prototype as unknown as Record<string, unknown>
const horizonProto = Horizon.Server.prototype as unknown as Record<string, unknown>
const originals = new Map<string, unknown>()

before(() => {
  const stubs: Record<string, unknown> = {
    simulateTransaction: async () => ({
      _parsed: true,
      id: 'sim',
      latestLedger: LEDGER,
      events: simulatedEvents,
      minResourceFee,
      transactionData: new SorobanDataBuilder(),
      result: { auth: [], retval: xdr.ScVal.scvVoid() },
      cost: { cpuInsns: '0', memBytes: '0' },
    }),
    getLatestLedger: async () => ({ id: 'l', sequence: LEDGER, protocolVersion: 23 }),
    getAccount: async (address: string) => new Account(address, '100'),
    sendTransaction: async (tx: { innerTransaction?: { source: string }; source?: string }) => {
      sent++
      sentFrom.push((tx.innerTransaction ?? tx).source!)
      return { status: 'PENDING', hash: `hash-${sent}`, latestLedger: LEDGER, latestLedgerCloseTime: 0 }
    },
    getTransaction: async () => ({ status: 'SUCCESS' }),
  }
  for (const [name, fn] of Object.entries(stubs)) {
    originals.set(name, proto[name])
    proto[name] = fn
  }
  // Ledger close-time probe: fail fast so the facilitator uses its default.
  originals.set('horizon.ledgers', horizonProto.ledgers)
  horizonProto.ledgers = () => {
    throw new Error('no horizon in tests')
  }
})

after(() => {
  for (const [name, fn] of originals) {
    if (name === 'horizon.ledgers') horizonProto.ledgers = fn
    else proto[name] = fn
  }
})

beforeEach(() => {
  simulatedEvents = [paymentAuthorizedEvent(), transferEvent(VAULT)]
  minResourceFee = '10000'
  sent = 0
  sentFrom = []
})

// ── Adapters ─────────────────────────────────────────────────────────────────

const ADAPTER_OPTS = {
  modes: ['x402'] as ['x402'],
  pricing: { x402: PRICE },
  asset: 'USDC',
  assetContract: ASSET,
  payee: PAYEE,
  network: 'testnet' as const,
  payeeSecretKey: payeeKeypair.secret(),
  commitmentPublicKey: commitKeypair.publicKey(),
  manifest: manifestForOptions({ payee: PAYEE, modes: ['x402'], pricing: { x402: PRICE } }),
}

interface Served {
  request(header: string): Promise<{ status: number; body: { price?: string; error?: string; reason?: string } }>
  close(): Promise<void>
}

async function listen(handler: Parameters<typeof createServer>[1]): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const viaFetch = (url: string) => async (header: string) => {
  const res = await fetch(`${url}/price`, { headers: { 'payment-signature': header } })
  return { status: res.status, body: (await res.json()) as { price?: string; error?: string; reason?: string } }
}

async function expressApp(extra: { settlementSigners?: string[] } = {}): Promise<Served> {
  const app = express()
  app.use(routedock({ ...ADAPTER_OPTS, ...extra }))
  app.get('/price', (_req, res) => {
    res.json({ price: '42' })
  })
  const { url, close } = await listen(app)
  return { request: viaFetch(url), close }
}

async function honoApp(extra: { settlementSigners?: string[] } = {}): Promise<Served> {
  const app = new Hono()
  app.use('*', routedockHono({ ...ADAPTER_OPTS, ...extra }))
  app.get('/price', (c) => c.json({ price: '42' }))
  return {
    request: async (header) => {
      const res = await app.request('/price', { headers: { 'payment-signature': header } })
      return { status: res.status, body: (await res.json()) as { price?: string; error?: string; reason?: string } }
    },
    close: async () => {},
  }
}

async function fastifyApp(extra: { settlementSigners?: string[] } = {}): Promise<Served> {
  const fastify = Fastify()
  await fastify.register(routedockFastify({ ...ADAPTER_OPTS, ...extra }))
  fastify.get('/price', async () => ({ price: '42' }))
  await fastify.listen({ port: 0, host: '127.0.0.1' })
  const address = fastify.server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return { request: viaFetch(`http://127.0.0.1:${port}`), close: () => fastify.close() }
}

// ── Settlement signers (#834) keep the vault rules ──────────────────────────

for (const [name, make] of [
  ['Express', expressApp],
  ['Fastify', fastifyApp],
  ['Hono', honoApp],
] as const) {
  it(`${name}: a vault payment settles from a settlement signer, and a third contract's event is still refused`, async () => {
    const signers = [Keypair.random(), Keypair.random()]
    const app = await make({ settlementSigners: signers.map((s) => s.secret()) })
    try {
      const res = await app.request(await paymentHeader('vault'))
      assert.equal(res.status, 200, JSON.stringify(res.body))
      assert.equal(sent, 1)
      assert.ok(signers.some((s) => s.publicKey() === sentFrom[0]), 'submitted by a signer, not the payee')

      simulatedEvents = [paymentAuthorizedEvent(OTHER_CONTRACT), transferEvent(VAULT)]
      const refused = await app.request(await paymentHeader('vault'))
      assert.equal(refused.status, 402)
      assert.equal(refused.body.reason, 'invalid_exact_stellar_payload_event_not_transfer')
      assert.equal(sent, 1)
    } finally {
      await app.close()
    }
  })
}

// ── Acceptance: vault payments settle ────────────────────────────────────────

for (const [name, make] of [
  ['Express', expressApp],
  ['Hono', honoApp],
] as const) {
  describe(`${name} x402 — agent-vault payer (#831)`, () => {
    let app: Served
    before(async () => {
      app = await make()
    })
    after(async () => {
      await app.close()
    })

    it('accepts transfer + payment_authorized from the payer vault and settles (200)', async () => {
      const res = await app.request(await paymentHeader('vault'))
      assert.equal(res.status, 200, JSON.stringify(res.body))
      assert.equal(res.body.price, '42')
      assert.equal(sent, 1, 'settled exactly once')
    })

    it('ignores diagnostic events next to the vault events (200)', async () => {
      simulatedEvents = [diagnosticEvent(), paymentAuthorizedEvent(), diagnosticEvent(), transferEvent(VAULT)]
      const res = await app.request(await paymentHeader('vault'))
      assert.equal(res.status, 200, JSON.stringify(res.body))
    })

    it('refuses an extra event from a third contract (402)', async () => {
      simulatedEvents = [paymentAuthorizedEvent(), paymentAuthorizedEvent(OTHER_CONTRACT), transferEvent(VAULT)]
      const res = await app.request(await paymentHeader('vault'))
      assert.equal(res.status, 402)
      assert.equal(res.body.reason, 'invalid_exact_stellar_payload_event_not_transfer')
      assert.equal(sent, 0)
    })

    for (const payer of ['vault', 'account'] as const) {
      const from = payerAddress(payer)
      const own = payer === 'vault' ? [paymentAuthorizedEvent()] : []

      it(`refuses two transfers for a ${payer} payer (402)`, async () => {
        simulatedEvents = [...own, transferEvent(from), transferEvent(from)]
        const res = await app.request(await paymentHeader(payer))
        assert.equal(res.status, 402)
        assert.equal(res.body.reason, 'invalid_exact_stellar_payload_multiple_transfers')
        assert.equal(sent, 0)
      })

      it(`refuses a transfer emitted by the wrong asset for a ${payer} payer (402)`, async () => {
        simulatedEvents = [...own, transferEvent(from, OTHER_ASSET)]
        const res = await app.request(await paymentHeader(payer))
        assert.equal(res.status, 402)
        assert.equal(res.body.reason, 'invalid_exact_stellar_payload_event_wrong_asset')
        assert.equal(sent, 0)
      })

      it(`refuses a transfer of the wrong amount for a ${payer} payer (402)`, async () => {
        simulatedEvents = [...own, transferEvent(from, ASSET, AMOUNT + 1n)]
        const res = await app.request(await paymentHeader(payer))
        assert.equal(res.status, 402)
        assert.equal(res.body.reason, 'invalid_exact_stellar_payload_event_wrong_amount')
      })
    }

    it('refuses a vault payment with only the vault event and no asset transfer (402)', async () => {
      simulatedEvents = [paymentAuthorizedEvent()]
      const res = await app.request(await paymentHeader('vault'))
      assert.equal(res.status, 402)
      assert.equal(res.body.reason, 'invalid_exact_stellar_payload_no_transfer_events')
    })

    it('does not count a transfer event the vault emits itself (402)', async () => {
      // A payer-emitted "transfer" is dropped with the vault's other events, so
      // it can neither stand in for the asset transfer nor slip in beside it.
      simulatedEvents = [transferEvent(VAULT, VAULT)]
      const res = await app.request(await paymentHeader('vault'))
      assert.equal(res.status, 402)
      assert.equal(res.body.reason, 'invalid_exact_stellar_payload_no_transfer_events')
    })

    it('refuses any non-transfer event for a G... payer (402)', async () => {
      for (const emitter of [ASSET, OTHER_CONTRACT, VAULT]) {
        simulatedEvents = [paymentAuthorizedEvent(emitter), transferEvent(gPayer.publicKey())]
        const res = await app.request(await paymentHeader('account'))
        assert.equal(res.status, 402, `event from ${emitter}`)
        assert.equal(res.body.reason, 'invalid_exact_stellar_payload_event_not_transfer')
      }
      assert.equal(sent, 0)
    })

    it('still settles a plain G... payer with only the transfer (200)', async () => {
      simulatedEvents = [transferEvent(gPayer.publicKey())]
      const res = await app.request(await paymentHeader('account'))
      assert.equal(res.status, 200, JSON.stringify(res.body))
    })
  })
}

describe('Fastify x402 — agent-vault payer smoke (#831)', () => {
  it('settles a vault payment and refuses a third-contract event', async () => {
    const app = await fastifyApp()
    try {
      const ok = await app.request(await paymentHeader('vault'))
      assert.equal(ok.status, 200, JSON.stringify(ok.body))
      assert.equal(ok.body.price, '42')

      simulatedEvents = [paymentAuthorizedEvent(OTHER_CONTRACT), transferEvent(VAULT)]
      const refused = await app.request(await paymentHeader('vault'))
      assert.equal(refused.status, 402)
      assert.equal(refused.body.reason, 'invalid_exact_stellar_payload_event_not_transfer')
    } finally {
      await app.close()
    }
  })
})

// ── The wrapper itself ───────────────────────────────────────────────────────

describe('createLocalFacilitator (#831)', () => {
  const signer = () => createEd25519Signer(Keypair.random().secret(), 'stellar:testnet')

  it('upstream ExactStellarScheme alone refuses the vault payment (the bug)', async () => {
    const upstream = new ExactStellarScheme([signer()], { areFeesSponsored: true })
    const result = await upstream.verify(
      (await paymentPayload('vault')) as Parameters<ExactStellarScheme['verify']>[0],
      requirements(),
    )
    assert.equal(result.isValid, false)
    assert.equal(result.invalidReason, 'invalid_exact_stellar_payload_event_not_transfer')
  })

  it('still finds the upstream hook it wraps', () => {
    const hook = (ExactStellarScheme.prototype as unknown as Record<string, unknown>).validateSimulationEvents
    assert.equal(typeof hook, 'function', '@x402/stellar renamed validateSimulationEvents; re-check the wrapper')
  })

  it('keeps upstream fee limit for G... payers and a higher one for contract payers', async () => {
    const facilitator = createLocalFacilitator([signer()])
    const fee = String(ACCOUNT_PAYER_MAX_FEE_STROOPS * 6)

    simulatedEvents = [transferEvent(gPayer.publicKey())]
    const account = await facilitator.verify(
      (await paymentPayload('account', fee)) as Parameters<ExactStellarScheme['verify']>[0],
      requirements(),
    )
    assert.equal(account.invalidReason, 'invalid_exact_stellar_payload_fee_exceeds_maximum')

    simulatedEvents = [paymentAuthorizedEvent(), transferEvent(VAULT)]
    const vault = await facilitator.verify(
      (await paymentPayload('vault', fee)) as Parameters<ExactStellarScheme['verify']>[0],
      requirements(),
    )
    assert.equal(vault.isValid, true, vault.invalidReason)

    const over = await facilitator.verify(
      (await paymentPayload('vault', String(CONTRACT_PAYER_MAX_FEE_STROOPS + 1))) as Parameters<
        ExactStellarScheme['verify']
      >[0],
      requirements(),
    )
    assert.equal(over.invalidReason, 'invalid_exact_stellar_payload_fee_exceeds_maximum')
  })

  it('honours explicit fee limits', async () => {
    const facilitator = createLocalFacilitator([signer()], { contractPayerMaxFeeStroops: 15_000 })
    const result = await facilitator.verify(
      (await paymentPayload('vault', '20000')) as Parameters<ExactStellarScheme['verify']>[0],
      requirements(),
    )
    assert.equal(result.invalidReason, 'invalid_exact_stellar_payload_fee_exceeds_maximum')
  })

  it('contractPayerOf reads the transfer source and fails closed to the account path', async () => {
    assert.equal(contractPayerOf((await paymentPayload('vault')) as never, 'stellar:testnet'), VAULT)
    assert.equal(contractPayerOf((await paymentPayload('account')) as never, 'stellar:testnet'), undefined)
    assert.equal(contractPayerOf({ payload: { transaction: 'not-xdr' } } as never, 'stellar:testnet'), undefined)
    assert.equal(contractPayerOf({} as never, 'stellar:testnet'), undefined)
  })

  it('withoutPayerContractEvents drops only the payer contract events, and nothing for G... payers', () => {
    const events = [diagnosticEvent(), paymentAuthorizedEvent(), paymentAuthorizedEvent(OTHER_CONTRACT), transferEvent(VAULT)]
    const kept = withoutPayerContractEvents(events, VAULT)
    assert.equal(kept.length, 3)
    assert.ok(!kept.includes(events[1]!))
    assert.equal(withoutPayerContractEvents(events, gPayer.publicKey()).length, 4)
  })
})
