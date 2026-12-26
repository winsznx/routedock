import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Keypair, StrKey } from '@stellar/stellar-sdk'
import {
  attachSettlementVaultToCredential,
  extractSettlementVaultClaim,
  settlementVaultMessage,
  signSettlementVaultBinding,
  verifySettlementVaultBinding,
} from '../settlementVault.js'

const payer = Keypair.random()
const other = Keypair.random()
const VAULT = StrKey.encodeContract(Keypair.random().rawPublicKey())
const OTHER_VAULT = StrKey.encodeContract(Keypair.random().rawPublicKey())
const CHANNEL = 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH'
const params = { network: 'testnet' as const, channelId: CHANNEL, vault: VAULT }

function serializeCredential(wire: unknown): string {
  const encoded = Buffer.from(JSON.stringify(wire), 'utf8').toString('base64url')
  return `Payment ${encoded}`
}

function decodeCredential(credential: string): {
  challenge: unknown
  source?: string
  payload: Record<string, unknown>
} {
  const encoded = credential.replace(/^Payment\s+/i, '')
  return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
    challenge: unknown
    source?: string
    payload: Record<string, unknown>
  }
}

describe('settlement vault binding', () => {
  it('signs and verifies a binding of network, channel and vault for the payer', () => {
    const binding = signSettlementVaultBinding(payer, params)
    assert.equal(binding.vault, VAULT)
    assert.match(binding.signature, /^[0-9a-f]{128}$/)
    assert.equal(verifySettlementVaultBinding(payer.publicKey(), params, binding.signature), true)
    assert.match(settlementVaultMessage(params), /channel=CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH/)
  })

  it('rejects a binding signed by a different key, or replayed on another vault, channel or network', () => {
    const binding = signSettlementVaultBinding(payer, params)
    assert.equal(verifySettlementVaultBinding(other.publicKey(), params, binding.signature), false)
    assert.equal(
      verifySettlementVaultBinding(payer.publicKey(), { ...params, vault: OTHER_VAULT }, binding.signature),
      false,
    )
    assert.equal(
      verifySettlementVaultBinding(payer.publicKey(), { ...params, channelId: OTHER_VAULT }, binding.signature),
      false,
    )
    assert.equal(
      verifySettlementVaultBinding(payer.publicKey(), { ...params, network: 'mainnet' }, binding.signature),
      false,
    )
    assert.equal(verifySettlementVaultBinding(null, params, binding.signature), false)
    assert.equal(verifySettlementVaultBinding(payer.publicKey(), params, 'not-a-signature'), false)
    assert.equal(verifySettlementVaultBinding(payer.publicKey(), params, binding.signature.slice(0, 64)), false)
  })

  it('extracts a raw vault claim and lets the provider validate its format and signature', () => {
    const binding = signSettlementVaultBinding(payer, params)
    assert.deepEqual(
      extractSettlementVaultClaim({
        action: 'voucher',
        amount: '5000',
        settlementVault: binding.vault,
        settlementVaultSignature: binding.signature,
      }),
      binding,
    )
    assert.equal(extractSettlementVaultClaim({ amount: '5000' }), null)
    assert.equal(extractSettlementVaultClaim({ settlementVault: '' }), null)
    assert.deepEqual(
      extractSettlementVaultClaim({
        settlementVault: 'GNOTACONTRACT',
        settlementVaultSignature: binding.signature,
      }),
      { vault: 'GNOTACONTRACT', signature: binding.signature },
    )
    assert.deepEqual(
      extractSettlementVaultClaim({
        settlementVault: binding.vault,
        settlementVaultSignature: 'short',
      }),
      { vault: binding.vault, signature: 'short' },
    )
    assert.deepEqual(
      extractSettlementVaultClaim({ settlementVault: binding.vault }),
      { vault: binding.vault, signature: null },
    )
  })

  it('attaches the signed vault and payer address to a serialized mppx credential', () => {
    const binding = signSettlementVaultBinding(payer, params)
    const original = serializeCredential({
      challenge: { id: 'challenge-1', request: 'encoded-request' },
      payload: { action: 'voucher', amount: '5000', signature: 'aa'.repeat(64) },
    })

    const attached = attachSettlementVaultToCredential(original, binding, payer.publicKey())

    assert.match(attached, /^Payment /)
    const wire = decodeCredential(attached)
    assert.deepEqual(wire.challenge, { id: 'challenge-1', request: 'encoded-request' })
    assert.equal(wire.source, payer.publicKey())
    assert.equal(wire.payload.action, 'voucher')
    assert.equal(wire.payload.amount, '5000')
    assert.equal(wire.payload.signature, 'aa'.repeat(64))
    assert.equal(wire.payload.settlementVault, VAULT)
    assert.equal(wire.payload.settlementVaultSignature, binding.signature)
    assert.equal(
      verifySettlementVaultBinding(
        wire.source,
        params,
        wire.payload.settlementVaultSignature,
      ),
      true,
    )
  })

  it('leaves non-mppx credentials untouched', () => {
    const binding = signSettlementVaultBinding(payer, params)
    assert.equal(attachSettlementVaultToCredential('Payment voucher-5000', binding, payer.publicKey()), 'Payment voucher-5000')
    assert.equal(attachSettlementVaultToCredential('Basic abc', binding, payer.publicKey()), 'Basic abc')
  })
})
