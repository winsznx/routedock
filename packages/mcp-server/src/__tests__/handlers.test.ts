import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Keypair } from '@stellar/stellar-sdk'
import type { RouteDockManifest, EstimateCostResult } from '@routedock/routedock'
import {
  RouteDockManifestError,
  RouteDockManifestTimeoutError,
  RouteDockPaidResponseError,
  RouteDockPolicyRejectError,
} from '@routedock/routedock'
import { USDC_ISSUERS } from '@routedock/routedock/network'
import {
  handlePayForData,
  handleOpenSession,
  handleStreamSession,
  handleCloseSession,
  handleCheckBalance,
  handleListProviders,
  handleQuoteProvider,
  handleGetSpendStatus,
  type HandlerDeps,
  type PayForDataArgs,
  type OpenSessionArgs,
  type ToolResult,
  type HorizonBalance,
  type ProviderRow,
  type SupabaseQueryBuilder,
} from '../handlers.js'
import { MAX_PROVIDER_ROWS, MAX_REQUEST_BODY_BYTES, MAX_STREAM_MESSAGES, TOOLS } from '../tools.js'

// ---------------------------------------------------------------------------
// Tool schema regression guard (issue #272)
// Pins the pay_for_data preferred_mode enum against the SDK's PaymentMode so
// future mode additions cause this test to fail rather than drift silently.
// ---------------------------------------------------------------------------

/** The canonical set of modes exported by the SDK. Kept as a const so any
 *  addition to PaymentMode surfaces here as a type error before the test runs. */
const SDK_PAYMENT_MODES = ['x402', 'mpp-charge', 'mpp-session', 'mpp-session-ws'] as const
type _AssertPaymentModes = (typeof SDK_PAYMENT_MODES)[number] extends import('@routedock/routedock').PaymentMode
  ? import('@routedock/routedock').PaymentMode extends (typeof SDK_PAYMENT_MODES)[number]
    ? true
    : never
  : never

