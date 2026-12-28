import { assertProviderConfig } from './internal/assertProviderConfig.js'
import type { MiddlewareHandler } from 'hono'
import { Keypair } from '@stellar/stellar-sdk'
import { ExactStellarScheme as ExactStellarServerScheme } from '@x402/stellar/exact/server'
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server'
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http'
import type { Network as X402Network } from '@x402/core/types'
import { stellar as mppChannel, close as channelClose, Store } from '@stellar/mpp/channel/server'
import { Mppx } from 'mppx/server'
import type { RouteDockManifest, PaymentMode } from '../types.js'
import { signManifest } from '../manifest/sign.js'
import { resolvePayee } from '../internal/payee.js'
import { usdcToUnits } from '../internal/usdc.js'
import { extractPayerAddress } from './payer.js'
import { createLocalFacilitator } from './internal/localFacilitator.js'
import { resolveLogger, type RouteDockLogger } from '../internal/logger.js'
import {
  channelAuthorizer,
  onVerifiedCredential,
  withTypedChannelErrors,
  type ChannelVerifyCredential,
} from './mppCompatibility.js'
import type { Method } from 'mppx'
import {
  type ChannelStore,
  type OrphanedSessionInfo,
  type SessionResumedInfo,
} from './MppSessionHandler.js'
import { base64ToUtf8, hexToBytes } from './encoding.js'
import {
  InMemorySeenTxStore,
  paymentIdempotencyKey,
  checkSettlementReplay,
  recordSettlement,
  type SeenTxStore,
} from './SeenTxStore.js'
import { resolveAssetContract } from '../internal/assetUtils.js'
import { RouteDockManifestError } from '../errors.js'
import { readSettleResult } from '../internal/settleResult.js'
import { recordSessionSettlement } from './internal/vaultSettlement.js'
import { createLocalX402Settler, type LocalSettlementRetry } from './internal/x402LocalSettlement.js'
import { createSponsoredCharge, type SponsoredCharge } from './internal/sponsoredCharge.js'
import { withAccount } from './internal/accountQueue.js'
import { queueChannelSubmissions } from './internal/channelSubmissions.js'
import { isChannelAlreadyClosed } from '../internal/channelCloseErrors.js'
import {
  readStoredCumulative,
  resolveSessionDelete,
  voucherRecordKey as buildVoucherRecordKey,
} from './internal/sessionClose.js'
import { filterReplayHeaders, pickPaymentHeaders } from './internal/paymentHeaders.js'
import {
  resolveVaultSettlementConfig,
  type VaultSettlementConfig,
} from '../internal/vaultConfig.js'

type Network = 'testnet' | 'mainnet'

const CAIP2: Record<Network, X402Network> = {
  testnet: 'stellar:testnet',
  mainnet: 'stellar:pubnet',
}

const OZ_FACILITATOR_URL = 'https://channels.openzeppelin.com/x402'

export interface RouteDockHonoOptions {
  modes: PaymentMode[]
  pricing: {
    x402?: string
    'mpp-charge'?: string
    'mpp-session'?: { rate: string; channelFactory: string }
    /** WebSocket transport variant of mpp-session — same channel, WS streaming */
    'mpp-session-ws'?: { rate: string; channelFactory: string }
  }
  asset?: string
  assetContract?: string
  payee: string
  network: Network
  payeeSecretKey: string
  facilitatorApiKey?: string
  commitmentPublicKey?: string
  manifest: RouteDockManifest
  onSettled?: (txHash: string, amount: string, mode: string, payer: string | null) => Promise<void>
  onSessionOpen?: (channelId: string, payer: string | null) => Promise<void>
  onVoucher?: (channelId: string, voucherIndex: number, cumulativeAmount: string, signature: string) => Promise<void>
  onCallbackError?: (err: unknown, cbName: string) => void
  /**
   * Called when an mpp-session connection aborts or goes idle before a clean
   * close. Persist the session as `closing` for the SessionReconciler.
   */
  onOrphaned?: (channelId: string, info: OrphanedSessionInfo) => Promise<void>
  /**
   * Called once when an mpp-session that was flagged orphaned serves another
   * verified voucher. Move the persisted row from `closing` back to `open`
   * here so the reconciler leaves the live session alone.
   */
  onSessionResumed?: (channelId: string, info: SessionResumedInfo) => Promise<void>
  /** Idle timeout (ms) after which an mpp-session is flagged orphaned. */
  idleTimeoutMs?: number
  /**
   * Idempotency store guarding against duplicate settlement when an agent
   * retries the same payment. Defaults to a per-handler in-memory store.
   */
  seenTxStore?: SeenTxStore
  /**
   * Persistent store backing mpp-session channel state and handler state.
   * Defaults to an in-memory store per handler; supply a durable store (e.g.
   * Durable Object storage) so voucher tracking survives isolate eviction.
   */
  sessionStore?: Store.Store | undefined
  /** Log sink for internal error paths. Defaults to a console-backed logger. */
  logger?: RouteDockLogger
  /**
   * Record `session_settled` on the agent vault after each clean mpp-session
   * close. `contract` is the vault's C... id; `rpcUrl` overrides the default
   * Soroban RPC endpoint for the configured network. The vault authorizes
   * the record with the payee's own key, so no admin secret is ever held.
   */
  vaultSettlement?: VaultSettlementConfig
  /**
   * Receives background promises (currently the vault settlement record) so
   * the runtime keeps the request alive until they finish — pass
   * `ctx.waitUntil` on Cloudflare Workers. Without it, settlement still runs
   * but the runtime may evict the isolate before it completes.
   */
  waitUntil?: (promise: Promise<unknown>) => void
  /**
   * Secret keys of funded accounts that submit x402 and mpp-charge
   * settlements and pay their fees (#834). Payments still go to the manifest
   * payee. Each account settles one payment per ledger, so N accounts settle
   * up to N payments per ledger. Defaults to the payee key. On Workers,
   * isolates cannot share the in-memory queue, so configure about twice as
   * many signers as isolates settling at once (see the README).
   */
  settlementSigners?: readonly string[]
  /** Retry and queue timing for settlement submission. Defaults suit Stellar ledgers. */
  settlementRetry?: LocalSettlementRetry
}

