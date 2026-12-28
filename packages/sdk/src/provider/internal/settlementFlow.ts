import type { RouteDockLogger } from '../../internal/logger.js'
import {
  checkSettlementReplay,
  recordSettlement,
  SETTLEMENT_CLAIM_TTL_MS,
  SETTLEMENT_WAIT_POLL_MS,
  SETTLEMENT_WAIT_TIMEOUT_MS,
  type SeenTxStore,
  type SettlementRecord,
} from '../SeenTxStore.js'

/**
 * Result of the settle callback. A failed attempt has already rendered its
 * response (402 challenge, requirements, …) and tells the flow to release the
 * claim.
 */
export type SettlementAttemptResult<T, F = T> =
  | { kind: 'settled'; record: SettlementRecord; value: T }
  | { kind: 'failed'; value?: F }

/** Outcome of {@link runSettlementClaim}. */
export type SettlementFlowResult<T, F = T> =
  | { kind: 'replay'; record: SettlementRecord }
  | { kind: 'spent' }
  | { kind: 'pending' }
  | { kind: 'settled'; value: T }
  | { kind: 'failed'; value?: F }

export interface SettlementFlowContext {
  logger: RouteDockLogger
  /** Log prefix, e.g. `[x402]` or `[mpp-charge]`. */
  label: string
  onCallbackError?: ((err: unknown, cb: string) => void) | undefined
  claimTtlMs?: number
  waitTimeoutMs?: number
  pollIntervalMs?: number
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function releaseClaim(
  store: SeenTxStore,
  key: string,
  ctx: SettlementFlowContext,
): Promise<void> {
  if (!store.release) return
  try {
    await store.release(key)
  } catch (err) {
    ctx.logger('error', `${ctx.label} seenTxStore.release failed`, { error: err })
    try {
      ctx.onCallbackError?.(err, 'seenTxStore.release')
    } catch (cbErr) {
      ctx.logger('error', `${ctx.label} onCallbackError threw`, { error: cbErr })
    }
  }
}

/**
 * Run the idempotency lookup, claim, settle, record and release sequence shared
 * by every discrete payment handler.
 *
 * - A completed fresh settlement is replayed (subject to the #391 window and
 *   replay cap); an expired or exhausted one reports `spent`.
 * - If the store supports claims and another request already owns the
 *   settlement, poll until the result is recorded, or report `pending` after
 *   the wait limit so the caller can answer 503 + `Retry-After`.
 * - If the settlement fails (reported or thrown), the claim is released so a
 *   retry can try again.
 * - A store with only `get`/`set` falls straight through to the settle
 *   callback, preserving its previous behavior.
 */
export async function runSettlementClaim<T, F = T>(
  store: SeenTxStore,
  key: string | null,
  ctx: SettlementFlowContext,
  attempt: () => Promise<SettlementAttemptResult<T, F>>,
): Promise<SettlementFlowResult<T, F>> {
  const execute = async (owned: boolean): Promise<SettlementFlowResult<T, F>> => {
    try {
      const result = await attempt()
      if (result.kind === 'failed') {
        if (owned && key) await releaseClaim(store, key, ctx)
        return result.value !== undefined ? { kind: 'failed', value: result.value } : { kind: 'failed' }
      }
      if (key) {
        await recordSettlement(store, key, result.record, ctx)
        if (owned) await releaseClaim(store, key, ctx)
      }
      return { kind: 'settled', value: result.value }
    } catch (err) {
      if (owned && key) await releaseClaim(store, key, ctx)
      throw err
    }
  }

  if (!key) return execute(false)

  const first = await checkSettlementReplay(store, key)
  if (first.kind === 'spent') return { kind: 'spent' }
  if (first.kind === 'replay') return { kind: 'replay', record: first.record }

  if (!store.begin) return execute(false)

  const claimTtlMs = ctx.claimTtlMs ?? SETTLEMENT_CLAIM_TTL_MS
  if (await store.begin(key, claimTtlMs)) return execute(true)

  const deadline = Date.now() + (ctx.waitTimeoutMs ?? SETTLEMENT_WAIT_TIMEOUT_MS)
  const pollMs = ctx.pollIntervalMs ?? SETTLEMENT_WAIT_POLL_MS
  while (true) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await sleep(Math.min(pollMs, remaining))

    const check = await checkSettlementReplay(store, key)
    if (check.kind === 'spent') return { kind: 'spent' }
    if (check.kind === 'replay') return { kind: 'replay', record: check.record }
    // The owner may have released the claim after a failed settlement.
    if (await store.begin(key, claimTtlMs)) return execute(true)
  }

  const finalCheck = await checkSettlementReplay(store, key)
  if (finalCheck.kind === 'spent') return { kind: 'spent' }
  if (finalCheck.kind === 'replay') return { kind: 'replay', record: finalCheck.record }
  return { kind: 'pending' }
}