describe('TOOLS schema regression', () => {
  it('pay_for_data preferred_mode enum matches SDK PaymentMode exactly', () => {
    const tool = TOOLS.find((t) => t.name === 'pay_for_data')
    assert.ok(tool, 'pay_for_data tool must exist in TOOLS')

    const enumValues = (tool.inputSchema as unknown as {
      properties: { preferred_mode: { enum: string[] } }
    }).properties.preferred_mode.enum

    const expected = [...SDK_PAYMENT_MODES].sort()
    const actual = [...enumValues].sort()

    assert.deepEqual(
      actual,
      expected,
      `Tool enum ${JSON.stringify(actual)} must match SDK PaymentMode ${JSON.stringify(expected)}`,
    )
  })

  it('stream_session max_messages is a bounded integer', () => {
    const tool = TOOLS.find((t) => t.name === 'stream_session')
    assert.ok(tool, 'stream_session tool must exist in TOOLS')

    const schema = (tool.inputSchema as unknown as {
      properties: { max_messages: { type: string; minimum: number; maximum: number } }
    }).properties.max_messages

    assert.equal(schema.type, 'integer')
    assert.equal(schema.minimum, 1)
    assert.equal(schema.maximum, MAX_STREAM_MESSAGES)
    assert.equal(MAX_STREAM_MESSAGES, 50)
  })

  it('list_providers limit is bounded and network documents its default (issue #566)', () => {
    const tool = TOOLS.find((t) => t.name === 'list_providers')
    assert.ok(tool, 'list_providers tool must exist in TOOLS')

    const properties = (tool.inputSchema as unknown as {
      properties: {
        limit: { type: string; minimum: number; maximum: number }
        network: { description: string }
      }
    }).properties

    assert.equal(properties.limit.type, 'integer')
    assert.equal(properties.limit.minimum, 1)
    assert.equal(properties.limit.maximum, MAX_PROVIDER_ROWS)
    assert.equal(MAX_PROVIDER_ROWS, 50)
    assert.ok(
      properties.network.description.includes('STELLAR_NETWORK'),
      'network must document that it defaults to the server network',
    )
  })

  it('open_session url describes the streaming endpoint, not a base URL (issue #317)', () => {
    const tool = TOOLS.find((t) => t.name === 'open_session')
    assert.ok(tool, 'open_session tool must exist in TOOLS')

    const description = (tool.inputSchema as unknown as {
      properties: { url: { description: string } }
    }).properties.url.description

    assert.ok(description.includes('https://api-b.routedock.xyz/stream/orderbook'))
    assert.ok(!description.toLowerCase().includes('the base url of the provider'))
  })

  it('open_session requires a max_rate price ceiling (issue #822)', () => {
    const tool = TOOLS.find((t) => t.name === 'open_session')
    assert.ok(tool, 'open_session tool must exist in TOOLS')

    const schema = tool.inputSchema as unknown as {
      properties: { max_rate: { type: string; description: string } }
      required: string[]
    }
    assert.equal(schema.properties.max_rate.type, 'string')
    assert.ok(schema.required.includes('max_rate'))
    assert.ok(schema.properties.max_rate.description.includes('quote_provider'))
  })
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseResult(result: ToolResult): unknown {
  return JSON.parse(result.content[0]!.text)
}

/** Typed view of a handler payload, for assertions that stay off `any`. */
function payload(result: ToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>
}

/** The first provider of a list_providers payload, asserting there is one. */
function firstProvider(result: ToolResult): Record<string, unknown> {
  const providers = (payload(result).providers ?? []) as Record<string, unknown>[]
  assert.ok(providers.length > 0, 'expected at least one provider in the payload')
  return providers[0]!
}

/** Minimal RouteDockManifest fixture required by EstimateCostResult. */
const FAKE_MANIFEST: RouteDockManifest = {
  routedock: '1.0',
  name: 'Fake Provider',
  description: 'Test fixture provider',
  modes: ['x402'],
  network: 'testnet',
  asset: 'USDC',
  asset_contract: 'CFAKESACADDRESS',
  payee: 'GFAKEPAYEEADDRESS',
  pricing: {},
  endpoints: {},
  tags: [],
}

/** Build a valid EstimateCostResult for test fakes. */
function estimate(amount: string): EstimateCostResult {
  return { amount, asset: 'USDC', mode: 'x402', manifest: FAKE_MANIFEST }
}

/** Minimal fake RouteDockClient */
function makeClient(overrides: Partial<{
  estimateCost: HandlerDeps['client']['estimateCost']
  pay: HandlerDeps['client']['pay']
  openSession: HandlerDeps['client']['openSession']
}> = {}): HandlerDeps['client'] {
  return {
    estimateCost: overrides.estimateCost ?? (async () => estimate('0.001')),
    pay: overrides.pay ?? (async () => ({
      mode: 'x402' as const,
      amount: '0.001',
      txHash: 'TXHASH',
      timestamp: Date.now(),
      data: {},
    })),
    openSession: overrides.openSession ?? (async () => ({
      channelId: 'CHAN1',
      openTxHash: 'OPEN_TX',
      stats: () => ({
        rate: '0.0001',
        vouchersIssued: 0,
        currentCumulative: '0.0000000',
        resumedCumulative: '0.0000000',
        channelId: 'CHAN1',
        openTxHash: 'OPEN_TX',
      }),
      stream: () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
      close: async () => ({ closeTxHash: 'CLOSE_TX', totalPaid: '0.01', vouchersIssued: 3 }),
    })),
  } as unknown as HandlerDeps['client']
}

/** Records the builder chain the handler builds, for query-shape assertions. */
interface SupabaseCalls {
  select: string
  eq: Array<[string, unknown]>
  overlaps: Array<[string, string[]]>
  limit: number[]
  order: Array<[string, { ascending?: boolean }]>
}

function newSupabaseCalls(): SupabaseCalls {
  return { select: '', eq: [], overlaps: [], limit: [], order: [] }
}

/** Minimal fake Supabase client.  Pass `calls` to assert the query shape. */
function makeSupabase(
  rows: unknown[],
  error: { message: string } | null = null,
  calls?: SupabaseCalls,
): HandlerDeps['supabase'] {
  const terminal = Promise.resolve({ data: rows as ProviderRow[], error })
  const builder: unknown = Object.assign(terminal, {
    eq: (field: string, value: unknown) => {
      calls?.eq.push([field, value])
      return builder
    },
    overlaps: (field: string, values: string[]) => {
      calls?.overlaps.push([field, values])
      return builder
    },
    limit: (n: number) => {
      calls?.limit.push(n)
      return builder
    },
    order: (column: string, options?: { ascending?: boolean }) => {
      calls?.order.push([column, options ?? {}])
      return builder
    },
  })
  return {
    from: (_table: string) => ({
      select: (cols: string) => {
        if (calls) calls.select = cols
        return builder as SupabaseQueryBuilder
      },
    }),
  }
}

/** Fake session that yields each item once, then reports done. */
function makeStreamSession(items: unknown[]) {
  let idx = 0
  return {
    stats: () => ({
      rate: '0.0001',
      vouchersIssued: idx,
      currentCumulative: ((idx * 1_000) / 1e7).toFixed(7),
      channelId: 'CHAN1',
      openTxHash: null,
    }),
    stream: () => ({
      [Symbol.asyncIterator]: () => ({
        next: async () =>
          idx < items.length
            ? { done: false, value: items[idx++] }
            : { done: true, value: undefined },
      }),
    }),
  }
}

function baseDeps(overrides: Partial<HandlerDeps> = {}): HandlerDeps {
  return {
    client: makeClient(),
    openSessions: new Map(),
    supabase: null,
    stellarSecret: Keypair.random().secret(),
    stellarNetwork: 'testnet',
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// pay_for_data
// ---------------------------------------------------------------------------

describe('handlePayForData', () => {
  it('returns a vault-refused tool error for a vault policy rejection', async () => {
    const result = await handlePayForData(
      { url: 'https://provider.example.com/data', max_amount: '1.00' },
      baseDeps({
        client: makeClient({
          pay: async () => {
            throw new RouteDockPolicyRejectError('vault_lifetime_cap_exceeded')
          },
        }),
      }),
    )
    assert.equal(result.isError, true)
    const body = parseResult(result) as { error: string }
    assert.match(body.error, /Agent vault rejected this payment/)
    assert.match(body.error, /vault_lifetime_cap_exceeded/)
    assert.match(body.error, /Do not retry/)
  })

  it('reports paid text data with its settlement hash and content type', async () => {
    // #given a paid provider response that contains text rather than JSON.
    const result = await handlePayForData(
      { url: 'https://provider.example.com/data', max_amount: '1.00' },
      baseDeps({ client: makeClient({ pay: async () => ({
        mode: 'x402', amount: '0.001', txHash: 'SETTLED_TX',
        timestamp: 123, data: 'paid data', contentType: 'text/plain',
      }) }) }),
    )
    // #then the agent sees a successful payment, not an invitation to retry.
    assert.equal(result.isError, undefined)
    assert.equal(payload(result).paid, true)
    assert.equal(payload(result).tx_hash, 'SETTLED_TX')
    assert.equal(payload(result).content_type, 'text/plain')
    assert.equal(payload(result).data, 'paid data')
  })

  it('reports an unreadable paid response as paid and tells the agent not to retry', async () => {
    // #given payment has settled before the provider body stream fails.
    const error = new RouteDockPaidResponseError('Paid response body could not be read', {
      mode: 'mpp-charge', amount: '0.001', txHash: 'SETTLED_TX', contentType: 'text/csv',
    })
    const result = await handlePayForData(
      { url: 'https://provider.example.com/data', max_amount: '1.00' },
      baseDeps({ client: makeClient({ pay: async () => { throw error } }) }),
    )
    // #then the tool preserves settlement evidence even though data delivery failed.
    assert.equal(result.isError, true)
    assert.equal(payload(result).success, false)
    assert.equal(payload(result).paid, true)
    assert.equal(payload(result).tx_hash, 'SETTLED_TX')
    assert.equal(payload(result).amount, '0.001')
    assert.equal(payload(result).mode, 'mpp-charge')
    assert.equal(payload(result).content_type, 'text/csv')
    assert.match(String(payload(result).error), /do not retry/i)
  })

  it('does not mark the x402 free response as paid', async () => {
    const result = await handlePayForData(
      { url: 'https://provider.example.com/data', max_amount: '1.00' },
      baseDeps({ client: makeClient({ pay: async () => ({
        mode: 'x402', amount: '0', txHash: null, timestamp: 123, data: {},
      }) }) }),
    )
    assert.equal(payload(result).paid, false)
  })

  it('preserves ordinary pre-payment errors for the dispatcher', async () => {
    const error = new Error('Signing failed before any payment')
    await assert.rejects(
      handlePayForData(
        { url: 'https://provider.example.com/data', max_amount: '1.00' },
        baseDeps({ client: makeClient({ pay: async () => { throw error } }) }),
      ),
      (caught: unknown) => caught === error,
    )
  })

  it('returns the successful payment result with max_amount bound to pay', async () => {
    const deps = baseDeps({
      client: makeClient({
        estimateCost: async () => { throw new Error('must not estimate before paying') },
        pay: async (_url, options) => {
          assert.deepEqual(options, { maxAmount: '1.00' })
          return { mode: 'x402', amount: '0.001', txHash: 'TXHASH', timestamp: 123, data: {} }
        },
      }),
    })
    const result = await handlePayForData(
      { url: 'https://provider.example.com/data', max_amount: '1.00' },
      deps,
    )
    assert.equal(result.isError, undefined)
    assert.equal(payload(result).success, true)
    assert.equal(payload(result).tx_hash, 'TXHASH')
  })

  it('returns isError for the actual payment ceiling rejection without fetching an estimate', async () => {
    // #given: the SDK refuses the price it will actually pay.
    const deps = baseDeps({
      client: makeClient({
        estimateCost: async () => { throw new Error('must not estimate before paying') },
        pay: async (_url, options) => {
          assert.equal(options?.maxAmount, '0.01')
          throw new RouteDockPolicyRejectError('max_amount_exceeded')
        },
      }),
    })

    // #when / #then: the handler surfaces the rejection to the model.
    const result = await handlePayForData(
      { url: 'https://provider.example.com/data', max_amount: '0.01' },
      deps,
    )
    assert.equal(result.isError, true)
    assert.match(String(payload(result).error), /exceeds max_amount/)
  })

  it('propagates invalid provider manifests to the tool dispatcher', async () => {
    const rejection = new RouteDockManifestError('Provider returned an undefined or invalid price')
    const deps = baseDeps({
      client: makeClient({
        estimateCost: async () => { throw new Error('must not estimate before paying') },
        pay: async () => { throw rejection },
      }),
    })
    await assert.rejects(
      handlePayForData({ url: 'https://provider.example.com/data', max_amount: '1.00' }, deps),
      (error: unknown) => error === rejection,
    )
  })

  it('passes forceMode and maxAmount together to pay', async () => {
    let capturedModeOptions: unknown
    const deps = baseDeps({
      client: makeClient({
        estimateCost: async () => { throw new Error('must not estimate before paying') },
        pay: async (_url, options) => {
          capturedModeOptions = options
          return { mode: 'mpp-charge', amount: '0.001', txHash: 'TXHASH', timestamp: 123, data: {} }
        },
      }),
    })
    await handlePayForData(
      { url: 'https://p.example.com/data', max_amount: '1.00', preferred_mode: 'mpp-charge' },
      deps,
    )
    assert.deepEqual(capturedModeOptions, { forceMode: 'mpp-charge', maxAmount: '1.00' })
  })

  // max_amount validation (issue #316): invalid tool arguments must not reach the SDK.
  const INVALID_MAX_AMOUNTS: Array<[string, unknown]> = [
    ['missing', undefined],
    ['""', ''],
    ['null', null],
    ['"$0.01"', '$0.01'],
    ['"abc"', 'abc'],
    ['"one cent"', 'one cent'],
    ['"0"', '0'],
    ['"-1"', '-1'],
    ['the number 0.01', 0.01],
    ['excess precision', '0.00000001'],
  ]

  for (const [label, maxAmount] of INVALID_MAX_AMOUNTS) {
    it('rejects max_amount ' + label + ' before estimating or paying', async () => {
      let calls = { estimateCost: 0, pay: 0 }
      const deps = baseDeps({
        client: makeClient({
          estimateCost: async () => {
            calls = { ...calls, estimateCost: calls.estimateCost + 1 }
            return estimate('5.00')
          },
          pay: async () => {
            calls = { ...calls, pay: calls.pay + 1 }
            return { mode: 'x402', amount: '5.00', txHash: 'TXHASH', timestamp: 123, data: {} }
          },
        }),
      })
      const args = { url: 'https://provider.example.com/data', ...(maxAmount !== undefined && { max_amount: maxAmount }) }
      const result = await handlePayForData(args as unknown as PayForDataArgs, deps)
      assert.equal(result.isError, true)
      assert.match(String(payload(result).error), /max_amount must be a positive USDC amount/)
      assert.deepEqual(calls, { estimateCost: 0, pay: 0 })
    })
  }

  for (const amount of ['0.01', '0.0100000']) {
    it('retains the SDK result at the exact ceiling for amount ' + amount, async () => {
      const deps = baseDeps({
        client: makeClient({
          pay: async (_url, options) => {
            assert.equal(options?.maxAmount, '0.01')
            return { mode: 'x402', amount, txHash: 'TXHASH', timestamp: 123, data: {} }
          },
        }),
      })
      const response = await handlePayForData(
        { url: 'https://provider.example.com/data', max_amount: '0.01' },
        deps,
      )
      assert.equal(response.isError, undefined)
      assert.equal(payload(response).amount, amount)
    })
  }

  it('does not convert unrelated policy failures into a ceiling error', async () => {
    const rejection = new RouteDockPolicyRejectError('challenge_payee_mismatch')
    const deps = baseDeps({ client: makeClient({ pay: async () => { throw rejection } }) })
    await assert.rejects(
      handlePayForData({ url: 'https://provider.example.com/data', max_amount: '1' }, deps),
      (error: unknown) => error === rejection,
    )
  })
})

// ---------------------------------------------------------------------------
// open_session
// ---------------------------------------------------------------------------

describe('handleOpenSession', () => {
  it('returns a tool error in agent-vault custody without opening a session', async () => {
    let opened = 0
    const client = {
      ...makeClient({
        openSession: async () => {
          opened++
          throw new Error('openSession must not run in agent-vault custody')
        },
      }),
      custodyMode: 'agent-vault',
    } as unknown as HandlerDeps['client']
    const sessions = new Map()
    const result = await handleOpenSession(
      { url: 'https://provider.example.com/stream/orderbook', max_rate: '0.01' },
      baseDeps({ client, openSessions: sessions }),
      'secret123',
    )
    assert.equal(result.isError, true)
    const body = parseResult(result) as any
    assert.match(body.error, /agent-vault custody/)
    assert.equal(opened, 0, 'openSession must not be called')
    assert.equal(sessions.size, 0, 'no session may be stored')
  })

  it('returns isError when COMMITMENT_SECRET is missing', async () => {
    const result = await handleOpenSession(
      { url: 'https://provider.example.com', max_rate: '0.01' },
      baseDeps(),
      undefined,
    )
    assert.equal(result.isError, true)
    const body = parseResult(result) as any
    assert.ok(body.error.includes('COMMITMENT_SECRET'))
  })

  it('opens a session and stores it in openSessions', async () => {
    const sessions = new Map()
    const result = await handleOpenSession(
      { url: 'https://provider.example.com/stream/orderbook', max_rate: '0.01' },
      baseDeps({ openSessions: sessions }),
      'secret123',
    )
    assert.equal(result.isError, undefined)
    const body = parseResult(result) as any
    assert.equal(body.success, true)
    assert.equal(body.channel_id, 'CHAN1')
    assert.equal(body.rate, '0.0001')
    assert.ok(sessions.has('CHAN1'))
  })

  it('forwards max_rate to client.openSession as maxRate', async () => {
    const seen: unknown[] = []
    const defaultClient = makeClient()
    const deps = baseDeps({
      client: makeClient({
        openSession: async (url, options) => {
          seen.push(options)
          return defaultClient.openSession(url, options)
        },
      }),
    })
    const result = await handleOpenSession(
      { url: 'https://provider.example.com/stream/orderbook', max_rate: '0.01' },
      deps,
      'secret123',
    )
    assert.equal(result.isError, undefined)
    assert.deepEqual(seen, [{ maxRate: '0.01' }])
  })

  it('turns max_rate_exceeded into a readable isError', async () => {
    const rejection = new RouteDockPolicyRejectError('max_rate_exceeded')
    const sessions = new Map()
    const result = await handleOpenSession(
      { url: 'https://provider.example.com/stream/orderbook', max_rate: '0.001' },
      baseDeps({
        client: makeClient({ openSession: async () => { throw rejection } }),
        openSessions: sessions,
      }),
      'secret123',
    )
    assert.equal(result.isError, true)
    assert.match(String(payload(result).error), /exceeds max_rate 0\.001/)
    assert.equal(sessions.size, 0)
  })

  it('does not convert unrelated policy failures into a max_rate error', async () => {
    const rejection = new RouteDockPolicyRejectError('challenge_payee_mismatch')
    const deps = baseDeps({ client: makeClient({ openSession: async () => { throw rejection } }) })
    await assert.rejects(
      handleOpenSession(
        { url: 'https://provider.example.com/stream/orderbook', max_rate: '0.01' },
        deps,
        'secret123',
      ),
      (error: unknown) => error === rejection,
    )
  })

  const INVALID_MAX_RATES: Array<[string, unknown]> = [
    ['missing', undefined],
    ['""', ''],
    ['null', null],
    ['"$0.01"', '$0.01'],
    ['"abc"', 'abc'],
    ['"one cent"', 'one cent'],
    ['"0"', '0'],
    ['"-1"', '-1'],
    ['the number 0.01', 0.01],
    ['excess precision', '0.00000001'],
  ]

  for (const [label, maxRate] of INVALID_MAX_RATES) {
    it('rejects max_rate ' + label + ' before opening a session', async () => {
      let openCalls = 0
      let manifestFetches = 0
      const deps = baseDeps({
        client: makeClient({
          openSession: async (url, options) => {
            openCalls++
            return makeClient().openSession(url, options)
          },
        }),
        fetchManifest: async () => {
          manifestFetches++
          return {} as RouteDockManifest
        },
      })
      const args = {
        url: 'https://provider.example.com/stream/orderbook',
        ...(maxRate !== undefined && { max_rate: maxRate }),
      }
      const result = await handleOpenSession(args as unknown as OpenSessionArgs, deps, 'secret123')
      assert.equal(result.isError, true)
      assert.match(String(payload(result).error), /max_rate must be a positive USDC amount/)
      assert.equal(openCalls, 0)
      assert.equal(manifestFetches, 0)
    })
  }

  it('returns isError when initial_deposit is below min_deposit', async () => {
    const fakeManifest = {
      pricing: { 'mpp-session': { min_deposit: '10.0' } },
    }
    const fetchManifest = async (_origin: string) => fakeManifest as unknown as RouteDockManifest
    const result = await handleOpenSession(
      { url: 'https://provider.example.com', max_rate: '0.01', initial_deposit: '1.0' },
      baseDeps({ fetchManifest }),
      'secret123',
    )
    assert.equal(result.isError, true)
    const body = parseResult(result) as any
    assert.ok(body.error.includes('min_deposit'))
  })

  it('passes when initial_deposit meets min_deposit', async () => {
    const fakeManifest = {
      pricing: { 'mpp-session': { min_deposit: '1.0' } },
      endpoints: { stream: { method: 'GET', path: '/stream/orderbook' } },
    }
    const fetchManifest = async (_origin: string) => fakeManifest as unknown as RouteDockManifest
    const sessions = new Map()
    const result = await handleOpenSession(
      { url: 'https://provider.example.com', max_rate: '0.01', initial_deposit: '5.0' },
      baseDeps({ openSessions: sessions, fetchManifest }),
      'secret123',
    )
    assert.equal(result.isError, undefined)
    assert.ok(sessions.has('CHAN1'))
  })

  it('reads min_deposit from mpp-session-ws when mpp-session is absent', async () => {
    const fakeManifest = {
      pricing: { 'mpp-session-ws': { min_deposit: '10.0' } },
    }
    const fetchManifest = async (_origin: string) => fakeManifest as unknown as RouteDockManifest
    const result = await handleOpenSession(
      { url: 'https://provider.example.com', max_rate: '0.01', initial_deposit: '1.0' },
      baseDeps({ fetchManifest }),
      'secret123',
    )
    assert.equal(result.isError, true)
    const body = parseResult(result) as any
    assert.ok(body.error.includes('min_deposit'))
  })
})

// ---------------------------------------------------------------------------
// open_session endpoint resolution (issue #317)
// A bare origin must resolve to the manifest's streaming endpoint, because the
// SDK sends vouchers and the closing DELETE to the exact URL it is given.
// ---------------------------------------------------------------------------

describe('handleOpenSession endpoint resolution', () => {
  /** Deps whose fetchManifest serves `manifest` and whose client records the
   *  URL passed to openSession. */
  function resolutionDeps(manifest: unknown) {
    const manifestUrls: string[] = []
    const openedUrls: string[] = []
    const openSessions = new Map()
    const defaultClient = makeClient()
    const deps = baseDeps({
      openSessions,
      fetchManifest: async (origin: string) => {
        manifestUrls.push(origin)
        return manifest as RouteDockManifest
      },
      client: makeClient({
        openSession: async (url: string) => {
          openedUrls.push(url)
          return defaultClient.openSession(url)
        },
      }),
    })
    return { deps, manifestUrls, openedUrls, openSessions }
  }

  const STREAM_MANIFEST = {
    endpoints: { stream: { method: 'GET', path: '/stream/orderbook' } },
  }

  function errorText(result: ToolResult): string {
    return (parseResult(result) as { error: string }).error
  }

  it('resolves a bare origin to endpoints.stream', async () => {
    const { deps, manifestUrls, openedUrls } = resolutionDeps(STREAM_MANIFEST)
    const result = await handleOpenSession(
      { url: 'https://provider.example.com', max_rate: '0.01' },
      deps,
      'secret123',
    )
    assert.equal(result.isError, undefined)
    assert.deepEqual(openedUrls, ['https://provider.example.com/stream/orderbook'])
    assert.deepEqual(manifestUrls, ['https://provider.example.com'])
    const body = parseResult(result) as { endpoint_url: string }
    assert.equal(body.endpoint_url, 'https://provider.example.com/stream/orderbook')
  })

  it('resolves an origin with a trailing slash the same way', async () => {
    const { deps, openedUrls } = resolutionDeps(STREAM_MANIFEST)
    const result = await handleOpenSession(
      { url: 'https://provider.example.com/', max_rate: '0.01' },
      deps,
      'secret123',
    )
    assert.equal(result.isError, undefined)
    assert.deepEqual(openedUrls, ['https://provider.example.com/stream/orderbook'])
  })

  it('falls back to the only endpoint when there is no stream key', async () => {
    const { deps, openedUrls } = resolutionDeps({
      endpoints: { feed: { method: 'GET', path: '/v1/feed' } },
    })
    const result = await handleOpenSession(
      { url: 'https://provider.example.com', max_rate: '0.01' },
      deps,
      'secret123',
    )
    assert.equal(result.isError, undefined)
    assert.deepEqual(openedUrls, ['https://provider.example.com/v1/feed'])
  })

  it('errors with every endpoint listed when several exist and none is stream', async () => {
    const { deps, openedUrls, openSessions } = resolutionDeps({
      endpoints: {
        price: { method: 'GET', path: '/price' },
        quote: { method: 'GET', path: '/quote' },
        orders: { method: 'POST', path: '/orders' },
      },
    })
    const result = await handleOpenSession(
      { url: 'https://provider.example.com', max_rate: '0.01' },
      deps,
      'secret123',
    )
    assert.equal(result.isError, true)
    const message = errorText(result)
    assert.ok(message.includes('https://provider.example.com'))
    for (const path of ['/price', '/quote', '/orders']) {
      assert.ok(message.includes(path), `error should list ${path}: ${message}`)
    }
    assert.deepEqual(openedUrls, [])
    assert.equal(openSessions.size, 0)
  })

  it('errors when the manifest lists no endpoints', async () => {
    const { deps, openedUrls } = resolutionDeps({ endpoints: {} })
    const result = await handleOpenSession(
      { url: 'https://provider.example.com', max_rate: '0.01' },
      deps,
      'secret123',
    )
    assert.equal(result.isError, true)
    assert.ok(errorText(result).includes('no endpoints'))
    assert.deepEqual(openedUrls, [])
  })

  it('errors when the chosen endpoint is not GET', async () => {
    const { deps, openedUrls } = resolutionDeps({
      endpoints: { stream: { method: 'POST', path: '/stream/orderbook' } },
    })
    const result = await handleOpenSession(
      { url: 'https://provider.example.com', max_rate: '0.01' },
      deps,
      'secret123',
    )
    assert.equal(result.isError, true)
    assert.ok(errorText(result).includes('/stream/orderbook'))
    assert.deepEqual(openedUrls, [])
  })

  for (const path of ['https://attacker.example/x', '//attacker.example/x']) {
    it(`refuses an endpoint path on another origin (${path})`, async () => {
      const { deps, openedUrls } = resolutionDeps({
        endpoints: { stream: { method: 'GET', path } },
      })
      const result = await handleOpenSession(
        { url: 'https://provider.example.com', max_rate: '0.01' },
        deps,
        'secret123',
      )
      assert.equal(result.isError, true)
      assert.deepEqual(openedUrls, [])
    })
  }

  it('passes a URL with a path through unchanged without fetching the manifest', async () => {
    const { deps, manifestUrls, openedUrls } = resolutionDeps(STREAM_MANIFEST)
    const result = await handleOpenSession(
      { url: 'https://provider.example.com/stream/orderbook', max_rate: '0.01' },
      deps,
      'secret123',
    )
    assert.equal(result.isError, undefined)
    assert.deepEqual(openedUrls, ['https://provider.example.com/stream/orderbook'])
    assert.equal(manifestUrls.length, 0)
    const body = parseResult(result) as { endpoint_url: string }
    assert.equal(body.endpoint_url, 'https://provider.example.com/stream/orderbook')
  })

  it('fetches the manifest once for a bare origin with initial_deposit', async () => {
    const { deps, manifestUrls, openedUrls } = resolutionDeps({
      ...STREAM_MANIFEST,
      pricing: { 'mpp-session': { min_deposit: '1.0' } },
    })
    const result = await handleOpenSession(
      { url: 'https://provider.example.com', max_rate: '0.01', initial_deposit: '5.0' },
      deps,
      'secret123',
    )
    assert.equal(result.isError, undefined)
    assert.equal(manifestUrls.length, 1)
    assert.deepEqual(openedUrls, ['https://provider.example.com/stream/orderbook'])
  })
})

// ---------------------------------------------------------------------------
// stream_session
// ---------------------------------------------------------------------------

describe('handleStreamSession', () => {
  it('returns isError for unknown channel_id', async () => {
    const result = await handleStreamSession(
      { channel_id: 'MISSING' },
      baseDeps(),
    )
    assert.equal(result.isError, true)
    const body = parseResult(result) as any
    assert.ok(body.error.includes('No open session'))
  })

  it('pulls up to max_messages from the async iterator', async () => {
    const items = ['msg1', 'msg2', 'msg3']
    let idx = 0
    const fakeSession = {
      stats: () => ({
        rate: '0.0001',
        vouchersIssued: idx,
        currentCumulative: ((idx * 1_000) / 1e7).toFixed(7),
        channelId: 'CHAN1',
        openTxHash: null,
      }),
      stream: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async () =>
            idx < items.length
              ? { done: false, value: items[idx++] }
              : { done: true, value: undefined },
        }),
      }),
    }
    const sessions = new Map<string, any>([['CHAN1', fakeSession]])
    const result = await handleStreamSession(
      { channel_id: 'CHAN1', max_messages: 2 },
      baseDeps({ openSessions: sessions }),
    )
    assert.equal(result.isError, undefined)
    const body = parseResult(result) as any
    assert.equal(body.count, 2)
    assert.deepEqual(body.messages, ['msg1', 'msg2'])
    assert.equal(body.rate, '0.0001')
    assert.equal(body.spent_this_call, '0.0002000')
    assert.equal(body.total_spent, '0.0002000')
  })

  it('stops early when stream is exhausted before max_messages', async () => {
    const items = ['only_one']
    let idx = 0
    const fakeSession = {
      stats: () => ({
        rate: '0.0001',
        vouchersIssued: idx,
        currentCumulative: ((idx * 1_000) / 1e7).toFixed(7),
        channelId: 'CHAN1',
        openTxHash: null,
      }),
      stream: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async () =>
            idx < items.length
              ? { done: false, value: items[idx++] }
              : { done: true, value: undefined },
        }),
      }),
    }
    const sessions = new Map<string, any>([['CHAN1', fakeSession]])
    const result = await handleStreamSession(
      { channel_id: 'CHAN1', max_messages: 10 },
      baseDeps({ openSessions: sessions }),
    )
    const body = parseResult(result) as any
    assert.equal(body.count, 1)
    assert.equal(body.rate, '0.0001')
    assert.equal(body.spent_this_call, '0.0001000')
    assert.equal(body.total_spent, '0.0001000')
  })

  it('pulls exactly 1 message when max_messages is omitted', async () => {
    const items = ['msg1', 'msg2', 'msg3']
    const fakeSession = makeStreamSession(items)
    const sessions = new Map<string, any>([['CHAN1', fakeSession]])
    const result = await handleStreamSession(
      { channel_id: 'CHAN1' },
      baseDeps({ openSessions: sessions }),
    )
    assert.equal(result.isError, undefined)
    const body = parseResult(result) as any
    assert.equal(body.count, 1)
    assert.deepEqual(body.messages, ['msg1'])
    assert.equal(body.rate, '0.0001')
    assert.equal(body.spent_this_call, '0.0001000')
    assert.equal(body.total_spent, '0.0001000')
  })

  it('returns the paid prefix with stats when a later voucher fails', async () => {
    const stats = {
      rate: '0.0001',
      vouchersIssued: 0,
      currentCumulative: '0.0000000',
      channelId: 'CHAN1',
      openTxHash: null,
    }
    const items = ['msg1', 'msg2']
    let idx = 0
    const fakeSession = {
      stats: () => stats,
      stream: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            if (idx >= items.length) {
              throw new Error('local_daily_cap_exceeded')
            }
            stats.vouchersIssued += 1
            stats.currentCumulative = ((stats.vouchersIssued * 1_000) / 1e7).toFixed(7)
            return { done: false, value: items[idx++] }
          },
        }),
      }),
    }
    const sessions = new Map<string, any>([['CHAN1', fakeSession]])
    const result = await handleStreamSession(
      { channel_id: 'CHAN1', max_messages: 5 },
      baseDeps({ openSessions: sessions }),
    )
    assert.equal(result.isError, true)
    const body = parseResult(result) as any
    assert.equal(body.success, false)
    assert.ok(body.error.includes('local_daily_cap_exceeded'))
    assert.equal(body.channel_id, 'CHAN1')
    assert.equal(body.count, 2)
    assert.equal(body.rate, '0.0001')
    assert.equal(body.spent_this_call, '0.0002000')
    assert.equal(body.total_spent, '0.0002000')
    assert.deepEqual(body.messages, ['msg1', 'msg2'])
    assert.deepEqual(body.stats, stats)
  })

  it('reports rate, call spend and cumulative total after a successful batch', async () => {
    const items = ['msg1', 'msg2']
    const fakeSession = makeStreamSession(items)
    const sessions = new Map<string, any>([['CHAN1', fakeSession]])
    const result = await handleStreamSession(
      { channel_id: 'CHAN1', max_messages: 2 },
      baseDeps({ openSessions: sessions }),
    )
    assert.equal(result.isError, undefined)
    const body = parseResult(result) as any
    assert.equal(body.rate, '0.0001')
    assert.equal(body.spent_this_call, '0.0002000')
    assert.equal(body.total_spent, '0.0002000')
    assert.equal(body.stats.currentCumulative, '0.0002000')
  })

  it('resolves with an empty partial batch when the first voucher fails', async () => {
    const stats = {
      rate: '0.0001',
      vouchersIssued: 0,
      currentCumulative: '0',
      channelId: 'CHAN1',
      openTxHash: null,
    }
    const fakeSession = {
      stats: () => stats,
      stream: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            throw new Error('Voucher request failed: HTTP 500')
          },
        }),
      }),
    }
    const sessions = new Map<string, any>([['CHAN1', fakeSession]])
    const result = await handleStreamSession(
      { channel_id: 'CHAN1', max_messages: 5 },
      baseDeps({ openSessions: sessions }),
    )
    assert.equal(result.isError, true)
    const body = parseResult(result) as any
    assert.equal(body.count, 0)
    assert.equal(body.rate, '0.0001')
    assert.equal(body.spent_this_call, '0.0000000')
    assert.equal(body.total_spent, '0')
    assert.deepEqual(body.messages, [])
  })

  it('closes the generator with return() on the normal path', async () => {
    let returnCalls = 0
    const items = ['msg1', 'msg2', 'msg3']
    let idx = 0
    const iterator = {
      next: async () =>
        idx < items.length
          ? { done: false, value: items[idx++] }
          : { done: true, value: undefined },
      return: async () => {
        returnCalls++
        return { done: true, value: undefined }
      },
    }
    const fakeSession = {
      stats: () => ({
        rate: '0.0001',
        vouchersIssued: idx,
        currentCumulative: ((idx * 1_000) / 1e7).toFixed(7),
        channelId: 'CHAN1',
        openTxHash: null,
      }),
      stream: () => ({ [Symbol.asyncIterator]: () => iterator }),
    }
    const sessions = new Map<string, any>([['CHAN1', fakeSession]])
    await handleStreamSession(
      { channel_id: 'CHAN1', max_messages: 2 },
      baseDeps({ openSessions: sessions }),
    )
    assert.equal(returnCalls, 1)
  })

  it('closes the generator with return() on the error path', async () => {
    let returnCalls = 0
    const iterator = {
      next: async () => {
        throw new Error('local_daily_cap_exceeded')
      },
      return: async () => {
        returnCalls++
        return { done: true, value: undefined }
      },
    }
    const fakeSession = {
      stats: () => ({
        rate: '0.0001',
        vouchersIssued: 0,
        currentCumulative: '0',
        channelId: 'CHAN1',
        openTxHash: null,
      }),
      stream: () => ({ [Symbol.asyncIterator]: () => iterator }),
    }
    const sessions = new Map<string, any>([['CHAN1', fakeSession]])
    await handleStreamSession(
      { channel_id: 'CHAN1', max_messages: 3 },
      baseDeps({ openSessions: sessions }),
    )
    assert.equal(returnCalls, 1)
  })

  it('still works with a generator that has no return() method', async () => {
    const items = ['msg1']
    const fakeSession = makeStreamSession(items)
    const sessions = new Map<string, any>([['CHAN1', fakeSession]])
    const result = await handleStreamSession(
      { channel_id: 'CHAN1', max_messages: 1 },
      baseDeps({ openSessions: sessions }),
    )
    assert.equal(result.isError, undefined)
  })

  for (const invalid of [0, -1, 2.5, 51]) {
    it(`rejects invalid max_messages ${invalid} without calling stream()`, async () => {
      let streamCalls = 0
      const fakeSession = {
        stats: () => ({}),
        stream: () => {
          streamCalls++
          return { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }
        },
      }
      const sessions = new Map<string, any>([['CHAN1', fakeSession]])
      const result = await handleStreamSession(
        { channel_id: 'CHAN1', max_messages: invalid },
        baseDeps({ openSessions: sessions }),
      )
      assert.equal(result.isError, true)
      const body = parseResult(result) as any
      assert.ok(body.error.includes('1 and 50'))
      assert.equal(streamCalls, 0)
    })
  }

  it('accepts max_messages at the upper bound of 50', async () => {
    const items = ['msg1', 'msg2']
    const fakeSession = makeStreamSession(items)
    const sessions = new Map<string, any>([['CHAN1', fakeSession]])
    const result = await handleStreamSession(
      { channel_id: 'CHAN1', max_messages: 50 },
      baseDeps({ openSessions: sessions }),
    )
    assert.equal(result.isError, undefined)
    const body = parseResult(result) as any
    assert.equal(body.count, 2)
  })
})