/** The settlement signer secrets, defaulting to the payee key. */
function settlementSignerSecrets(opts: RouteDockHonoOptions): readonly string[] {
  return opts.settlementSigners && opts.settlementSigners.length > 0
    ? opts.settlementSigners
    : [opts.payeeSecretKey]
}

function createX402HonoHandler(opts: RouteDockHonoOptions): MiddlewareHandler {
  const caip2 = CAIP2[opts.network]
  const x402Price = opts.pricing.x402!
  const logger = resolveLogger(opts.logger)
  const seenTxStore = opts.seenTxStore ?? new InMemorySeenTxStore({ logger })

  const useOzFacilitator = opts.network === 'mainnet' && opts.facilitatorApiKey

  // Local settlement goes through the process-wide account queue (#834).
  const settler = createLocalX402Settler(
    opts.network,
    caip2,
    settlementSignerSecrets(opts),
    opts.settlementRetry,
  )
  // Shared with the other adapter: accepts agent-vault (C...) payers (#831).
  const localFacilitator = createLocalFacilitator([signer])

  let ozServer: x402ResourceServer | null = null
  if (useOzFacilitator) {
    const apiKey = opts.facilitatorApiKey!
    const facilitator = new HTTPFacilitatorClient({
      url: OZ_FACILITATOR_URL,
      createAuthHeaders: async () => ({
        verify: { Authorization: `Bearer ${apiKey}` },
        settle: { Authorization: `Bearer ${apiKey}` },
        supported: { Authorization: `Bearer ${apiKey}` },
      }),
    })
    ozServer = new x402ResourceServer(facilitator)
    ozServer.register(caip2, new ExactStellarServerScheme())
  }

  const amountInBaseUnits = String(usdcToUnits(x402Price))

  return async (c, next) => {
    try {
      const endpoint = c.req.path
      const assetContract = resolveAssetContract(
        opts.manifest,
        'x402',
        endpoint,
        opts.assetContract,
      )
      const requirements = {
        scheme: 'exact' as const,
        network: caip2,
        asset: assetContract,
        amount: amountInBaseUnits,
        payTo: resolvePayee(opts.manifest, 'x402'),
        maxTimeoutSeconds: 60,
        extra: {
          areFeesSponsored: true,
          ...(useOzFacilitator ? {} : { facilitatorAddresses: [...settler.addresses] }),
        },
      }

      // Shared unpaid/failed-settlement response: it always carries the same
      // payment requirements header an unpaid request would, so the agent can
      // retry, and never an X-Payment-Response header. It is defined here
      // because the requirements depend on the asset contract resolved for this
      // request's endpoint.
      const respondPaymentRequired = async (error: string, reason?: string) => {
        if (ozServer) {
          const resourceInfo = {
            url: c.req.url,
            description: opts.manifest.name,
          }
          const paymentRequired = await ozServer.createPaymentRequiredResponse(
            [requirements],
            resourceInfo,
          )
          c.header('X-Payment-Requirements', encodePaymentRequiredHeader(paymentRequired))
        } else {
          const x402Response = {
            x402Version: 2,
            resource: { url: c.req.url, description: opts.manifest.name },
            accepts: [requirements],
          }
          c.header('X-Payment-Requirements', encodePaymentRequiredHeader(x402Response))
        }
        return c.json({ error, ...(reason ? { reason } : {}) }, 402)
      }

      const paymentHeader = c.req.header('payment-signature') ?? c.req.header('x-payment')

      if (!paymentHeader) {
        return respondPaymentRequired('Payment Required')
      }

      // Idempotency: a retry of an already-settled payment replays the cached
      // settlement response instead of settling (and billing) a second time.
      // The key is scoped to this route so a payment settled elsewhere can
      // never replay here, and replays are capped + time-bounded.
      const idempotencyKey = await paymentIdempotencyKey(
        (name) => c.req.header(name),
        {
          method: c.req.method,
          path: c.req.path,
          amount: requirements.amount,
          payTo: requirements.payTo,
        },
      )
      if (idempotencyKey) {
        const replayCheck = await checkSettlementReplay(seenTxStore, idempotencyKey)
        if (replayCheck.kind === 'spent') {
          return c.json({ error: 'Payment already used' }, 402)
        }
        if (replayCheck.kind === 'replay') {
          if (replayCheck.record.headers) {
            for (const [k, val] of Object.entries(replayCheck.record.headers)) {
              c.header(k, val)
            }
          }
          await next()
          return
        }
      }

      const payload = decodePaymentSignatureHeader(paymentHeader)
      let txHash: string | null = null
      let paymentResponseHeader: string | undefined
      // Extract payer public key from the x402 Stellar payload.
      let payerAddress: string | null = null
      try {
        const creds = (
          payload as unknown as {
            authorization?: { credentials?: Array<{ publicKey?: string }> }
          }
        ).authorization?.credentials
        const key = Array.isArray(creds) ? creds[0]?.publicKey : undefined
        payerAddress = extractPayerAddress(key)
      } catch {
        // non-fatal
      }

      if (ozServer) {
        const settleResult = await ozServer.settlePayment(payload, requirements)
        const outcome = readSettleResult(settleResult)
        if (!outcome.ok) {
          return respondPaymentRequired('Payment settlement failed', outcome.reason)
        }
        txHash = outcome.txHash
        paymentResponseHeader = encodePaymentResponseHeader(
          settleResult as Parameters<typeof encodePaymentResponseHeader>[0],
        )
        c.header('X-Payment-Response', paymentResponseHeader)
      } else {
        const verifyResult = await settler.verify(payload, requirements)
        if (!verifyResult.isValid) {
          // Same shape as a settlement failure: 402 + fresh requirements + reason,
          // so a protocol-following client can retry or report why it was refused.
          return respondPaymentRequired(
            'Payment verification failed',
            (verifyResult as { invalidReason?: string }).invalidReason,
          )
        }
        const settled = await settler.settle(payload, requirements)
        if (settled.kind === 'busy') {
          // The payment is valid but no settlement account could take it.
          // Nothing reached the chain, so the client can resend the same
          // signed payment; a 402 would tell it the payment was refused.
          logger('warn', '[x402] settlement deferred: accounts busy', { reason: settled.reason })
          c.header('Retry-After', String(settled.retryAfterSeconds))
          return c.json({ error: 'Payment settlement temporarily unavailable', reason: settled.reason }, 503)
        }
        const settleResult = settled.result
        const outcome = readSettleResult(settleResult)
        if (!outcome.ok) {
          return respondPaymentRequired('Payment settlement failed', outcome.reason)
        }
        txHash = outcome.txHash
        paymentResponseHeader = encodePaymentResponseHeader(
          settleResult as Parameters<typeof encodePaymentResponseHeader>[0],
        )
        c.header('X-Payment-Response', paymentResponseHeader)
      }

      // Record the settlement so a retry of this exact payment is deduped.
      if (idempotencyKey) {
        const headers: Record<string, string> = {}
        if (paymentResponseHeader) headers['X-Payment-Response'] = paymentResponseHeader
        await recordSettlement(
          seenTxStore,
          idempotencyKey,
          { txHash, headers, createdAt: Date.now() },
          { logger, label: '[x402]', onCallbackError: opts.onCallbackError },
        )
      }

      if (txHash && opts.onSettled) {
        Promise.resolve().then(() => opts.onSettled!(txHash!, x402Price, 'x402', payerAddress)).catch(err => {
          logger('error', '[x402] onSettled callback error', { error: err })
          opts.onCallbackError?.(err, 'onSettled')
        })
      }

      await next()
    } catch (err) {
      if (err instanceof RouteDockManifestError) {
        throw err
      }
      logger('error', '[x402] Settlement error', { error: err })
      return c.json({ error: 'Payment settlement failed' }, 500)
    }
  }
}

