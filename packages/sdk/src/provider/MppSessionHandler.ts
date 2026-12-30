import type { Request, Response, NextFunction, RequestHandler } from 'express'
import { Keypair } from '@stellar/stellar-sdk'
import { stellar, close as channelClose, Store } from '@stellar/mpp/channel/server'
import { Mppx } from 'mppx/server'
import { Store as MppxStore } from 'mppx'
import type { RouteDockManifest } from '../types.js'
import { recordSessionSettlement } from './internal/vaultSettlement.js'
import {
  resolveVaultSettlementConfig,
  type VaultSettlementConfig,
} from '../internal/vaultConfig.js'
import { extractPayerAddress } from './payer.js'
import {
  channelAuthorizer,
  onVerifiedCredential,
  withTypedChannelErrors,
  type ChannelVerifyCredential,
} from './mppCompatibility.js'
import type { Method } from 'mppx'
import { resolveLogger, type RouteDockLogger } from '../internal/logger.js'
import { hexToBytes } from '../internal/encoding.js'
import { isChannelAlreadyClosed } from '../internal/channelCloseErrors.js'
import { readJsonBodyOnce, toBodylessFetchRequest } from './internal/nodeFetchRequest.js'
import {
  readStoredCumulative,
  resolveSessionDelete,
  voucherRecordKey as buildVoucherRecordKey,
} from './internal/sessionClose.js'
import { inCumulativeOrder } from './internal/voucherOrder.js'
import { createVoucherReplayGuard, type VoucherReplayOptions } from './internal/voucherReplay.js'

/** Store shape extended with optional atomic update operation. */
export type ChannelStore = MppxStore.Store & {
  update?: (key: string, fn: (prev: unknown) => unknown) => Promise<unknown>
}

/** Expected payload shape for voucher cumulative amount entries. */
export interface VoucherStoreValue {
  amount: string
  [key: string]: unknown
}

/** Validates that a stored store value is an object containing a numeric string amount. */
export function isVoucherStoreValue(value: unknown): value is VoucherStoreValue {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const candidate = value as Record<string, unknown>
  return typeof candidate.amount === 'string' && /^\d+$/.test(candidate.amount)
}

/** The last verified voucher: amount, its signature, and the payer it named. */
interface VerifiedVoucherRecord {
  amount: bigint
  signature: string
  payer: string | null
}

/**
 * The settlement a DELETE close produced, kept so a retried close can be
 * answered without a second on-chain close (#819). A retried DELETE carries
 * the same body amount against a record the successful close already reset to
 * zero, which used to re-run `channelClose` and surface the contract's
 * already-closed rejection as a 500.
 */
interface ClosedSessionRecord {
  closeTxHash: string
  /** Cumulative amount that was settled on-chain, in stroops. */
  amount: bigint
  closedAt: number
}

type Network = 'testnet' | 'mainnet'

const MPP_NETWORK: Record<Network, 'stellar:testnet' | 'stellar:pubnet'> = {
  testnet: 'stellar:testnet',
  mainnet: 'stellar:pubnet',
}

/** Why a live session was flagged as orphaned (never cleanly closed). */
export type OrphanReason = 'connection-closed' | 'idle-timeout'

/** Latest signed state of an orphaned session, enough for the reconciler to settle. */
export interface OrphanedSessionInfo {
  /** Cumulative amount of the highest voucher seen (human-readable, 7 dp). */
  cumulativeAmount: string
  /** Hex-encoded signature of the highest voucher seen. */
  lastSignature: string
  /** Number of vouchers received before teardown. */
  voucherCount: number
  /** What triggered the orphan flag. */
  reason: OrphanReason
}

/**
 * State of a session that was flagged orphaned and then served another
 * verified voucher. Same shape as `OrphanedSessionInfo`, except the amounts
 * describe the voucher that resumed the session and `reason` is what had
 * flagged it before it came back.
 */
export interface SessionResumedInfo {
  /** Cumulative amount of the voucher that resumed the session (7 dp). */
  cumulativeAmount: string
  /** Hex-encoded signature of that voucher. */
  lastSignature: string
  /** Vouchers received so far, including the one that resumed the session. */
  voucherCount: number
  /** What flagged the session orphaned before it resumed. */
  reason: OrphanReason
}

