/** Replay-protection keys written by @stellar/mpp's channel verifier. */
export const CHALLENGE_PREFIX = 'stellar:channel:challenge:'

/** mppx challenge expiry (5 min) plus a margin. */
export const CHALLENGE_RETENTION_MS = 10 * 60 * 1000

/** How often the Durable Object alarm sweeps for stale challenge keys. */
export const CHALLENGE_SWEEP_INTERVAL_MS = 5 * 60 * 1000

/** Keys listed (and deleted) per call, under Durable Object's 128 key limit. */
export const CHALLENGE_PAGE_SIZE = 128

export interface ChallengeStorage {
  list(options: {
    prefix: string
    limit?: number
    startAfter?: string
  }): Promise<Map<string, unknown>>
  delete(keys: string[]): Promise<number>
}

/**
 * Delete challenge keys whose `usedAt` is older than the retention window.
 * Only keys under the challenge prefix are listed, so voucher records and
 * cumulative channel state are never touched. Keys without a readable
 * `usedAt` are left alone. Returns the number of keys deleted.
 *
 * Listing is paged with `limit` and `startAfter` so a Durable Object with a
 * large backlog never loads every key into memory on the first alarm. The page
 * cursor key is never deleted in the pass that used it as a cursor; it is
 * deleted once paging has finished.
 */
export async function pruneStaleChallenges(
  storage: ChallengeStorage,
  now: number = Date.now(),
  retentionMs: number = CHALLENGE_RETENTION_MS,
  pageSize: number = CHALLENGE_PAGE_SIZE,
): Promise<number> {
  let deleted = 0
  let startAfter: string | undefined
  const deferred = new Set<string>()

  for (;;) {
    const entries = await storage.list(
      startAfter ? { prefix: CHALLENGE_PREFIX, limit: pageSize, startAfter } : { prefix: CHALLENGE_PREFIX, limit: pageSize },
    )
    if (entries.size === 0) break

    const keys = [...entries.keys()]
    const cursor = keys[keys.length - 1]

    const stale: string[] = []
    for (const [key, value] of entries) {
      if (!key.startsWith(CHALLENGE_PREFIX)) continue
      const usedAt = Date.parse((value as { usedAt?: string } | null)?.usedAt ?? '')
      if (!Number.isFinite(usedAt) || now - usedAt <= retentionMs) continue
      // Keep the cursor key for the final pass: `startAfter` needs it to exist
      // while this page is still being walked.
      if (key === cursor) deferred.add(key)
      else stale.push(key)
    }

    // DurableObjectStorage.delete accepts at most 128 keys per call.
    for (let i = 0; i < stale.length; i += CHALLENGE_PAGE_SIZE) {
      deleted += await storage.delete(stale.slice(i, i + CHALLENGE_PAGE_SIZE))
    }

    if (entries.size < pageSize) break
    startAfter = cursor
  }

  const tail = [...deferred]
  for (let i = 0; i < tail.length; i += CHALLENGE_PAGE_SIZE) {
    deleted += await storage.delete(tail.slice(i, i + CHALLENGE_PAGE_SIZE))
  }
  return deleted
}
