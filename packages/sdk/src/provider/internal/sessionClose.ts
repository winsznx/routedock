/**
 * Shared mpp-session DELETE close decision logic.
 *
 * Express, Fastify (through the Express handler) and Hono all receive the same
 * client DELETE body and hold the same two pieces of verification state:
 *
 *  - `record`: the last voucher this provider actually verified (persisted to
 *    the session store so it survives a handler rebuild), and
 *  - `storedCumulative`: mppx's own cumulative entry for the channel, the
 *    highest voucher mppx has verified even when routedock's record is absent.
 *
 * Closing below either one would discard revenue the agent already committed
 * to, so the decision is centralized here rather than reimplemented per adapter.
 */

/** Store key for the last verified voucher record persisted by routedock. */
export function voucherRecordKey(channelFactory: string): string {
  return `routedock:session:voucher:${channelFactory}`
}

/** Store key for mppx's cumulative entry for a channel. */
export function cumulativeKey(channelFactory: string): string {
  return `stellar:channel:cumulative:${channelFactory}`
}

export interface SessionDeleteBody {
  amount?: string
  signature?: string
}

export interface SessionDeleteRecord {
  amount: bigint
  signature: string
}

export interface SessionDeleteInput {
  /** Last voucher verified by routedock, or null when none is available. */
  record: SessionDeleteRecord | null
  /** mppx's stored cumulative for the channel, or null when none is readable. */
  storedCumulative: bigint | null
  /** Client DELETE body, if any. */
  body: SessionDeleteBody | undefined
}

export type SessionDeleteDecision =
  | { action: 'close'; amount: bigint; signature: string }
  | { action: 'none' }
  | { action: 'conflict'; error: string }

export const CLOSE_BELOW_VERIFIED_ERROR = 'close amount below the highest verified voucher'

export const CLOSE_UNVERIFIED_ERROR =
  'cannot confirm this close: no verified voucher record or stored channel cumulative exists. ' +
  'Reconcile the highest signed voucher (for example from sessions.last_signature) before closing, ' +
  'or configure a durable sessionStore so verified voucher state survives restarts.'

/**
 * Read mppx's cumulative amount for a channel, or null when there is no
 * readable entry (no voucher verified yet, or the store read failed).
 */
export async function readStoredCumulative(
  store: { get(key: string): Promise<unknown> },
  channelFactory: string,
): Promise<bigint | null> {
  try {
    const raw = await store.get(cumulativeKey(channelFactory))
    const amount =
      typeof raw === 'object' && raw !== null
        ? (raw as { amount?: unknown }).amount
        : undefined
    return typeof amount === 'string' && /^\d+$/.test(amount) ? BigInt(amount) : null
  } catch {
    return null
  }
}

/**
 * Decide what a DELETE close should do.
 *
 * Order of precedence:
 *  1. Never close below mppx's verified cumulative (409).
 *  2. Never trust a positive client-supplied amount when the handler has neither
 *     a verified record nor a stored cumulative (409) — this is the case a
 *     restart with an in-memory store produces, where the client could name a
 *     much smaller amount than it already paid in vouchers.
 *  3. Otherwise close at the higher of the verified record and the client body,
 *     preferring the provider's verified signature.
 *  4. With no amount at all, report that no vouchers were received.
 */
export function resolveSessionDelete(input: SessionDeleteInput): SessionDeleteDecision {
  const { record, storedCumulative, body } = input
  const bodyAmount = body?.amount ? BigInt(body.amount) : 0n
  const recordAmount = record?.amount ?? 0n

  let closeAmount: bigint
  let closeSig: string
  if (bodyAmount > recordAmount) {
    closeAmount = bodyAmount
    closeSig = body?.signature ?? record?.signature ?? ''
  } else {
    closeAmount = recordAmount
    closeSig =
      record?.signature ||
      (bodyAmount === recordAmount ? body?.signature ?? '' : '')
  }

  if (closeAmount <= 0n || !closeSig) {
    return { action: 'none' }
  }

  if (storedCumulative !== null && closeAmount < storedCumulative) {
    return { action: 'conflict', error: CLOSE_BELOW_VERIFIED_ERROR }
  }

  if (record === null && storedCumulative === null) {
    return { action: 'conflict', error: CLOSE_UNVERIFIED_ERROR }
  }

  return { action: 'close', amount: closeAmount, signature: closeSig }
}