export interface MppSessionHandlerOptions {
  payeeSecretKey: string
  network: Network
  channelFactory: string
  rate: string
  assetContract?: string
  manifest: RouteDockManifest
  commitmentPublicKey: string
  /**
   * Persistent store backing mpp-session channel state and handler state.
   * Defaults to an in-memory store per handler; supply a durable store so
   * verified voucher state survives restarts and is shared across instances.
   */
  sessionStore?: Store.Store | undefined
  onSettled?: (txHash: string, totalPaid: string, mode: string, payer: string | null) => Promise<void>
  onSessionOpen?: (channelId: string, payer: string | null) => Promise<void>
  onVoucher?: (channelId: string, voucherIndex: number, cumulativeAmount: string, signature: string) => Promise<void>
  onCallbackError?: (err: unknown, cb: string) => void
  /**
   * Called when the client connection drops mid-session or the session goes
   * idle, before a clean close. Persist the session as `closing` so the
   * SessionReconciler can settle it with the latest signed voucher.
   */
  onOrphaned?: (channelId: string, info: OrphanedSessionInfo) => Promise<void>
  /**
   * Called once when a session that was flagged orphaned serves another
   * verified voucher, i.e. the agent came back. Move the persisted row out of
   * `closing` and back to `open` here so the SessionReconciler stops treating
   * the still-live session as abandoned. Fires before `onVoucher` for that
   * voucher.
   */
  onSessionResumed?: (channelId: string, info: SessionResumedInfo) => Promise<void>
  /**
   * Flag the session orphaned after this many milliseconds with no voucher
   * activity. Disabled when unset.
   */
  idleTimeoutMs?: number
  /** Log sink for internal error paths. Defaults to a console-backed logger. */
  logger?: RouteDockLogger
  /**
   * Record `session_settled` on the agent vault after each clean close.
   * `contract` is the vault's C... id; `rpcUrl` overrides the default Soroban
   * RPC endpoint for the configured network. Falls back to the deprecated
   * `AGENT_VAULT_CONTRACT`/`AGENT_VAULT_CONTRACT_ID` env vars when unset.
   */
  vaultSettlement?: VaultSettlementConfig
  /**
   * Bounds for accepting a resend of a voucher already verified (#833): the
   * client resends the same voucher after a 5xx, 429 or dropped connection.
   */
  sessionReplay?: VoucherReplayOptions
}

