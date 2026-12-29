/**
 * Unit tests for MppSessionClient.stream() honoring close() (#398).
 *
 * A closed session — whether close() was called by the consumer or by the
 * maxDurationMs lifetime guard — must not issue another voucher. Every voucher
 * goes through mppx.fetch(), whose 402 challenge runs the spend check before
 * signing, so these tests count both and assert the counts freeze after
 * close().
 *
 * mppx/client is mocked before the SDK is imported (like session-stats.test.ts)
 * and the Soroban RPC surface used by close() is mocked afterwards (like
 * dispute.test.ts) so the real close() sets its closed flag without touching
 * the network. The only unstubbed call is close()'s DELETE request, served by a
 * global fetch stub.
 *
 * Run with: pnpm --filter @routedock/routedock test
 */

import assert from 'node:assert/strict'
import { after, afterEach, beforeEach, before, describe, test, mock } from 'node:test'
import { Keypair } from '@stellar/stellar-sdk'
import { Challenge } from 'mppx'
import type { RouteDockManifest, SessionCloseResult, SessionOptions } from '../../types.js'
import type { WebSocketFactory } from '../MppSessionClient.js'

const CHANNEL_CONTRACT = 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH'
const ASSET_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const SESSION_URL = 'https://provider.test/stream/orderbook'

// ── Executed mppx fetch counters ──────────────────────────────────────────────

/** Incremented once per mppx.fetch() — i.e. once per HTTP voucher attempt. */
let fetchCallCount = 0
/** Incremented once per HTTP helpers.createCredential() signature. */
let httpCreateCredentialCallCount = 0
/** Incremented once per mpp-session-ws HTTP 402 probe. */
let rawFetchCallCount = 0
/** Incremented once per mpp-session-ws voucher credential signature. */
let createCredentialCallCount = 0
/** AbortSignals passed into mppx.fetch() across the current test. */
let capturedFetchSignals: Array<AbortSignal | undefined> = []

type SignedProgressHandler = (event: { type: 'signed'; cumulativeAmount: string }) => void
let capturedOnProgress: SignedProgressHandler | undefined

type OnChallenge = (
  challenge: Challenge.Challenge,
  helpers: { createCredential: (context?: { cumulativeAmount?: string }) => Promise<string> },
) => Promise<string | undefined>

type ScriptedHttpFetch = (args: {
  init: RequestInit | undefined
  triggerChallenge: () => Promise<string | undefined>
}) => Promise<Response>

let scriptedHttpFetches: ScriptedHttpFetch[] = []

