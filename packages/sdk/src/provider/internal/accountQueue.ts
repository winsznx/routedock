/**
 * Process-wide submission lanes, one per Stellar source account (#834).
 *
 * Every transaction a provider submits is built on its source account's next
 * sequence number, and Soroban accepts one transaction per source account per
 * ledger. Two settlements that read the account before the first one lands
 * build on the same sequence, and only one can succeed. A lane is held from
 * reading the account until the transaction is confirmed (or given up on), so
 * submissions from one account never overlap inside this process.
 *
 * Lanes are keyed by network and public key, and the registry is module
 * state, so every handler in the process shares it: an x402 route and an
 * mpp-charge route signing with the same key, session closes, the reconciler
 * and the vault settlement record all queue on the same lane.
 *
 * A lane is handed straight to the next waiter on release, so waiters are
 * served first come, first served. A run that takes longer than
 * `holdTimeoutMs` (an RPC that never answers) loses the lane, so one stuck
 * settlement cannot block later payments. A caller that waits longer than
 * `waitTimeoutMs` for a free lane gets a {@link SettlementBusyError}.
 *
 * Separate processes and Cloudflare Workers isolates cannot share this
 * registry; give each its own settlement signer accounts instead.
 */

/** Thrown when no submission lane frees up within the wait timeout. */
export class SettlementBusyError extends Error {
  /** Seconds a client should wait before resending the same payment. */
  readonly retryAfterSeconds: number

  constructor(message = 'All settlement accounts are busy', retryAfterSeconds = DEFAULT_RETRY_AFTER_SECONDS) {
    super(message)
    this.name = 'SettlementBusyError'
    this.retryAfterSeconds = retryAfterSeconds
  }
}

export interface AccountQueueOptions {
  /** Longest wait for a free lane before {@link SettlementBusyError}. Default 30 s. */
  waitTimeoutMs?: number
  /** Longest one run may hold a lane before it is handed on. Default 90 s. */
  holdTimeoutMs?: number
}

/** About one ledger: the earliest a busy account can take a new transaction. */
export const DEFAULT_RETRY_AFTER_SECONDS = 5
const DEFAULT_WAIT_TIMEOUT_MS = 30_000
// x402 polls for up to its 60 s maxTimeoutSeconds and @stellar/mpp for up to
// 30 s, so a healthy run always finishes well inside this.
const DEFAULT_HOLD_TIMEOUT_MS = 90_000

interface Waiter {
  keys: ReadonlySet<string>
  grant: (key: string) => void
}

const busy = new Set<string>()
const waiters: Waiter[] = []

function laneKey(network: string, address: string): string {
  return `${network}:${address}`
}

function release(key: string): void {
  const index = waiters.findIndex((w) => w.keys.has(key))
  if (index === -1) {
    busy.delete(key)
    return
  }
  // Hand the lane over without marking it free, so a newcomer cannot jump
  // the queue between release and the waiter resuming.
  const [next] = waiters.splice(index, 1)
  next!.grant(key)
}

async function acquire(keys: string[], waitTimeoutMs: number): Promise<string> {
  // Pick a free lane at random rather than the first: separate processes and
  // Workers isolates cannot see each other's lanes, and a fixed order would
  // send all of them to the same account first.
  const freeKeys = keys.filter((key) => !busy.has(key))
  const free = freeKeys[Math.floor(Math.random() * freeKeys.length)]
  if (free !== undefined) {
    busy.add(free)
    return free
  }
  return new Promise<string>((resolve, reject) => {
    const waiter: Waiter = {
      keys: new Set(keys),
      grant: (key) => {
        clearTimeout(timer)
        resolve(key)
      },
    }
    const timer = setTimeout(() => {
      const index = waiters.indexOf(waiter)
      if (index !== -1) waiters.splice(index, 1)
      reject(new SettlementBusyError())
    }, waitTimeoutMs)
    ;(timer as { unref?: () => void }).unref?.()
    waiters.push(waiter)
  })
}

/**
 * Runs `fn` holding the lane of whichever of `addresses` frees up first, and
 * passes it that address. Use it to spread settlements over several signer
 * accounts; with one address it is a plain per-account queue.
 *
 * @throws SettlementBusyError when no lane frees up within `waitTimeoutMs`.
 */
export async function withAnyAccount<T>(
  network: string,
  addresses: readonly string[],
  fn: (address: string) => Promise<T>,
  options: AccountQueueOptions = {},
): Promise<T> {
  if (addresses.length === 0) throw new Error('withAnyAccount: at least one address is required')
  const keys = addresses.map((address) => laneKey(network, address))
  const key = await acquire(keys, options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS)
  const address = addresses[keys.indexOf(key)]!

  let released = false
  const releaseOnce = () => {
    if (released) return
    released = true
    clearTimeout(holdTimer)
    release(key)
  }
  const holdTimer = setTimeout(releaseOnce, options.holdTimeoutMs ?? DEFAULT_HOLD_TIMEOUT_MS)
  ;(holdTimer as { unref?: () => void }).unref?.()

  try {
    return await fn(address)
  } finally {
    releaseOnce()
  }
}

/** Runs `fn` holding the lane of one account. */
export function withAccount<T>(
  network: string,
  address: string,
  fn: () => Promise<T>,
  options?: AccountQueueOptions,
): Promise<T> {
  return withAnyAccount(network, [address], () => fn(), options)
}
