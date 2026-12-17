import { assertProviderConfig } from './internal/assertProviderConfig.js'
import type { MiddlewareHandler } from 'hono'
import { Keypair } from '@stellar/stellar-sdk'
import { ExactStellarScheme as ExactStellarFacilitatorScheme } from '@x402/stellar/exact/facilitator'
import { ExactStellarScheme as ExactStellarServerScheme } from '@x402/stellar/exact/server'
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server'
import { createEd25519Signer } from '@x402/stellar'
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http'
import type { Network as X402Network } from '@x402/core/types'
import { stellar as mppCharge } from '@stellar/mpp/charge/server'
import {
  stellar as mppChannel,
  close as channelClose,
  Store,
  type ChannelState,
} from '@stellar/mpp/channel/server'
import { Mppx } from 'mppx/server'
import type { RouteDockManifest, PaymentMode } from '../types.js'
import { signManifest } from '../manifest/sign.js'
import { resolvePayee } from '../internal/payee.js'
import { usdcToUnits } from '../internal/usdc.js'
import { extractPayerAddress } from './payer.js'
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
  type OrphanReason,
} from './MppSessionHandler.js'
import {
  channelClosedKey,
  channelClosedMarker,
  channelDisputeKey,
  resolveChannelStateCheck,
  withCachedChannelStateCheck,
  type ChannelStateCheckOptions,
} from './internal/channelStateCheck.js'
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
   * On-chain channel state check for mpp-session vouchers. When enabled, a
   * voucher above the channel balance, or one arriving after the channel's
   * close-effective ledger, is rejected with 402 before the route runs.
   * Defaults to enabled on `mainnet` and disabled on `testnet`. Each check is
   * five Soroban RPC simulations; set `maxAgeMs` to reuse a recent read.
   */
  channelStateCheck?: ChannelStateCheckOptions
  /**
   * Soroban RPC URL for the mpp-session channel: the on-chain state check and
   * every close RouteDock broadcasts (DELETE and dispute). Defaults to
   * `@stellar/mpp`'s public endpoint for the network. The state check fails
   * closed, so if this RPC is unreachable every paid voucher gets 402; point
   * it at an RPC you run or trust on mainnet.
   */
  rpcUrl?: string
  /**
   * Called when the on-chain check sees `close_start` on the channel, meaning
   * the payer opened a refund window. RouteDock then closes the channel with
   * the highest verified voucher, or flags the session orphaned with reason
   * `dispute` if that close fails.
   */
  onDisputeDetected?: (channelId: string, state: ChannelState) => void | Promise<void>
}

