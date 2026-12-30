import { assertProviderConfig } from './internal/assertProviderConfig.js'
import type { Request, Response, NextFunction, RequestHandler } from 'express'
import { createX402Handler } from './x402Handler.js'
import { createMppChargeHandler } from './MppChargeHandler.js'
import { createMppSessionHandler } from './MppSessionHandler.js'
import type { RouteDockManifest, PaymentMode } from '../types.js'
import { signManifest } from '../manifest/sign.js'
import type { SeenTxStore } from './SeenTxStore.js'
import type {
  MppSessionHandlerOptions,
  OrphanedSessionInfo,
  SessionResumedInfo,
} from './MppSessionHandler.js'
import type { RouteDockLogger } from '../internal/logger.js'
import type { VaultSettlementConfig } from '../internal/vaultConfig.js'
import type { LocalSettlementRetry } from './internal/x402LocalSettlement.js'

export interface RouteDockMiddlewareOptions {
  modes: PaymentMode[]
  pricing: {
    x402?: string
    'mpp-charge'?: string
    'mpp-session'?: { rate: string; channelFactory: string }
  }
  asset?: string
  /** Stellar Asset Contract address for the payment asset */
  assetContract?: string
  payee: string
  network: 'testnet' | 'mainnet'
  /** Private key (S...) of the server/payee account */
  payeeSecretKey: string
  /** Required for x402 mode */
  facilitatorApiKey?: string
  /** Required for mpp-session mode — ed25519 public key (G...) for verifying commitments */
  commitmentPublicKey?: string
  /** Full RouteDock manifest — served at /.well-known/routedock.json */
  manifest: RouteDockManifest
  /**
   * Called after each successful on-chain settlement.
   * `payer` is the Stellar G... public key of the agent that paid.
   * May be `null` if the payer address could not be extracted from the payment headers.
   */
  onSettled?: (txHash: string, amount: string, mode: string, payer: string | null) => Promise<void>
  /**
   * Called when a new mpp-session is opened (first voucher received).
   * `payer` is the Stellar G... public key of the agent that opened the channel.
   * May be `null` if the payer address could not be extracted.
   */
  onSessionOpen?: (channelId: string, payer: string | null) => Promise<void>
  /** Called after each verified voucher in an mpp-session */
  onVoucher?: (channelId: string, voucherIndex: number, cumulativeAmount: string, signature: string) => Promise<void>
  /** Called if any of the above callbacks throw an error */
  onCallbackError?: (err: unknown, cbName: string) => void
  /**
   * Called when an mpp-session connection drops or goes idle before a clean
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
   * Persistent store backing mpp-session channel state and verified voucher
   * state. Defaults to a per-handler in-memory store; supply a durable store
   * so verified vouchers survive restarts and are shared across instances.
   */
  sessionStore?: MppSessionHandlerOptions['sessionStore']
  /**
   * Idempotency store shared by the x402 and mpp-charge handlers to dedupe
   * duplicate settlement on agent retries. Defaults to per-handler in-memory.
   */
  seenTxStore?: SeenTxStore
  /**
   * Structured log sink for every adapter diagnostic (settlement errors,
   * callback failures, orphaned sessions). Defaults to a console-backed logger.
   */
  logger?: RouteDockLogger
  /**
   * Record `session_settled` on the agent vault after each clean mpp-session
   * close. Falls back to the deprecated `AGENT_VAULT_CONTRACT`/
   * `AGENT_VAULT_CONTRACT_ID` env vars when unset.
   */
  vaultSettlement?: VaultSettlementConfig
  /**
   * Secret keys of funded accounts that submit x402 and mpp-charge
   * settlements and pay their fees (#834). They only supply fees and sequence
   * numbers: payments still go to the manifest payee, and the manifest and
   * `payTo` do not change. Each account settles one payment per ledger, so N
   * accounts settle up to N concurrent payments per ledger (about 5 s).
   * Defaults to the payee key.
   */
  settlementSigners?: readonly string[]
  /** Retry and queue timing for settlement submission. Defaults suit Stellar ledgers. */
  settlementRetry?: LocalSettlementRetry
}

/**
 * Express middleware factory for RouteDock provider endpoints.
 *
 * Automatically serves /.well-known/routedock.json and enforces payment
 * verification for all three modes (x402, mpp-charge, mpp-session).
 *
 * @example
 * ```ts
 * import { routedock } from '@routedock/routedock/provider'
 *
 * app.use(routedock({
 *   modes: ['x402', 'mpp-charge'],
 *   pricing: { x402: '0.001', 'mpp-charge': '0.0008' },
 *   ...
 * }))
 * ```
 */
/** MPP modes, in the priority order used to pick the default (non-x402) handler. */
const MPP_MODES: readonly PaymentMode[] = ['mpp-session', 'mpp-charge']