// ---------------------------------------------------------------------------
// close_session
// ---------------------------------------------------------------------------

describe('handleCloseSession', () => {
  it('returns isError for unknown channel_id', async () => {
    const result = await handleCloseSession({ channel_id: 'MISSING' }, baseDeps())
    assert.equal(result.isError, true)
    const body = parseResult(result) as any
    assert.ok(body.error.includes('No open session'))
  })

  it('closes the session and removes it from openSessions', async () => {
    const fakeSession = {
      close: async () => ({
        closeTxHash: 'CLOSE_TX',
        totalPaid: '0.05',
        vouchersIssued: 5,
      }),
    }
    const sessions = new Map<string, any>([['CHAN1', fakeSession]])
    const result = await handleCloseSession(
      { channel_id: 'CHAN1' },
      baseDeps({ openSessions: sessions }),
    )
    assert.equal(result.isError, undefined)
    const body = parseResult(result) as any
    assert.equal(body.success, true)
    assert.equal(body.close_tx_hash, 'CLOSE_TX')
    assert.equal(body.total_paid, '0.05')
    assert.equal(body.vouchers_issued, 5)
    // Must be evicted
    assert.equal(sessions.has('CHAN1'), false)
  })
})

// ---------------------------------------------------------------------------
// check_balance
// ---------------------------------------------------------------------------

