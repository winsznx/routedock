import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { pruneStaleChallenges, CHALLENGE_PREFIX } from '../challengePrune.js'

/**
 * Faithful in-memory stand-in for DurableObjectStorage.list: keys come back in
 * lexicographic order (as the real DO does for a prefix list), `limit` caps the
 * page size, and `startAfter` is an exclusive cursor. An earlier version
 * ignored both, so pruneStaleChallenges' paging path was never exercised.
 */
function fakeStorage(initial: Record<string, unknown>, calls?: { list: number }) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    async list({ prefix, limit, startAfter }: { prefix: string; limit?: number; startAfter?: string }) {
      if (calls) calls.list++
      const sorted = [...data.keys()].filter((k) => k.startsWith(prefix)).sort()
      const after = startAfter === undefined ? sorted : sorted.filter((k) => k > startAfter)
      const page = limit === undefined ? after : after.slice(0, limit)
      return new Map(page.map((k) => [k, data.get(k)]))
    },
    async delete(keys: string[]) {
      let n = 0
      for (const k of keys) if (data.delete(k)) n++
      return n
    },
  }
}

describe('pruneStaleChallenges', () => {
  const now = Date.parse('2026-01-01T01:00:00Z')
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString()

  it('removes stale challenge keys and keeps in-window, voucher and cumulative keys', async () => {
    const storage = fakeStorage({
      [`${CHALLENGE_PREFIX}old1`]: { usedAt: iso(11 * 60_000) },
      [`${CHALLENGE_PREFIX}old2`]: { usedAt: iso(60 * 60_000) },
      [`${CHALLENGE_PREFIX}fresh`]: { usedAt: iso(60_000) },
      'stellar:channel:cumulative:CABC': { amount: '5' },
      'routedock:session:voucher:CABC': { amount: '5' },
    })
    const deleted = await pruneStaleChallenges(storage, now)
    assert.equal(deleted, 2)
    assert.deepEqual([...storage.data.keys()].sort(), [
      'routedock:session:voucher:CABC',
      `${CHALLENGE_PREFIX}fresh`,
      'stellar:channel:cumulative:CABC',
    ])
  })

  it('pages through a mixed stale and fresh backlog using limit and startAfter', async () => {
    const init: Record<string, unknown> = {}
    for (let i = 0; i < 130; i++) {
      init[`${CHALLENGE_PREFIX}stale-${String(i).padStart(3, '0')}`] = { usedAt: iso(3_600_000) }
    }
    for (let i = 0; i < 5; i++) init[`${CHALLENGE_PREFIX}fresh-${i}`] = { usedAt: iso(60_000) }
    const calls = { list: 0 }
    const storage = fakeStorage(init, calls)

    // 50 per page: 135 keys need three paged list calls, so a fake that ignores
    // `limit`/`startAfter` (or a prune that never moves the cursor) changes
    // both the call count and the outcome here.
    const deleted = await pruneStaleChallenges(storage, now, undefined, 50)

    assert.equal(deleted, 130)
    assert.deepEqual([...storage.data.keys()].sort(), [
      `${CHALLENGE_PREFIX}fresh-0`,
      `${CHALLENGE_PREFIX}fresh-1`,
      `${CHALLENGE_PREFIX}fresh-2`,
      `${CHALLENGE_PREFIX}fresh-3`,
      `${CHALLENGE_PREFIX}fresh-4`,
    ])
    assert.ok(calls.list >= 3, `expected at least 3 paged list calls, got ${calls.list}`)
  })

  it('batches deletes of more than 128 keys', async () => {
    const init: Record<string, unknown> = {}
    for (let i = 0; i < 300; i++) init[`${CHALLENGE_PREFIX}${i}`] = { usedAt: iso(3_600_000) }
    const storage = fakeStorage(init)
    assert.equal(await pruneStaleChallenges(storage, now), 300)
    assert.equal(storage.data.size, 0)
  })
})
