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
 * Requires the `settlements` table from migration `003_settlement_idempotency`
 * and the `claim_settlement_replay` function from migration
 * `006_settlement_replay_limit`, and the `begin_settlement_claim` /
 * `release_settlement_claim` functions from migration `012_settlement_in_flight`:
 *
 * ```sql
 * CREATE TABLE settlements (
 *   key        TEXT PRIMARY KEY,
 *   tx_hash    TEXT,
 *   headers    JSONB,
 *   created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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
      .select('tx_hash, headers, created_at')
      .eq('key', key)
      .eq('status', 'settled')
      .maybeSingle()

    if (error) {
      throw new RouteDockNetworkError(`SupabaseSeenTxStore.get failed: ${error.message}`)
    }
    if (!data) return undefined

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
        // Explicitly mark as settled so an in-flight pending row is promoted
        // to a completed record (migration 010 adds status; upsert must set
        // it here so a pending claim is not left in its in-flight state).
        status: 'settled',
      },
      { onConflict: 'key' },
    )

    if (error) {
      throw new RouteDockNetworkError(`SupabaseSeenTxStore.set failed: ${error.message}`)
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

  /**
   * Atomically mark `key` as in-flight via the `begin_settlement_claim`
   * Postgres function (migration 012). Returns `true` when this caller owns
   * the claim, `false` when another caller holds a live claim or when a
   * completed record already exists. Expired claims are taken over so a
   * crashed process never permanently blocks a payment.
   */
  async begin(key: string, ttlMs: number): Promise<boolean> {
    const { data, error } = await this.supabase.rpc('begin_settlement_claim', {
      p_key: key,
      p_ttl_ms: ttlMs,
    })

    if (error) {
      throw new RouteDockNetworkError(`SupabaseSeenTxStore.begin failed: ${error.message}`)
    }
    return data === true
  }

  /**
   * Drop a pending in-flight claim via the `release_settlement_claim`
   * Postgres function (migration 012). No-op when the key has already been
   * completed or does not exist.
   */
  async release(key: string): Promise<void> {
    const { error } = await this.supabase.rpc('release_settlement_claim', {
      p_key: key,
    })

    if (error) {
      throw new RouteDockNetworkError(`SupabaseSeenTxStore.release failed: ${error.message}`)
    }
  }
}
