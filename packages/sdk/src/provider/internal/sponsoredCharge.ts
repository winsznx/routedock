import { Keypair } from '@stellar/stellar-sdk'
import { stellar } from '@stellar/mpp/charge/server'
import { Credential, type Method } from 'mppx'
import { SettlementBusyError, withAnyAccount, DEFAULT_RETRY_AFTER_SECONDS } from './accountQueue.js'
import type { LocalSettlementRetry } from './x402LocalSettlement.js'

export interface SponsoredChargeOptions {
  recipient: string
  currency: string
  /** CAIP-2 id passed to @stellar/mpp. */
  network: 'stellar:testnet' | 'stellar:pubnet'
  /** RouteDock network name, used to key the account queue. */
  accountNetwork: 'testnet' | 'mainnet'
  /** Envelope signers that sponsor the charge transaction (payee key by default). */
  signerSecrets: readonly string[]
  retry?: LocalSettlementRetry
}

export interface SponsoredCharge {
  /** The charge method to register with Mppx.create. */
  method: Method.AnyServer
  /**
   * After a 402 from mppx, reports whether that credential was refused only
   * because no settlement account could take it, with the Retry-After to send.
   * Reads and clears the mark.
   */
  takeBusy(authorization: string | undefined): number | undefined
}

/**
 * A rejected broadcast happens before anything reaches the chain, so the
 * payer's authorization is unused and the charge can be rebuilt on a fresh
 * sequence number. A transaction that was broadcast but not confirmed is
 * never retried: it may still land.
 */
function isBroadcastRejection(err: unknown): boolean {
  const message = err instanceof Error ? err.message : ''
  return /sendTransaction returned ERROR|could not broadcast transaction/.test(message)
}

const BUSY_MARK_TTL_MS = 60_000
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * The sponsored mpp-charge method, with its submissions serialized per fee
 * payer account through the process-wide account queue (#834).
 *
 * @stellar/mpp rebuilds the payer's transaction on the envelope signer's
 * account and submits it from there. The challenge only says the fee is
 * sponsored, not by whom, so any signer can take any credential: one charge
 * method is built per signer, and each verification runs on whichever
 * signer's lane frees up first.
 */
export function createSponsoredCharge(opts: SponsoredChargeOptions): SponsoredCharge {
  const methods = new Map<string, Method.AnyServer>()
  for (const secret of opts.signerSecrets) {
    methods.set(
      Keypair.fromSecret(secret).publicKey(),
      // `stellar(...)` is the charge method factory (`stellar.charge` is the same function).
      stellar({
        recipient: opts.recipient,
        currency: opts.currency,
        network: opts.network,
        feePayer: { envelopeSigner: secret },
      }) as unknown as Method.AnyServer,
    )
  }
  const addresses = [...methods.keys()]
  const first = methods.get(addresses[0]!)!
  const attempts = Math.max(1, opts.retry?.attempts ?? 3)
  const delays = opts.retry?.delaysMs && opts.retry.delaysMs.length > 0 ? opts.retry.delaysMs : [500, 1500]
  const busyMarks = new Map<string, number>()

  const markBusy = (challengeId: string | undefined, retryAfterSeconds: number) => {
    if (!challengeId) return
    busyMarks.set(challengeId, retryAfterSeconds)
    const timer = setTimeout(() => busyMarks.delete(challengeId), BUSY_MARK_TTL_MS)
    ;(timer as { unref?: () => void }).unref?.()
  }

  type VerifyParameters = Parameters<Method.AnyServer['verify']>[0]
  const verify = async (parameters: VerifyParameters) => {
    const challengeId = (parameters as { credential?: { challenge?: { id?: string } } }).credential
      ?.challenge?.id
    let lastError: unknown
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await sleep(delays[Math.min(attempt - 1, delays.length - 1)]!)
      try {
        return await withAnyAccount(
          opts.accountNetwork,
          addresses,
          (address) => methods.get(address)!.verify(parameters),
          {
            ...(opts.retry?.waitTimeoutMs !== undefined ? { waitTimeoutMs: opts.retry.waitTimeoutMs } : {}),
            ...(opts.retry?.holdTimeoutMs !== undefined ? { holdTimeoutMs: opts.retry.holdTimeoutMs } : {}),
          },
        )
      } catch (err) {
        if (err instanceof SettlementBusyError) {
          markBusy(challengeId, err.retryAfterSeconds)
          throw err
        }
        if (!isBroadcastRejection(err)) throw err
        lastError = err
      }
    }
    markBusy(challengeId, DEFAULT_RETRY_AFTER_SECONDS)
    throw lastError
  }

  return {
    method: { ...first, verify } as Method.AnyServer,
    takeBusy(authorization) {
      if (!authorization) return undefined
      let challengeId: string
      try {
        challengeId = Credential.deserialize(authorization).challenge.id
      } catch {
        return undefined
      }
      const retryAfter = busyMarks.get(challengeId)
      if (retryAfter !== undefined) busyMarks.delete(challengeId)
      return retryAfter
    },
  }
}
