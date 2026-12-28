/**
 * Session Reconciler — Recovery mechanism for orphaned MPP sessions
 *
 * Scans Supabase for sessions marked as "closing" (client initiated close but
 * provider crashed before broadcasting settlement). Recovers abandoned funds by
 * broadcasting the channel close transaction with the latest signed commitment.
 *
 * Idempotent: Safe to run multiple times on the same session (settlement_tx_hash
 * acts as deduplication key).
 */

import { Keypair } from '@stellar/stellar-sdk'
import type { SupabaseClient } from '@supabase/supabase-js'
import { usdcToStroops } from '../internal/usdc.js'
import { hexToBytes } from '../internal/encoding.js'
import { channelAuthorizer, formatMppError } from './mppCompatibility.js'
import { withAccount } from './internal/accountQueue.js'
import { resolveLogger, type RouteDockLogger } from '../internal/logger.js'
import { isChannelAlreadyClosed } from '../internal/channelCloseErrors.js'
import {
  readClosedChannel,
  type ClosedChannelObservation,
  type ClosedChannelReader,
} from './internal/channelOutcome.js'

export type { ClosedChannelObservation, ClosedChannelReader } from './internal/channelOutcome.js'

type Network = 'testnet' | 'mainnet'

const MPP_NETWORK: Record<Network, 'stellar:testnet' | 'stellar:pubnet'> = {
  testnet: 'stellar:testnet',
  mainnet: 'stellar:pubnet',
}

type ChannelCloseFn = (args: {
  channel: string
  amount: bigint
  signature: Uint8Array
  feePayer: { envelopeSigner: Keypair }
  network: 'stellar:testnet' | 'stellar:pubnet'
}) => Promise<string>

export interface SessionReconcilerOptions {
  supabase: SupabaseClient
  network: Network
  payeeSecretKey: string
  onRecovered?: (channelId: string, txHash: string, totalPaid: string) => Promise<void>
  /** Injectable for testing. Defaults to @stellar/mpp/channel/server close() */
  channelClose?: ChannelCloseFn
  /**
   * Injectable on-chain read used when `close()` reports the channel is already
   * closed. Defaults to reading the contract's `withdrawn()` balance and
   * settlement events through the same Soroban RPC `close()` uses.
   */
  readClosedChannel?: ClosedChannelReader
  /** Failed close attempts before a row is moved to the terminal `failed` status. Default 5. */
  maxReconcileAttempts?: number
  /**
   * Minimum inactivity before a `closing` row is treated as abandoned, in
   * milliseconds. Only rows whose `updated_at` is older than this are closed
   * on-chain, so a session that resumed and kept verifying vouchers is left
   * alone. Keep it above the largest `idleTimeoutMs` any provider sets.
   * Default 30 minutes.
   */
  minIdleMs?: number
}

export interface ReconciliationStats {
  orphanedCount: number
  recoveredCount: number
  skippedCount: number
  failedCount: number
  /** Rows whose channel was already closed on-chain and whose settlement to this payee was confirmed; marked `closed` without a new close. */
  alreadyClosedCount: number
  /** Rows whose channel was already closed on-chain and whose deposit was refunded to the funder; marked `refunded`. */
  refundedCount: number
  /** Rows moved to the terminal `failed` status this run (attempt limit reached). */
  terminalCount: number
  errors: Array<{ channelId: string; reason: string }>
}

const DEFAULT_MAX_RECONCILE_ATTEMPTS = 5

/**
 * Default inactivity window for a `closing` row. The documented wiring flags a
 * session orphaned after `idleTimeoutMs: 5 * 60_000` and runs the reconciler
 * every 15 minutes, so anything under ~20 minutes would close live sessions
 * that resumed between two cron runs (#811).
 */
const DEFAULT_MIN_IDLE_MS = 30 * 60_000

export function decimalToStroops(amountStr: string): bigint {
  return usdcToStroops(amountStr)
}

/**
 * Scan for abandoned sessions and attempt recovery.
 * Idempotent: sessions with settlement_tx_hash are skipped (already recovered).
 */
