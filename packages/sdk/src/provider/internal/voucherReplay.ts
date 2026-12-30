/**
 * Replay of a verified mpp-session voucher (#833).
 *
 * The session client signs one voucher per item and, on a retryable failure
 * (5xx, 429, a dropped connection), resends that exact voucher instead of
 * signing a higher cumulative. @stellar/mpp has already marked the voucher's
 * challenge as used, so verifying it again fails with "Challenge already
 * used" and the stream would end on a 402 for an item the agent paid for.
 *
 * The guard remembers the vouchers this channel verified most recently, keyed
 * by a SHA-256 of the request method, path and the exact Authorization
 * header. A byte-identical resend of one of them, within the window and the
 * replay limit, is passed to the route again without re-verifying or
 * committing it, so the voucher count, the cumulative and onVoucher stay as
 * they are. Anything else, including an older cumulative with a different
 * signature, goes through mppx as before and gets its 402.
 *
 * Bounds, so one voucher never buys unlimited items:
 *   - the same method and path only (they are part of the key);
 *   - `windowMs` after the voucher was verified (default 60 s);
 *   - `maxReplays` resends per voucher (default 3, the client's default retry
 *     budget), and only one once a response for it has been delivered (a
 *     response lost in transit is the only reason to resend after that).
 *
 * The window holds the last `size` vouchers (default 16) so a pipelined
 * stream (`stream({ concurrency })`) can replay any voucher still in flight.
 *
 * State lives in the session store next to the voucher record, so a handler
 * rebuilt on the same `sessionStore` (a process or Durable Object restart)
 * still accepts a replay. Uses only Web APIs (crypto.subtle), so it is Workers-safe.
 */

export interface VoucherReplayOptions {
  /** How long after verification a voucher may be resent, in ms. Default 60 000. */
  windowMs?: number
  /** Resends accepted per voucher. Default 3. Set 0 to turn replay off. */
  maxReplays?: number
  /** How many recent vouchers are remembered, for pipelined streams. Default 16. */
  size?: number
}

/** The subset of mppx's Store the guard needs. */
export interface ReplayStore {
  get(key: string): Promise<unknown>
  put(key: string, value: unknown): Promise<unknown>
  delete(key: string): Promise<unknown>
}

interface Entry {
  /** SHA-256 of method, path and the Authorization header. */
  key: string
  /** When the voucher was verified (ms since epoch). */
  at: number
  /** Resends accepted so far. */
  replays: number
  /** Resends accepted after a response for this voucher was delivered. */
  replaysAfterDelivery: number
  /** A response for this voucher reached the route's end with a final status. */
  delivered: boolean
}

export interface VoucherReplayGuard {
  /** The replay key for a request, or null when it carries no Payment credential. */
  keyFor(authorization: string | undefined, method: string, path: string): Promise<string | null>
  /**
   * Decides what to do with a request carrying `key`. Returns 'replay' when it
   * is an accepted resend of a verified voucher. Otherwise the caller must
   * verify it, `remember` it on success, and always call the returned function
   * once verification is over. A resend that arrives while the first copy is
   * still being verified (the client's connection dropped early) waits for
   * that outcome instead of failing on the already used challenge.
   */
  admit(key: string): Promise<'replay' | (() => void)>
  /** True, and counts the replay, when `key` is a verified voucher that may be resent. */
  claim(key: string): Promise<boolean>
  /** Records a voucher mppx has just verified. */
  remember(key: string): Promise<void>
  /** Records how the route answered a voucher (first send or replay). */
  settle(key: string, status: number): Promise<void>
  /** Forgets every voucher (the channel closed). */
  clear(): Promise<void>
}

const DEFAULT_WINDOW_MS = 60_000
const DEFAULT_MAX_REPLAYS = 3
const DEFAULT_SIZE = 16

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

/**
 * A final answer the client will not retry. 5xx and 429 are retryable, so a
 * resend after them does not count as a second delivery.
 */
function isDelivered(status: number): boolean {
  return status < 500 && status !== 429
}

function isEntry(value: unknown): value is Entry {
  if (typeof value !== 'object' || value === null) return false
  const e = value as Record<string, unknown>
  return (
    typeof e.key === 'string' &&
    typeof e.at === 'number' &&
    typeof e.replays === 'number' &&
    typeof e.replaysAfterDelivery === 'number' &&
    typeof e.delivered === 'boolean'
  )
}

export function createVoucherReplayGuard(
  store: ReplayStore,
  storeKey: string,
  options: VoucherReplayOptions = {},
  now: () => number = Date.now,
): VoucherReplayGuard {
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS
  const maxReplays = options.maxReplays ?? DEFAULT_MAX_REPLAYS
  const size = Math.max(1, options.size ?? DEFAULT_SIZE)

  // Read-modify-write on the store is serialized per guard, so pipelined
  // vouchers never overwrite each other's entries.
  let queue: Promise<unknown> = Promise.resolve()
  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn)
    queue = run.catch(() => undefined)
    return run
  }

  async function load(): Promise<Entry[]> {
    let stored: unknown
    try {
      stored = await store.get(storeKey)
    } catch {
      return []
    }
    const entries = (stored as { entries?: unknown } | undefined)?.entries
    if (!Array.isArray(entries)) return []
    const cutoff = now() - windowMs
    return entries.filter(isEntry).filter((e) => e.at >= cutoff)
  }

  async function save(entries: Entry[]): Promise<void> {
    await store.put(storeKey, { entries: entries.slice(-size) })
  }

  /** Vouchers being verified right now; each promise settles when it is over. */
  const verifying = new Map<string, Promise<void>>()

  const guard: VoucherReplayGuard = {
    async admit(key) {
      for (;;) {
        const pending = verifying.get(key)
        if (pending) {
          await pending
          continue
        }
        if (await guard.claim(key)) return 'replay'
        // Another copy may have started verifying while claim() ran.
        if (verifying.has(key)) continue
        let finish!: () => void
        verifying.set(key, new Promise<void>((resolve) => { finish = resolve }))
        return () => {
          verifying.delete(key)
          finish()
        }
      }
    },

    async keyFor(authorization, method, path) {
      if (!authorization || !/^Payment\s/i.test(authorization)) return null
      return sha256Hex([method.toUpperCase(), path, authorization].join('\n'))
    },

    claim(key) {
      return serialized(async () => {
        if (maxReplays <= 0) return false
        const entries = await load()
        const entry = entries.find((e) => e.key === key)
        if (!entry) return false
        if (entry.replays >= maxReplays) return false
        if (entry.delivered && entry.replaysAfterDelivery >= 1) return false
        entry.replays++
        if (entry.delivered) entry.replaysAfterDelivery++
        await save(entries)
        return true
      })
    },

    remember(key) {
      return serialized(async () => {
        if (maxReplays <= 0) return
        const entries = (await load()).filter((e) => e.key !== key)
        entries.push({ key, at: now(), replays: 0, replaysAfterDelivery: 0, delivered: false })
        await save(entries)
      })
    },

    settle(key, status) {
      return serialized(async () => {
        if (maxReplays <= 0 || !isDelivered(status)) return
        const entries = await load()
        const entry = entries.find((e) => e.key === key)
        if (!entry || entry.delivered) return
        entry.delivered = true
        await save(entries)
      })
    },

    clear() {
      return serialized(async () => {
        await store.delete(storeKey)
      })
    },
  }
  return guard
}