describe('handleCheckBalance', () => {
  const secret = Keypair.random().secret()
  const keypair = Keypair.fromSecret(secret)

  const makeHorizon = (balances: HorizonBalance[]) => (_url: string) => ({
    loadAccount: async (_pk: string) => ({ balances }),
  })

  it('returns XLM native balance when no asset specified', async () => {
    const deps = baseDeps({
      stellarSecret: secret,
      createHorizonServer: makeHorizon([{ asset_type: 'native', balance: '42.0000000' }]),
    })
    const result = await handleCheckBalance({}, deps)
    assert.equal(result.isError, undefined)
    const body = parseResult(result) as any
    assert.equal(body.asset, 'XLM')
    assert.equal(body.balance, '42.0000000')
    assert.equal(body.account, keypair.publicKey())
  })

  it('returns 0 when native balance entry is absent', async () => {
    const deps = baseDeps({
      stellarSecret: secret,
      createHorizonServer: makeHorizon([]),
    })
    const result = await handleCheckBalance({}, deps)
    const body = parseResult(result) as any
    assert.equal(body.balance, '0')
  })

  /** Typed view of a check_balance payload, so these assertions stay off `any`. */
  function balancePayload(result: ToolResult): Record<string, unknown> {
    return JSON.parse(result.content[0]!.text) as Record<string, unknown>
  }

  it('returns the canonical USDC balance when only asset_code is given', async () => {
    // #given an account holding USDC from Circle, this server's network
    const deps = baseDeps({
      stellarSecret: secret,
      createHorizonServer: makeHorizon([
        { asset_code: 'USDC', asset_issuer: USDC_ISSUERS.testnet, balance: '100.00' },
      ]),
    })

    // #when asking for the asset by code alone
    const result = await handleCheckBalance({ asset_code: 'USDC' }, deps)
    const body = balancePayload(result)

    assert.equal(body.asset, 'USDC')
    assert.equal(body.balance, '100.00')
    assert.equal(body.issuer, USDC_ISSUERS.testnet)
  })

  it('ignores a same-coded USDC issued by someone else (issue #567)', async () => {
    // #given a lookalike USDC listed before the real one, as Horizon may return
    const deps = baseDeps({
      stellarSecret: secret,
      createHorizonServer: makeHorizon([
        { asset_code: 'USDC', asset_issuer: 'GDV4RBI44MPBORVOUHDVH34IKYHKGAVHVJFDGZ4BQ2FOCBNLNQIHSB6O', balance: '999999.00' },
        { asset_code: 'USDC', asset_issuer: USDC_ISSUERS.testnet, balance: '100.00' },
      ]),
    })

    // #when asking for USDC without naming an issuer
    const body = balancePayload(await handleCheckBalance({ asset_code: 'USDC' }, deps))

    // #then the canonical issuer's balance is reported, not the lookalike's
    assert.equal(body.balance, '100.00')
    assert.equal(body.issuer, USDC_ISSUERS.testnet)
    assert.ok(
      typeof body.note === 'string' && body.note.includes('asset_issuer'),
      'the answer must say the issuer was defaulted',
    )
  })

  it('returns 0 for USDC when the account only holds a lookalike', async () => {
    const deps = baseDeps({
      stellarSecret: secret,
      createHorizonServer: makeHorizon([
        { asset_code: 'USDC', asset_issuer: 'GDV4RBI44MPBORVOUHDVH34IKYHKGAVHVJFDGZ4BQ2FOCBNLNQIHSB6O', balance: '999999.00' },
      ]),
    })
    const body = balancePayload(await handleCheckBalance({ asset_code: 'USDC' }, deps))

    assert.equal(body.balance, '0')
    assert.equal(body.issuer, USDC_ISSUERS.testnet)
  })

  it('defaults USDC to the mainnet issuer on a mainnet server', async () => {
    const deps = baseDeps({
      stellarSecret: secret,
      stellarNetwork: 'mainnet',
      createHorizonServer: makeHorizon([
        { asset_code: 'USDC', asset_issuer: USDC_ISSUERS.testnet, balance: '10.00' },
        { asset_code: 'USDC', asset_issuer: USDC_ISSUERS.mainnet, balance: '250.00' },
      ]),
    })
    const body = balancePayload(await handleCheckBalance({ asset_code: 'USDC' }, deps))

    assert.equal(body.balance, '250.00')
    assert.equal(body.issuer, USDC_ISSUERS.mainnet)
  })

  it('returns every issuer when a non-USDC code is ambiguous (issue #567)', async () => {
    // #given two unrelated assets that both use the code USD1
    const deps = baseDeps({
      stellarSecret: secret,
      createHorizonServer: makeHorizon([
        { asset_code: 'USD1', asset_issuer: 'ISSUER1', balance: '10.00' },
        { asset_code: 'USD1', asset_issuer: 'ISSUER2', balance: '20.00' },
      ]),
    })

    // #when asking for the code with no issuer
    const body = balancePayload(await handleCheckBalance({ asset_code: 'USD1' }, deps))

    // #then nothing is silently picked: both are shown, each with its issuer
    assert.equal(body.ambiguous, true)
    assert.deepEqual(body.issuers, [
      { issuer: 'ISSUER1', balance: '10.00' },
      { issuer: 'ISSUER2', balance: '20.00' },
    ])
    assert.equal(body.balance, undefined)
  })

  it('returns the single issuer when a non-USDC code is unambiguous', async () => {
    const deps = baseDeps({
      stellarSecret: secret,
      createHorizonServer: makeHorizon([
        { asset_code: 'USD1', asset_issuer: 'ISSUER1', balance: '10.00' },
      ]),
    })
    const body = balancePayload(await handleCheckBalance({ asset_code: 'USD1' }, deps))

    assert.equal(body.ambiguous, undefined)
    assert.equal(body.issuer, 'ISSUER1')
    assert.equal(body.balance, '10.00')
  })

  it('returns 0 when requested asset is not found', async () => {
    const deps = baseDeps({
      stellarSecret: secret,
      createHorizonServer: makeHorizon([]),
    })
    const result = await handleCheckBalance({ asset_code: 'USDC' }, deps)
    const body = parseResult(result) as any
    assert.equal(body.balance, '0')
  })

  it('returns specific asset balance when both asset_code and asset_issuer are provided', async () => {
    // An explicit issuer stays exact — including for a non-canonical USDC, which
    // is the only way to read a lookalike balance on purpose.
    const deps = baseDeps({
      stellarSecret: secret,
      createHorizonServer: makeHorizon([
        { asset_code: 'USDC', asset_issuer: 'ISSUER1', balance: '55.50' },
      ]),
    })
    const result = await handleCheckBalance(
      { asset_code: 'USDC', asset_issuer: 'ISSUER1' },
      deps,
    )
    const body = balancePayload(result)

    assert.equal(body.balance, '55.50')
    assert.equal(body.issuer, 'ISSUER1')
    assert.equal(body.note, undefined)
  })
})

