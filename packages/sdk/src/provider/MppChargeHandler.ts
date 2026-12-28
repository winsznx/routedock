import type { Request, Response, NextFunction, RequestHandler } from 'express'
import { Mppx, Request as MppxRequest } from 'mppx/server'
import { stellar } from '@stellar/mpp/charge/server'
import { Mppx } from 'mppx/server'
import type { RouteDockManifest } from '../types.js'
import { resolvePayee } from '../internal/payee.js'
import { extractPayerAddress } from './payer.js'
import type { SessionStore } from '../store/SessionStore.js'
import { resolveLogger, type RouteDockLogger } from '../internal/logger.js'
import { base64ToUtf8 } from '../internal/encoding.js'
import {
  InMemorySeenTxStore,
  paymentIdempotencyKey,
  checkSettlementReplay,
  recordSettlement,
  type SeenTxStore,
} from './SeenTxStore.js'
import { resolveAssetContract } from '../internal/assetUtils.js'
import { createSponsoredCharge, type SponsoredCharge } from './internal/sponsoredCharge.js'
import type { LocalSettlementRetry } from './internal/x402LocalSettlement.js'
import { filterReplayHeaders, pickPaymentHeaders } from './internal/paymentHeaders.js'
import { toBodylessFetchRequest } from './internal/nodeFetchRequest.js'

type Network = 'testnet' | 'mainnet'

const MPP_NETWORK: Record<Network, 'stellar:testnet' | 'stellar:pubnet'> = {
  testnet: 'stellar:testnet',
  mainnet: 'stellar:pubnet',
}

export interface MppChargeHandlerOptions {
  payeeSecretKey: string
  network: Network
  amount: string
  assetContract?: string
  manifest: RouteDockManifest
  /**
   * @deprecated Ignored. Charge mode opens no channel, so there is nothing for a session store to hold.
   */
  store?: SessionStore
  onSettled?: (txHash: string, amount: string, mode: string, payer: string | null) => Promise<void>
  onCallbackError?: (err: unknown, cb: string) => void
  /**
   * Idempotency store guarding against duplicate settlement when an agent
   * retries the same signed charge. Defaults to a per-handler in-memory store.
   */
  seenTxStore?: SeenTxStore
  /** Log sink for internal error paths. Defaults to a console-backed logger. */
  logger?: RouteDockLogger
  /**
   * Secret keys of funded accounts that sponsor and submit the charge
   * transaction (#834). Defaults to the payee key.
   */
  settlementSigners?: readonly string[]
  /** Retry and queue timing for settlement submission. */
  settlementRetry?: LocalSettlementRetry
}