export async function reconcileAbandonedSessions(
  opts: SessionReconcilerOptions,
): Promise<ReconciliationStats> {
  const stats: ReconciliationStats = {
    orphanedCount: 0,
    recoveredCount: 0,
    skippedCount: 0,
    failedCount: 0,
    alreadyClosedCount: 0,
    refundedCount: 0,
    terminalCount: 0,
    errors: [],
  }
  const maxAttempts = opts.maxReconcileAttempts ?? DEFAULT_MAX_RECONCILE_ATTEMPTS
  const minIdleMs = opts.minIdleMs ?? DEFAULT_MIN_IDLE_MS
  // A voucher write bumps `updated_at` through the existing trigger, so a row
  // that is still being paid is newer than this cutoff and never selected.
  const idleCutoffMs = Date.now() - minIdleMs

  const payeeKeypair = Keypair.fromSecret(opts.payeeSecretKey)
  const networkId = MPP_NETWORK[opts.network]

  try {
    // Query for sessions in "closing" state with no settlement_tx_hash
    const { data: closingSessions, error } = await opts.supabase
      .from('sessions')
      .select('channel_id, channel_contract, cumulative_amount, last_signature, settlement_tx_hash, reconcile_attempts, updated_at')
      .eq('status', 'closing')
      .eq('network', opts.network)
      .eq('payee', payeeKeypair.publicKey())
      .is('settlement_tx_hash', null)
      .not('last_signature', 'is', null)
      .order('updated_at', { ascending: true })
      .limit(100)

    if (error) {
      throw new Error(`Failed to query sessions: ${error.message}`)
    }

    // Only rows nobody has touched for `minIdleMs` are abandoned. A row the
    // reconciler already attempted is exempt: its `updated_at` was bumped by
    // this job's own retry bookkeeping, not by session activity (#811).
    const abandonedSessions = (closingSessions ?? []).filter((session) => {
      if ((session.reconcile_attempts ?? 0) > 0) return true
      const updatedAt = Date.parse(String(session.updated_at ?? ''))
      // A row without a readable timestamp cannot be shown to be live, so it
      // stays eligible rather than being skipped forever.
      if (!Number.isFinite(updatedAt)) return true
      return updatedAt < idleCutoffMs
    })

    stats.orphanedCount = abandonedSessions.length

    if (abandonedSessions.length === 0) {
      return stats
    }

    // Attempt to recover each session
    for (const session of abandonedSessions) {
      const channelId = session.channel_contract || session.channel_id
      let closeAmount: bigint | undefined
      try {
        const {
          channel_id: sessionId,
          cumulative_amount,
          last_signature,
        } = session

        // Validate required fields
        if (!channelId || !cumulative_amount || !last_signature) {
          stats.skippedCount++
          continue
        }

        const resolvedCloseAmount = decimalToStroops(cumulative_amount)
        closeAmount = resolvedCloseAmount
        const closeSig = hexToBytes(last_signature)

        // Broadcast channel close transaction
        const closeFn: ChannelCloseFn =
          opts.channelClose ??
          (await import('@stellar/mpp/channel/server')).close

        // Submitted from the payee account: queue it with the provider's
        // other settlements from that account in this process (#834).
        const closeTxHash = await withAccount(opts.network, payeeKeypair.publicKey(), () =>
          closeFn({
            channel: channelId,
            amount: closeAmount,
            signature: closeSig,
            feePayer: channelAuthorizer(payeeKeypair),
            network: networkId as 'stellar:testnet' | 'stellar:pubnet',
          }),
        )
        const closeTxHash = await closeFn({
          channel: channelId,
          amount: resolvedCloseAmount,
          signature: closeSig,
          feePayer: channelAuthorizer(payeeKeypair),
          network: networkId as 'stellar:testnet' | 'stellar:pubnet',
        })

        // Mark session as recovered
        const totalPaid = (Number(resolvedCloseAmount) / 1e7).toFixed(7)
        const { error: updateError } = await opts.supabase
          .from('sessions')
          .update({
            status: 'closed',
            settlement_tx_hash: closeTxHash,
            updated_at: new Date().toISOString(),
          })
          .eq('channel_id', sessionId)

        if (updateError) {
          throw new Error(`Failed to update session: ${updateError.message}`)
        }

        stats.recoveredCount++

        if (opts.onRecovered) {
          await opts.onRecovered(channelId, closeTxHash, totalPaid)
        }
      } catch (err) {
        let reason = formatMppError(err)

        // A lost status update (or a DELETE close) leaves the channel closed
        // on-chain while the row is still `closing`. Self-heal only after the
        // on-chain read confirms whether this payee was paid or the funder
        // reclaimed the deposit; a row is never marked `closed` on the wording
        // of the close error alone.
        if (
          closeAmount !== undefined &&
          (isChannelAlreadyClosed(err) || isChannelAlreadyClosed(reason))
        ) {
          const readClosed = opts.readClosedChannel ?? readClosedChannel
          let observation: ClosedChannelObservation | undefined
          let observationError: string | undefined
          try {
            observation = await readClosed({
              channelId,
              network: opts.network,
              payee: payeeKeypair.publicKey(),
              expectedAmount: closeAmount,
            })
          } catch (readError) {
            observationError = formatMppError(readError)
          }

          if (
            observation &&
            (observation.outcome === 'settled' || observation.outcome === 'refunded')
          ) {
            const settled = observation.outcome === 'settled'
            const withdrawn =
              observation.withdrawn !== undefined
                ? ` (${observation.withdrawn} stroops withdrawn${
                    observation.withdrawn < closeAmount ? ` of ${closeAmount} expected` : ''
                  })`
                : ''
            const { error: closeError } = await opts.supabase
              .from('sessions')
              .update({
                status: settled ? 'closed' : 'refunded',
                ...(settled && observation.txHash
                  ? { settlement_tx_hash: observation.txHash }
                  : {}),
                last_reconcile_error: settled
                  ? `channel already closed on-chain: settled to payee${withdrawn}`
                  : `channel already closed on-chain: refunded to funder${withdrawn}`,
                updated_at: new Date().toISOString(),
              })
              .eq('channel_id', session.channel_id)

            if (!closeError) {
              if (settled) stats.alreadyClosedCount++
              else stats.refundedCount++
              continue
            }
            reason = `${reason} (failed to record ${observation.outcome} outcome: ${closeError.message})`
          } else {
            reason = observationError
              ? `${reason} (on-chain outcome unknown: ${observationError})`
              : `${reason} (on-chain outcome unknown)`
          }
        }

        stats.failedCount++
        stats.errors.push({ channelId: session.channel_id, reason })

        // Record the failure and move the row to the back of the queue.
        const attempts = (Number(session.reconcile_attempts) || 0) + 1
        const terminal = attempts >= maxAttempts
        const { error: bookkeepingError } = await opts.supabase
          .from('sessions')
          .update({
            reconcile_attempts: attempts,
            last_reconcile_error: reason,
            updated_at: new Date().toISOString(),
            ...(terminal ? { status: 'failed' } : {}),
          })
          .eq('channel_id', session.channel_id)

        if (bookkeepingError) {
          stats.errors.push({
            channelId: session.channel_id,
            reason: `Failed to record reconcile failure: ${bookkeepingError.message}`,
          })
        } else if (terminal) {
          stats.terminalCount++
        }
      }
    }

    return stats
  } catch (err) {
    throw new Error(
      `Session reconciliation failed: ${formatMppError(err)}`,
    )
  }
}