// ---------------------------------------------------------------------------
// list_providers
// ---------------------------------------------------------------------------

describe('handleListProviders', () => {
  it('returns isError when supabase is null', async () => {
    const result = await handleListProviders({}, baseDeps({ supabase: null }))
    assert.equal(result.isError, true)
    const body = parseResult(result) as any
    assert.ok(body.error.includes('SUPABASE_URL'))
  })

  it('returns providers from supabase without filters', async () => {
    const rows = [
      { name: 'ProvA', description: 'desc', network: 'testnet', asset: 'USDC', modes: ['x402'], tags: ['price'], base_url: 'https://a.example.com' },
    ]
    const deps = baseDeps({ supabase: makeSupabase(rows) })
    const result = await handleListProviders({}, deps)
    assert.equal(result.isError, undefined)
    const body = parseResult(result) as any
    assert.equal(body.success, true)
    assert.equal(body.count, 1)
    assert.equal(body.providers[0].name, 'ProvA')
  })

  it('returns isError when supabase reports an error', async () => {
    const deps = baseDeps({ supabase: makeSupabase([], { message: 'DB error' }) })
    const result = await handleListProviders({}, deps)
    assert.equal(result.isError, true)
    const body = parseResult(result) as any
    assert.ok(body.error.includes('DB error'))
  })

  it('returns 0 providers when supabase returns empty array', async () => {
    const deps = baseDeps({ supabase: makeSupabase([]) })
    const result = await handleListProviders({}, deps)
    const body = parseResult(result) as any
    assert.equal(body.count, 0)
    assert.deepEqual(body.providers, [])
  })

  it('applies tag filter (overlaps)', async () => {
    const rows = [
      { name: 'ProvB', description: '', network: 'testnet', asset: 'USDC', modes: ['mpp-charge'], tags: ['dex'], base_url: 'https://b.example.com' },
    ]
    let calledOverlaps = false
    const supabase: HandlerDeps['supabase'] = {
      from: (_t: string) => ({
        select: (_c: string) => ({
          overlaps: (_f: string, _v: unknown) => {
            calledOverlaps = true
            return Promise.resolve({ data: rows, error: null })
          },
          eq: (_f: string, _v: unknown) => ({
            overlaps: (_f2: string, _v2: unknown) => {
              calledOverlaps = true
              return Promise.resolve({ data: rows, error: null })
            },
          }),
        }),
      }),
    }
    const deps = baseDeps({ supabase })
    const result = await handleListProviders({ tags: 'dex,price' }, deps)
    assert.ok(calledOverlaps, 'overlaps() should have been called for tag filtering')
    const body = parseResult(result) as any
    assert.equal(body.providers[0].name, 'ProvB')
  })

  it('defaults the network filter to the server network (issue #566)', async () => {
    // #given a testnet server and an empty registry
    const calls = newSupabaseCalls()
    const deps = baseDeps({ stellarNetwork: 'testnet', supabase: makeSupabase([], null, calls) })

    // #when listing providers without a network argument
    const result = await handleListProviders({}, deps)

    // #then only that network is queried, and the answer says so
    assert.deepEqual(calls.eq, [['network', 'testnet']])
    assert.equal(payload(result).network, 'testnet')
  })

  it('defaults the network filter to mainnet on a mainnet server', async () => {
    const calls = newSupabaseCalls()
    const deps = baseDeps({ stellarNetwork: 'mainnet', supabase: makeSupabase([], null, calls) })
    await handleListProviders({}, deps)
    assert.deepEqual(calls.eq, [['network', 'mainnet']])
  })

  it('honours an explicit network over the server default', async () => {
    const calls = newSupabaseCalls()
    const deps = baseDeps({ stellarNetwork: 'testnet', supabase: makeSupabase([], null, calls) })
    const result = await handleListProviders({ network: 'mainnet' }, deps)
    assert.deepEqual(calls.eq, [['network', 'mainnet']])
    assert.equal(payload(result).network, 'mainnet')
  })

  it('selects explicit columns instead of the whole table', async () => {
    const calls = newSupabaseCalls()
    const deps = baseDeps({ supabase: makeSupabase([], null, calls) })
    await handleListProviders({}, deps)

    assert.ok(!calls.select.includes('*'), `select must not use '*', got ${calls.select}`)
    assert.ok(calls.select.includes('verified'), 'verified has to be selected to be returned')
    assert.ok(calls.select.includes('manifest->asset'), 'assets live in the manifest JSONB')
  })

  it('bounds the query to MAX_PROVIDER_ROWS when no limit is given', async () => {
    const calls = newSupabaseCalls()
    const deps = baseDeps({ supabase: makeSupabase([], null, calls) })
    const result = await handleListProviders({}, deps)

    assert.deepEqual(calls.limit, [MAX_PROVIDER_ROWS])
    assert.equal(payload(result).limit, MAX_PROVIDER_ROWS)
  })

  it('honours a caller-supplied limit', async () => {
    const calls = newSupabaseCalls()
    const deps = baseDeps({ supabase: makeSupabase([], null, calls) })
    const result = await handleListProviders({ limit: 5 }, deps)

    assert.deepEqual(calls.limit, [5])
    assert.equal(payload(result).limit, 5)
  })

  it('rejects a limit outside 1..MAX_PROVIDER_ROWS without querying', async () => {
    for (const limit of [0, -1, 1.5, MAX_PROVIDER_ROWS + 1]) {
      const calls = newSupabaseCalls()
      const deps = baseDeps({ supabase: makeSupabase([], null, calls) })
      const result = await handleListProviders({ limit }, deps)

      assert.equal(result.isError, true, `limit ${limit} must be rejected`)
      assert.equal(calls.select, '', `limit ${limit} must not reach the database`)
    }
  })

  it('orders verified providers first, most recently seen second', async () => {
    const calls = newSupabaseCalls()
    const deps = baseDeps({ supabase: makeSupabase([], null, calls) })
    await handleListProviders({}, deps)

    assert.deepEqual(calls.order, [
      ['verified', { ascending: false }],
      ['last_seen_at', { ascending: false }],
    ])
  })

  it('returns the real assets and the verified flag instead of asset: undefined', async () => {
    // #given a row shaped like the registry query: PostgREST projects
    // manifest->asset onto a top-level key, and `verified` is a real column
    const rows = [
      {
        name: 'ProvA',
        description: 'desc',
        network: 'testnet',
        base_url: 'https://a.example.com',
        modes: ['x402'],
        tags: ['price'],
        verified: true,
        asset: 'USDC',
      },
    ]
    const deps = baseDeps({ supabase: makeSupabase(rows) })

    // #when listing providers
    const provider = firstProvider(await handleListProviders({}, deps))

    // #then the advertised asset and verification state are visible
    assert.deepEqual(provider.assets, ['USDC'])
    assert.equal(provider.asset, 'USDC')
    assert.equal(provider.verified, true)
  })

  it('reads multi-asset providers from the manifest column', async () => {
    // A manifest's `assets` is an AssetConfig[] (asset / asset_contract /
    // modes), not a list of codes, so this is what PostgREST projects.
    const rows = [
      {
        name: 'ProvC',
        description: '',
        network: 'testnet',
        base_url: 'https://c.example.com',
        modes: ['mpp-charge'],
        tags: [],
        verified: false,
        manifest: {
          assets: [
            { asset: 'USDC', asset_contract: 'C...', modes: ['x402'] },
            { asset: 'EURC', asset_contract: 'C...', modes: ['x402'] },
          ],
        },
      },
    ]
    const deps = baseDeps({ supabase: makeSupabase(rows) })
    const result = await handleListProviders({}, deps)

    const provider = firstProvider(result)
    assert.deepEqual(provider.assets, ['USDC', 'EURC'])
    assert.equal(provider.asset, 'USDC')
    assert.equal(provider.verified, false)
  })

  it('marks the result truncated only when the row cap is reached', async () => {
    const rows = Array.from({ length: 2 }, (_unused, i) => ({
      name: `Prov${i}`,
      description: '',
      network: 'testnet',
      base_url: `https://${i}.example.com`,
      modes: ['x402'],
      tags: [],
      verified: false,
      asset: 'USDC',
    }))
    const deps = baseDeps({ supabase: makeSupabase(rows) })

    const partial = payload(await handleListProviders({ limit: 3 }, deps))
    assert.equal(partial.truncated, false)

    const capped = payload(await handleListProviders({ limit: 2 }, deps))
    assert.equal(capped.truncated, true)
  })
})