function createMppChargeHonoHandler(opts: RouteDockHonoOptions): MiddlewareHandler {
  const networkId = CAIP2[opts.network] as 'stellar:testnet' | 'stellar:pubnet'
  const chargePrice = opts.pricing['mpp-charge']!
  const recipient = resolvePayee(opts.manifest, 'mpp-charge')
  const logger = resolveLogger(opts.logger)
  const seenTxStore = opts.seenTxStore ?? new InMemorySeenTxStore({ logger })

  const mppxInstances = new Map<string, { mppx: unknown; charge: SponsoredCharge }>()
  function getMppx(contract: string) {
    let instance = mppxInstances.get(contract)
    if (!instance) {
      // Submissions queue per fee-payer account, shared with every other
      // handler in the isolate (#834).
      const charge = createSponsoredCharge({
        recipient,
        currency: contract,
        network: networkId,
        accountNetwork: opts.network,
        signerSecrets: settlementSignerSecrets(opts),
        ...(opts.settlementRetry ? { retry: opts.settlementRetry } : {}),
      })
      instance = {
        mppx: Mppx.create({ secretKey: opts.payeeSecretKey, methods: [charge.method] }),
        charge,
      }
      mppxInstances.set(contract, instance)
    }
    return instance
  }

  return async (c, next) => {
    try {
      const endpoint = c.req.path
      const assetContract = resolveAssetContract(
        opts.manifest,
        'mpp-charge',
        endpoint,
        opts.assetContract,
      )
      const { mppx, charge } = getMppx(assetContract)
      // Extract payer public key from the mppx Payment authorization header.
      let payerAddress: string | null = null
      try {
        const authHeader = c.req.header('authorization')
        if (authHeader?.startsWith('Payment ')) {
          const credPart = authHeader
            .replace(/^Payment\s+/, '')
            .split(',')
            .find((p) => p.trim().startsWith('credential='))
          if (credPart) {
            const b64 = credPart.split('=').slice(1).join('=').replace(/^"|"$/g, '')
            const credJson = base64ToUtf8(b64)
            const cred = JSON.parse(credJson) as {
              sender?: string
              payload?: { sender?: string; from?: string }
            }
            const key = cred.sender ?? cred.payload?.sender ?? cred.payload?.from
            payerAddress = extractPayerAddress(key)
          }
        }
      } catch {
        // non-fatal
      }

      // Idempotency: a retry of an already-settled charge replays the cached
      // receipt headers instead of settling (and billing) a second time. The
      // key is scoped to this route and replays are capped + time-bounded.
      const idempotencyKey = await paymentIdempotencyKey(
        (name) => c.req.header(name),
        {
          method: c.req.method,
          path: c.req.path,
          amount: chargePrice,
          payTo: recipient,
        },
      )
      if (idempotencyKey) {
        const replayCheck = await checkSettlementReplay(seenTxStore, idempotencyKey)
        if (replayCheck.kind === 'spent') {
          return c.json({ error: 'Payment already used' }, 402)
        }
        if (replayCheck.kind === 'replay') {
          for (const [k, val] of Object.entries(filterReplayHeaders(replayCheck.record.headers))) {
            c.header(k, val)
          }
          await next()
          return
        }
      }

      const handler = (
        mppx as unknown as {
          'stellar/charge': (o: {
            amount: string
            currency: string
            recipient: string
            description?: string
          }) => (input: globalThis.Request) => Promise<{
            status: 402 | 200
            challenge?: globalThis.Response
            withReceipt?: (r: globalThis.Response) => globalThis.Response
          }>
        }
      )['stellar/charge']

      const result = await handler({
        amount: chargePrice,
        currency: assetContract,
        recipient,
        description: opts.manifest.name,
      })(c.req.raw)

      if (result.status === 402) {
        const retryAfter = charge.takeBusy(c.req.header('authorization'))
        if (retryAfter !== undefined) {
          // Valid charge, but no settlement account could submit it and
          // nothing reached the chain: ask the client to resend it.
          logger('warn', '[mpp-charge] settlement deferred: accounts busy')
          c.header('Retry-After', String(retryAfter))
          return c.json({ error: 'Payment settlement temporarily unavailable' }, 503)
        }
        const challenge = result.challenge!
        const headers: Record<string, string> = {}
        challenge.headers.forEach((v: string, k: string) => { headers[k] = v })
        return new Response(await challenge.text(), { status: 402, headers })
      }

      // Copy only the payment headers: the placeholder Response carries a
      // Content-Type that would override the route's own (#830).
      const receipt = result.withReceipt!(new Response(null))
      const receiptHeaders = pickPaymentHeaders(receipt.headers)
      for (const [k, v] of Object.entries(receiptHeaders)) c.header(k, v)

      const receiptHeader = receiptHeaders['payment-receipt']
      let reference: string | undefined
      if (receiptHeader) {
        try {
          const parsed = JSON.parse(base64ToUtf8(receiptHeader)) as { reference?: string }
          reference = parsed.reference
        } catch {
          // non-fatal — receipt is opaque/unparseable
        }
      }

      // Record the settlement so a retry of this exact charge is deduped.
      if (idempotencyKey) {
        await recordSettlement(
          seenTxStore,
          idempotencyKey,
          { txHash: reference ?? null, headers: receiptHeaders, createdAt: Date.now() },
          { logger, label: '[mpp-charge]', onCallbackError: opts.onCallbackError },
        )
      }

      if (reference && opts.onSettled) {
        Promise.resolve().then(() => opts.onSettled!(reference!, chargePrice, 'mpp-charge', payerAddress)).catch(err => {
          logger('error', '[mpp-charge] onSettled callback error', { error: err })
          opts.onCallbackError?.(err, 'onSettled')
        })
      }

      await next()
    } catch (err) {
      if (err instanceof RouteDockManifestError) {
        throw err
      }
      logger('error', '[mpp-charge] Settlement error', { error: err })
      return c.json({ error: 'Payment settlement failed' }, 500)
    }
  }
}

