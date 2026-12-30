import type { Method } from 'mppx'
import { readStoredCumulative } from './sessionClose.js'

/**
 * Verifies a channel's vouchers in cumulative order (#833).
 *
 * `stream({ concurrency })` signs several vouchers and sends each on its own
 * connection, so they can arrive in any order. @stellar/mpp only accepts a
 * cumulative above the last one it verified: if voucher 3 is verified before
 * voucher 2, voucher 2 is refused with a 402 and the stream ends.
 *
 * A voucher that leaves a gap (its cumulative is more than one item above the
 * verified one) therefore waits for the vouchers below it. The wait is
 * bounded by `waitMs`: a client may legitimately skip a cumulative (a request
 * aborted after signing), and then the voucher is verified as it stands. A
 * voucher without a gap is never delayed.
 *
 * The amount is read before the signature is checked, so it only decides when
 * a voucher is verified, never whether. At most `MAX_WAITING` vouchers wait;
 * any beyond that are verified as soon as the lane is free.
 */

/** Longest a voucher waits for the ones below it. */
const DEFAULT_WAIT_MS = 2_000
const MAX_WAITING = 64

type VerifyParameters = Parameters<Method.AnyServer['verify']>[0]
type VerifyResult = Awaited<ReturnType<Method.AnyServer['verify']>>

interface Waiter {
  amount: bigint
  /** Cumulative that must be verified first. */
  after: bigint
  /** Stop waiting for the gap to fill. */
  expired: boolean
  run: () => Promise<void>
}

/** The voucher's cumulative and per-item amount, or null when it isn't a readable voucher. */
function readVoucher(parameters: VerifyParameters): { amount: bigint; rate: bigint } | null {
  const credential = (
    parameters as {
      credential?: {
        payload?: { action?: unknown; amount?: unknown }
        challenge?: { request?: { amount?: unknown } }
      }
    }
  ).credential
  const action = credential?.payload?.action ?? 'voucher'
  const amount = credential?.payload?.amount
  const rate = credential?.challenge?.request?.amount
  if (action !== 'voucher') return null
  if (typeof amount !== 'string' || !/^\d+$/.test(amount)) return null
  if (typeof rate !== 'string' || !/^\d+$/.test(rate)) return null
  return { amount: BigInt(amount), rate: BigInt(rate) }
}

/**
 * Wraps the channel method so vouchers are verified lowest cumulative first.
 * Wrap it outside `onVerifiedCredential`, so each voucher is committed before
 * the next one is verified.
 */
export function inCumulativeOrder(
  method: Method.AnyServer,
  store: { get(key: string): Promise<unknown> },
  channelFactory: string,
  waitMs: number = DEFAULT_WAIT_MS,
): Method.AnyServer {
  const waiters: Waiter[] = []
  let pumping = false
  let changed = false

  // Verifies waiting vouchers one at a time, lowest cumulative first, until
  // the lowest one left still has a gap below it.
  async function pump(): Promise<void> {
    changed = true
    if (pumping) return
    pumping = true
    try {
      while (changed) {
        changed = false
        while (waiters.length > 0) {
          const verified = (await readStoredCumulative(store, channelFactory)) ?? 0n
          // Picked after the read: a lower voucher may have arrived meanwhile.
          const next = waiters.reduce((low, w) => (w.amount < low.amount ? w : low))
          if (next.after > verified && !next.expired) break
          waiters.splice(waiters.indexOf(next), 1)
          await next.run()
        }
      }
    } finally {
      pumping = false
    }
  }

  return {
    ...method,
    verify(parameters: VerifyParameters): Promise<VerifyResult> {
      const voucher = readVoucher(parameters)
      if (!voucher) return Promise.resolve(method.verify(parameters))
      return new Promise<VerifyResult>((resolve, reject) => {
        const waiter: Waiter = {
          amount: voucher.amount,
          after: voucher.amount - voucher.rate,
          expired: waiters.length >= MAX_WAITING,
          run: async () => {
            clearTimeout(timer)
            try {
              resolve(await method.verify(parameters))
            } catch (err) {
              reject(err)
            }
          },
        }
        // Lower vouchers still waiting go first, so they are not refused.
        const timer = setTimeout(() => {
          for (const w of waiters) if (w.amount <= waiter.amount) w.expired = true
          void pump()
        }, waitMs)
        waiters.push(waiter)
        void pump()
      })
    },
  } as Method.AnyServer
}