export function createMppSessionHandler(opts: MppSessionHandlerOptions): RequestHandler {
  const networkId = MPP_NETWORK[opts.network]
  const rateHuman = opts.rate
  const payeeKeypair = Keypair.fromSecret(opts.payeeSecretKey)
  const logger = resolveLogger(opts.logger)
  const voucherRecordKey = buildVoucherRecordKey(opts.channelFactory)
  // Kept after a clean close, and deliberately NOT cleared by the DELETE
  // reset, so a retried close can be answered from the settlement this handler
  // already broadcast instead of closing the channel twice (#819).
  const closeRecordKey = `routedock:session:close:${opts.channelFactory}`

  const innerStore = opts.sessionStore ?? Store.memory()
  const replayGuard = createVoucherReplayGuard(
    innerStore,
    `routedock:session:replay:${opts.channelFactory}`,
    opts.sessionReplay,
  )

  // The last voucher mppx actually verified — amount, its signature, and the
  // payer it named. Only `commit` (called after a successful verify) may set
  // this; nothing derived from an unverified header may reach it.
  let record: VerifiedVoucherRecord | null = null
  let voucherCount = 0
  let sessionOpened = false
  let orphanFlagged = false
  // Why `orphanFlagged` was set, reported back on the resume signal.
  let orphanFlagReason: OrphanReason = 'idle-timeout'
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  // Set once a session is settled via DELETE so teardown handlers don't
  // re-flag an already-closed session as orphaned.
  let settledCleanly = false
  // The settlement this handler already broadcast, kept across the DELETE reset
  // so a retried close replays the same hash instead of closing twice (#819).
  let closedRecord: ClosedSessionRecord | null = null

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
    // Don't keep the process alive solely for this timer.
    if (typeof idleTimer.unref === 'function') idleTimer.unref()
  }

  // `record` lives only in this handler instance's memory. A restarted or
  // rebuilt handler (or a different instance sharing the configured
  // `sessionStore`) loses it even though `commit` persisted it — so any path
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
  async function loadClosedRecord(): Promise<ClosedSessionRecord | null> {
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

  // Flag an open-but-unsettled session for the reconciler. Idempotent: a
  // session that was cleanly settled or already flagged is left untouched.
  async function flagOrphan(reason: OrphanReason): Promise<void> {
    await loadPersistedRecord()
    if (!sessionOpened || settledCleanly || orphanFlagged) return
    orphanFlagged = true
    orphanFlagReason = reason
    clearIdleTimer()

    const cumulativeAmount = record ? (Number(record.amount) / 1e7).toFixed(7) : '0.0000000'
    if (opts.onOrphaned) {
      try {
        await opts.onOrphaned(opts.channelFactory, {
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
    // A verified voucher on a flagged session means the agent is back: the
    // session is live again, so clear the flag and tell the app to take the
    // row out of `closing` before the reconciler settles it on-chain (#811).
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
        await opts.onSessionResumed(opts.channelFactory, {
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
          .then(() => opts.onSessionOpen!(opts.channelFactory, record!.payer))
          .catch((err) => {
            logger('error', '[mpp-session] onSessionOpen callback error', { error: err })
            opts.onCallbackError?.(err, 'onSessionOpen')
          })
      }
    }
    if (opts.onVoucher) {
      const humanAmount = (Number(record.amount) / 1e7).toFixed(7)
      Promise.resolve().then(() => opts.onVoucher!(opts.channelFactory, voucherCount, humanAmount, record!.signature)).catch(err => {
        logger('error', '[mpp-session] onVoucher callback error', { error: err })
        opts.onCallbackError?.(err, 'onVoucher')
      })
    }
  }

  const mppx = Mppx.create({
    secretKey: opts.payeeSecretKey,
    methods: [
      withTypedChannelErrors(
        inCumulativeOrder(
          onVerifiedCredential(
            stellar.channel({
              channel: opts.channelFactory,
              commitmentKey: opts.commitmentPublicKey,
              network: networkId,
              store: wrappedStore,
              sourceAccount: payeeKeypair.publicKey(),
              feePayer: channelAuthorizer(payeeKeypair),
            }) as Method.AnyServer,
            commit,
          ),
          innerStore,
          opts.channelFactory,
        ),
      ),
    ],
  })

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    let verificationOver: (() => void) | undefined
    try {
      if (req.method === 'DELETE') {
        await loadPersistedRecord()
        const priorClose = await loadClosedRecord()
        const body = (await readJsonBodyOnce(req)) as { amount?: string; signature?: string } | undefined
        const bodyAmount = body?.amount ? BigInt(body.amount) : 0n

        // Already settled: a retried DELETE carries the same body amount
        // against a record the first close reset to zero. Replay the recorded
        // hash instead of closing the channel again (#819).
        if (priorClose && bodyAmount <= priorClose.amount) {
          res.json({ closeTxHash: priorClose.closeTxHash, alreadyClosed: true })
          settledCleanly = true
          sessionOpened = false
          voucherCount = 0
          orphanFlagged = false
          record = null
          clearIdleTimer()
          return
        }

        const storedCumulative = await readStoredCumulative(innerStore, opts.channelFactory)
        const decision = resolveSessionDelete({ record, storedCumulative, body })

        if (decision.action === 'conflict') {
          res.status(409).json({ closeTxHash: null, error: decision.error })
          return
        }

        if (decision.action === 'close') {
          const closeAmount = decision.amount
          const closeSig = decision.signature
          const closePayer = record?.payer ?? null
          const vouchersClosed = voucherCount
          let closeTxHash: string
          try {
            closeTxHash = await channelClose({
              channel: opts.channelFactory,
              amount: closeAmount,
              signature: hexToBytes(closeSig),
              feePayer: channelAuthorizer(payeeKeypair),
              network: networkId,
            })
          } catch (err) {
            if (isChannelAlreadyClosed(err)) {
              // Closed on-chain but this handler holds no settlement hash for
              // it (evicted before the close landed). Terminal, not retryable:
              // answer 409 so the client stops instead of polling a 500 (#819).
              clearIdleTimer()
              settledCleanly = true
              sessionOpened = false
              voucherCount = 0
              orphanFlagged = false
              record = null
              await innerStore.delete(voucherRecordKey)
              await replayGuard.clear()
              res.status(409).json({
                error: 'channel_closed',
                message: 'channel is already closed on-chain',
              })
              return
            }
            throw err
          }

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

          // Clean close — suppress any orphan flagging for this session.
          settledCleanly = true
          clearIdleTimer()

          if (opts.onSettled) {
            const totalPaid = (Number(closeAmount) / 1e7).toFixed(7)
            Promise.resolve().then(() => opts.onSettled!(closeTxHash, totalPaid, 'mpp-session', closePayer)).catch(err => {
              logger('error', '[mpp-session] onSettled callback error', { error: err })
              opts.onCallbackError?.(err, 'onSettled')
            })
          }

          // Respond before the vault record so confirmation polling can never
          // delay the close response.
          res.json({ closeTxHash })

          // Optionally record session_settled on the agent vault. The vault
          // authorizes this call with the allowlisted payee's own key — the
          // transaction source — so the payee secret is the only key held and
          // the vault admin secret is never read. recordSessionSettlement
          // never throws; it logs failures with the tx hash and reason and
          // reports them through onCallbackError.
          const vaultConfig = resolveVaultSettlementConfig(opts.vaultSettlement, logger)
          if (vaultConfig) {
            await recordSessionSettlement(
              {
                config: vaultConfig,
                network: opts.network,
                payeeSecretKey: opts.payeeSecretKey,
                channelId: opts.channelFactory,
                payer: closePayer,
                amount: closeAmount,
                voucherCount: vouchersClosed,
              },
              { logger, onCallbackError: opts.onCallbackError },
            )
          }
        } else {
          res.json({ closeTxHash: null, message: 'no vouchers received' })
        }

        sessionOpened = false
        voucherCount = 0
        orphanFlagged = false
        record = null
        await innerStore.delete(voucherRecordKey)
        await replayGuard.clear()
        clearIdleTimer()
        return
      }

      // A byte-identical resend of a voucher this channel already verified
      // (the client retrying after a 5xx, 429 or dropped connection) goes to
      // the route again without re-verifying or committing it (#833).
      const endpoint =
        (req.originalUrl ?? `${req.baseUrl ?? ''}${req.path ?? ''}`).split('?')[0] || '/'
      const authorization = req.headers['authorization']
      const replayKey = await replayGuard.keyFor(
        typeof authorization === 'string' ? authorization : undefined,
        req.method,
        endpoint,
      )
      const trackResponse = (key: string) => {
        res.on('finish', () => { void replayGuard.settle(key, res.statusCode) })
        // Same disconnect guard as a first send: see below.
        res.on('close', () => {
          if (!res.writableFinished) void flagOrphan('connection-closed')
        })
      }
      if (replayKey) {
        const admitted = await replayGuard.admit(replayKey)
        if (admitted === 'replay') {
          logger('debug', '[mpp-session] resent voucher accepted without re-verification')
          trackResponse(replayKey)
          next()
          return
        }
        verificationOver = admitted
      }

      // Never hand mppx the live body stream: the route's parser still needs it.
      const fetchReq = toBodylessFetchRequest(req, res)

      const result = await (mppx as unknown as {
        channel: (o: { amount: string; description?: string }) =>
          (r: globalThis.Request) => Promise<{
            status: number
            challenge?: globalThis.Response
            withReceipt?: (r: globalThis.Response) => globalThis.Response
          }>
      }).channel({
        amount: rateHuman,
        description: opts.manifest.name,
      })(fetchReq)

      if (result.status === 402) {
        const challenge = result.challenge!
        res.status(402)
        challenge.headers.forEach((v: string, k: string) => res.setHeader(k, v))
        const body = await challenge.text()
        res.send(body)
        return
      }

      // Payment verified. Detect connection teardown so a client crash mid-
      // session flags the channel for the reconciler instead of leaking
      // in-memory state and leaving the Supabase row stuck `open`.
      // mpp-session over HTTP is one request per voucher, so the listener is
      // armed per request. Listen on the response: `req` 'close' also fires on
      // normal completion (Node >= 16). Only a response cut off before it
      // finished counts as a disconnect.
      if (replayKey) {
        await replayGuard.remember(replayKey)
        verificationOver?.()
        trackResponse(replayKey)
      } else {
        res.on('close', () => {
          if (!res.writableFinished) void flagOrphan('connection-closed')
        })
      }

      next()
    } catch (err) {
      next(err)
    } finally {
      verificationOver?.()
    }
  }
}