function createX402HonoHandler(opts: RouteDockHonoOptions): MiddlewareHandler {
  const caip2 = CAIP2[opts.network]
  const payeeKeypair = Keypair.fromSecret(opts.payeeSecretKey)
  const signer = createEd25519Signer(opts.payeeSecretKey, caip2)
  const x402Price = opts.pricing.x402!
  const logger = resolveLogger(opts.logger)
  const seenTxStore = opts.seenTxStore ?? new InMemorySeenTxStore({ logger })

  const useOzFacilitator = opts.network === 'mainnet' && opts.facilitatorApiKey

  const localFacilitator = new ExactStellarFacilitatorScheme([signer], {
    areFeesSponsored: true,
  })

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
          ...(useOzFacilitator ? {} : { facilitatorAddresses: [payeeKeypair.publicKey()] }),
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
        const verifyResult = await localFacilitator.verify(
          payload as Parameters<typeof localFacilitator.verify>[0],
          requirements,
        )
        if (!verifyResult.isValid) {
          // Same shape as a settlement failure: 402 + fresh requirements + reason,
          // so a protocol-following client can retry or report why it was refused.
          return respondPaymentRequired(
            'Payment verification failed',
            (verifyResult as { invalidReason?: string }).invalidReason,
          )
        }
        const settleResult = await localFacilitator.settle(
          payload as Parameters<typeof localFacilitator.settle>[0],
          requirements,
        )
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

  const mppxInstances = new Map<string, unknown>()
  function getMppx(contract: string) {
    let instance = mppxInstances.get(contract)
    if (!instance) {
      instance = Mppx.create({
        secretKey: opts.payeeSecretKey,
        methods: [
          mppCharge({
            recipient,
            currency: contract,
            network: networkId,
            feePayer: { envelopeSigner: opts.payeeSecretKey },
          }),
        ],
      })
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
      const mppx = getMppx(assetContract)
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
          if (replayCheck.record.headers) {
            for (const [k, val] of Object.entries(replayCheck.record.headers)) {
              c.header(k, val)
            }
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
        const challenge = result.challenge!
        const headers: Record<string, string> = {}
        challenge.headers.forEach((v: string, k: string) => { headers[k] = v })
        return new Response(await challenge.text(), { status: 402, headers })
      }

      const receipt = result.withReceipt!(new Response(''))
      const receiptHeaders: Record<string, string> = {}
      receipt.headers.forEach((v: string, k: string) => {
        c.header(k, v)
        receiptHeaders[k] = v
      })

      const receiptHeader = receipt.headers.get('payment-receipt')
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
  req: { raw: { signal?: AbortSignal } }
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
  /** Arm the connection-closed orphan guard (idempotent). */
  armAbortGuard(c: SignalContext): void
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
  const voucherRecordKey = `routedock:session:voucher:${sessionPricing.channelFactory}`

  const innerStore = opts.sessionStore ?? Store.memory()
  // mppx's own cumulative entry for this channel — the highest voucher it has
  // verified, written through wrappedStore independently of routedock's
  // record. It is the only floor a handler with no record can read.
  const cumulativeKey = `stellar:channel:cumulative:${sessionPricing.channelFactory}`
  // The last voucher mppx actually verified — amount, its signature, and the
  // payer it named. Only `commit` (called after a successful verify) may set
  // this; nothing derived from an unverified header may reach it.
  let record: VerifiedVoucherRecord | null = null
  let voucherCount = 0
  let sessionOpened = false
  let orphanFlagged = false
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let settledCleanly = false
  let abortListenerArmed = false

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

  // mppx's cumulative amount for this channel, or null when there is no
  // readable entry (no voucher verified yet, or the store read failed).
  async function readStoredCumulative(): Promise<bigint | null> {
    try {
      // Same shape check as MppSessionHandler's isVoucherStoreValue, inlined so
      // this module doesn't load MppSessionHandler's runtime imports.
      const raw = (await innerStore.get(cumulativeKey)) as { amount?: unknown } | null | undefined
      const amount = typeof raw === 'object' && raw !== null ? raw.amount : undefined
      return typeof amount === 'string' && /^\d+$/.test(amount) ? BigInt(amount) : null
    } catch {
      return null
    }
  }

  // Flag an open-but-unsettled session for the reconciler. Idempotent.
  async function flagOrphan(reason: OrphanReason): Promise<void> {
    await loadPersistedRecord()
    // A dispute re-flags an already orphaned session: the reconciler has to
    // settle it before the refund waiting period ends, not at its own pace.
    if (!sessionOpened || settledCleanly || (orphanFlagged && reason !== 'dispute')) return
    orphanFlagged = true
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

  const stateCheck = resolveChannelStateCheck(opts.channelStateCheck, opts.network)
  const closedKey = channelClosedKey(sessionPricing.channelFactory)
  // Set by mppx's dispute callback while a voucher is being verified and
  // consumed once that verify finishes, so the close uses the voucher it was
  // verifying when that one turns out valid.
  let pendingDispute: ChannelState | null = null
  let disputeSettling = false
  let disputeHandled = false
  const disputeKey = channelDisputeKey(sessionPricing.channelFactory)

  // Keeps close work (the dispute close and the vault record) alive past the
  // response. Single switch point for #758's background(c, ...) helper.
  function keepAlive(promise: Promise<unknown>): void {
    if (opts.waitUntil) opts.waitUntil(promise)
    else void promise
  }

  function buildChannelMethod(checkOnChainState: boolean): Method.AnyServer {
    return mppChannel({
      channel: sessionPricing.channelFactory,
      commitmentKey: opts.commitmentPublicKey!,
      network: networkId,
      store: wrappedStore,
      sourceAccount: payeeKeypair.publicKey(),
      feePayer: channelAuthorizer(payeeKeypair),
      ...(opts.rpcUrl ? { rpcUrl: opts.rpcUrl } : {}),
      ...(checkOnChainState
        ? {
            checkOnChainState: true,
            onDisputeDetected: (state: ChannelState) => { pendingDispute = state },
          }
        : {}),
    }) as Method.AnyServer
  }

  let channelMethod: Method.AnyServer
  if (!stateCheck.enabled) {
    channelMethod = buildChannelMethod(false)
  } else if (stateCheck.maxAgeMs != null) {
    channelMethod = withCachedChannelStateCheck({
      checked: buildChannelMethod(true),
      unchecked: buildChannelMethod(false),
      store: innerStore,
      channel: sessionPricing.channelFactory,
      maxAgeMs: stateCheck.maxAgeMs,
    })
  } else {
    channelMethod = buildChannelMethod(true)
  }

  // Runs the dispute response after the whole verify (including `commit`) has
  // finished, whether or not the voucher itself was accepted.
  function withDisputeSettlement(method: Method.AnyServer): Method.AnyServer {
    return {
      ...method,
      async verify(parameters: Parameters<Method.AnyServer['verify']>[0]) {
        try {
          return await method.verify(parameters)
        } finally {
          const state = pendingDispute
          pendingDispute = null
          if (state) handleDispute(state)
        }
      },
    } as Method.AnyServer
  }

  const mppx = Mppx.create({
    secretKey: opts.payeeSecretKey,
    methods: [
      withDisputeSettlement(
        withTypedChannelErrors(onVerifiedCredential(channelMethod, commit)),
      ),
    ],
  })

  // Writes the marker mppx checks before accepting any credential, so no
  // voucher is served on a channel RouteDock has already closed. mppx only
  // writes it for closes it performs itself.
  async function markChannelClosed(txHash: string, amount: bigint): Promise<void> {
    try {
      await innerStore.put(closedKey, channelClosedMarker(txHash, amount))
    } catch (err) {
      logger('error', '[mpp-session] Failed to record channel close in the session store', {
        error: err,
      })
    }
  }

  // Broadcasts the close and runs the clean-close bookkeeping shared by a
  // DELETE and a dispute response. Throws if the close broadcast fails, with
  // the orphan state still armed.
  async function settle(closeAmount: bigint, closeSig: string): Promise<string> {
    const closeTxHash = await channelClose({
      channel: sessionPricing.channelFactory,
      amount: closeAmount,
      signature: hexToBytes(closeSig),
      feePayer: channelAuthorizer(payeeKeypair),
      network: networkId,
      ...(opts.rpcUrl ? { rpcUrl: opts.rpcUrl } : {}),
    })

    // Clean close — suppress any orphan flagging for this session. Only
    // after the close broadcast succeeded: if channelClose throws, the
    // orphan state must stay armed so the reconciler can still recover
    // this channel. Matches MppSessionHandler.ts ordering.
    settledCleanly = true
    clearIdleTimer()
    await markChannelClosed(closeTxHash, closeAmount)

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
      keepAlive(settlement)
    }

    sessionOpened = false
    voucherCount = 0
    orphanFlagged = false
    record = null
    await innerStore.delete(voucherRecordKey)
    abortListenerArmed = false

    return closeTxHash
  }


  // Claims the one dispute response this channel gets. A channel in its
  // refund window stays there, so every later voucher would otherwise
  // rebroadcast a close and call onOrphaned('dispute') again. The claim is
  // kept in memory and in the session store, so a
  // recreated isolate on a shared `sessionStore` does not respond again.
  async function claimDispute(): Promise<boolean> {
    if (disputeHandled) return false
    disputeHandled = true
    try {
      if (await innerStore.get(disputeKey)) return false
      await innerStore.put(disputeKey, { detectedAt: new Date().toISOString() })
    } catch (err) {
      logger('error', '[mpp-session] Failed to record the dispute in the session store', {
        error: err,
      })
    }
    return true
  }

  // The payer called close_start on-chain. Close now with the highest
  // verified voucher instead of waiting for the refund window to run out;
  // if that fails, hand the session to the reconciler. Runs once per
  // channel; later detections are ignored.
  function handleDispute(state: ChannelState): void {
    if (disputeHandled || disputeSettling) return
    disputeSettling = true
    keepAlive(settleOnDispute(state).finally(() => { disputeSettling = false }))
  }

  async function settleOnDispute(state: ChannelState): Promise<void> {
    await loadPersistedRecord()
    // Nothing verified to close with yet: leave the claim open so the next
    // verified voucher can respond.
    if (!record || !record.signature) return
    if (!(await claimDispute())) return
    logger('warn', '[mpp-session] Channel dispute detected on-chain', {
      channel: sessionPricing.channelFactory,
      closeEffectiveAtLedger: state.closeEffectiveAtLedger,
      currentLedger: state.currentLedger,
    })
    if (opts.onDisputeDetected) {
      Promise.resolve()
        .then(() => opts.onDisputeDetected!(sessionPricing.channelFactory, state))
        .catch((err) => {
          logger('error', '[mpp-session] onDisputeDetected callback error', { error: err })
          opts.onCallbackError?.(err, 'onDisputeDetected')
        })
    }
    try {
      await settle(record.amount, record.signature)
    } catch (err) {
      logger('error', '[mpp-session] Dispute close failed; flagging session for the reconciler', {
        error: err,
      })
      await flagOrphan('dispute')
    }
  }

  return {
    mppx,

    async handleDelete(c: DeleteContext): Promise<Response> {
      await loadPersistedRecord()
      let body: { amount?: string; signature?: string } | undefined
      try {
        body = await c.req.json() as { amount?: string; signature?: string }
      } catch {
        // empty or non-JSON body
      }

      const bodyAmount = body?.amount ? BigInt(body.amount) : 0n
      const recordAmount = record?.amount ?? 0n
      let closeAmount: bigint
      let closeSig: string
      if (bodyAmount > recordAmount) {
        closeAmount = bodyAmount
        closeSig = body?.signature ?? record?.signature ?? ''
      } else {
        closeAmount = recordAmount
        // Prefer the provider's own verified-voucher signature. Fall back to
        // the client's only when it signs the same amount and the provider
        // never verified one — otherwise a close for a genuinely tracked
        // amount no-ops and the session is never flagged for recovery.
        closeSig =
          record?.signature ||
          (bodyAmount === recordAmount ? body?.signature ?? '' : '')
      }

      if (closeAmount > 0n && closeSig) {
        // Floor: a DELETE close must never broadcast below the highest voucher
        // mppx verified for this channel. The routedock record normally covers
        // this, but a rebuilt instance with no record (a session opened before
        // the record existed, or a failed record write) has nothing else to
        // compare against. The entry is read only — it belongs to mppx.
        const storedCumulative = await readStoredCumulative()
        if (storedCumulative !== null && closeAmount < storedCumulative) {
          return c.json(
            {
              closeTxHash: null,
              error: 'close amount below the highest verified voucher',
            },
            409,
          )
        }

        const closeTxHash = await settle(closeAmount, closeSig)
        return c.json({ closeTxHash })
      }

      return c.json({ closeTxHash: null, message: 'no vouchers received' })
    },

    armAbortGuard(c: SignalContext): void {
      // Payment verified. The Workers/edge runtime exposes connection teardown
      // via the request's AbortSignal — use it (in place of Node's
      // `req.on('close')`) so a client crash mid-session flags the channel for
      // the reconciler instead of leaking state.
      const signal = c.req.raw.signal
      if (signal && !abortListenerArmed) {
        abortListenerArmed = true
        signal.addEventListener(
          'abort',
          () => { void flagOrphan('connection-closed') },
          { once: true },
        )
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

      state.armAbortGuard(c as unknown as SignalContext)

      // mpp-session-ws: the verified request is a WebSocket handshake, so hand
      // control to the app's upgrade route (it checks MPP_SESSION_WS_VERIFIED)
      // instead of letting the data route answer with a 200 body.
      if (config.mode === 'mpp-session-ws' && isWebSocketUpgradeRequest(c)) {
        c.set(MPP_SESSION_WS_VERIFIED, true)
        await next()
        return
      }

      await next()
    } catch (err) {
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
 * app.use('/price', routedockHono({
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
  type SessionReconcilerOptions,
  type ReconciliationStats,
} from './SessionReconciler.js'
