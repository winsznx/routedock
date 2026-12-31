/**
 * Client side of per-session settlement vault selection (issue #821).
 *
 * The vault agent keypair (or the wallet keypair when they are the same key)
 * signs a binding of network, channel and vault; the credential sent to the
 * provider carries that binding plus the payer address so the provider can
 * verify it before recording `session_settled`.
 */

import assert from 'node:assert/strict'
import { beforeEach, describe, it, mock } from 'node:test'
import { Keypair, StrKey } from '@stellar/stellar-sdk'
import { Challenge } from 'mppx'
import type { RouteDockManifest } from '../../types.js'
import { RouteDockChannelStateError } from '../../errors.js'
import { verifySettlementVaultBinding } from '../../internal/settlementVault.js'

const CHANNEL_CONTRACT = 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH'
const ASSET_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const SESSION_URL = 'https://provider.test/stream/orderbook'
const VAULT = StrKey.encodeContract(Keypair.random().rawPublicKey())
const payerKeypair = Keypair.random()

type OnChallenge = (
  challenge: Challenge.Challenge,
  helpers: { createCredential: (context?: { cumulativeAmount?: string }) => Promise<string> },
) => Promise<string | undefined>

let returnedCredentials: string[] = []

function buildChallenge(): Challenge.Challenge {
  return Challenge.from({
    id: 'session-vault-test',
    realm: 'provider.test',
    method: 'stellar',
    intent: 'channel',
    request: {
      amount: '1000',
      channel: CHANNEL_CONTRACT,
      methodDetails: { cumulativeAmount: '0' },
    },
  })
}