export function createMppChargeHandler(opts: MppChargeHandlerOptions): RequestHandler {
  const networkId = MPP_NETWORK[opts.network]
  const amountHumanReadable = opts.amount
  const recipient = resolvePayee(opts.manifest, 'mpp-charge')
  const logger = resolveLogger(opts.logger)
  const seenTxStore = opts.seenTxStore ?? new InMemorySeenTxStore({ logger })

  const signerSecrets =
    opts.settlementSigners && opts.settlementSigners.length > 0
      ? opts.settlementSigners
      : [opts.payeeSecretKey]

  const mppxInstances = new Map<string, { mppx: unknown; charge: SponsoredCharge }>()
  function getMppx(contract: string) {
    let instance = mppxInstances.get(contract)
    if (!instance) {
      // Submissions queue per fee-payer account, shared with every other
      // handler in the process (#834).
      const charge = createSponsoredCharge({
        recipient,
        currency: contract,
        network: networkId,
        accountNetwork: opts.network,
        signerSecrets,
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

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const endpoint =
        (req.originalUrl ?? `${req.baseUrl ?? ''}${req.path ?? ''}`).split('?')[0] || '/'
      const assetContract = resolveAssetContract(
        opts.manifest,
        'mpp-charge',
        endpoint,
        opts.assetContract,
      )
      const { mppx, charge } = getMppx(assetContract)
      // Extract payer public key from the mppx Payment authorization header before
      // the mppx library consumes it. The Payment bearer credential JSON contains
      // a `sender` field with the payer's Stellar G... public key.
      let payerAddress: string | null = null
      try {
        const authHeader = req.headers['authorization']
        if (typeof authHeader === 'string' && authHeader.startsWith('Payment ')) {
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
        // non-fatal — payer extraction is best-effort
      }

      // Idempotency: a retry of an already-settled charge replays the cached
      // receipt headers instead of settling (and billing) a second time. The
      // key is scoped to this route and replays are capped + time-bounded.
      const idempotencyKey = await paymentIdempotencyKey(
        (name) => {
          const v = req.headers[name.toLowerCase()]
          return Array.isArray(v) ? v[0] : (v as string | undefined)
        },
        {
          method: req.method,
          path: endpoint,
          amount: amountHumanReadable,
          payTo: recipient,
        },
      )
      if (idempotencyKey) {
        const replayCheck = await checkSettlementReplay(seenTxStore, idempotencyKey)
        if (replayCheck.kind === 'spent') {
          res.status(402).json({ error: 'Payment already used' })
          return
        }
        if (replayCheck.kind === 'replay') {
          for (const [k, val] of Object.entries(filterReplayHeaders(replayCheck.record.headers))) {
            res.setHeader(k, val)
          }
          next()
          return
        }
      }

      // Never hand mppx the live body stream: the route's parser still needs it.
      const fetchReq = toBodylessFetchRequest(req, res)
      // `mppx['stellar/charge']` — method key is `name/intent`
      const handler = (
        mppx as unknown as {
          'stellar/charge': (
            opts: { amount: string; currency: string; recipient: string; description?: string },
          ) => (input: globalThis.Request) => Promise<{ status: 402 | 200; challenge?: globalThis.Response; withReceipt?: (r: globalThis.Response) => globalThis.Response }>
        }
      )['stellar/charge']
      const result = await handler({
        amount: amountHumanReadable,
        currency: assetContract,
        recipient,
        description: opts.manifest.name,
      })(fetchReq)

      if (result.status === 402) {
        const authorization = req.headers['authorization']
        const retryAfter = charge.takeBusy(typeof authorization === 'string' ? authorization : undefined)
        if (retryAfter !== undefined) {
          // Valid charge, but no settlement account could submit it and
          // nothing reached the chain: ask the client to resend it.
          logger('warn', '[mpp-charge] settlement deferred: accounts busy')
          res.setHeader('Retry-After', String(retryAfter))
          res.status(503).json({ error: 'Payment settlement temporarily unavailable' })
          return
        }
        const challenge = result.challenge!
        res.status(402)
        challenge.headers.forEach((v: string, k: string) => res.setHeader(k, v))
        res.send(await challenge.text())
        return
      }

      // status 200 — payment verified. Copy only the payment headers: the
      // placeholder Response carries a Content-Type that would override the
      // route's own (#830).
      const receipt = result.withReceipt!(new Response(null))
      const receiptHeaders = pickPaymentHeaders(receipt.headers)
      for (const [k, v] of Object.entries(receiptHeaders)) res.setHeader(k, v)

      // Extract tx hash from receipt headers if available
      const receiptHeader = receiptHeaders['payment-receipt']
      let reference: string | undefined
      if (receiptHeader) {
        try {
          const parsed = JSON.parse(
            base64ToUtf8(receiptHeader),
          ) as { reference?: string }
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
        Promise.resolve().then(() => opts.onSettled!(reference!, opts.amount, 'mpp-charge', payerAddress)).catch(err => {
          logger('error', '[mpp-charge] onSettled callback error', { error: err })
          opts.onCallbackError?.(err, 'onSettled')
        })
      }

      next()
    } catch (err) {
      next(err)
    }
  }
}
