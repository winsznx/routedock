/**
 * Unit tests for MppChargeClient — the client half of charge mode.
 *
 * Mirrors the pattern used in session-ws.test.ts: mock mppx/client and
 * @stellar/mpp/charge/client before importing the SUT so the fee/charge
 * flow can be exercised without touching the network.
 */
import { mock, describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { Keypair } from '@stellar/stellar-sdk'
import { Receipt } from 'mppx'
import type { RouteDockManifest } from '../../types.js'
import {
  RouteDockManifestError,
  RouteDockPaymentRejectedError,
  RouteDockSignatureError,
  RouteDockNetworkError,
  RouteDockFacilitatorError,
  RouteDockPolicyRejectError,
} from '../../errors.js'

// ── Scripted mppx layer ──────────────────────────────────────────────────────

type ChallengeRequest = {
  amount: string
  currency: string
  recipient: string
  methodDetails?: { network?: unknown }
}

interface MppxScript {
  /** HTTP status returned by mppx.fetch */
  fetchStatus?: number
  /** JSON body of a non-200 response (default `{ error: 'fail' }`) */
  rejectBody?: unknown
  /** If true, mppx.fetch rejects with a network error */
  fetchRejects?: boolean
  /** If true, mppx.fetch returns a 200 non-JSON response */
  fetchNonJson?: boolean
  /** Custom error thrown by mppx.fetch */
  fetchError?: Error
  /** Payment-Receipt header value set on successful responses */
  receiptHeader?: string
  /** If set, fake mppx.fetch calls onChallenge with this request first */
  challenge?: ChallengeRequest
  /** HTTP status returned by mppx.rawFetch (retried paid requests) */
  rawFetchStatus?: number
}

let mppxScript: MppxScript = {}

let capturedOnChallenge:
  | ((
      challenge: { request: Record<string, unknown> },
      helpers: { createCredential: () => Promise<string> },
    ) => Promise<string | undefined>)
  | undefined

let createCalls = 0
let createCredentialCalls = 0
const rawFetchAuthHeaders: Array<string | undefined> = []

function resetFakeState(): void {
  mppxScript = {}
  capturedOnChallenge = undefined
  createCalls = 0
  createCredentialCalls = 0
  rawFetchAuthHeaders.length = 0
}

function response(
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

interface CapturedFetch {
  url: string
  method?: string
  headers: Headers
  body?: string
}

/** Every mppx.fetch call, with its request resolved for assertions. */
let capturedFetches: CapturedFetch[] = []

const fakeMppx = {
  fetch: async (url: string, init?: RequestInit): Promise<Response> => {
    const body = init?.body === undefined ? undefined : await new Response(init.body).text()
    capturedFetches.push({
      url: String(url),
      headers: new Headers(init?.headers),
      ...(init?.method ? { method: init.method } : {}),
      ...(body !== undefined ? { body } : {}),
    })
    if (mppxScript.fetchError) {
      throw mppxScript.fetchError
    }
    if (mppxScript.fetchRejects) {
      throw new TypeError('fetch failed')
    }
    if (mppxScript.fetchNonJson) {
      return new Response('<html>proxy error</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    }
    if (mppxScript.challenge && capturedOnChallenge) {
      // Simulate a 402: mppx parses the challenge, then calls onChallenge.
      await capturedOnChallenge({ request: mppxScript.challenge }, {
        createCredential: async () => {
          createCredentialCalls++
          return 'Payment fake-credential'
        },
      })
    }
    const status = mppxScript.fetchStatus ?? 200
    if (status !== 200) return response(mppxScript.rejectBody ?? { error: 'fail' }, status)
    return response(
      { ok: true },
      200,
      mppxScript.receiptHeader ? { 'Payment-Receipt': mppxScript.receiptHeader } : {},
    )
  },
  rawFetch: async (_url: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers)
    rawFetchAuthHeaders.push(headers.get('Authorization') ?? undefined)
    const status = mppxScript.rawFetchStatus ?? mppxScript.fetchStatus ?? 200
    return status === 200 ? response({ ok: true }, 200) : response(mppxScript.rejectBody ?? { error: 'fail' }, status)
  },
}

mock.module('mppx/client', {
  namedExports: {
    Mppx: {
      create: (opts: { methods: unknown[]; onChallenge?: typeof capturedOnChallenge }) => {
        createCalls++
        if (opts.onChallenge) capturedOnChallenge = opts.onChallenge
        return fakeMppx
      },
    },
  },
})

mock.module('@stellar/mpp/charge/client', {
  namedExports: {
    stellar: {
      charge: () => ({
        name: 'stellar/charge',
        intent: 'charge',
      }),
    },
  },
})

const { MppChargeClient } = await import('../MppChargeClient.js')

// ── Fixtures ──────────────────────────────────────────────────────────────────

const ASSET_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const TX_HASH_ABC123 = 'TX_HASH_ABC123'
const PAYEE = Keypair.random()

function receiptHeader(reference: string): string {
  return Receipt.serialize(
    Receipt.from({
      method: 'stellar',
      reference,
      status: 'success',
      timestamp: new Date().toISOString(),
    }),
  )
}

function buildManifest(): RouteDockManifest {
  return {
    routedock: '1.0',
    name: 'Charge Test Provider',
    description: 'MppChargeClient unit test',
    modes: ['mpp-charge'],
    network: 'testnet',
    asset: 'USDC',
    asset_contract: ASSET_CONTRACT,
    payee: PAYEE.publicKey(),
    pricing: {
      'mpp-charge': { amount: '0.0008', per: 'request' },
    },
    endpoints: { price: { method: 'GET', path: '/price' } },
    tags: ['test'],
  }
}

function matchingChallenge(overrides: Partial<ChallengeRequest> = {}): ChallengeRequest {
  return {
    amount: '8000',
    currency: ASSET_CONTRACT,
    recipient: PAYEE.publicKey(),
    methodDetails: { network: 'stellar:testnet' },
    ...overrides,
  }
}

beforeEach(resetFakeState)

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('MppChargeClient — success path', () => {
  it('returns a paid PaymentResult with mode "mpp-charge" after a 402 challenge', async () => {
    mppxScript = { fetchStatus: 200, challenge: matchingChallenge() }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    const result = await client.pay('https://provider.test/price', buildManifest())
    assert.equal(result.mode, 'mpp-charge')
    assert.equal(result.amount, '0.0008')
    assert.equal(result.paid, true)
    assert.deepEqual(result.data, { ok: true })
    assert.equal(typeof result.timestamp, 'number')
  })

  it('reads txHash from a valid Payment-Receipt header', async () => {
    mppxScript = {
      fetchStatus: 200,
      challenge: matchingChallenge(),
      receiptHeader: receiptHeader(TX_HASH_ABC123),
    }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    const result = await client.pay('https://provider.test/price', buildManifest())
    assert.equal(result.txHash, TX_HASH_ABC123)
    assert.deepEqual(result.data, { ok: true })
  })

  it('returns null txHash on a paid request when the receipt header is missing', async () => {
    mppxScript = { fetchStatus: 200, challenge: matchingChallenge() }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    const result = await client.pay('https://provider.test/price', buildManifest())
    assert.equal(result.amount, '0.0008')
    assert.equal(result.txHash, null)
    assert.deepEqual(result.data, { ok: true })
  })

  it('returns null txHash on a paid request when the receipt header is malformed', async () => {
    mppxScript = {
      fetchStatus: 200,
      challenge: matchingChallenge(),
      receiptHeader: 'not-valid-base64url',
    }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    const result = await client.pay('https://provider.test/price', buildManifest())
    assert.equal(result.txHash, null)
    assert.deepEqual(result.data, { ok: true })
  })
})

describe('MppChargeClient — unchallenged 2xx is not a payment (#817)', () => {
  it('reports amount "0" and no txHash when no 402 challenge was issued', async () => {
    mppxScript = { fetchStatus: 200 }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    const result = await client.pay('https://provider.test/price', buildManifest())

    assert.equal(result.amount, '0')
    assert.equal(result.txHash, null)
    assert.equal(result.paid, false)
    assert.equal(result.mode, 'mpp-charge')
    assert.deepEqual(result.data, { ok: true })
    // Nothing was signed: the charge manifest price must not be reported as
    // spent, or RouteDockClient charges the caps for a free response.
    assert.equal(createCredentialCalls, 0)
  })

  it('does not report the manifest price even when the 2xx carries a receipt header', async () => {
    mppxScript = { fetchStatus: 200, receiptHeader: receiptHeader(TX_HASH_ABC123) }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    const result = await client.pay('https://provider.test/price', buildManifest())

    // Nothing was signed, so the receipt header must not surface as a txHash,
    // paid is false, and the manifest price is not charged against the caps.
    assert.equal(result.amount, '0')
    assert.equal(result.txHash, null)
    assert.equal(result.paid, false)
  })
})

describe('MppChargeClient — request passthrough', () => {
  it('sends the caller POST method, headers and body to the payment-aware fetch', async () => {
    mppxScript = { fetchStatus: 200 }
    capturedFetches = []
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    const body = JSON.stringify({ prompt: 'hello' })

    const result = await client.pay('https://provider.test/infer', buildManifest(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-trace-id': 'trace-1' },
      body,
    })

    assert.deepEqual(result.data, { ok: true })
    assert.equal(capturedFetches.length, 1)
    const [call] = capturedFetches
    assert.equal(call!.url, 'https://provider.test/infer')
    assert.equal(call!.method, 'POST')
    assert.equal(call!.headers.get('content-type'), 'application/json')
    assert.equal(call!.headers.get('x-trace-id'), 'trace-1')
    assert.equal(call!.body, body)
  })

  it('defaults to GET with no body when no request is supplied', async () => {
    mppxScript = { fetchStatus: 200 }
    capturedFetches = []
    const client = new MppChargeClient(Keypair.random(), 'testnet')

    await client.pay('https://provider.test/price', buildManifest())

    assert.equal(capturedFetches[0]!.method, 'GET')
    assert.equal(capturedFetches[0]!.body, undefined)
  })
})

describe('MppChargeClient — manifest validation', () => {
  it('throws RouteDockManifestError when mpp-charge pricing is missing', async () => {
    const manifest = buildManifest()
    delete manifest.pricing['mpp-charge']
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    await assert.rejects(
      () => client.pay('https://provider.test/price', manifest),
      (err: unknown) =>
        err instanceof Error && /manifest\.pricing\.mpp-charge missing/.test(err.message),
    )
  })
})

describe('MppChargeClient — network errors', () => {
  it('wraps fetch rejection as RouteDockNetworkError', async () => {
    mppxScript = { fetchRejects: true }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    await assert.rejects(
      () => client.pay('https://provider.test/price', buildManifest()),
      (err: unknown) => {
        assert.ok(err instanceof RouteDockNetworkError)
        assert.equal(err.code, 'NETWORK')
        assert.equal(err.retryable, true)
        assert.ok(/MPP charge request/i.test(err.message))
        return true
      },
    )
  })

  it('wraps plain error as RouteDockSignatureError (retryable === false) and does not retry', async () => {
    let callCount = 0
    const signingError = new Error('bad challenge')
    const originalFetch = fakeMppx.fetch
    fakeMppx.fetch = async () => {
      callCount++
      throw signingError
    }
    try {
      const client = new MppChargeClient(Keypair.random(), 'testnet', {
        maxAttempts: 3,
        baseDelayMs: 1,
        maxDelayMs: 5,
      })
      await assert.rejects(
        () => client.pay('https://provider.test/price', buildManifest()),
        (err: unknown) => {
          assert.ok(err instanceof RouteDockSignatureError)
          assert.equal(err.retryable, false)
          assert.equal(err.code, 'SIGNATURE')
          assert.equal(err.cause, signingError)
          assert.ok(err.message.includes('MPP charge request: Error: bad challenge'))
          return true
        },
      )
      assert.equal(callCount, 1, 'mppx.fetch must be called exactly once (no retries)')
    } finally {
      fakeMppx.fetch = originalFetch
    }
  })
})

describe('MppChargeClient — HTTP errors', () => {
  it('throws RouteDockFacilitatorError for 5xx status', async () => {
    mppxScript = { fetchStatus: 500 }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    await assert.rejects(
      () => client.pay('https://provider.test/price', buildManifest()),
      (err: unknown) => {
        const e = err as { status?: number }
        return e.status === 500
      },
    )
  })

  it('throws RouteDockFacilitatorError for 429 status', async () => {
    mppxScript = { fetchStatus: 429 }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    await assert.rejects(
      () => client.pay('https://provider.test/price', buildManifest()),
      (err: unknown) => {
        const e = err as { status?: number }
        return e.status === 429
      },
    )
  })

  it('throws RouteDockPaymentRejectedError for 4xx status (non-retryable), not a manifest error', async () => {
    mppxScript = { fetchStatus: 400 }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    await assert.rejects(
      () => client.pay('https://provider.test/price', buildManifest()),
      (err: unknown) =>
        err instanceof RouteDockPaymentRejectedError &&
        !(err instanceof RouteDockManifestError) &&
        err.status === 400 &&
        err.retryable === false &&
        /MPP charge failed: HTTP 400/.test(err.message),
    )
  })

  for (const status of [401, 402]) {
    it(`surfaces the provider's reason when the paid request is rejected with ${status} (#558)`, async () => {
      mppxScript = {
        fetchStatus: status,
        rejectBody: { error: 'Payment verification failed', reason: 'credential_expired' },
      }
      const client = new MppChargeClient(Keypair.random(), 'testnet')
      await assert.rejects(
        () => client.pay('https://provider.test/price', buildManifest()),
        (err: unknown) => {
          assert.ok(err instanceof RouteDockPaymentRejectedError, String(err))
          assert.equal(err.code, 'PAYMENT_REJECTED')
          assert.equal(err.status, status)
          assert.equal(err.reason, 'credential_expired')
          assert.equal(err.providerError, 'Payment verification failed')
          assert.match(err.message, new RegExp(`MPP charge failed: HTTP ${status}`))
          assert.match(err.message, /credential_expired/)
          return true
        },
      )
    })
  }

  it('keeps the status-only message when the rejection body has no reason', async () => {
    mppxScript = { fetchStatus: 401, rejectBody: [] }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    await assert.rejects(
      () => client.pay('https://provider.test/price', buildManifest()),
      (err: unknown) =>
        err instanceof RouteDockPaymentRejectedError &&
        err.reason === undefined &&
        err.message === 'MPP charge failed: HTTP 401',
    )
  })

  it('returns raw text when 200 response body is not JSON', async () => {
    mppxScript = { fetchNonJson: true }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    const result = await client.pay('https://provider.test/price', buildManifest())
    assert.equal(result.data, '<html>proxy error</html>')
    assert.equal(result.contentType, 'text/html')
  })
})

describe('MppChargeClient — retry policy', () => {
  it('retries on retryable error with a retry policy', async () => {
    let attempts = 0
    mppxScript = {}
    const originalFetch = fakeMppx.fetch
    fakeMppx.fetch = async (url: string, init?: RequestInit) => {
      attempts++
      if (attempts < 3) {
        throw new TypeError('transient failure')
      }
      return originalFetch(url, init)
    }
    try {
      const client = new MppChargeClient(Keypair.random(), 'testnet', {
        maxAttempts: 3,
        baseDelayMs: 1,
        maxDelayMs: 5,
      })
      const result = await client.pay('https://provider.test/price', buildManifest())
      assert.equal(result.mode, 'mpp-charge')
      assert.ok(attempts >= 3, `expected at least 3 attempts, got ${attempts}`)
    } finally {
      fakeMppx.fetch = originalFetch
    }
  })
})

// ── #386: create the credential at most once per pay() ───────────────────────

describe('MppChargeClient — signs once per pay()', () => {
  it('always 500: creates one credential and reuses it via rawFetch on every retry', async () => {
    mppxScript = { challenge: matchingChallenge(), fetchStatus: 500, rawFetchStatus: 500 }
    const client = new MppChargeClient(Keypair.random(), 'testnet', {
      baseDelayMs: 1,
      maxDelayMs: 5,
    })
    await assert.rejects(
      () => client.pay('https://provider.test/price', buildManifest()),
      (err: unknown) => {
        const e = err as { status?: number }
        return e.status === 500
      },
    )
    assert.equal(createCalls, 1, 'Mppx.create is called once per pay()')
    assert.equal(createCredentialCalls, 1, 'the credential is created once')
    assert.equal(rawFetchAuthHeaders.length, 3, 'retries 2-4 go through rawFetch')
    for (const auth of rawFetchAuthHeaders) {
      assert.equal(auth, rawFetchAuthHeaders[0])
      assert.ok(auth, 'each rawFetch carries the cached Authorization header')
    }
  })

  it('a retried paid request returning 402 rejects without a second credential', async () => {
    mppxScript = { challenge: matchingChallenge(), fetchStatus: 500, rawFetchStatus: 402 }
    const client = new MppChargeClient(Keypair.random(), 'testnet', {
      baseDelayMs: 1,
      maxDelayMs: 5,
    })
    await assert.rejects(
      () => client.pay('https://provider.test/price', buildManifest()),
      (err: unknown) =>
        err instanceof RouteDockPaymentRejectedError &&
        err.status === 402 &&
        /MPP charge failed: HTTP 402/.test(err.message),
    )
    assert.equal(createCredentialCalls, 1)
    assert.equal(rawFetchAuthHeaders.length, 1)
  })

  it('reports the amount actually signed, not the manifest price', async () => {
    mppxScript = { challenge: matchingChallenge({ amount: '5000' }), fetchStatus: 200 }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    const result = await client.pay('https://provider.test/price', buildManifest())
    assert.equal(result.amount, '0.0005')
  })
})

// ── #389: bind the unsigned challenge to the signed manifest ─────────────────

describe('MppChargeClient — challenge validation', () => {
  it('passes onChallenge to Mppx.create and accepts a matching challenge', async () => {
    mppxScript = { challenge: matchingChallenge(), fetchStatus: 200 }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    const result = await client.pay('https://provider.test/price', buildManifest())
    assert.equal(result.mode, 'mpp-charge')
    assert.equal(createCredentialCalls, 1)
  })

  it('rejects an inflated amount without creating a credential', async () => {
    mppxScript = { challenge: matchingChallenge({ amount: '8000000000' }), fetchStatus: 200 }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    await assert.rejects(
      () => client.pay('https://provider.test/price', buildManifest()),
      (err: unknown) => {
        assert.ok(err instanceof RouteDockPolicyRejectError)
        assert.equal(err.reason, 'challenge_amount_exceeds_manifest')
        return true
      },
    )
    assert.equal(createCredentialCalls, 0)
  })

  it('rejects a swapped recipient without creating a credential', async () => {
    mppxScript = {
      challenge: matchingChallenge({ recipient: Keypair.random().publicKey() }),
      fetchStatus: 200,
    }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    await assert.rejects(
      () => client.pay('https://provider.test/price', buildManifest()),
      (err: unknown) => {
        assert.ok(err instanceof RouteDockPolicyRejectError)
        assert.equal(err.reason, 'challenge_payee_mismatch')
        return true
      },
    )
    assert.equal(createCredentialCalls, 0)
  })

  it('rejects a swapped currency without creating a credential', async () => {
    mppxScript = { challenge: matchingChallenge({ currency: PAYEE.publicKey() }), fetchStatus: 200 }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    await assert.rejects(
      () => client.pay('https://provider.test/price', buildManifest()),
      (err: unknown) => {
        assert.ok(err instanceof RouteDockPolicyRejectError)
        assert.equal(err.reason, 'challenge_asset_mismatch')
        return true
      },
    )
    assert.equal(createCredentialCalls, 0)
  })

  it('rejects a mismatched methodDetails.network without creating a credential', async () => {
    mppxScript = {
      challenge: matchingChallenge({ methodDetails: { network: 'stellar:pubnet' } }),
      fetchStatus: 200,
    }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    await assert.rejects(
      () => client.pay('https://provider.test/price', buildManifest()),
      (err: unknown) => {
        assert.ok(err instanceof RouteDockPolicyRejectError)
        assert.equal(err.reason, 'challenge_network_mismatch')
        return true
      },
    )
    assert.equal(createCredentialCalls, 0)
  })
})

describe('MppChargeClient — caller ceiling', () => {
  it('refuses a within-manifest challenge above maxAmount before creating a credential', async () => {
    // #given: 0.0006 is within the manifest price but exceeds the caller's 0.0005.
    mppxScript = { challenge: matchingChallenge({ amount: '6000' }) }
    const client = new MppChargeClient(Keypair.random(), 'testnet')

    // #when / #then: the callback fails before the signing helper runs.
    await assert.rejects(
      client.pay('https://provider.test/price', buildManifest(), undefined, '0.0005'),
      (error: unknown) => error instanceof RouteDockPolicyRejectError && error.reason === 'max_amount_exceeded',
    )
    assert.equal(createCredentialCalls, 0)
    assert.equal(rawFetchAuthHeaders.length, 0)
  })

  it('creates a credential when the challenge equals maxAmount exactly', async () => {
    mppxScript = { challenge: matchingChallenge() }
    const client = new MppChargeClient(Keypair.random(), 'testnet')
    const result = await client.pay('https://provider.test/price', buildManifest(), undefined, '0.0008000')
    assert.equal(createCredentialCalls, 1)
    assert.equal(result.amount, '0.0008')
  })
})
