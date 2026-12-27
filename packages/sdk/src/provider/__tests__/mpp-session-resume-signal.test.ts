/**
 * mpp-session resume signal on Express and Fastify (#811).
 *
 * A session flagged orphaned can still take another verified voucher: the
 * agent's connection dropped, it retried, and the same channel paid again.
 * Before this fix `commit()` cleared `orphanFlagged` silently, so the app never
 * learned the session was live again and the SessionReconciler closed a channel
 * the agent was still using. `commit()` now reports the transition once through
 * `onSessionResumed`, whose amount/reason describe what had flagged it.
 *
 * Runs against real http.createServer / fastify.listen sockets, like
 * mpp-session-orphan-close.test.ts — light-my-request does not emit Node's real
 * close semantics, so `inject` cannot produce a connection-closed flag.
 */

import { mock, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import express from 'express'
import type { Request, Response as ExpressResponse } from 'express'
import Fastify from 'fastify'
import { Keypair } from '@stellar/stellar-sdk'
import type { SupabaseClient } from '@supabase/supabase-js'
import { Credential, Challenge } from 'mppx'
import type { Method } from 'mppx'
import type { RouteDockManifest } from '../../types.js'

const payeeKeypair = Keypair.random()
const commitKeypair = Keypair.random()

const ASSET_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
const CHANNEL_CONTRACT = 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH'

/** Short enough that a test can wait out one idle window. */
const SHORT_IDLE_TIMEOUT_MS = 60
/** Long enough that a fast request never trips the idle timer by accident. */
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000

mock.module('@stellar/mpp/channel/server', {
  namedExports: {
    Store: {
      memory: () => {
        const m = new Map<string, unknown>()
        return {
          async get(k: string) { return m.get(k) },
          async put(k: string, v: unknown) { m.set(k, v) },
          async delete(k: string) { m.delete(k) },
          update(k: string, fn: (v: unknown) => unknown) { m.set(k, fn(m.get(k))) },
        }
      },
    },
    close: async () => 'mock-close-tx-hash',
    stellar: {
      channel: (opts: { channel: string; store: { put(key: string, value: unknown): Promise<void> } }): Method.AnyServer =>
        ({
          name: 'stellar',
          intent: 'channel',
          verify: async ({
            credential,
          }: {
            credential: { payload?: { signature?: unknown; amount?: unknown } }
          }) => {
            await opts.store.put(`stellar:channel:cumulative:${opts.channel}`, {
              amount: credential?.payload?.amount,
            })
            return { status: 'success' }
          },
        }) as unknown as Method.AnyServer,
    },
  },
})

const actualMppxServer = await import('mppx/server')
mock.module('mppx/server', {
  namedExports: {
    ...actualMppxServer,
    Mppx: {
      create: (config: { methods: Method.AnyServer[] }) => {
        const channelMethod = config.methods[0]!
        return {
          channel:
            (_opts: { amount: string; description?: string }) =>
            async (request: globalThis.Request) => {
              const auth = request.headers.get('authorization')
              if (!auth) return { status: 402, challenge: buildChallengeResponse() }
              let credential
              try {
                credential = Credential.deserialize(auth)
              } catch {
                return { status: 402, challenge: buildChallengeResponse() }
              }
              try {
                await channelMethod.verify({ credential, request: {} } as Parameters<
                  Method.AnyServer['verify']
                >[0])
                return { status: 200 }
              } catch {
                return { status: 402, challenge: buildChallengeResponse() }
              }
            },
        }
      },
    },
  },
})

function buildChallengeResponse(): Response {
  const challenge = Challenge.from({
    id: 'test-challenge-id',
    realm: 'test-realm',
    method: 'stellar',
    intent: 'channel',
    request: {},
  })
  return new Response('Payment Required', {
    status: 402,
    headers: { 'www-authenticate': Challenge.serialize(challenge) },
  })
}

function buildVoucherHeader(payload: { amount: string; signature: string }): string {
  const challenge = Challenge.from({
    id: 'test-challenge-id',
    realm: 'test-realm',
    method: 'stellar',
    intent: 'channel',
    request: {},
  })
  const credential = Credential.from({ challenge, payload })
  return Credential.serialize(credential)
}

const { routedock } = await import('../routedockMiddleware.js')
const { routedockFastify } = await import('../fastify.js')
const { reconcileAbandonedSessions } = await import('../SessionReconciler.js')

const manifest: RouteDockManifest = {
  routedock: '1.0',
  name: 'Resume Signal Test',
  description: 'Unit test provider',
  modes: ['mpp-session'],
  network: 'testnet',
  asset: 'USDC',
  asset_contract: ASSET_CONTRACT,
  payee: payeeKeypair.publicKey(),
  pricing: {
    'mpp-session': {
      rate: '0.0001',
      per: 'voucher',
      channel_factory: CHANNEL_CONTRACT,
      min_deposit: '0.10',
      refund_waiting_period_ledgers: 17280,
    },
  },
  endpoints: { price: { method: 'GET', path: '/price' } },
  tags: ['test'],
}

type Orphan = { cumulativeAmount: string; voucherCount: number; reason: string }
type Resumed = { channelId: string; cumulativeAmount: string; voucherCount: number; reason: string }

interface Signals {
  orphans: Orphan[]
  resumes: Resumed[]
}

interface ExtraHooks {
  onOrphaned?: (channelId: string, info: Orphan) => Promise<void>
  onSessionResumed?: (channelId: string, info: Resumed) => Promise<void>
  onCallbackError?: (error: unknown, callback: string) => void
  /** Defaults to DEFAULT_IDLE_TIMEOUT_MS; the idle-timeout test shortens it. */
  idleTimeoutMs?: number
}

const providerOpts = (signals: Signals, extra: ExtraHooks = {}) =>
  ({
    asset: 'USDC',
    assetContract: ASSET_CONTRACT,
    payee: payeeKeypair.publicKey(),
    network: 'testnet',
    payeeSecretKey: payeeKeypair.secret(),
    commitmentPublicKey: commitKeypair.publicKey(),
    manifest,
    modes: ['mpp-session'],
    pricing: { 'mpp-session': { rate: '0.0001', channelFactory: CHANNEL_CONTRACT } },
    idleTimeoutMs: extra.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    onOrphaned: async (channelId: string, info: Orphan) => {
      signals.orphans.push(info)
      await extra.onOrphaned?.(channelId, info)
    },
    onSessionResumed: async (channelId: string, info: Resumed) => {
      signals.resumes.push({ ...info, channelId })
      await extra.onSessionResumed?.(channelId, info)
    },
    ...(extra.onCallbackError ? { onCallbackError: extra.onCallbackError } : {}),
    onSettled: async () => {},
  }) as never

interface Harness extends Signals {
  url: string
  callbackErrors: Array<{ error: unknown; callback: string }>
  /** Resolves once the route handler has started a response that is held open. */
  held: Promise<void>
  /** Make the next /price response stay open after writing its first chunk. */
  holdNext: () => void
  /** A first voucher that opens the session, then let it go idle. */
  openAndGoIdle: () => Promise<void>
  close: () => Promise<void>
}

function holdState() {
  let hold = false
  const open: Array<() => void> = []
  let onHeld: () => void = () => {}
  let held = new Promise<void>((r) => { onHeld = r })
  return {
    shouldHold: () => { const h = hold; hold = false; return h },
    registerRelease: (fn: () => void) => { open.push(fn); onHeld() },
    holdNext: () => { hold = true; held = new Promise<void>((r) => { onHeld = r }) },
    getHeld: () => held,
    releaseAll: () => { while (open.length) open.pop()!() },
  }
}

const settle = () => new Promise((r) => setTimeout(r, 120))

/** Records callback errors the SDK reports instead of swallowing them. */
function withErrorSink(
  extra: ExtraHooks,
  sink: Array<{ error: unknown; callback: string }>,
): ExtraHooks {
  return {
    ...extra,
    onCallbackError: (error, callback) => {
      sink.push({ error, callback })
      extra.onCallbackError?.(error, callback)
    },
  }
}

async function voucher(url: string, amount: string, signature: string): Promise<void> {
  const res = await fetch(`${url}/price`, {
    headers: { authorization: buildVoucherHeader({ amount, signature }) },
  })
  assert.equal(res.status, 200)
  await res.text()
  await settle()
}

async function makeExpress(extra: ExtraHooks = {}): Promise<Harness> {
  const signals: Signals = { orphans: [], resumes: [] }
  const callbackErrors: Array<{ error: unknown; callback: string }> = []
  const hs = holdState()
  const app = express()
  app.use(routedock(providerOpts(signals, withErrorSink(extra, callbackErrors))))
  app.get('/price', (_req: Request, res: ExpressResponse) => {
    if (hs.shouldHold()) {
      res.write('partial')
      hs.registerRelease(() => res.end())
      return
    }
    res.json({ price: '42' })
  })
  const server: Server = createServer(app)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  const url = `http://127.0.0.1:${port}`
  return {
    get orphans() { return signals.orphans },
    get resumes() { return signals.resumes },
    callbackErrors,
    url,
    get held() { return hs.getHeld() },
    holdNext: hs.holdNext,
    openAndGoIdle: async () => {
      await voucher(url, '1000', 'ab'.repeat(64))
      // One idle window plus slack for the flagging callback.
      await new Promise((r) => setTimeout(r, SHORT_IDLE_TIMEOUT_MS * 6))
    },
    close: async () => {
      hs.releaseAll()
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    },
  }
}

async function makeFastify(extra: ExtraHooks = {}): Promise<Harness> {
  const signals: Signals = { orphans: [], resumes: [] }
  const callbackErrors: Array<{ error: unknown; callback: string }> = []
  const hs = holdState()
  const fastify = Fastify()
  await fastify.register(routedockFastify(providerOpts(signals, withErrorSink(extra, callbackErrors))))
  fastify.get('/price', async (_request, reply) => {
    if (hs.shouldHold()) {
      reply.hijack()
      reply.raw.writeHead(200)
      reply.raw.write('partial')
      hs.registerRelease(() => reply.raw.end())
      return reply
    }
    return { price: '42' }
  })
  const url = await fastify.listen({ port: 0, host: '127.0.0.1' })
  return {
    get orphans() { return signals.orphans },
    get resumes() { return signals.resumes },
    callbackErrors,
    url,
    get held() { return hs.getHeld() },
    holdNext: hs.holdNext,
    openAndGoIdle: async () => {
      await voucher(url, '1000', 'ab'.repeat(64))
      await new Promise((r) => setTimeout(r, SHORT_IDLE_TIMEOUT_MS * 6))
    },
    close: async () => {
      hs.releaseAll()
      fastify.server.closeAllConnections()
      await fastify.close()
    },
  }
}

for (const [name, make] of [['Express', makeExpress], ['Fastify', makeFastify]] as const) {
  describe(`${name} mpp-session resume signal (#811)`, () => {
    it('a voucher after a connection-closed flag fires onSessionResumed once', async () => {
      const h = await make()
      try {
        await voucher(h.url, '1000', 'ab'.repeat(64))
        assert.deepEqual(h.orphans, [])

        // Response cut off mid-body: the request's voucher was committed, then
        // the session was flagged orphaned.
        h.holdNext()
        const ac = new AbortController()
        const pending = fetch(`${h.url}/price`, {
          headers: { authorization: buildVoucherHeader({ amount: '2000', signature: 'cd'.repeat(64) }) },
          signal: ac.signal,
        }).then((r) => r.text()).catch(() => undefined)
        await h.held
        ac.abort()
        await pending
        await settle()
        assert.equal(h.orphans.length, 1)
        assert.equal((h.orphans as Orphan[])[0]?.reason, 'connection-closed')
        assert.deepEqual(h.resumes, [])

        // The agent reconnects and pays again on the same channel.
        await voucher(h.url, '3000', 'ef'.repeat(64))

        assert.equal(h.resumes.length, 1, 'onSessionResumed must fire exactly once')
        const resumed = (h.resumes as Resumed[])[0]!
        assert.equal(resumed.channelId, CHANNEL_CONTRACT)
        assert.equal(resumed.cumulativeAmount, '0.0003000')
        assert.equal(resumed.voucherCount, 3)
        assert.equal(resumed.reason, 'connection-closed')

        // A further voucher is a plain commit — the flag was already cleared.
        await voucher(h.url, '4000', 'aa'.repeat(64))
        assert.equal(h.resumes.length, 1, 'onSessionResumed must not re-fire')
      } finally {
        await h.close()
      }
    })

    it('a voucher after an idle timeout resumes with reason idle-timeout', async () => {
      const h = await make({ idleTimeoutMs: SHORT_IDLE_TIMEOUT_MS })
      try {
        await h.openAndGoIdle()
        assert.equal(h.orphans.length, 1)
        assert.equal(h.orphans[0]?.reason, 'idle-timeout')

        await voucher(h.url, '2000', 'cd'.repeat(64))

        assert.equal(h.resumes.length, 1)
        const resumed = (h.resumes as Resumed[])[0]!
        assert.equal(resumed.cumulativeAmount, '0.0002000')
        assert.equal(resumed.voucherCount, 2)
        assert.equal(resumed.reason, 'idle-timeout')
      } finally {
        await h.close()
      }
    })

    it('a throwing onSessionResumed handler does not fail the paid request', async () => {
      const h = await make({
        idleTimeoutMs: SHORT_IDLE_TIMEOUT_MS,
        onSessionResumed: async () => {
          throw new Error('app callback exploded')
        },
      })
      try {
        await h.openAndGoIdle()
        const res = await fetch(`${h.url}/price`, {
          headers: { authorization: buildVoucherHeader({ amount: '2000', signature: 'cd'.repeat(64) }) },
        })
        assert.equal(res.status, 200)
        await res.text()

        assert.equal(h.callbackErrors.length, 1)
        assert.equal(h.callbackErrors[0]?.callback, 'onSessionResumed')
        assert.equal(h.resumes.length, 1)
      } finally {
        await h.close()
      }
    })

    it('voucher -> idle flag -> voucher -> reconcileAbandonedSessions never calls channelClose', async () => {
      const rows: Array<Record<string, unknown>> = [
        {
          channel_id: CHANNEL_CONTRACT,
          channel_contract: CHANNEL_CONTRACT,
          cumulative_amount: '0.0001000',
          last_signature: 'ab'.repeat(64),
          settlement_tx_hash: null,
          network: 'testnet',
          payee: payeeKeypair.publicKey(),
          status: 'open',
          reconcile_attempts: 1,
          updated_at: new Date(Date.now() - 60 * 60_000).toISOString(),
        },
      ]

      const supabase = {
        from: (table: string) => {
          if (table !== 'sessions') throw new Error(`unexpected table: ${table}`)
          return {
            select: () => {
              const filters: Array<(row: Record<string, unknown>) => boolean> = []
              const query = {
                eq: (field: string, value: unknown) => {
                  filters.push((row) => row[field] === value)
                  return query
                },
                is: (field: string, value: unknown) => {
                  filters.push((row) => (row[field] ?? null) === value)
                  return query
                },
                not: (field: string, _op: string, value: unknown) => {
                  filters.push((row) => (row[field] ?? null) !== value)
                  return query
                },
                order: () => query,
                limit: (cap: number) =>
                  Promise.resolve({
                    data: rows.filter((row) => filters.every((f) => f(row))).slice(0, cap),
                    error: null,
                  }),
              }
              return query
            },
          }
        },
      } as unknown as SupabaseClient

      const h = await make({
        idleTimeoutMs: SHORT_IDLE_TIMEOUT_MS,
        onOrphaned: async (channelId) => {
          const row = rows.find((r) => r.channel_id === channelId)
          if (row && row.status === 'open') {
            row.status = 'closing'
            row.updated_at = new Date().toISOString()
          }
        },
        onSessionResumed: async (channelId) => {
          const row = rows.find((r) => r.channel_id === channelId)
          if (row && row.status === 'closing') {
            row.status = 'open'
            row.reconcile_attempts = 0
            row.updated_at = new Date().toISOString()
          }
        },
      })
      try {
        // 1. Voucher opens the session, then idle timer flags it closing.
        await h.openAndGoIdle()
        assert.equal(h.orphans.length, 1)
        assert.equal(rows[0]!.status, 'closing')

        // 2. A second voucher resumes the session and returns the row to open.
        // Don't call voucher()'s 120ms settle() here because SHORT_IDLE_TIMEOUT_MS is 60ms.
        const resumeRes = await fetch(`${h.url}/price`, {
          headers: { authorization: buildVoucherHeader({ amount: '2000', signature: 'cd'.repeat(64) }) },
        })
        assert.equal(resumeRes.status, 200)
        await resumeRes.text()
        assert.equal(h.resumes.length, 1)
        assert.equal(rows[0]!.status, 'open')
        assert.equal(rows[0]!.reconcile_attempts, 0)

        // 3. Reconciler runs over the same sessions table — channelClose must never fire.
        let closeCalls = 0
        const stats = await reconcileAbandonedSessions({
          supabase,
          network: 'testnet',
          payeeSecretKey: payeeKeypair.secret(),
          minIdleMs: 30 * 60_000,
          channelClose: async () => {
            closeCalls++
            return 'unexpected-close-tx'
          },
        })

        assert.equal(closeCalls, 0)
        assert.equal(stats.orphanedCount, 0)
        assert.equal(rows[0]!.status, 'open')
      } finally {
        await h.close()
      }
    })
  })
}