/**
 * Context key set by the mpp-session-ws middleware after a request's payment
 * credential has been verified, so the app's WebSocket upgrade route can
 * refuse to upgrade unauthenticated handshakes.
 */
export const MPP_SESSION_WS_VERIFIED = 'routedock.mppSessionWs.verified'

/**
 * True when the routedockHono mpp-session-ws middleware verified the
 * handshake request's Payment credential (see {@link MPP_SESSION_WS_VERIFIED}).
 * WebSocket upgrade routes should refuse to upgrade when this is false.
 */
export function mppSessionWsVerified(c: { get: (key: string) => unknown }): boolean {
  return c.get(MPP_SESSION_WS_VERIFIED) === true
}

/** Contexts the shared session state is invoked with (subset of hono's Context). */
interface DeleteContext {
  req: { json(): Promise<unknown> }
  json: (data: unknown, status?: number) => Response
}
interface SignalContext {
  req: { raw: { signal?: AbortSignal; method: string } }
  env?: unknown
}

/** Abort listener scoped to one verified request. */
interface AbortGuard {
  /** Call once the downstream handler has produced `c.res`. */
  trackResponse(c: { res: Response }): void
  /** Stop listening: this request can no longer flag the session. */
  detach(): void
}

/** The parts of Node's `ServerResponse` the abort guard reads. */
interface NodeOutgoing {
  writableFinished: boolean
  once(event: 'finish', listener: () => void): unknown
  off(event: 'finish', listener: () => void): unknown
}

/** `@hono/node-server` exposes the Node response as `c.env.outgoing`. */
function nodeOutgoing(env: unknown): NodeOutgoing | undefined {
  const outgoing = (env as { outgoing?: Partial<NodeOutgoing> } | undefined)?.outgoing
  return typeof outgoing?.writableFinished === 'boolean' &&
    typeof outgoing.once === 'function' &&
    typeof outgoing.off === 'function'
    ? (outgoing as NodeOutgoing)
    : undefined
}

/**
 * Pass `body` through unchanged, calling `onSettled` once the source has been
 * read to the end (or has failed on the server side). A consumer `cancel` is
 * deliberately not treated as settled: that is a disconnect, and the abort
 * listener must still be attached when the signal fires.
 */
function trackBody(
  body: ReadableStream<Uint8Array>,
  onSettled: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (done) {
            onSettled()
            controller.close()
          } else {
            controller.enqueue(value)
          }
        } catch (err) {
          onSettled()
          controller.error(err)
        }
      },
      cancel(reason) {
        return reader.cancel(reason)
      },
    },
    // No read-ahead, so "read to the end" reflects what the runtime consumed.
    { highWaterMark: 0 },
  )
}