// ---------------------------------------------------------------------------
// Tool annotations
// ---------------------------------------------------------------------------

describe('TOOLS annotations', () => {
  const SPENDING = ['pay_for_data', 'open_session', 'stream_session', 'close_session']
  const READ_ONLY = ['check_balance', 'list_providers', 'quote_provider', 'get_spend_status']

  it('every tool has annotations', () => {
    for (const tool of TOOLS) {
      assert.ok(tool.annotations, `${tool.name} must have annotations`)
    }
  })

  it('exposes exactly the spending and read-only tools', () => {
    assert.deepEqual(TOOLS.map((t) => t.name).sort(), [...SPENDING, ...READ_ONLY].sort())
  })

  it('the four spending tools are not read-only and are non-idempotent', () => {
    for (const name of SPENDING) {
      const tool = TOOLS.find((t) => t.name === name)
      assert.ok(tool, `${name} must exist`)
      assert.notEqual(tool.annotations?.readOnlyHint, true, `${name} must not be readOnlyHint`)
      assert.equal(tool.annotations?.destructiveHint, true, `${name} destructiveHint`)
      assert.equal(tool.annotations?.idempotentHint, false, `${name} idempotentHint`)
      assert.equal(tool.annotations?.openWorldHint, true, `${name} openWorldHint`)
    }
  })

  it('the four non-spending tools are read-only', () => {
    for (const name of READ_ONLY) {
      const tool = TOOLS.find((t) => t.name === name)
      assert.ok(tool, `${name} must exist`)
      assert.equal(tool.annotations?.readOnlyHint, true, `${name} readOnlyHint`)
    }
  })
})