export function routedock(opts: RouteDockMiddlewareOptions): RequestHandler {
  const startTime = Date.now()
  assertProviderConfig(opts, 'routedock')
  const signedManifest = signManifest(opts.manifest, opts.payeeSecretKey)

  // Register each handler under its payment mode so routing is explicit and
  // never depends on insertion order.
  const handlerMap = new Map<PaymentMode, RequestHandler>()

  if (opts.modes.includes('x402')) {
    const x402Price = opts.pricing.x402
    if (x402Price) {
      handlerMap.set(
        'x402',
        createX402Handler({
          payeeSecretKey: opts.payeeSecretKey,
          network: opts.network,
          amount: x402Price,
          ...(opts.assetContract ? { assetContract: opts.assetContract } : {}),
          ...(opts.facilitatorApiKey ? { facilitatorApiKey: opts.facilitatorApiKey } : {}),
          manifest: signedManifest,
          ...(opts.onSettled ? { onSettled: opts.onSettled } : {}),
          ...(opts.onCallbackError ? { onCallbackError: opts.onCallbackError } : {}),
          ...(opts.seenTxStore ? { seenTxStore: opts.seenTxStore } : {}),
          ...(opts.logger ? { logger: opts.logger } : {}),
          ...(opts.settlementSigners ? { settlementSigners: opts.settlementSigners } : {}),
          ...(opts.settlementRetry ? { settlementRetry: opts.settlementRetry } : {}),
        }),
      )
    }
  }

  if (opts.modes.includes('mpp-charge')) {
    const chargePrice = opts.pricing['mpp-charge']
    if (chargePrice) {
      handlerMap.set(
        'mpp-charge',
        createMppChargeHandler({
          payeeSecretKey: opts.payeeSecretKey,
          network: opts.network,
          amount: chargePrice,
          ...(opts.assetContract ? { assetContract: opts.assetContract } : {}),
          manifest: signedManifest,
          ...(opts.onSettled ? { onSettled: opts.onSettled } : {}),
          ...(opts.onCallbackError ? { onCallbackError: opts.onCallbackError } : {}),
          ...(opts.seenTxStore ? { seenTxStore: opts.seenTxStore } : {}),
          ...(opts.logger ? { logger: opts.logger } : {}),
          ...(opts.settlementSigners ? { settlementSigners: opts.settlementSigners } : {}),
          ...(opts.settlementRetry ? { settlementRetry: opts.settlementRetry } : {}),
        }),
      )
    }
  }

  if (opts.modes.includes('mpp-session')) {
    const sessionPricing = opts.pricing['mpp-session']
    if (sessionPricing) {
      if (!opts.commitmentPublicKey) {
        throw new Error('routedock: mpp-session mode requires commitmentPublicKey')
      }
      handlerMap.set(
        'mpp-session',
        createMppSessionHandler({
          payeeSecretKey: opts.payeeSecretKey,
          network: opts.network,
          channelFactory: sessionPricing.channelFactory,
          rate: sessionPricing.rate,
          ...(opts.assetContract ? { assetContract: opts.assetContract } : {}),
          manifest: signedManifest,
          commitmentPublicKey: opts.commitmentPublicKey,
          ...(opts.onSettled ? { onSettled: opts.onSettled } : {}),
          ...(opts.onSessionOpen ? { onSessionOpen: opts.onSessionOpen } : {}),
          ...(opts.onVoucher ? { onVoucher: opts.onVoucher } : {}),
          ...(opts.onCallbackError ? { onCallbackError: opts.onCallbackError } : {}),
          ...(opts.onOrphaned ? { onOrphaned: opts.onOrphaned } : {}),
          ...(opts.onSessionResumed ? { onSessionResumed: opts.onSessionResumed } : {}),
          ...(opts.idleTimeoutMs != null ? { idleTimeoutMs: opts.idleTimeoutMs } : {}),
          ...(opts.sessionStore ? { sessionStore: opts.sessionStore } : {}),
          ...(opts.logger ? { logger: opts.logger } : {}),
          ...(opts.vaultSettlement ? { vaultSettlement: opts.vaultSettlement } : {}),
        }),
      )
    }
  }

  // The default (non-x402) handler is the highest-priority MPP mode that is
  // actually registered; if the provider speaks only x402, it defaults to that.
  const defaultMode: PaymentMode | undefined =
    MPP_MODES.find((mode) => handlerMap.has(mode)) ??
    (handlerMap.has('x402') ? 'x402' : undefined)

  return (req: Request, res: Response, next: NextFunction): void => {
    // Serve signed manifest at /.well-known/routedock.json
    if (req.path === '/.well-known/routedock.json') {
      res.json(signedManifest)
      return
    }

    // Serve health check endpoint
    if (req.path === '/health') {
      res.json({
        status: 'ok',
        routedock: opts.manifest.routedock,
        network: opts.network,
        payee: opts.payee,
        modesActive: opts.modes,
        uptime: Math.floor((Date.now() - startTime) / 1000),
      })
      return
    }

    // No handlers — pass through
    if (handlerMap.size === 0) {
      next()
      return
    }

    // Route by mode, not array position.
    // x402 clients send `payment-signature` or `x-payment` headers (or opt in
    // via `x-preferred-mode: x402`). Those go to the x402 handler — and only
    // the x402 handler. Everything else (initial requests, mppx clients) goes
    // to the default MPP handler, which returns the WWW-Authenticate challenge.
    const hasX402Header = !!(req.headers['payment-signature'] || req.headers['x-payment'])
    const prefersX402 = req.headers['x-preferred-mode'] === 'x402'

    const x402Handler = handlerMap.get('x402')
    const defaultHandler = defaultMode ? handlerMap.get(defaultMode) : undefined

    // Prefer the x402 handler for x402 requests; if the provider doesn't offer
    // x402, fall back to the default handler rather than misrouting.
    const handler: RequestHandler | undefined =
      hasX402Header || prefersX402 ? (x402Handler ?? defaultHandler) : defaultHandler

    if (!handler) {
      next()
      return
    }
    void Promise.resolve()
      .then(() => new Promise<void>((resolve, reject) => {
        handler!(req, res, (handlerErr?: unknown) => {
          if (handlerErr != null) reject(handlerErr)
          else resolve()
        })
      }))
      .then(() => next())
      .catch((err) => next(err))
  }
}

export type { VaultSettlementConfig } from '../internal/vaultConfig.js'