/**
 * Mutable per-channel session state shared by the mpp-session and
 * mpp-session-ws handlers. Extracted so a provider advertising both transports
 * (same channel factory) verifies vouchers against ONE store and closes the
 * channel with the combined cumulative — two independent stores would let a
 * DELETE close see only the vouchers of whichever handler received it.
 */
interface MppSessionHandlerState {
  /** mppx server instance (channel method) used for voucher verification. */
  mppx: unknown
  /** Handle a DELETE channel-close request; returns the HTTP response. */
  handleDelete(c: DeleteContext): Promise<Response>
  /** Arm the connection-closed orphan guard for this request only. */
  armAbortGuard(c: SignalContext): AbortGuard
}

/** The last verified voucher: amount, its signature, and the payer it named. */
interface VerifiedVoucherRecord {
  amount: bigint
  signature: string
  payer: string | null
}

function createMppSessionHandlerState(
  opts: RouteDockHonoOptions,
  sessionPricing: { rate: string; channelFactory: string },
  reportMode: 'mpp-session' | 'mpp-session-ws',
): MppSessionHandlerState {
  const networkId = CAIP2[opts.network] as 'stellar:testnet' | 'stellar:pubnet'
  const payeeKeypair = Keypair.fromSecret(opts.payeeSecretKey)
  const logger = resolveLogger(opts.logger)
  const voucherRecordKey = buildVoucherRecordKey(sessionPricing.channelFactory)
  // Kept after a clean close, and deliberately NOT cleared by the DELETE
  // reset, so a retried close replays the settlement this handler already
  // broadcast instead of closing the channel twice (#819).
  const closeRecordKey = `routedock:session:close:${sessionPricing.channelFactory}`

  const innerStore = opts.sessionStore ?? Store.memory()
  // The last voucher mppx actually verified — amount, its signature, and the
  // payer it named. Only `commit` (called after a successful verify) may set
  // this; nothing derived from an unverified header may reach it.
  let record: VerifiedVoucherRecord | null = null
  let voucherCount = 0
  let sessionOpened = false
  let orphanFlagged = false
  // Why `orphanFlagged` was set, reported back on the resume signal.
  let orphanFlagReason: 'connection-closed' | 'idle-timeout' = 'idle-timeout'
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let settledCleanly = false
  let abortListenerArmed = false
  // The settlement this handler already broadcast, kept across the DELETE
  // reset so a retried close replays the same hash instead of closing twice (#819).
  let closedRecord: { closeTxHash: string; amount: bigint; closedAt: number } | null = null

  function clearIdleTimer(): void {
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  function armIdleTimer(): void {
    if (!opts.idleTimeoutMs) return
    clearIdleTimer()
    idleTimer = setTimeout(() => {
      void flagOrphan('idle-timeout')
    }, opts.idleTimeoutMs)
    // `unref` exists on Node's Timeout but not the Web `number` handle — call it
    // defensively so the timer never keeps a Node process alive.
    const maybeUnref = idleTimer as unknown as { unref?: () => void }
    if (typeof maybeUnref.unref === 'function') maybeUnref.unref()
  }

  // `record` lives only in this instance's memory. A Durable Object (or any
  // other host that can evict and recreate this closure between requests)
  // loses it even though `commit` persisted it to `innerStore` — so any path
  // that reads `record` must first try to reload it from the store. Never
  // overwrites an in-memory record that is already set.
  async function loadPersistedRecord(): Promise<VerifiedVoucherRecord | null> {
    if (record) return record
    try {
      const stored = (await innerStore.get(voucherRecordKey)) as
        | {
            amount?: string
            signature?: string
            payer?: string | null
            voucherCount?: number
            sessionOpened?: boolean
          }
        | undefined
      if (!stored || typeof stored.amount !== 'string' || typeof stored.signature !== 'string') {
        return null
      }
      record = { amount: BigInt(stored.amount), signature: stored.signature, payer: stored.payer ?? null }
      if (typeof stored.voucherCount === 'number') {
        voucherCount = stored.voucherCount
      }
      if (typeof stored.sessionOpened === 'boolean') {
        sessionOpened = stored.sessionOpened
      } else if (record !== null) {
        sessionOpened = true
      }
    } catch {
      // Corrupt or unreadable persisted record — proceed as though there is none.
      return null
    }
    return record
  }

  // The settlement this handler already broadcast, read back so a repeated
  // DELETE replays it instead of closing the channel a second time (#819).
  async function loadClosedRecord(): Promise<{ closeTxHash: string; amount: bigint; closedAt: number } | null> {
    if (closedRecord) return closedRecord
    try {
      const stored = (await innerStore.get(closeRecordKey)) as
        | { closeTxHash?: unknown; amount?: unknown; closedAt?: unknown }
        | undefined
      if (!stored || typeof stored.closeTxHash !== 'string' || typeof stored.amount !== 'string') {
        return null
      }
      closedRecord = {
        closeTxHash: stored.closeTxHash,
        amount: BigInt(stored.amount),
        closedAt: typeof stored.closedAt === 'number' ? stored.closedAt : 0,
      }
    } catch {
      // Unreadable close record: treat as not closed rather than failing the DELETE.
      return null
    }
    return closedRecord
  }

  // Flag an open-but-unsettled session for the reconciler. Idempotent.
  async function flagOrphan(reason: 'connection-closed' | 'idle-timeout'): Promise<void> {
    await loadPersistedRecord()
    if (!sessionOpened || settledCleanly || orphanFlagged) return
    orphanFlagged = true
    orphanFlagReason = reason
    abortListenerArmed = false
    clearIdleTimer()

    const cumulativeAmount = record ? (Number(record.amount) / 1e7).toFixed(7) : '0.0000000'
    if (opts.onOrphaned) {
      try {
        await opts.onOrphaned(sessionPricing.channelFactory, {
          cumulativeAmount,
          lastSignature: record?.signature ?? '',
          voucherCount,
          reason,
        })
      } catch (err) {
        logger('error', '[mpp-session] onOrphaned handler failed', { error: err })
      }
    }
  }

  const wrappedStore: ChannelStore = {
    async get(key: string) { return innerStore.get(key) },
    async put(key: string, value: unknown) { return innerStore.put(key, value) },
    async delete(key: string) { return innerStore.delete(key) },
    async update(key: string, fn: (prev: unknown) => unknown) {
      const storeWithUpdate = innerStore as Partial<ChannelStore>
      if (typeof storeWithUpdate.update === 'function') {
        return storeWithUpdate.update(key, fn)
      }
      throw new Error('Store does not support atomic update operations')
    },
  }

  // Called only after mppx has verified a credential — never before. Commits
  // the verified amount/signature/payer as the new record, then runs the
  // bookkeeping (voucher count, idle timer, onSessionOpen/onVoucher) that used
  // to run inside the store's `put`, before the caller knew verification had
  // actually succeeded.
  async function commit(credential: ChannelVerifyCredential): Promise<void> {
    await loadPersistedRecord()
    const payload = credential.payload
    if (typeof payload?.amount !== 'string' || typeof payload.signature !== 'string') return
    let amount: bigint
    try {
      amount = BigInt(payload.amount)
    } catch {
      return
    }
    // A late/duplicate commit can't roll the signature back to an earlier amount.
    if (record && amount < record.amount) return

    const payer = record?.payer ?? extractPayerAddress(credential.source)
    record = { amount, signature: payload.signature, payer }

    voucherCount++
    // Voucher activity — this session is alive again.
    //
    // A verified voucher on a flagged session means the agent came back: clear
    // the flag and tell the app to take the row out of `closing` before the
    // reconciler settles a live channel on-chain (#811).
    const wasOrphaned = orphanFlagged
    const resumeReason = orphanFlagReason
    settledCleanly = false
    orphanFlagged = false
    armIdleTimer()

    const wasOpened = sessionOpened
    sessionOpened = true

    await innerStore.put(voucherRecordKey, {
      amount: record.amount.toString(),
      signature: record.signature,
      payer: record.payer,
      voucherCount,
      sessionOpened: true,
    })

    if (wasOrphaned && opts.onSessionResumed) {
      try {
        await opts.onSessionResumed(sessionPricing.channelFactory, {
          cumulativeAmount: (Number(record.amount) / 1e7).toFixed(7),
          lastSignature: record.signature,
          voucherCount,
          reason: resumeReason,
        })
      } catch (err) {
        logger('error', '[mpp-session] onSessionResumed handler failed', { error: err })
        opts.onCallbackError?.(err, 'onSessionResumed')
      }
    }

    if (!wasOpened) {
      if (opts.onSessionOpen) {
        Promise.resolve()
          .then(() => opts.onSessionOpen!(sessionPricing.channelFactory, record!.payer))
          .catch((err) => {
            logger('error', '[mpp-session] onSessionOpen callback error', { error: err })
            opts.onCallbackError?.(err, 'onSessionOpen')
          })
      }
    }

    if (opts.onVoucher) {
      const humanAmount = (Number(record.amount) / 1e7).toFixed(7)
      Promise.resolve().then(() => opts.onVoucher!(sessionPricing.channelFactory, voucherCount, humanAmount, record!.signature)).catch(err => {
        logger('error', '[mpp-session] onVoucher callback error', { error: err })
        opts.onCallbackError?.(err, 'onVoucher')
      })
    }
  }

  const mppx = Mppx.create({
    secretKey: opts.payeeSecretKey,
    methods: [
      withTypedChannelErrors(
        onVerifiedCredential(
          queueChannelSubmissions(mppChannel({
            channel: sessionPricing.channelFactory,
            commitmentKey: opts.commitmentPublicKey!,
            network: networkId,
            store: wrappedStore,
            sourceAccount: payeeKeypair.publicKey(),
            feePayer: channelAuthorizer(payeeKeypair),
          }) as Method.AnyServer, opts.network, payeeKeypair.publicKey()),
          commit,
        ),
      ),
    ],
  })

  return {
    mppx,

    async handleDelete(c: DeleteContext): Promise<Response> {
      await loadPersistedRecord()
      const priorClose = await loadClosedRecord()
      let body: { amount?: string; signature?: string } | undefined
      try {
        body = await c.req.json() as { amount?: string; signature?: string }
      } catch {
        // empty or non-JSON body
      }

      const bodyAmount = body?.amount ? BigInt(body.amount) : 0n

      // Already settled: a retried DELETE carries the same body amount against
      // a record the first close reset to zero. Replay the recorded hash
      // instead of closing the channel again (#819).
      if (priorClose && bodyAmount <= priorClose.amount) {
        settledCleanly = true
        sessionOpened = false
        voucherCount = 0
        orphanFlagged = false
        record = null
        abortListenerArmed = false
        clearIdleTimer()
        await innerStore.delete(voucherRecordKey)
        return c.json({ closeTxHash: priorClose.closeTxHash, alreadyClosed: true })
      }

      const storedCumulative = await readStoredCumulative(innerStore, sessionPricing.channelFactory)
      const decision = resolveSessionDelete({ record, storedCumulative, body })

      if (decision.action === 'conflict') {
        return c.json({ closeTxHash: null, error: decision.error }, 409)
      }

      if (decision.action === 'close') {
        const closeAmount = decision.amount
        const closeSig = decision.signature

        let closeTxHash: string
        try {
          closeTxHash = await channelClose({
            channel: sessionPricing.channelFactory,
            amount: closeAmount,
            signature: hexToBytes(closeSig),
            feePayer: channelAuthorizer(payeeKeypair),
            network: networkId,
          })
        } catch (err) {
          if (isChannelAlreadyClosed(err)) {
            // Closed on-chain but this handler holds no settlement hash for it
            // (evicted before the close landed). Terminal, not retryable:
            // answer 409 so the client stops instead of polling a 500 (#819).
            settledCleanly = true
            sessionOpened = false
            voucherCount = 0
            orphanFlagged = false
            record = null
            abortListenerArmed = false
            clearIdleTimer()
            await innerStore.delete(voucherRecordKey)
            return c.json(
              { error: 'channel_closed', message: 'channel is already closed on-chain' },
              409,
            )
          }
          throw err
        }

        // The close is submitted from the payee account: queue it with the
        // other settlements from that account (#834).
        const closeTxHash = await withAccount(opts.network, payeeKeypair.publicKey(), () =>
          channelClose({
            channel: sessionPricing.channelFactory,
            amount: closeAmount,
            signature: hexToBytes(closeSig),
            feePayer: channelAuthorizer(payeeKeypair),
            network: networkId,
          }),
        )
        // Remember the settlement before responding, so a DELETE arriving
        // right behind this one replays it instead of re-closing.
        closedRecord = { closeTxHash, amount: closeAmount, closedAt: Date.now() }
        try {
          await innerStore.put(closeRecordKey, {
            closeTxHash,
            amount: closeAmount.toString(),
            closedAt: closedRecord.closedAt,
          })
        } catch (err) {
          logger('error', '[mpp-session] failed to persist the close record', { error: err })
        }

        // Clean close — suppress any orphan flagging for this session. Only
        // after the close broadcast succeeded: if channelClose throws, the
        // orphan state must stay armed so the reconciler can still recover
        // this channel. Matches MppSessionHandler.ts ordering.
        settledCleanly = true
        clearIdleTimer()

        const closePayer = record?.payer ?? null

        if (opts.onSettled) {
          const totalPaid = (Number(closeAmount) / 1e7).toFixed(7)
          Promise.resolve().then(() => opts.onSettled!(closeTxHash, totalPaid, reportMode, closePayer)).catch(err => {
            logger('error', '[mpp-session] onSettled callback error', { error: err })
            opts.onCallbackError?.(err, 'onSettled')
          })
        }

        // Record session_settled on the agent vault. Fire-and-forget: it must
        // never delay or fail the close response — recordSessionSettlement
        // never throws and reports failures itself. Started before the state
        // reset below so the request captures this session's values, and
        // handed to waitUntil when the caller provides one so the runtime
        // keeps the isolate alive until the record lands.
        const vaultConfig = resolveVaultSettlementConfig(opts.vaultSettlement, logger)
        if (vaultConfig) {
          const settlement = recordSessionSettlement(
            {
              config: vaultConfig,
              network: opts.network,
              payeeSecretKey: opts.payeeSecretKey,
              channelId: sessionPricing.channelFactory,
              payer: closePayer,
              amount: closeAmount,
              voucherCount,
            },
            { logger, onCallbackError: opts.onCallbackError },
          )
          if (opts.waitUntil) opts.waitUntil(settlement)
          else void settlement
        }

        sessionOpened = false
        voucherCount = 0
        orphanFlagged = false
        record = null
        await innerStore.delete(voucherRecordKey)

        return c.json({ closeTxHash })
      }

      return c.json({ closeTxHash: null, message: 'no vouchers received' })
    },

    armAbortGuard(c: SignalContext): AbortGuard {
      // Payment verified. The Workers/edge runtime exposes connection teardown
      // via the request's AbortSignal — use it (in place of Node's
      // `res.on('close')`) so a client crash mid-session flags the channel for
      // the reconciler instead of leaking state.
      //
      // Every voucher is its own request, so each one gets its own listener,
      // removed once its response has finished. Only an abort that cuts off an
      // in-flight response may flag the session.
      const signal = c.req.raw.signal
      if (!signal) return { trackResponse: () => {}, detach: () => {} }
      const outgoing = nodeOutgoing(c.env)

      function detach(): void {
        signal!.removeEventListener('abort', onAbort)
        outgoing?.off('finish', detach)
      }
      function onAbort(): void {
        detach()
        // Same check as the Express/Fastify adapters: a fully written response
        // was not cut off.
        if (outgoing?.writableFinished) return
        void flagOrphan('connection-closed')
      }

      // An already-aborted signal never fires again (the client dropped while
      // the voucher was being verified).
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
        outgoing?.once('finish', detach)
      }

      return {
        detach,
        trackResponse(ctx) {
          // On Node the 'finish' event above is authoritative.
          if (outgoing) return
          const res = ctx.res
          // A 101 is the mpp-session-ws upgrade handshake: keep the guard armed
          // for the life of the connection, as on main.
          if (res.status === 101) return
          // Nothing left to send. Hono discards a HEAD body without reading it.
          if (!res.body || c.req.raw.method === 'HEAD') {
            detach()
            return
          }
          // A body someone else already locked cannot be wrapped.
          if (res.body.locked) return
          // Elsewhere the only completion signal is the body being consumed.
          ctx.res = new Response(trackBody(res.body, detach), res)
        },
      }
    },
  }
}

