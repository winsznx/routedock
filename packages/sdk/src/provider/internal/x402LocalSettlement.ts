import { createEd25519Signer } from '@x402/stellar'
import type { Network as X402Network } from '@x402/core/types'
import {
  DEFAULT_RETRY_AFTER_SECONDS,
  SettlementBusyError,
  settlementAttemptWindow,
  withAnyAccount,
} from './accountQueue.js'
import { createLocalFacilitator, type LocalFacilitator } from './localFacilitator.js'

type VerifyPayload = Parameters<LocalFacilitator['verify']>[0]
type Requirements = Parameters<LocalFacilitator['verify']>[1]
type SettleResponse = Awaited<ReturnType<LocalFacilitator['settle']>>
type VerifyResponse = Awaited<ReturnType<LocalFacilitator['verify']>>

/**
 * Settle failure reasons that come from the settlement account, not from the
 * payment. The facilitator only reaches submission after `verify` (including
 * a simulation) has accepted the payment, and a rejected submission puts
 * nothing on chain, so the payer's authorization is still unused and the same
 * payment can be rebuilt on a fresh sequence number. A sequence collision
 * (txBadSeq) and a busy account (TRY_AGAIN_LATER) both end up here.
 */
const RETRYABLE_SETTLE_REASONS: ReadonlySet<string> = new Set([
  'settle_exact_stellar_transaction_submission_failed',
  'settle_exact_stellar_signer_selection_failed',
])

export interface LocalSettlementRetry {
  /** Settlement attempts per payment, the first included. Default 3. */
  attempts?: number
  /** Delay before each retry, in ms; the last value repeats. Default 500, 1500. */
  delaysMs?: readonly number[]
  /**
   * Longest wait for a free settlement account, counted from the first attempt
   * and shared by every retry. Default 30 s.
   */
  waitTimeoutMs?: number
  /** Longest one settlement may hold its account. Default 80 s. */
  holdTimeoutMs?: number
}

export type LocalSettleOutcome =
  | { kind: 'settled'; result: SettleResponse }
  | { kind: 'rejected'; result: SettleResponse }
  | { kind: 'busy'; reason: string; retryAfterSeconds: number }

export interface LocalX402Settler {
  /** Every settlement account; list them all in `extra.facilitatorAddresses`. */
  readonly addresses: readonly string[]
  verify(payload: unknown, requirements: Requirements): Promise<VerifyResponse>
  settle(payload: unknown, requirements: Requirements): Promise<LocalSettleOutcome>
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * The local (testnet, or mainnet without the hosted facilitator) x402
 * settlement path, shared by the Express, Fastify and Hono adapters.
 *
 * Each signer account gets its own facilitator that always settles from that
 * account, and settlements go through the process-wide account queue, so no
 * two submissions from one account overlap. Every facilitator is built with
 * all the signers, so its safety checks (a signer can never be the payer or
 * appear in the payment's authorization) cover every account. They come from
 * `createLocalFacilitator`, so agent-vault (C...) payers settle from any
 * signer (#831).
 */
export function createLocalX402Settler(
  network: string,
  caip2: X402Network,
  signerSecrets: readonly string[],
  retry: LocalSettlementRetry = {},
): LocalX402Settler {
  const signers = signerSecrets.map((secret) => createEd25519Signer(secret, caip2))
  const addresses = signers.map((signer) => signer.address)
  const facilitators = new Map<string, LocalFacilitator>(
    addresses.map((address) => [
      address,
      createLocalFacilitator(signers, { selectSigner: () => address }),
    ]),
  )
  const verifier = facilitators.get(addresses[0]!)!
  const attempts = Math.max(1, retry.attempts ?? 3)
  const delays = retry.delaysMs && retry.delaysMs.length > 0 ? retry.delaysMs : [500, 1500]

  return {
    addresses,
    verify: (payload, requirements) => verifier.verify(payload as VerifyPayload, requirements),
    async settle(payload, requirements) {
      const nextAttempt = settlementAttemptWindow(retry)
      let reason = 'settlement accounts busy'
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (attempt > 0) await sleep(delays[Math.min(attempt - 1, delays.length - 1)]!)
        const queue = nextAttempt()
        if (!queue) break
        let result: SettleResponse
        try {
          result = await withAnyAccount(
            network,
            addresses,
            (address) => facilitators.get(address)!.settle(payload as VerifyPayload, requirements),
            queue,
          )
        } catch (err) {
          if (err instanceof SettlementBusyError) {
            return { kind: 'busy', reason: 'settlement accounts busy', retryAfterSeconds: err.retryAfterSeconds }
          }
          throw err
        }
        if (result.success) return { kind: 'settled', result }
        const failure = (result as { errorReason?: string }).errorReason ?? ''
        if (!RETRYABLE_SETTLE_REASONS.has(failure)) return { kind: 'rejected', result }
        reason = failure
      }
      return { kind: 'busy', reason, retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS }
    },
  }
}