// ---------------------------------------------------------------------------
// quote_provider
// ---------------------------------------------------------------------------

describe('handleQuoteProvider', () => {
  const QUOTE = {
    modes: ['x402', 'mpp-session'],
    costs: [
      { mode: 'x402', amount: '0.001', per: 'request', asset: 'USDC' },
      { mode: 'mpp-session', amount: '0.0001', per: 'voucher', asset: 'USDC', min_deposit: '0.10' },
    ],
    compliance: { deprecated_modes: ['mpp-charge'], endpoint_deprecated: false },
  }

  function quoteDeps(preflight: (url: string) => Promise<unknown>): HandlerDeps {
    const forbidden = (name: string) => async () => {
      throw new Error(`${name} must not be called by quote_provider`)
    }
    return {
      client: {
        preflight,
        pay: forbidden('pay'),
        openSession: forbidden('openSession'),
        estimateCost: forbidden('estimateCost'),
      } as unknown as HandlerDeps['client'],
      openSessions: new Map(),
      supabase: null,
      stellarSecret: Keypair.random().secret(),
      stellarNetwork: 'testnet',
    }
  }

  it('returns per-mode costs and compliance flags without paying or opening a session', async () => {
    const seen: string[] = []
    const result = await handleQuoteProvider(
      { url: 'https://api.example.com/price' },
      quoteDeps(async (url) => {
        seen.push(url)
        return QUOTE
      }),
    )

    assert.equal(result.isError, undefined)
    assert.deepEqual(seen, ['https://api.example.com/price'])
    const body = payload(result)
    assert.equal(body.success, true)
    assert.deepEqual(body.modes, QUOTE.modes)
    assert.deepEqual(body.costs, QUOTE.costs)
    assert.deepEqual(body.compliance, QUOTE.compliance)
  })

  it('rejects a missing url without calling the client', async () => {
    const result = await handleQuoteProvider(
      {} as unknown as { url: string },
      quoteDeps(async () => {
        throw new Error('preflight must not be called')
      }),
    )
    assert.equal(result.isError, true)
  })
})

// ---------------------------------------------------------------------------
// get_spend_status
// ---------------------------------------------------------------------------

describe('handleGetSpendStatus', () => {
  it('returns the client spend status', async () => {
    const status = {
      asset: 'USDC',
      daily: '1.00',
      spentToday: '0.25',
      remainingToday: '0.75',
      day: '2026-11-22',
    }
    const deps = {
      client: { getSpendStatus: async () => status } as unknown as HandlerDeps['client'],
      openSessions: new Map(),
      supabase: null,
      stellarSecret: Keypair.random().secret(),
      stellarNetwork: 'testnet',
    } satisfies HandlerDeps

    const result = await handleGetSpendStatus(deps)
    assert.equal(result.isError, undefined)
    assert.deepEqual(payload(result), { success: true, ...status })
  })

  it('reflects a committed payment and a rolled-back one (real client)', async () => {
    const { RouteDockClient } = await import('@routedock/routedock')
    const { InMemorySpendStore } = await import('@routedock/routedock')
    const client = new RouteDockClient({
      wallet: Keypair.random(),
      network: 'testnet',
      spendCap: { daily: '1.00', asset: 'USDC' },
      spendStore: new InMemorySpendStore({ warn: false }),
    })
    const internals = client as unknown as {
      _checkAndReserveSpend(a: string, k: string, asset: string): Promise<string>
      _commitSpend(id: string): Promise<void>
      _rollbackSpend(id: string): Promise<void>
    }
    const deps = {
      client,
      openSessions: new Map(),
      supabase: null,
      stellarSecret: Keypair.random().secret(),
      stellarNetwork: 'testnet',
    } satisfies HandlerDeps

    const committed = await internals._checkAndReserveSpend('0.25', 'https://api.example.com', 'USDC')
    await internals._commitSpend(committed)
    const rolledBack = await internals._checkAndReserveSpend('0.40', 'https://api.example.com', 'USDC')
    await internals._rollbackSpend(rolledBack)

    const body = payload(await handleGetSpendStatus(deps))
    assert.equal(body.spentToday, '0.25')
    assert.equal(body.remainingToday, '0.75')
    assert.equal(body.daily, '1.00')
  })
})