function createMppSessionHonoHandler(
  opts: RouteDockHonoOptions,
  config: { mode: 'mpp-session' | 'mpp-session-ws' },
  state: MppSessionHandlerState,
): MiddlewareHandler {
  const sessionPricing = opts.pricing[config.mode]!
  const logger = resolveLogger(opts.logger)
  return async (c, next) => {
    let guard: AbortGuard | undefined
    try {
      if (c.req.method === 'DELETE') {
        // `await` so a rejected close is caught below rather than escaping.
        return await state.handleDelete(c as unknown as DeleteContext)
      }

      const result = await (
        state.mppx as unknown as {
          channel: (o: { amount: string; description?: string }) => (
            r: globalThis.Request,
          ) => Promise<{
            status: number
            challenge?: globalThis.Response
            withReceipt?: (r: globalThis.Response) => globalThis.Response
          }>
        }
      ).channel({
        amount: sessionPricing.rate,
        description: opts.manifest.name,
      })(c.req.raw)

      if (result.status === 402) {
        const challenge = result.challenge!
        const headers: Record<string, string> = {}
        challenge.headers.forEach((v: string, k: string) => { headers[k] = v })
        return new Response(await challenge.text(), { status: 402, headers })
      }

      guard = state.armAbortGuard(c as unknown as SignalContext)

      // mpp-session-ws: the verified request is a WebSocket handshake, so hand
      // control to the app's upgrade route (it checks MPP_SESSION_WS_VERIFIED)
      // instead of letting the data route answer with a 200 body.
      if (config.mode === 'mpp-session-ws' && isWebSocketUpgradeRequest(c)) {
        c.set(MPP_SESSION_WS_VERIFIED, true)
        await next()
        guard.trackResponse(c)
        return
      }

      await next()
      guard.trackResponse(c)
    } catch (err) {
      // A server-side failure is not a client disconnect.
      guard?.detach()
      if (err instanceof RouteDockManifestError) {
        throw err
      }
      logger('error', `[${config.mode}] Session error`, { error: err })
      return c.json({ error: 'Session payment failed' }, 500)
    }
  }
}

