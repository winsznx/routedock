import type { SupabaseClient } from '@supabase/supabase-js'
import type { SeenTxStore, SettlementRecord } from '../provider/SeenTxStore.js'
import { RouteDockNetworkError } from '../errors.js'

/**
 * Settlement idempotency backed by Postgres via Supabase.
 *
 * The in-memory default {@link InMemorySeenTxStore} is per-handler and
 * per-process. On serverless/edge runtimes (Cloudflare Workers, Deno Deploy,
 * Lambda@Edge) each request may land in a fresh isolate with an empty cache.
 * An agent retrying after a post-settlement timeout would miss the cache and
 * settle a second time, charging twice on-chain.
 *
 * Postgres gives the read-your-writes consistency this needs; Workers KV
 * would not, since a retry can outrun propagation and reintroduce the double
 * settle.
 *
 * Requires the `settlements` table from migration `003_settlement_idempotency`,
 * the `claim_settlement_replay` function from migration
 * `006_settlement_replay_limit`, and the pending-claim functions from migration
 * `010_settlement_claim`:
 *
 * ```sql
 * CREATE TABLE settlements (
 *   key             TEXT PRIMARY KEY,
 *   tx_hash         TEXT,
 *   headers         JSONB,
 *   created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 *   status          TEXT NOT NULL DEFAULT 'settled',
 *   claim_expires_at TIMESTAMPTZ
 * );
 * ```
 *
 * @example
 * ```ts
 * import { SupabaseSeenTxStore } from '@routedock/routedock/provider/hono'
 * import { createClient } from '@supabase/supabase-js'
 *
 * const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_KEY!)
 * const seenTxStore = new SupabaseSeenTxStore(supabase)
 *
 * routedockHono({ ..., seenTxStore })
 * ```
 */
export class SupabaseSeenTxStore implements SeenTxStore {
  constructor(private readonly supabase: SupabaseClient) {}

  async get(key: string): Promise<SettlementRecord | undefined> {
    const { data, error } = await this.supabase
      .from('settlements')
      .select('tx_hash, headers, created_at, status')
      .eq('key', key)
      .maybeSingle()

    if (error) {
      throw new RouteDockNetworkError(`SupabaseSeenTxStore.get failed: ${error.message}`)
    }
    if (!data) return undefined
    // A pending row is an in-flight claim, not a completed settlement.
    if (data.status === 'pending') return undefined

    const headers = data.headers as Record<string, string> | null
    return {
      txHash: (data.tx_hash as string | null) ?? null,
      ...(headers ? { headers } : {}),
      createdAt: Date.parse(data.created_at as string),
    }
  }

  async set(key: string, record: SettlementRecord): Promise<void> {
    const { error } = await this.supabase.from('settlements').upsert(
      {
        key,
        tx_hash: record.txHash,
        headers: record.headers ?? null,
        created_at: new Date(record.createdAt ?? Date.now()).toISOString(),
        status: 'settled',
        claim_expires_at: null,
      },
      { onConflict: 'key' },
    )

    if (error) {
      throw new RouteDockNetworkError(`SupabaseSeenTxStore.set failed: ${error.message}`)
    }
  }

  /**
   * Atomically claim the right to settle `key` through `begin_settlement`
   * (migration 010). The single INSERT ... ON CONFLICT takes over only an
   * expired pending claim, never a live one or a completed settlement.
   */
  async begin(key: string, ttlMs: number): Promise<boolean> {
    const { data, error } = await this.supabase.rpc('begin_settlement', {
      p_key: key,
      p_ttl_ms: ttlMs,
    })

    if (error) {
      throw new RouteDockNetworkError(`SupabaseSeenTxStore.begin failed: ${error.message}`)
    }
    return data === true
  }

  /** Release a pending claim after a failed settlement. */
  async release(key: string): Promise<void> {
    const { error } = await this.supabase.rpc('release_settlement', {
      p_key: key,
    })

    if (error) {
      throw new RouteDockNetworkError(`SupabaseSeenTxStore.release failed: ${error.message}`)
    }
  }

  /**
   * Atomically increment the settlement's replay counter through the
   * `claim_settlement_replay` Postgres function (migration 006). The UPDATE's
   * row lock gives concurrent claims distinct counts. Returns `Infinity` when
   * the key no longer exists, so the caller treats it as spent.
   */
  async claimReplay(key: string): Promise<number> {
    const { data, error } = await this.supabase.rpc('claim_settlement_replay', {
      p_key: key,
    })

    if (error) {
      throw new RouteDockNetworkError(`SupabaseSeenTxStore.claimReplay failed: ${error.message}`)
    }
    if (data == null) return Number.POSITIVE_INFINITY
    return data as number
  }
}
