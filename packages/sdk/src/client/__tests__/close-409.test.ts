/**
 * MppSessionClient.close() terminal 409 handling (#819).
 *
 * A provider that answers DELETE with 409 Conflict is telling the client the
 * channel is already closed (or the amount is behind a verified voucher). That
 * is terminal: the client must surface the provider's reason as a typed
 * RouteDockChannelStateError and, on a retried close(), reject with the same
 * error without sending a second DELETE.
 *
 * Mocks mirror session-close-stream.test.ts: mppx/client and the channel client
 * before the SDK is imported, then a fake @stellar/stellar-sdk for close()'s
 * on-chain reads, with a global fetch stub answering the DELETE.
 */

import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, describe, test, mock } from 'node:test'
import { Keypair } from '@stellar/stellar-sdk'
import type { RouteDockManifest, SessionOptions } from '../../types.js'

const CHANNEL_CONTRACT = 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH'
const ASSET_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const SESSION_URL = 'https://provider.test/stream/orderbook'

mock.module('@stellar/mpp/channel/client', {
  namedExports: {
    stellar: { channel: () => ({}) },
  },
})

mock.module('mppx/client', {
  namedExports: {
    Mppx: {
      create: () => ({
        fetch: async (): Promise<Response> => {
          return new Response(JSON.stringify({ seq: 1 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
        rawFetch: async (): Promise<Response> => new Response('', { status: 404 }),
        createCredential: async (): Promise<string> => 'Payment fake-credential',
      }),
    },
  },
})

const { MppSessionClient } = await import('../MppSessionClient.js')
const { RouteDockChannelStateError } = await import('../../errors.js')

const agentKeypair = Keypair.random()
const commitmentKeypair = Keypair.random()

const DEFAULT_ACCOUNT = {
  accountId: () => agentKeypair.publicKey(),
  sequenceNumber: () => '1',
  incrementSequenceNumber: () => undefined,
}

function buildFakeSdk() {
  class FakeServer {
    constructor(_url: string) {}
    async getAccount() {
      return DEFAULT_ACCOUNT
    }
    async simulateTransaction() {
      return { result: { retval: { bytes: () => Buffer.from([1, 2, 3, 4]) } } }
    }
    async prepareTransaction(tx: unknown) {
      return tx
    }
    async sendTransaction() {
      return { hash: 'STUB_TX_HASH' }
    }
  }

  class FakeContract {
    constructor(_address: string) {}
    call(fn: string, ...args: unknown[]) {
      return { __op: fn, args }
    }
  }

  class FakeTransactionBuilder {
    constructor(_account: unknown, _opts: unknown) {}
    addOperation() {
      return this
    }
    setTimeout() {
      return this
    }
    build() {
      return { sign: (_kp: unknown) => undefined }
    }
  }

  return {
    rpc: { Server: FakeServer, Api: { isSimulationError: () => false } },
    Contract: FakeContract,
    TransactionBuilder: FakeTransactionBuilder,
    BASE_FEE: '100',
    nativeToScVal: (value: unknown) => ({ __scval: value }),
  }
}

before(() => {
  mock.module('@stellar/stellar-sdk', { namedExports: buildFakeSdk() })
})

const originalFetch = globalThis.fetch
let deleteCallCount = 0
/** Status + body the DELETE stub answers with. */
let deleteResponse: { status: number; body: unknown } = {
  status: 409,
  body: { error: 'channel_closed', message: 'channel is already closed on-chain' },
}

beforeEach(() => {
  deleteCallCount = 0
  deleteResponse = {
    status: 409,
    body: { error: 'channel_closed', message: 'channel is already closed on-chain' },
  }
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'DELETE') {
      deleteCallCount++
      return new Response(JSON.stringify(deleteResponse.body), {
        status: deleteResponse.status,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof globalThis.fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

after(() => {
  mock.restoreAll()
})

function buildManifest(): RouteDockManifest {
  return {
    routedock: '1.0',
    name: 'Close 409 Test Provider',
    description: 'Provider exercised by close 409 tests',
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
    tags: ['orderbook', 'stellar', 'test'],
  }
}

function openHandle(options: SessionOptions) {
  const client = new MppSessionClient(agentKeypair, 'testnet')
  return client.openSession(
    SESSION_URL,
    buildManifest(),
    commitmentKeypair.secret(),
    options,
  )
}

describe('SessionHandle.close() terminal 409 handling (#819)', () => {
  test('#given a provider answering 409 #when close() runs #then it throws a typed channel-state error carrying the provider reason', async () => {
    // #given a session whose provider already considers the channel closed
    const handle = await openHandle({ maxDurationMs: 0 })

    // #when the close is attempted
    await assert.rejects(
      () => handle.close(),
      (err: unknown) => {
        assert.ok(err instanceof RouteDockChannelStateError, 'expected a RouteDockChannelStateError')
        assert.match((err as Error).message, /Channel close rejected/)
        assert.match((err as Error).message, /channel is already closed on-chain/)
        // Terminal: retrying the same request cannot succeed.
        assert.equal((err as { retryable?: boolean }).retryable, false)
        return true
      },
    )
    assert.equal(deleteCallCount, 1, 'one DELETE for one close()')
  })

  test('#given a close that already failed with 409 #when close() is called again #then the same error is replayed without another DELETE', async () => {
    // #given a close that hit the terminal 409
    const handle = await openHandle({ maxDurationMs: 0 })
    let firstError: unknown
    try {
      await handle.close()
      assert.fail('close() should have rejected')
    } catch (err) {
      firstError = err
    }
    assert.ok(firstError instanceof RouteDockChannelStateError)
    assert.equal(deleteCallCount, 1)

    // #when close() is retried
    await assert.rejects(
      () => handle.close(),
      (err: unknown) => {
        assert.equal(err, firstError, 'the retained terminal error is replayed')
        return true
      },
    )

    // #then no second DELETE reached the provider
    assert.equal(deleteCallCount, 1, 'terminal 409 must not be retried')
  })

  test('#given a provider replying 200 with alreadyClosed #when close() runs #then the recorded hash is returned', async () => {
    // #given a provider replaying a settlement it already broadcast
    deleteResponse = {
      status: 200,
      body: { closeTxHash: 'REPLAYED_CLOSE_HASH', alreadyClosed: true },
    }
    const handle = await openHandle({ maxDurationMs: 0 })

    // #when the close is issued
    const result = await handle.close()

    // #then the replayed hash is handed back unchanged
    assert.equal(result.closeTxHash, 'REPLAYED_CLOSE_HASH')
    assert.equal(deleteCallCount, 1)
  })
})