/** True when the request is a WebSocket upgrade handshake. */
function isWebSocketUpgradeRequest(c: {
  req: { header: (name: string) => string | undefined }
}): boolean {
  return (c.req.header('upgrade') ?? '').toLowerCase() === 'websocket'
}

/**
 * Hono middleware factory for RouteDock provider endpoints.
 *
 * **Workers-safe entry point.** This module uses only Web-standard APIs
 * (`atob`/`TextDecoder` via {@link base64ToUtf8}, {@link hexToBytes}, and the
 * request `AbortSignal`) and runs on Cloudflare Workers, Bun, Deno Deploy, and
 * any Hono deployment target. The Express `routedock()` middleware
 * (`@routedock/routedock/provider`) is Node.js-only — it relies on Node's
 * `Buffer` and `req.on('close')`.
 *
 * Exposes the same configuration surface as the Express `routedock()` middleware.
 *
 * @example
 * ```ts
 * import { routedockHono } from '@routedock/routedock/provider/hono'
 *
 * app.use('*', routedockHono({
 *   modes: ['x402', 'mpp-charge'],
 *   pricing: { x402: '0.001', 'mpp-charge': '0.0008' },
 *   ...
 * }))
 * ```
 */
export function routedockHono(opts: RouteDockHonoOptions): MiddlewareHandler {
  const handlers: MiddlewareHandler[] = []
  assertProviderConfig(opts, 'routedockHono')
  const signedManifest = signManifest(opts.manifest, opts.payeeSecretKey)

  if (opts.modes.includes('x402') && opts.pricing.x402) {
    handlers.push(createX402HonoHandler({ ...opts, manifest: signedManifest }))
  }

  if (opts.modes.includes('mpp-charge') && opts.pricing['mpp-charge']) {
    handlers.push(createMppChargeHonoHandler({ ...opts, manifest: signedManifest }))
  }

  // Session modes (mpp-session, mpp-session-ws) share one channel store so a
  // provider advertising both transports verifies vouchers against the same
  // cumulative state and a DELETE close sees the combined total.
  const sessionModes = (['mpp-session', 'mpp-session-ws'] as const).filter(
    (mode) => opts.modes.includes(mode) && !!opts.pricing[mode],
  )
  const primarySessionMode = sessionModes[0]
  if (primarySessionMode) {
    if (!opts.commitmentPublicKey) {
      throw new Error('routedockHono: mpp-session/mpp-session-ws mode requires commitmentPublicKey')
    }
    const sessionPricing = opts.pricing[primarySessionMode]!
    const sharedState = createMppSessionHandlerState(opts, sessionPricing, primarySessionMode)
    for (const mode of sessionModes) {
      handlers.push(
        createMppSessionHonoHandler({ ...opts, manifest: signedManifest }, { mode }, sharedState),
      )
    }
  }

  return async (c, next) => {
    if (c.req.path === '/.well-known/routedock.json') {
      return c.json(signedManifest)
    }

    if (handlers.length === 0) {
      await next()
      return
    }

    const hasX402Header = !!(
      c.req.header('payment-signature') || c.req.header('x-payment')
    )
    const prefersX402 = c.req.header('x-preferred-mode') === 'x402'

    const handler =
      hasX402Header || prefersX402 ? handlers[0] : handlers[handlers.length - 1]

    if (!handler) {
      await next()
      return
    }

    return handler(c, next)
  }
}

export { registerProvider, type RegisterProviderOptions } from './registerProvider.js'
export { signManifest } from '../manifest/sign.js'
export type { VaultSettlementConfig } from '../internal/vaultConfig.js'
export {
  SupabaseSeenTxStore,
} from '../store/SupabaseSeenTxStore.js'
export {
  InMemorySeenTxStore,
  type SeenTxStore,
  type SettlementRecord,
} from './SeenTxStore.js'
export {
  reconcileAbandonedSessions,
  runStartupReconciliation,
  type ClosedChannelObservation,
  type ClosedChannelReader,
  type SessionReconcilerOptions,
  type ReconciliationStats,
} from './SessionReconciler.js'
export type { LocalSettlementRetry } from './internal/x402LocalSettlement.js'