function serializeCredential(challenge: Challenge.Challenge, cumulativeAmount: string): string {
  const wire = {
    challenge: {
      id: challenge.id,
      realm: challenge.realm,
      method: challenge.method,
      intent: challenge.intent,
      request: Buffer.from(JSON.stringify(challenge.request), 'utf8').toString('base64url'),
    },
    payload: {
      action: 'voucher',
      amount: cumulativeAmount,
      signature: 'ab'.repeat(64),
    },
  }
  return `Payment ${Buffer.from(JSON.stringify(wire), 'utf8').toString('base64url')}`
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

mock.module('@stellar/mpp/channel/client', {
  namedExports: {
    stellar: {
      channel: () => ({}),
    },
  },
})

mock.module('mppx/client', {
  namedExports: {
    Mppx: {
      create: (config: { onChallenge?: OnChallenge }) => ({
        fetch: async (): Promise<Response> => {
          const challenge = buildChallenge()
          const probe = new Response('', {
            status: 402,
            headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
          })
          if (!config.onChallenge) throw new Error('Mppx.create received no onChallenge')
          const credential = await config.onChallenge(Challenge.fromResponse(probe), {
            createCredential: async (context) =>
              serializeCredential(challenge, context?.cumulativeAmount ?? '0'),
          })
          if (credential) returnedCredentials.push(credential)
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
        rawFetch: async (): Promise<Response> =>
          new Response('', {
            status: 402,
            headers: { 'WWW-Authenticate': Challenge.serialize(buildChallenge()) },
          }),
        createCredential: async (): Promise<string> =>
          serializeCredential(buildChallenge(), '1000'),
      }),
    },
  },
})

const { MppSessionClient } = await import('../MppSessionClient.js')

function buildManifest(): RouteDockManifest {
  return {
    routedock: '1.0',
    name: 'Session Settlement Vault Test',
    description: 'Provider exercised by settlement vault unit tests',
    modes: ['mpp-session'],
    network: 'testnet',
    asset: 'USDC',
    asset_contract: ASSET_CONTRACT,
    payee: Keypair.random().publicKey(),
    pricing: {
      'mpp-session': {
        rate: '0.0001',
        per: 'voucher',
        channel_factory: CHANNEL_CONTRACT,
        min_deposit: '0.10',
        refund_waiting_period_ledgers: 17280,
      },
    },
    endpoints: { stream: { method: 'GET', path: '/stream/orderbook' } },
    tags: ['test'],
  }
}

beforeEach(() => {
  returnedCredentials = []
})

describe('MppSessionClient: settlement vault binding', () => {
  it('attaches the default-signed vault binding and payer address to the voucher credential', async () => {
    const client = new MppSessionClient(payerKeypair, 'testnet', { baseDelayMs: 1 })
    const handle = await client.openSession(
      SESSION_URL,
      buildManifest(),
      Keypair.random().secret(),
      { settlementVault: VAULT },
    )

    await handle.stream()[Symbol.asyncIterator]().next()

    assert.equal(returnedCredentials.length, 1, 'one credential should have been sent')
    const wire = decodeCredential(returnedCredentials[0]!)
    assert.equal(wire.source, payerKeypair.publicKey())
    assert.equal(wire.payload.settlementVault, VAULT)
    assert.equal(wire.payload.amount, '1000')
    assert.equal(
      verifySettlementVaultBinding(
        wire.source,
        { network: 'testnet', channelId: CHANNEL_CONTRACT, vault: VAULT },
        wire.payload.settlementVaultSignature,
      ),
      true,
      'the payer signature must verify for this network, channel and vault',
    )
    assert.equal(
      verifySettlementVaultBinding(
        wire.source,
        { network: 'testnet', channelId: CHANNEL_CONTRACT, vault: StrKey.encodeContract(Keypair.random().rawPublicKey()) },
        wire.payload.settlementVaultSignature,
      ),
      false,
      'the binding must not verify for a different vault',
    )
  })

  it('signs the binding with the vault agent key when the wallet key differs', async () => {
    const vaultAgentKeypair = Keypair.random()
    const client = new MppSessionClient(payerKeypair, 'testnet', { baseDelayMs: 1 })
    const handle = await client.openSession(
      SESSION_URL,
      buildManifest(),
      Keypair.random().secret(),
      {
        settlementVault: VAULT,
        settlementVaultAgentSecret: vaultAgentKeypair.secret(),
      },
    )

    await handle.stream()[Symbol.asyncIterator]().next()

    const wire = decodeCredential(returnedCredentials[0]!)
    assert.equal(wire.source, payerKeypair.publicKey(), 'source stays the channel payer')
    assert.equal(
      verifySettlementVaultBinding(
        vaultAgentKeypair.publicKey(),
        { network: 'testnet', channelId: CHANNEL_CONTRACT, vault: VAULT },
        wire.payload.settlementVaultSignature,
      ),
      true,
      'the vault agent key must verify the binding',
    )
    assert.equal(
      verifySettlementVaultBinding(
        payerKeypair.publicKey(),
        { network: 'testnet', channelId: CHANNEL_CONTRACT, vault: VAULT },
        wire.payload.settlementVaultSignature,
      ),
      false,
      'the wallet key must not be credited when the agent key signed the binding',
    )
  })

  it('leaves credentials untouched when no settlement vault is requested', async () => {
    const client = new MppSessionClient(payerKeypair, 'testnet', { baseDelayMs: 1 })
    const handle = await client.openSession(
      SESSION_URL,
      buildManifest(),
      Keypair.random().secret(),
    )

    await handle.stream()[Symbol.asyncIterator]().next()

    const wire = decodeCredential(returnedCredentials[0]!)
    assert.equal(wire.source, undefined)
    assert.equal(wire.payload.settlementVault, undefined)
    assert.equal(wire.payload.settlementVaultSignature, undefined)
  })

  it('rejects an invalid settlementVault contract id before opening a session', async () => {
    const client = new MppSessionClient(payerKeypair, 'testnet', { baseDelayMs: 1 })
    await assert.rejects(
      client.openSession(SESSION_URL, buildManifest(), Keypair.random().secret(), {
        settlementVault: 'GNOTACONTRACT',
      }),
      (err: unknown) =>
        err instanceof RouteDockChannelStateError && /settlementVault/.test(err.message),
    )
    assert.equal(returnedCredentials.length, 0)
  })
})
