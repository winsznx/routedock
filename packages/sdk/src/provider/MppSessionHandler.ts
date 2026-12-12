import type { Request, Response, NextFunction, RequestHandler } from 'express'
import { Keypair } from '@stellar/stellar-sdk'
import {
  stellar,
  close as channelClose,
  Store,
  type ChannelState,
} from '@stellar/mpp/channel/server'
import { Mppx, Request as MppxRequest } from 'mppx/server'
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
import {
  channelClosedKey,
  channelClosedMarker,
  channelDisputeKey,
  resolveChannelStateCheck,
  withCachedChannelStateCheck,
  type ChannelStateCheckOptions,
} from './internal/channelStateCheck.js'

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

type Network = 'testnet' | 'mainnet'

const MPP_NETWORK: Record<Network, 'stellar:testnet' | 'stellar:pubnet'> = {
  testnet: 'stellar:testnet',
  mainnet: 'stellar:pubnet',
}

/**
 * Why a live session was flagged as orphaned (never cleanly closed).
 * `dispute` means the payer called `close_start` on-chain and RouteDock's own
 * close with the latest voucher failed, so the reconciler must settle before
 * the refund waiting period ends.
 */
export type OrphanReason = 'connection-closed' | 'idle-timeout' | 'dispute'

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

export interface MppSessionHandlerOptions {
  payeeSecretKey: string
  network: Network
  channelFactory: string
  rate: string
  assetContract?: string
  manifest: RouteDockManifest
  commitmentPublicKey: string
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
   * On-chain channel state check for vouchers. When enabled, a voucher above
   * the channel balance, or one arriving after the channel's close-effective
   * ledger, is rejected with 402. Defaults to enabled on `mainnet` and
   * disabled on `testnet`. Each check is five Soroban RPC simulations; set
   * `maxAgeMs` to reuse a recent read.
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
   * Called when the on-chain check sees `close_start` on the channel. The
   * handler then closes the channel with the highest verified voucher, or
   * flags the session orphaned with reason `dispute` if that close fails.
   */
  onDisputeDetected?: (channelId: string, state: ChannelState) => void | Promise<void>
}