function buildWsProbeChallenge(): Challenge.Challenge {
  return Challenge.from({
    id: 'ws-probe-challenge',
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

mock.module('@stellar/mpp/channel/client', {
  namedExports: {
    stellar: {
      channel: (opts?: { onProgress?: SignedProgressHandler }) => {
        capturedOnProgress = opts?.onProgress
        return {}
      },
    },
  },
})

mock.module('mppx/client', {
  namedExports: {
    Mppx: {
      create: (config: { onChallenge?: OnChallenge }) => ({
        fetch: async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          fetchCallCount++
          const seq = fetchCallCount
          capturedFetchSignals.push(init?.signal ?? undefined)
          const triggerChallenge = async (): Promise<string | undefined> =>
            config.onChallenge?.(
              Challenge.from({
                id: 'close-stream-test',
                realm: 'provider.test',
                method: 'stellar',
                intent: 'channel',
                request: { amount: '1000', channel: CHANNEL_CONTRACT },
              }),
              {
                createCredential: async (context) => {
                  httpCreateCredentialCallCount++
                  if (context?.cumulativeAmount !== undefined) {
                    capturedOnProgress?.({
                      type: 'signed',
                      cumulativeAmount: context.cumulativeAmount,
                    })
                  }
                  return 'Payment fake-credential'
                },
              },
            )

          const scripted = scriptedHttpFetches.shift()
          if (scripted) {
            return scripted({ init, triggerChallenge })
          }

          // Default: answer the provider's 402 immediately so existing tests
          // run synchronously per pull.
          await triggerChallenge()
          return new Response(JSON.stringify({ seq }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
        rawFetch: async (): Promise<Response> => {
          rawFetchCallCount++
          return new Response('', {
            status: 402,
            headers: { 'WWW-Authenticate': Challenge.serialize(buildWsProbeChallenge()) },
          })
        },
        createCredential: async (
          _response: Response,
          context?: { cumulativeAmount?: string },
        ): Promise<string> => {
          createCredentialCallCount++
          if (context?.cumulativeAmount !== undefined) {
            capturedOnProgress?.({
              type: 'signed',
              cumulativeAmount: context.cumulativeAmount,
            })
          }
          return 'Payment ws-voucher-credential'
        },
      }),
    },
  },
})

const { MppSessionClient } = await import('../MppSessionClient.js')
const { RouteDockChannelStateError } = await import('../../errors.js')
const { usdcToStroops } = await import('../../internal/usdc.js')

// ── Fake Soroban RPC for close() ──────────────────────────────────────────────

const agentKeypair = Keypair.random()
const commitmentKeypair = Keypair.random()

const DEFAULT_ACCOUNT = {
  accountId: () => agentKeypair.publicKey(),
  sequenceNumber: () => '1',
  incrementSequenceNumber: () => undefined,
}

const COMMITMENT_BYTES = Buffer.from([1, 2, 3, 4])
let prepareCommitmentAmounts: bigint[] = []
let onSimulateTransaction: (() => void) | undefined

function buildFakeSdk() {
  class FakeServer {
    constructor(_url: string) {}
    async getAccount() {
      return DEFAULT_ACCOUNT
    }
    async simulateTransaction() {
      onSimulateTransaction?.()
      return { result: { retval: { bytes: () => COMMITMENT_BYTES } } }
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
      if (fn === 'prepare_commitment') {
        const first = args[0] as { __scval?: unknown } | undefined
        if (first && typeof first.__scval === 'bigint') {
          prepareCommitmentAmounts.push(first.__scval)
        }
      }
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
    rpc: {
      Server: FakeServer,
      Api: { isSimulationError: () => false },
    },
    Contract: FakeContract,
    TransactionBuilder: FakeTransactionBuilder,
    BASE_FEE: '100',
    nativeToScVal: (value: unknown) => ({ __scval: value }),
  }
}

before(() => {
  // Registered after MppSessionClient is loaded, so only close()'s call-time
  // dynamic import resolves to the fake (same ordering as dispute.test.ts).
  mock.module('@stellar/stellar-sdk', { namedExports: buildFakeSdk() })
})

// ── Global fetch stub for close()'s DELETE request ────────────────────────────

const originalFetch = globalThis.fetch
let deleteCallCount = 0
let deleteBodies: Array<{ amount?: string; signature?: string }> = []
interface DeleteRecord {
  txHash: string
  amount: string
  signature: string
}
let deleteRecords: DeleteRecord[] = []
let settledResultsByTxHash = new Map<string, SessionCloseResult>()

function recordDeleteInit(init: RequestInit | undefined, txHash: string): void {
  if (typeof init?.body === 'string') {
    const parsed = JSON.parse(init.body) as { amount: string; signature: string }
    deleteBodies.push(parsed)
    deleteRecords.push({
      txHash,
      amount: parsed.amount,
      signature: parsed.signature,
    })
  }
}

beforeEach(() => {
  fetchCallCount = 0
  httpCreateCredentialCallCount = 0
  rawFetchCallCount = 0
  createCredentialCallCount = 0
  capturedFetchSignals = []
  scriptedHttpFetches = []
  prepareCommitmentAmounts = []
  onSimulateTransaction = undefined
  deleteCallCount = 0
  deleteBodies = []
  deleteRecords = []
  settledResultsByTxHash = new Map()
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    let txHash = `CLOSE_TX_HASH_${deleteCallCount}`
    if (init?.method === 'DELETE') {
      deleteCallCount++
      txHash = `CLOSE_TX_HASH_${deleteCallCount}`
      recordDeleteInit(init, txHash)
    }
    return new Response(JSON.stringify({ closeTxHash: txHash }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof globalThis.fetch
})

afterEach(() => {
  // Every close attempt in every test must pass the exact same cumulative to
  // prepare_commitment, the DELETE body, and SessionCloseResult.totalPaid (#810).
  assert.equal(
    prepareCommitmentAmounts.length,
    deleteRecords.length,
    'every DELETE must pair 1:1 with a prepare_commitment simulation',
  )
  for (let i = 0; i < deleteRecords.length; i++) {
    const record = deleteRecords[i]!
    const simulated = prepareCommitmentAmounts[i]!
    assert.equal(
      BigInt(record.amount),
      simulated,
      `DELETE #${i + 1} amount (${record.amount}) must equal prepare_commitment (${simulated})`,
    )
    const settled = settledResultsByTxHash.get(record.txHash)
    if (settled) {
      assert.equal(
        usdcToStroops(settled.totalPaid),
        simulated,
        `totalPaid (${settled.totalPaid}) must equal prepare_commitment (${simulated}) and DELETE amount (${record.amount})`,
      )
    }
  }
})

after(() => {
  globalThis.fetch = originalFetch
  mock.restoreAll()
})

// ── Fixtures ──────────────────────────────────────────────────────────────────

function buildManifest(): RouteDockManifest {
  return {
    routedock: '1.0',
    name: 'Close Stream Test Provider',
    description: 'Provider exercised by session close stream tests',
    modes: ['mpp-session', 'mpp-session-ws'],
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
      'mpp-session-ws': {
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

async function openHandle(
  options: SessionOptions,
  onSpend?: (amount: string) => Promise<void>,
  webSocketFactory?: WebSocketFactory,
) {
  const client = new MppSessionClient(agentKeypair, 'testnet', undefined, webSocketFactory)
  const handle = await client.openSession(
    SESSION_URL,
    buildManifest(),
    commitmentKeypair.secret(),
    options,
    onSpend,
  )
  handle.on('session:closed', (result) => {
    settledResultsByTxHash.set(result.closeTxHash, result)
  })
  const rawClose = handle.close.bind(handle)
  handle.close = async () => {
    const result = await rawClose()
    settledResultsByTxHash.set(result.closeTxHash, result)
    return result
  }
  return handle
}

const isSessionClosed = (err: unknown): boolean =>
  err instanceof RouteDockChannelStateError &&
  /session closed/.test((err as Error).message)

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('MppSessionClient.stream() after close()', () => {
  test('sequential stream (concurrency 1) issues no voucher after close()', async () => {
    let spendChecks = 0
    const handle = await openHandle({ maxDurationMs: 0 }, () => {
      spendChecks++
      return Promise.resolve()
    })
    const iter = handle.stream()[Symbol.asyncIterator]()

    await iter.next()
    await iter.next()
    assert.equal(fetchCallCount, 2, 'two pulls issue two vouchers')
    assert.equal(spendChecks, 2, 'the spend cap is checked per voucher')

    await handle.close()
    const fetchesAtClose = fetchCallCount
    const spendsAtClose = spendChecks

    // The next pull on the still-active iterator must not sign a voucher.
    await assert.rejects(() => iter.next(), isSessionClosed)
    assert.equal(fetchCallCount, fetchesAtClose, 'no mppx.fetch after close()')
    assert.equal(spendChecks, spendsAtClose, 'no spend check after close()')
  })

  test('pipelined stream (concurrency 3) stops refilling after close()', async () => {
    const handle = await openHandle({ maxDurationMs: 0 })
    const iter = handle.stream({ concurrency: 3 })[Symbol.asyncIterator]()

    await iter.next()
    // The initial window is filled, plus one refill after the first yield.
    assert.equal(fetchCallCount, 4, 'window is filled before the first yield')

    await handle.close()
    const fetchesAtClose = fetchCallCount

    await assert.rejects(() => iter.next(), isSessionClosed)
    assert.equal(
      fetchCallCount,
      fetchesAtClose,
      'closed session must not queue another doFetch()',
    )
  })

  test('maxDurationMs auto-close ends the stream instead of issuing vouchers', async () => {
    const handle = await openHandle({ maxDurationMs: 20 })
    const iter = handle.stream()[Symbol.asyncIterator]()

    await iter.next()
    // Let the lifetime guard fire and its auto-close() settle.
    await new Promise((r) => setTimeout(r, 150))
    const fetchesAtTimeout = fetchCallCount

    await assert.rejects(() => iter.next(), isSessionClosed)
    assert.equal(fetchCallCount, fetchesAtTimeout)

    // Nothing else is issued on a later tick either.
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(fetchCallCount, fetchesAtTimeout)
  })

  test('a single-voucher stream that closes after one pull ends with the typed error', async () => {
    const handle = await openHandle({ maxDurationMs: 0 })
    const iter = handle.stream()[Symbol.asyncIterator]()

    await iter.next()
    await handle.close()

    await assert.rejects(
      () => iter.next(),
      (err: unknown) =>
        isSessionClosed(err) &&
        (err as Error).name === 'RouteDockChannelStateError',
    )
  })
})

describe('SessionHandle.close() idempotency and WebSocket teardown (#726)', () => {
  test('calling close() twice sends one DELETE and both calls resolve to the same closeTxHash', async () => {
    // #given an open session handle
    const handle = await openHandle({ maxDurationMs: 0 })

    // #when close() is called sequentially twice
    const first = await handle.close()
    const second = await handle.close()

    // #then exactly one DELETE was sent and both return the same settlement result
    assert.equal(deleteCallCount, 1)
    assert.equal(second.closeTxHash, first.closeTxHash)
    assert.deepEqual(second, first)
  })

  test('auto-close followed by a manual close() sends one DELETE and the manual call resolves', async () => {
    // #given a session with a short maxDurationMs lifetime guard
    const handle = await openHandle({ maxDurationMs: 20 })
    let timedOut = false
    handle.on('session:timeout', () => {
      timedOut = true
    })

    // #when the lifetime guard fires and settles, then the caller calls close() manually
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(timedOut, true)
    assert.equal(deleteCallCount, 1)

    const manual = await handle.close()

    // #then no second DELETE is sent and the manual close resolves cleanly
    assert.equal(deleteCallCount, 1)
    assert.equal(manual.closeTxHash, 'CLOSE_TX_HASH_1')
  })

  test('two concurrent close() calls send one DELETE and resolve to the same result', async () => {
    // #given a DELETE endpoint that stays in flight until released
    let releaseDelete!: () => void
    const deleteStarted = new Promise<void>((resolve) => {
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        let txHash = `CLOSE_TX_HASH_${deleteCallCount}`
        if (init?.method === 'DELETE') {
          deleteCallCount++
          txHash = `CLOSE_TX_HASH_${deleteCallCount}`
          recordDeleteInit(init, txHash)
          resolve()
          await new Promise<void>((r) => {
            releaseDelete = r
          })
        }
        return new Response(JSON.stringify({ closeTxHash: txHash }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof globalThis.fetch
    })

    const handle = await openHandle({ maxDurationMs: 0 })

    // #when two close() calls overlap in flight
    const firstPromise = handle.close()
    await deleteStarted
    const secondPromise = handle.close()
    releaseDelete()

    const [first, second] = await Promise.all([firstPromise, secondPromise])

    // #then only one DELETE was sent and both callers receive the same settlement
    assert.equal(deleteCallCount, 1)
    assert.equal(first.closeTxHash, 'CLOSE_TX_HASH_1')
    assert.equal(second.closeTxHash, first.closeTxHash)
  })

  test('a rejected close() can be retried and the retry sends a new DELETE', async () => {
    // #given a provider that rejects the first DELETE with HTTP 400 and succeeds on the second
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      let txHash = `CLOSE_TX_HASH_${deleteCallCount}`
      if (init?.method === 'DELETE') {
        deleteCallCount++
        txHash = `CLOSE_TX_HASH_${deleteCallCount}`
        recordDeleteInit(init, txHash)
        if (deleteCallCount === 1) {
          return new Response(JSON.stringify({ error: 'temporary state error' }), {
            status: 400,
            headers: { 'content-type': 'application/json' },
          })
        }
      }
      return new Response(JSON.stringify({ closeTxHash: txHash }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof globalThis.fetch

    const handle = await openHandle({ maxDurationMs: 0 })

    // #when the first close() fails and the caller retries
    await assert.rejects(() => handle.close(), RouteDockChannelStateError)
    assert.equal(deleteCallCount, 1)

    const retry = await handle.close()

    // #then the retry sends a second DELETE and succeeds, and a third call reuses that success
    assert.equal(deleteCallCount, 2)
    assert.equal(retry.closeTxHash, 'CLOSE_TX_HASH_2')
    const afterSuccess = await handle.close()
    assert.equal(deleteCallCount, 2)
    assert.equal(afterSuccess.closeTxHash, 'CLOSE_TX_HASH_2')
  })

  test('mpp-session-ws stream() after close() rejects with session closed, zero probes and zero onSpend calls', async () => {
    // #given a closed mpp-session-ws handle with an onSpend spy
    let spendChecks = 0
    let wsCreated = 0
    const wsFactory: WebSocketFactory = () => {
      wsCreated++
      return { readyState: 1, close: () => undefined }
    }
    const handle = await openHandle(
      { mode: 'mpp-session-ws', maxDurationMs: 0 },
      async () => {
        spendChecks++
      },
      wsFactory,
    )
    await handle.close()

    // #when stream() is consumed after close()
    const iter = handle.stream()[Symbol.asyncIterator]()
    await assert.rejects(() => iter.next(), isSessionClosed)

    // #then zero spend checks, zero HTTP probes, zero credentials, and zero sockets were created
    assert.equal(spendChecks, 0)
    assert.equal(rawFetchCallCount, 0)
    assert.equal(createCredentialCallCount, 0)
    assert.equal(wsCreated, 0)
  })

  test('calling close() while an mpp-session-ws WebSocket is open sends close(1000, ...) and ends the stream', async () => {
    // #given an active mpp-session-ws stream holding an open socket
    const socketCloses: Array<{ code: number | undefined; reason: string | undefined }> = []
    let opened!: () => void
    const wsOpened = new Promise<void>((resolve) => {
      opened = resolve
    })

    const wsFactory: WebSocketFactory = (_url, _init, handlers) => {
      const socket = {
        readyState: 0,
        close: (code?: number, reason?: string) => {
          socketCloses.push({ code, reason })
          socket.readyState = 3
        },
      }
      queueMicrotask(() => {
        socket.readyState = 1
        handlers.onOpen()
        handlers.onMessage(JSON.stringify({ tick: 1 }))
        opened()
      })
      return socket
    }

    const handle = await openHandle({ mode: 'mpp-session-ws', maxDurationMs: 0 }, undefined, wsFactory)
    const iter = handle.stream()[Symbol.asyncIterator]()

    const first = await iter.next()
    assert.deepEqual(first, { value: { tick: 1 }, done: false })
    await wsOpened

    // #when close() is called while the WebSocket is still open and the consumer awaits the next frame
    const nextPull = iter.next()
    const closeResult = await handle.close()
    const afterClose = await nextPull

    // #then the socket received close(1000, ...), the stream ended cleanly, and one DELETE settled
    assert.equal(socketCloses.length, 1)
    assert.equal(socketCloses[0]!.code, 1000)
    assert.equal(afterClose.done, true)
    assert.equal(deleteCallCount, 1)
    assert.equal(closeResult.closeTxHash, 'CLOSE_TX_HASH_1')
  })
})

describe('MppSessionClient — resumed session close() (#818)', () => {
  test('resume-then-close simulates prepare_commitment(5000) and sends amount 5000 without signing a new voucher', async () => {
    const { Store } = await import('mppx')
    const store = Store.memory()
    await store.put(
      `stellar:channel:client:stellar:testnet:${CHANNEL_CONTRACT}:cumulative`,
      { amount: '5000' },
    )

    const handle = await openHandle({ store, maxDurationMs: 0 })
    assert.deepEqual(handle.stats(), {
      rate: '0.0001',
      vouchersIssued: 0,
      currentCumulative: '0.0005000',
      resumedCumulative: '0.0005000',
      channelId: CHANNEL_CONTRACT,
      openTxHash: null,
    })

    const closeResult = await handle.close()
    assert.equal(prepareCommitmentAmounts.length, 1)
    assert.equal(prepareCommitmentAmounts[0], 5000n)
    assert.equal(deleteBodies.length, 1)
    assert.equal(deleteBodies[0]!.amount, '5000')
    assert.ok(typeof deleteBodies[0]!.signature === 'string' && deleteBodies[0]!.signature.length > 0)
    assert.deepEqual(closeResult, {
      closeTxHash: 'CLOSE_TX_HASH_1',
      totalPaid: '0.0005000',
      vouchersIssued: 0,
    })
  })

  test('resume-then-stream-then-close signs two rate-1000 vouchers on top of 5000 and closes at 7000', async () => {
    const { Store } = await import('mppx')
    const store = Store.memory()
    await store.put(
      `stellar:channel:client:stellar:testnet:${CHANNEL_CONTRACT}:cumulative`,
      { amount: '5000' },
    )

    const handle = await openHandle({ store, maxDurationMs: 0 })
    const iter = handle.stream()[Symbol.asyncIterator]()
    await iter.next()
    await iter.next()

    assert.deepEqual(handle.stats(), {
      rate: '0.0001',
      vouchersIssued: 2,
      currentCumulative: '0.0007000',
      resumedCumulative: '0.0005000',
      channelId: CHANNEL_CONTRACT,
      openTxHash: null,
    })

    const closeResult = await handle.close()
    assert.equal(prepareCommitmentAmounts.length, 1)
    assert.equal(prepareCommitmentAmounts[0], 7000n)
    assert.equal(deleteBodies.length, 1)
    assert.equal(deleteBodies[0]!.amount, '7000')
    assert.deepEqual(closeResult, {
      closeTxHash: 'CLOSE_TX_HASH_1',
      totalPaid: '0.0007000',
      vouchersIssued: 2,
    })
  })
})

interface Deferred402Gate {
  started: Promise<void>
  signal: () => AbortSignal | undefined
  release402: () => void
  settled: Promise<void>
}

/**
 * Scripts one mppx.fetch() call that stays in flight until `release402()` is
 * called, then runs `onChallenge` (mirroring a late HTTP 402 arriving after
 * `close()` has already started).
 */
function createDeferred402Fetch(): { gate: Deferred402Gate; handler: ScriptedHttpFetch } {
  let markStarted!: () => void
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  let release402!: () => void
  const waitFor402 = new Promise<void>((resolve) => {
    release402 = resolve
  })
  let markSettled!: () => void
  const settled = new Promise<void>((resolve) => {
    markSettled = resolve
  })
  let capturedSignal: AbortSignal | undefined

  const handler: ScriptedHttpFetch = async ({ init, triggerChallenge }) => {
    capturedSignal = init?.signal ?? undefined
    markStarted()
    await waitFor402
    try {
      await triggerChallenge()
      return new Response(JSON.stringify({ late: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    } finally {
      markSettled()
    }
  }

  return {
    gate: {
      started,
      signal: () => capturedSignal,
      release402,
      settled,
    },
    handler,
  }
}

describe('In-flight HTTP voucher requests and settlement snapshot on close() (#810)', () => {
  test('sequential stream with pending request aborts on close() and signs zero new vouchers when 402 arrives', async () => {
    // #given one settled voucher (1000 stroops) followed by an in-flight second request
    let spendChecks = 0
    const handle = await openHandle({ maxDurationMs: 0 }, async () => {
      spendChecks++
    })
    const iter = handle.stream()[Symbol.asyncIterator]()
    await iter.next()
    assert.equal(httpCreateCredentialCallCount, 1)
    assert.equal(spendChecks, 1)

    const { gate, handler } = createDeferred402Fetch()
    scriptedHttpFetches.push(handler)

    const pendingPull = iter.next()
    await gate.started
    assert.equal(gate.signal()?.aborted, false, 'request is in flight before close()')

    // #when close() is called while the second request is pending, and the 402 arrives afterwards
    const closing = handle.close()
    assert.equal(
      gate.signal()?.aborted,
      true,
      'close() synchronously aborts the pending HTTP voucher request',
    )

    gate.release402()
    await gate.settled
    const closeResult = await closing

    // #then zero new credentials were signed, zero new spend checks ran, and settlement matches 1000 stroops
    await assert.rejects(() => pendingPull, isSessionClosed)
    assert.equal(httpCreateCredentialCallCount, 1, 'zero new createCredential calls after close()')
    assert.equal(spendChecks, 1, 'zero new onSpend calls after close()')
    assert.equal(prepareCommitmentAmounts[0], 1000n)
    assert.equal(deleteRecords[0]?.amount, '1000')
    assert.equal(usdcToStroops(closeResult.totalPaid), 1000n)
  })

  test('pipelined stream (concurrency 3) with three pending requests aborts all three and signs zero vouchers when 402s arrive', async () => {
    // #given a pipelined stream with three requests pending in flight
    let spendChecks = 0
    const d1 = createDeferred402Fetch()
    const d2 = createDeferred402Fetch()
    const d3 = createDeferred402Fetch()
    scriptedHttpFetches.push(d1.handler, d2.handler, d3.handler)

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      const handle = await openHandle({ maxDurationMs: 0 }, async () => {
        spendChecks++
      })
      const iter = handle.stream({ concurrency: 3 })[Symbol.asyncIterator]()
      const pendingPull = iter.next()

      await Promise.all([d1.gate.started, d2.gate.started, d3.gate.started])
      assert.equal(d1.gate.signal()?.aborted, false)
      assert.equal(d2.gate.signal()?.aborted, false)
      assert.equal(d3.gate.signal()?.aborted, false)

      // #when close() starts and all three 402 challenges arrive afterwards
      const closing = handle.close()
      assert.equal(d1.gate.signal()?.aborted, true, 'slot 1 aborted on close()')
      assert.equal(d2.gate.signal()?.aborted, true, 'slot 2 aborted on close()')
      assert.equal(d3.gate.signal()?.aborted, true, 'slot 3 aborted on close()')

      d1.gate.release402()
      d2.gate.release402()
      d3.gate.release402()
      await Promise.all([d1.gate.settled, d2.gate.settled, d3.gate.settled])

      const closeResult = await closing

      // #then zero vouchers were signed, zero spend checks ran, and settlement commits 0 stroops
      await assert.rejects(() => pendingPull, isSessionClosed)
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(unhandled.length, 0)
      assert.equal(httpCreateCredentialCallCount, 0)
      assert.equal(spendChecks, 0)
      assert.equal(prepareCommitmentAmounts[0], 0n)
      assert.equal(deleteRecords[0]?.amount, '0')
      assert.equal(usdcToStroops(closeResult.totalPaid), 0n)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  test('maxDurationMs timer auto-close aborts a pending voucher request and prevents signing when its 402 arrives', async () => {
    // #given a short-lived session with a pending sequential voucher request
    let spendChecks = 0
    const { gate, handler } = createDeferred402Fetch()
    scriptedHttpFetches.push(handler)

    // MppSessionClient calls `.unref()` on its maxDurationMs safety timer so
    // idle sessions do not hold production processes open. Keep a ref'd timer
    // active while awaiting `session:closed` so Node 22's test runner does not
    // drain the event loop before the unref'd auto-close timer fires.
    const keepEventLoopAlive = setInterval(() => undefined, 10)
    try {
      const handle = await openHandle({ maxDurationMs: 25 }, async () => {
        spendChecks++
      })
      const autoClosed = new Promise<SessionCloseResult>((resolve, reject) => {
        const failTimer = setTimeout(
          () => reject(new Error('Timed out waiting for maxDurationMs session:closed event')),
          2_000,
        )
        handle.on('session:closed', (payload) => {
          clearTimeout(failTimer)
          resolve(payload)
        })
      })

      const iter = handle.stream()[Symbol.asyncIterator]()
      const pendingPull = iter.next()
      await gate.started
      assert.equal(gate.signal()?.aborted, false)

      // #when the maxDurationMs timer fires auto-close and the 402 arrives afterwards
      const closeResult = await autoClosed
      assert.equal(gate.signal()?.aborted, true, 'timer auto-close aborts pending HTTP request')

      gate.release402()
      await gate.settled

      // #then zero credentials were signed, zero spend checks ran, and settlement stays at 0
      await assert.rejects(() => pendingPull, isSessionClosed)
      assert.equal(httpCreateCredentialCallCount, 0)
      assert.equal(spendChecks, 0)
      assert.equal(prepareCommitmentAmounts[0], 0n)
      assert.equal(deleteRecords[0]?.amount, '0')
      assert.equal(usdcToStroops(closeResult.totalPaid), 0n)
    } finally {
      clearInterval(keepEventLoopAlive)
    }
  })

  test('runClose snapshots currentCumulative so prepare_commitment, DELETE amount, and totalPaid match even if a signing event fires mid-close', async () => {
    // #given a session with two signed vouchers (2000 stroops)
    const handle = await openHandle({ maxDurationMs: 0 })
    const iter = handle.stream()[Symbol.asyncIterator]()
    await iter.next()
    await iter.next()
    assert.equal(handle.stats().currentCumulative, '0.0002000')

    // Inject a late 'signed' progress event right after prepare_commitment is
    // simulated and before close() sends its DELETE request.
    onSimulateTransaction = () => {
      capturedOnProgress?.({ type: 'signed', cumulativeAmount: '3000' })
    }

    // #when close() runs across that mid-close signing event
    const closeResult = await handle.close()

    // #then prepare_commitment, DELETE body amount, and totalPaid all equal the 2000-stroop snapshot
    assert.equal(prepareCommitmentAmounts.length, 1)
    assert.equal(deleteRecords.length, 1)
    assert.equal(prepareCommitmentAmounts[0], 2000n)
    assert.equal(deleteRecords[0]!.amount, '2000')
    assert.equal(usdcToStroops(closeResult.totalPaid), 2000n)
    assert.equal(closeResult.totalPaid, '0.0002000')
    assert.equal(closeResult.vouchersIssued, 2)
    assert.equal(
      commitmentKeypair.verify(COMMITMENT_BYTES, Buffer.from(deleteRecords[0]!.signature, 'hex')),
      true,
    )
  })

  test('aborting an active fetch when close() runs rejects the pending pull with session closed without signing', async () => {
    // #given a fetch implementation that rejects immediately when init.signal aborts
    let spendChecks = 0
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })

    scriptedHttpFetches.push(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) => {
          markStarted()
          const signal = init?.signal
          if (signal?.aborted) {
            reject(new DOMException('The operation was aborted', 'AbortError'))
            return
          }
          signal?.addEventListener(
            'abort',
            () => {
              reject(new DOMException('The operation was aborted', 'AbortError'))
            },
            { once: true },
          )
        }),
    )

    const handle = await openHandle({ maxDurationMs: 0 }, async () => {
      spendChecks++
    })
    const iter = handle.stream()[Symbol.asyncIterator]()
    const pendingPull = iter.next()
    await started

    // #when close() runs and aborts the active fetch signal
    const [closeResult] = await Promise.all([
      handle.close(),
      assert.rejects(() => pendingPull, isSessionClosed),
    ])

    // #then the pull rejected as session closed, zero credentials/spends ran, and settlement is consistent
    assert.equal(capturedFetchSignals[0]?.aborted, true)
    assert.equal(httpCreateCredentialCallCount, 0)
    assert.equal(spendChecks, 0)
    assert.equal(usdcToStroops(closeResult.totalPaid), 0n)
  })
})