// ---------------------------------------------------------------------------
// pay_for_data: method / headers / body
// ---------------------------------------------------------------------------

describe('handlePayForData request options', () => {
  function recordingDeps() {
    const estimateCalls: unknown[] = []
    const payCalls: unknown[] = []
    const client = makeClient({
      estimateCost: (async (_url: string, options?: unknown) => {
        estimateCalls.push(options)
        return estimate('0.001')
      }) as HandlerDeps['client']['estimateCost'],
      pay: (async (_url: string, options?: unknown) => {
        payCalls.push(options)
        return { mode: 'x402' as const, amount: '0.001', txHash: 'TX', timestamp: 1, data: {} }
      }) as HandlerDeps['client']['pay'],
    })
    const deps: HandlerDeps = {
      client,
      openSessions: new Map(),
      supabase: null,
      stellarSecret: Keypair.random().secret(),
      stellarNetwork: 'testnet',
    }
    return { deps, estimateCalls, payCalls }
  }

  const BASE = { url: 'https://api.example.com/infer', max_amount: '0.01' }

  it('passes method, headers and body through as options.request', async () => {
    const { deps, estimateCalls, payCalls } = recordingDeps()
    const result = await handlePayForData(
      {
        ...BASE,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"prompt":"hi"}',
      },
      deps,
    )

    assert.equal(result.isError, undefined)
    const expected = {
      maxAmount: '0.01',
      request: {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"prompt":"hi"}',
      },
    }
    assert.deepEqual(payCalls, [expected])
    assert.deepEqual(estimateCalls, [])
  })

  it('keeps forceMode alongside the request', async () => {
    const { deps, payCalls } = recordingDeps()
    await handlePayForData({ ...BASE, preferred_mode: 'mpp-charge', method: 'POST', body: '{}' }, deps)
    assert.deepEqual(payCalls, [{ maxAmount: '0.01', forceMode: 'mpp-charge', request: { method: 'POST', body: '{}' } }])
  })

  it('passes only the ceiling when no request options are given', async () => {
    const { deps, payCalls } = recordingDeps()
    await handlePayForData(BASE, deps)
    assert.deepEqual(payCalls, [{ maxAmount: '0.01' }])
  })

  for (const name of ['Authorization', 'authorization', 'X-Payment', 'x-payment-signature', 'X-PAYMENT-RESPONSE']) {
    it(`rejects the payment header ${name} without paying`, async () => {
      const { deps, estimateCalls, payCalls } = recordingDeps()
      const result = await handlePayForData(
        { ...BASE, method: 'POST', headers: { [name]: 'secret', 'content-type': 'application/json' } },
        deps,
      )
      assert.equal(result.isError, true)
      assert.match(String(payload(result).error), /not allowed/)
      assert.equal(estimateCalls.length, 0)
      assert.equal(payCalls.length, 0)
    })
  }

  it('rejects an unknown method, non-string header values and non-object headers', async () => {
    const { deps, payCalls } = recordingDeps()
    const badMethod = await handlePayForData({ ...BASE, method: 'TRACE' as never }, deps)
    const badValue = await handlePayForData({ ...BASE, headers: { a: 1 as never } }, deps)
    const badHeaders = await handlePayForData({ ...BASE, headers: ['a'] as never }, deps)
    for (const result of [badMethod, badValue, badHeaders]) assert.equal(result.isError, true)
    assert.equal(payCalls.length, 0)
  })

  it('caps the body at 64 KiB measured in bytes', async () => {
    const { deps, payCalls } = recordingDeps()

    const atLimit = await handlePayForData(
      { ...BASE, method: 'POST', body: 'a'.repeat(MAX_REQUEST_BODY_BYTES) },
      deps,
    )
    assert.equal(atLimit.isError, undefined)

    // 32 769 two-byte characters: under the limit in characters, over it in bytes.
    const multibyte = await handlePayForData(
      { ...BASE, method: 'POST', body: 'é'.repeat(MAX_REQUEST_BODY_BYTES / 2 + 1) },
      deps,
    )
    assert.equal(multibyte.isError, true)
    assert.match(String(payload(multibyte).error), /64 KiB/)
    assert.equal(payCalls.length, 1)
  })

  it('rejects a body on GET or without a method', async () => {
    const { deps, payCalls } = recordingDeps()
    const noMethod = await handlePayForData({ ...BASE, body: '{}' }, deps)
    const get = await handlePayForData({ ...BASE, method: 'GET', body: '{}' }, deps)
    assert.equal(noMethod.isError, true)
    assert.equal(get.isError, true)
    assert.equal(payCalls.length, 0)
  })

  it('declares method, headers and body in the schema', () => {
    const tool = TOOLS.find((t) => t.name === 'pay_for_data')
    const props = (tool?.inputSchema as unknown as { properties: Record<string, { enum?: string[] }> }).properties
    assert.deepEqual(props.method?.enum, ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
    assert.ok(props.headers)
    assert.ok(props.body)
  })
})

// ---------------------------------------------------------------------------
// open_session manifest trust and deposit parsing (issue #825)
// The min_deposit preflight used to be a raw fetch: no timeout, no status
// check, no schema/signature validation and no payee binding, and the deposit
// itself went through parseFloat. These pin the SDK path and exact stroops.
// ---------------------------------------------------------------------------

describe('handleOpenSession manifest trust (#825)', () => {
  it('reports a 404 manifest as a manifest failure, not a JSON syntax error', async () => {
    const realFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response('<html>not found</html>', {
        status: 404,
        headers: { 'content-type': 'text/html' },
      })) as unknown as typeof fetch
    try {
      const result = await handleOpenSession(
        { url: 'https://missing-manifest.example.com', max_rate: '0.01', initial_deposit: '5.0' },
        baseDeps(),
        'secret123',
      )
      assert.equal(result.isError, true)
      const body = parseResult(result) as any
      assert.match(body.error, /manifest/i)
      assert.doesNotMatch(body.error, /Unexpected token|JSON/)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  it('turns a manifest timeout into a tool error instead of hanging', async () => {
    const result = await handleOpenSession(
      { url: 'https://slow-provider.example.com', max_rate: '0.01', initial_deposit: '5.0' },
      baseDeps({
        fetchManifest: async () => {
          throw new RouteDockManifestTimeoutError('manifest fetch timed out after 5000ms')
        },
      }),
      'secret123',
    )
    assert.equal(result.isError, true)
    const body = parseResult(result) as any
    assert.match(body.error, /did not answer in time/)
  })

  it('refuses a deposit that parseFloat would have accepted', async () => {
    for (const bad of ['abc', '1,000', '-5.0']) {
      const result = await handleOpenSession(
        { url: 'https://provider.example.com', max_rate: '0.01', initial_deposit: bad },
        baseDeps(),
        'secret123',
      )
      assert.equal(result.isError, true, `initial_deposit ${JSON.stringify(bad)} must be rejected`)
      const body = parseResult(result) as any
      assert.match(body.error, /positive USDC amount/)
    }
  })

  it('compares deposits in exact stroops, not floats', async () => {
    const manifest = {
      pricing: { 'mpp-session': { min_deposit: '0.3000001' } },
      endpoints: { stream: { method: 'GET', path: '/stream/orderbook' } },
    } as unknown as RouteDockManifest
    const below = await handleOpenSession(
      { url: 'https://provider.example.com', max_rate: '0.01', initial_deposit: '0.3' },
      baseDeps({ fetchManifest: async () => manifest }),
      'secret123',
    )
    assert.equal(below.isError, true, '0.3 is below 0.3000001 in stroops')

    const at = await handleOpenSession(
      { url: 'https://provider.example.com', max_rate: '0.01', initial_deposit: '0.3000001' },
      baseDeps({ fetchManifest: async () => manifest, openSessions: new Map() }),
      'secret123',
    )
    assert.equal(at.isError, undefined)
  })

  it('treats min_deposit "0" as no minimum', async () => {
    const manifest = {
      pricing: { 'mpp-session': { min_deposit: '0' } },
      endpoints: { stream: { method: 'GET', path: '/stream/orderbook' } },
    } as unknown as RouteDockManifest
    const result = await handleOpenSession(
      { url: 'https://provider.example.com', max_rate: '0.01', initial_deposit: '0.0000001' },
      baseDeps({ fetchManifest: async () => manifest, openSessions: new Map() }),
      'secret123',
    )
    assert.equal(result.isError, undefined)
  })

  it('rejects a manifest whose min_deposit cannot be parsed', async () => {
    const manifest = {
      pricing: { 'mpp-session': { min_deposit: 'ten' } },
      endpoints: { stream: { method: 'GET', path: '/stream/orderbook' } },
    } as unknown as RouteDockManifest
    const result = await handleOpenSession(
      { url: 'https://provider.example.com', max_rate: '0.01', initial_deposit: '5.0' },
      baseDeps({ fetchManifest: async () => manifest }),
      'secret123',
    )
    assert.equal(result.isError, true)
    const body = parseResult(result) as any
    assert.match(body.error, /malformed min_deposit/)
  })
})