export function createMppSessionHandler(opts: MppSessionHandlerOptions): RequestHandler {
  const networkId = MPP_NETWORK[opts.network]
  const rateHuman = opts.rate
  const payeeKeypair = Keypair.fromSecret(opts.payeeSecretKey)
  const logger = resolveLogger(opts.logger)
  const voucherRecordKey = `routedock:session:voucher:${opts.channelFactory}`

  const innerStore = Store.memory()

  // The last voucher mppx actually verified — amount, its signature, and the
  // payer it named. Only `commit` (called after a successful verify) may set
  // this; nothing derived from an unverified header may reach it.
  let record: VerifiedVoucherRecord | null = null
  let voucherCount = 0
  let sessionOpened = false
  let orphanFlagged = false
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  // Set once a session is settled via DELETE so teardown handlers don't
  // re-flag an already-closed session as orphaned.
  let settledCleanly = false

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

  // Unlike the Hono adapter, `innerStore` here is always a fresh
  // `Store.memory()` created inside this closure (there is no
  // `sessionStore` option to inject an externally-owned store) — so it does
  // NOT survive this handler being evicted and recreated; `record` and
  // `innerStore` are lost together. This re-read only protects against
  // `record` and `innerStore` disagreeing within a single handler's
  // lifetime, which the current code never lets happen (both are cleared
  // together on DELETE) — kept for parity with the Hono adapter and as a
  // defensive read against future changes, not as a claim that it survives
  // eviction. Never overwrites an in-memory record that is already set.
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

  // Flag an open-but-unsettled session for the reconciler. Idempotent: a
  // session that was cleanly settled or already flagged is left untouched.
  async function flagOrphan(reason: OrphanReason): Promise<void> {
    await loadPersistedRecord()
    // A dispute re-flags an already orphaned session: the reconciler has to
    // settle it before the refund waiting period ends, not at its own pace.
    if (!sessionOpened || settledCleanly || (orphanFlagged && reason !== 'dispute')) return
    orphanFlagged = true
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

  const stateCheck = resolveChannelStateCheck(opts.channelStateCheck, opts.network)
  // Set by mppx's dispute callback while a voucher is being verified and
  // consumed once that verify finishes, so the close uses the voucher it was
  // verifying when that one turns out valid.
  let pendingDispute: ChannelState | null = null
  let disputeSettling = false
  let disputeHandled = false
  const disputeKey = channelDisputeKey(opts.channelFactory)

  function buildChannelMethod(checkOnChainState: boolean): Method.AnyServer {
    return stellar.channel({
      channel: opts.channelFactory,
      commitmentKey: opts.commitmentPublicKey,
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
      channel: opts.channelFactory,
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
  // voucher is served on a channel this handler has already closed. mppx only
  // writes it for closes it performs itself.
  async function markChannelClosed(txHash: string, amount: bigint): Promise<void> {
    try {
      await innerStore.put(channelClosedKey(opts.channelFactory), channelClosedMarker(txHash, amount))
    } catch (err) {
      logger('error', '[mpp-session] Failed to record channel close in the session store', {
        error: err,
      })
    }
  }

  // Broadcasts the close and runs the clean-close bookkeeping shared by a
  // DELETE and a dispute response. Throws if the close broadcast fails, with
  // the orphan state still armed. `beforeVaultRecord` lets the DELETE path
  // answer the client before the vault record is awaited.
  async function settle(
    closeAmount: bigint,
    closeSig: string,
    beforeVaultRecord?: (closeTxHash: string) => void,
  ): Promise<string> {
    const closePayer = record?.payer ?? null
    const vouchersClosed = voucherCount
    const closeTxHash = await channelClose({
      channel: opts.channelFactory,
      amount: closeAmount,
      signature: hexToBytes(closeSig),
      feePayer: channelAuthorizer(payeeKeypair),
      network: networkId,
      ...(opts.rpcUrl ? { rpcUrl: opts.rpcUrl } : {}),
    })

    // Clean close — suppress any orphan flagging for this session.
    settledCleanly = true
    clearIdleTimer()
    await markChannelClosed(closeTxHash, closeAmount)

    if (opts.onSettled) {
      const totalPaid = (Number(closeAmount) / 1e7).toFixed(7)
      Promise.resolve().then(() => opts.onSettled!(closeTxHash, totalPaid, 'mpp-session', closePayer)).catch(err => {
        logger('error', '[mpp-session] onSettled callback error', { error: err })
        opts.onCallbackError?.(err, 'onSettled')
      })
    }

    // Respond before the vault record so confirmation polling can never
    // delay the close response.
    beforeVaultRecord?.(closeTxHash)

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
    return closeTxHash
  }

  async function resetSession(): Promise<void> {
    sessionOpened = false
    voucherCount = 0
    orphanFlagged = false
    record = null
    await innerStore.delete(voucherRecordKey)
    clearIdleTimer()
  }


  // Claims the one dispute response this channel gets. A channel in its
  // refund window stays there, so every later voucher would otherwise
  // rebroadcast a close and call onOrphaned('dispute') again. The claim is
  // kept in memory and in the session store.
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
    void settleOnDispute(state).finally(() => { disputeSettling = false })
  }

  async function settleOnDispute(state: ChannelState): Promise<void> {
    await loadPersistedRecord()
    // Nothing verified to close with yet: leave the claim open so the next
    // verified voucher can respond.
    if (!record || !record.signature) return
    if (!(await claimDispute())) return
    logger('warn', '[mpp-session] Channel dispute detected on-chain', {
      channel: opts.channelFactory,
      closeEffectiveAtLedger: state.closeEffectiveAtLedger,
      currentLedger: state.currentLedger,
    })
    if (opts.onDisputeDetected) {
      Promise.resolve()
        .then(() => opts.onDisputeDetected!(opts.channelFactory, state))
        .catch((err) => {
          logger('error', '[mpp-session] onDisputeDetected callback error', { error: err })
          opts.onCallbackError?.(err, 'onDisputeDetected')
        })
    }
    try {
      await settle(record.amount, record.signature)
      await resetSession()
    } catch (err) {
      logger('error', '[mpp-session] Dispute close failed; flagging session for the reconciler', {
        error: err,
      })
      await flagOrphan('dispute')
    }
  }

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (req.method === 'DELETE') {
        await loadPersistedRecord()
        const body = req.body as { amount?: string; signature?: string } | undefined
        const bodyAmount = body?.amount ? BigInt(body.amount) : 0n
        const recordAmount = record?.amount ?? 0n
        let closeAmount: bigint
        let closeSig: string
        if (bodyAmount > recordAmount) {
          closeAmount = bodyAmount
          closeSig = body?.signature ?? record?.signature ?? ''
        } else {
          closeAmount = recordAmount
          closeSig = record?.signature ?? ''
        }

        if (closeAmount > 0n && closeSig) {
          await settle(closeAmount, closeSig, (closeTxHash) => {
            res.json({ closeTxHash })
          })
        } else {
          res.json({ closeTxHash: null, message: 'no vouchers received' })
        }

        await resetSession()
        return
      }

      const fetchReq = MppxRequest.fromNodeListener(req, res)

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
      res.on('close', () => {
        if (!res.writableFinished) void flagOrphan('connection-closed')
      })

      next()
    } catch (err) {
      next(err)
    }
  }
}