/**
 * Run reconciliation on provider startup.
 * Logs results and recovers orphaned sessions before accepting new connections.
 */
export async function runStartupReconciliation(
  opts: SessionReconcilerOptions,
  logger?: RouteDockLogger,
): Promise<void> {
  const log = resolveLogger(logger)

  log('info', '[SessionReconciler] Running startup reconciliation...')

  try {
    const stats = await reconcileAbandonedSessions(opts)

    if (stats.orphanedCount === 0) {
      log('info', '[SessionReconciler] No orphaned sessions found')
      return
    }

    log(
      'info',
      `[SessionReconciler] Found ${stats.orphanedCount} orphaned session(s). ` +
      `Recovered: ${stats.recoveredCount}, Skipped: ${stats.skippedCount}, Failed: ${stats.failedCount}, ` +
      `Already closed: ${stats.alreadyClosedCount}, Refunded: ${stats.refundedCount}, ` +
      `Moved to failed: ${stats.terminalCount}`,
    )

    if (stats.errors.length > 0) {
      log('warn', '[SessionReconciler] Reconciliation errors:')
      for (const err of stats.errors) {
        log('warn', `  - ${err.channelId}: ${err.reason}`)
      }
    }
  } catch (err) {
    log('error', `[SessionReconciler] Startup reconciliation failed: ${formatMppError(err)}`)
    // Non-fatal: allow server to start even if reconciliation fails
  }
}
