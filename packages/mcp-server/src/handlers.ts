/**
 * handlers.ts
 *
 * Pure, unit-testable handler functions for every MCP tool exposed by the
 * RouteDock MCP server.  All external I/O dependencies (RouteDockClient,
 * Supabase, Stellar Horizon, the in-process openSessions map) are injected via
 * the `HandlerDeps` parameter so tests can supply lightweight fakes without
 * touching the network.
 *
 * index.ts is responsible only for wiring: constructing real deps, building
 * the MCP Server, and dispatching to these functions.
 */

import type {
  RouteDockClient,
  RouteDockManifest,
  SessionHandle,
  PaymentMode,
  PaymentResult,
  AssetConfig,
  PaymentRequest,
  ProviderRegistry,
  OriginLookupResult,
} from '@routedock/routedock'
import {
  RouteDockManifestError,
  RouteDockManifestTimeoutError,
  RouteDockPaidResponseError,
  RouteDockPolicyRejectError,
  RouteDockSignatureError,
  fetchManifest as sdkFetchManifest,
  usdcToStroops,
} from '@routedock/routedock'
// Canonical network constants (issue #578): the server keeps one copy of the
// Horizon URL and USDC issuer tables instead of its own next to the providers
// and the SDK.
import { HORIZON_URLS, USDC_ISSUERS } from '@routedock/routedock/network'
import { Keypair, Horizon } from '@stellar/stellar-sdk'
import { MAX_PROVIDER_ROWS, MAX_REQUEST_BODY_BYTES, MAX_STREAM_MESSAGES, REQUEST_METHODS } from './tools.js'

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

/** The shape every handler returns — compatible with MCP CallToolResult.
 * Must be a type alias (not interface) so TypeScript infers the implicit index
 * signature required by MCP SDK 1.29's ServerResult union. */
export type ToolResult = {
  content: Array<{ type: 'text'; text: string }>
  isError?: true
}

/**
 * Database row representation for a provider in Supabase registry.
 *
 * The `providers` table has no `asset` column (`supabase/migrations/001_init.sql`):
 * the asset(s) a provider accepts live in the `manifest` JSONB, which
 * `list_providers` projects into the top-level `asset` / `assets` keys below.
 * Each field is optional because the shape is exactly what the registry query
 * selects, and an older row may legitimately lack `description` or `tags`.
 */
export interface ProviderRow {
  name: string
  description: string
  network: string
  base_url: string
  modes: string[]
  tags: string[]
  payee?: string
  verified?: boolean | null
  last_seen_at?: string
  asset?: string
  assets?: AssetConfig[]
  manifest?: { asset?: string; assets?: AssetConfig[] } | null
  [key: string]: unknown
}

export interface SupabaseQueryResult {
  data: ProviderRow[] | null
  error: { message: string } | null
}

/** Chainable query builder type for Supabase provider queries. */
export interface SupabaseQueryBuilder {
  eq?: (field: string, value: unknown) => SupabaseQueryBuilder
  overlaps?: (field: string, values: string[]) => SupabaseQueryBuilder | Promise<SupabaseQueryResult>
  order?: (column: string, options?: { ascending?: boolean }) => SupabaseQueryBuilder
  limit?: (rows: number) => SupabaseQueryBuilder
  then?: (onfulfilled: (res: SupabaseQueryResult) => unknown) => unknown
  [key: string]: unknown
}

/**
 * The slice of `ProviderRegistry` the handlers use. `listProviders` merges the
 * Supabase and on-chain sources, `findByOrigin` provides tri-state payee
 * lookups without the listing row limit, and `getHealth` reports source status.
 */
export type RegistryDep = Pick<ProviderRegistry, 'listProviders'> &
  Partial<Pick<ProviderRegistry, 'findByOrigin' | 'getHealth'>>

/** All external dependencies required by the handlers.  Inject fakes in tests. */
export interface HandlerDeps {
  /** Initialised RouteDockClient for paying / opening sessions. */
  client: RouteDockClient
  /** Live sessions keyed by channelId; shared across open/stream/close. */
  openSessions: Map<string, SessionHandle>
  /** Supabase client for list_providers, or null when not configured. */
  supabase: {
    from: (table: string) => {
      select: (cols: string) => SupabaseQueryBuilder
    }
  } | null
  /**
   * Provider registry (Supabase and/or on-chain accounts). When present,
   * list_providers reads from it (so the on-chain fallback works without
   * Supabase) and pay_for_data / open_session bind the registered payee for any
   * URL whose origin is listed. Null/omitted keeps the Supabase-only listing.
   */
  registry?: RegistryDep | null
  /**
   * When true, pay_for_data and open_session allow unbound payments if a
   * configured registry returns `unavailable`. Default false (fail closed).
   */
  registryFailOpen?: boolean
  /** Raw Stellar secret key — used by check_balance to derive the public key. */
  stellarSecret: string
  /** 'testnet' | 'mainnet' — controls which Horizon endpoint is queried. */
  stellarNetwork: 'testnet' | 'mainnet'
  /**
   * Optional: override the Horizon.Server constructor for testing.
   * When omitted the handler creates a real Horizon.Server from stellarNetwork.
   */
  createHorizonServer?: (url: string) => {
    loadAccount: (publicKey: string) => Promise<{ balances: HorizonBalance[] }>
  }
  /**
   * Optional: override the SDK `fetchManifest` used by open_session's
   * min_deposit preflight and bare-origin resolution (#825).
   *
   * The default is the SDK's own `fetchManifest`, so the handler reads the same
   * validated, signature-checked, payee-bound, timed-out and cached manifest
   * the session then pays under, instead of a second raw fetch.
   */
  fetchManifest?: (origin: string, expectedPayee?: string) => Promise<RouteDockManifest>
}

// ---------------------------------------------------------------------------
// ok / err helpers
// ---------------------------------------------------------------------------

function ok(payload: unknown): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  }
}

function err(message: string): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ success: false, error: message }, null, 2) }],
    isError: true,
  }
}

// ---------------------------------------------------------------------------
// pay_for_data
// ---------------------------------------------------------------------------

export interface PayForDataArgs {
  url: string
  max_amount: string
  preferred_mode?: PaymentMode
  method?: (typeof REQUEST_METHODS)[number]
  headers?: Record<string, string>
  body?: string
}

/** Headers the SDK owns: a caller must never supply payment credentials. */
function isPaymentHeader(name: string): boolean {
  const lower = name.trim().toLowerCase()
  return lower === 'authorization' || lower.startsWith('x-payment')
}

/**
 * Validate the optional method/headers/body and map them to the SDK's
 * `options.request`. MCP does not validate arguments against inputSchema, so
 * every field is checked here. Returns `undefined` when none were supplied.
 */
function buildPaymentRequest(args: {
  method: PayForDataArgs['method'] | undefined
  headers: PayForDataArgs['headers'] | undefined
  body: PayForDataArgs['body'] | undefined
}): { request?: PaymentRequest } | { error: string } {
  const { method, headers, body } = args
  if (method === undefined && headers === undefined && body === undefined) return {}

  if (method !== undefined && !(REQUEST_METHODS as readonly unknown[]).includes(method)) {
    return { error: `method must be one of ${REQUEST_METHODS.join(', ')} (received ${JSON.stringify(method)})` }
  }

  let cleanHeaders: Record<string, string> | undefined
  if (headers !== undefined) {
    if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) {
      return { error: 'headers must be an object mapping header names to string values' }
    }
    cleanHeaders = {}
    for (const [name, value] of Object.entries(headers)) {
      if (typeof value !== 'string') {
        return { error: `header ${JSON.stringify(name)} must have a string value` }
      }
      if (isPaymentHeader(name)) {
        return {
          error:
            `header ${JSON.stringify(name)} is not allowed: Authorization and x-payment* headers ` +
            `are set by RouteDock and cannot be supplied by the caller`,
        }
      }
      cleanHeaders[name] = value
    }
  }

  if (body !== undefined) {
    if (typeof body !== 'string') return { error: 'body must be a string' }
    const bytes = Buffer.byteLength(body, 'utf8')
    if (bytes > MAX_REQUEST_BODY_BYTES) {
      return { error: `body is ${bytes} bytes, above the ${MAX_REQUEST_BODY_BYTES} byte (64 KiB) limit` }
    }
    if (method === undefined || method === 'GET') {
      return { error: 'body requires method POST, PUT, PATCH or DELETE (a GET request cannot carry a body)' }
    }
  }

  const request: PaymentRequest = {
    ...(method !== undefined && { method }),
    ...(cleanHeaders !== undefined && { headers: cleanHeaders }),
    ...(body !== undefined && { body }),
  }
  return { request }
}

/** How long a definitive registry lookup is reused by payment calls (and shared by concurrent ones). */
const REGISTRY_CACHE_TTL_MS = 30_000
type OriginCacheEntry = { at: number; promise: Promise<OriginLookupResult> }
const registryOriginCache = new WeakMap<object, Map<string, OriginCacheEntry>>()

function cachedOriginLookup(registry: RegistryDep, origin: string): Promise<OriginLookupResult> {
  let originMap = registryOriginCache.get(registry)
  if (!originMap) {
    originMap = new Map()
    registryOriginCache.set(registry, originMap)
  }

  const hit = originMap.get(origin)
  if (hit && Date.now() - hit.at < REGISTRY_CACHE_TTL_MS) return hit.promise

  const rawPromise =
    typeof registry.findByOrigin === 'function'
      ? registry.findByOrigin(origin)
      : registry.listProviders().then((records): OriginLookupResult => {
          const record = records.find((r) => {
            if (!r.verified) return false
            try {
              return new URL(r.base_url).origin.toLowerCase() === origin
            } catch {
              return false
            }
          })
          return record ? { status: 'listed', record } : { status: 'unlisted' }
        })

  let entry: OriginCacheEntry
  const promise = rawPromise.then(
    (res) => {
      // Unavailable lookups must not be cached so the next call retries immediately.
      if (res.status === 'unavailable' && originMap.get(origin) === entry) {
        originMap.delete(origin)
      }
      return res
    },
    (error) => {
      if (originMap.get(origin) === entry) {
        originMap.delete(origin)
      }
      throw error
    },
  )

  entry = { at: Date.now(), promise }
  originMap.set(origin, entry)
  return promise
}

type PayeeResolution = { expectedPayee?: string } | { error: string }

/**
 * Resolve the registered payee for `url` when its origin belongs to a verified
 * registry-listed provider. It is passed to the client as a per-call
 * `expectedPayee`, so the manifest the payment itself fetches must be signed by
 * that key: a manifest signed by a different key is rejected with
 * `RouteDockSignatureError` before any estimate, payment or signature, even if
 * the provider serves different manifests to different requests.
 *
 * When the registry is unavailable (error or timeout), fails closed with an
 * error unless `deps.registryFailOpen` is true. Unverified (self-asserted)
 * payees are not trust anchors, and definitively unlisted URLs are left to
 * the client's normal checks.
 */
async function registeredPayeeFor(url: string, deps: HandlerDeps): Promise<PayeeResolution> {
  const { registry } = deps
  if (!registry) return {}

  let origin: string
  try {
    origin = new URL(url).origin.toLowerCase()
  } catch {
    return {} // the client rejects an invalid URL itself
  }

  let lookup: OriginLookupResult
  try {
    lookup = await cachedOriginLookup(registry, origin)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    lookup = { status: 'unavailable', reason }
  }

  if (lookup.status === 'listed') {
    return lookup.record.verified ? { expectedPayee: lookup.record.payee } : {}
  }

  if (lookup.status === 'unlisted') {
    return {}
  }

  if (deps.registryFailOpen === true) {
    console.error(
      `[routedock-mcp] Registry lookup unavailable for ${origin}; proceeding unbound because ROUTEDOCK_REGISTRY_FAIL_OPEN=true: ${lookup.reason}`,
    )
    return {}
  }

  return {
    error:
      `Provider registry lookup unavailable for ${origin}: ${lookup.reason}. ` +
      `Refusing unbound payment to protect payee binding (set ROUTEDOCK_REGISTRY_FAIL_OPEN=true to allow unbound fallback).`,
  }
}

/** Parse a decimal USDC string to stroops, or null when it is not one. */
function parseUsdc(amount: unknown): bigint | null {
  // usdcToStroops calls amount.trim(), so non-strings must be rejected first.
  if (typeof amount !== 'string') return null
  try {
    return usdcToStroops(amount)
  } catch {
    return null
  }
}

/** Format non-negative stroops as a 7-decimal USDC string, matching SessionStats.currentCumulative. */
function formatUsdcFixed(stroops: bigint): string {
  const padded = stroops.toString().padStart(8, '0')
  return `${padded.slice(0, -7)}.${padded.slice(-7)}`
}

/** Spend between two SessionStats.currentCumulative snapshots, or zero when unavailable. */
function cumulativeSpent(before: string, after: string): string {
  const beforeStroops = parseUsdc(before)
  const afterStroops = parseUsdc(after)
  if (beforeStroops === null || afterStroops === null || afterStroops <= beforeStroops) {
    return '0.0000000'
  }
  return formatUsdcFixed(afterStroops - beforeStroops)
}

/**
 * Validate max_amount and bind it to the actual SDK payment.
 *
 * MCP does not validate arguments against inputSchema, so max_amount is
 * checked here. A missing or non-numeric ceiling used to make the comparison
 * NaN-false and pay with no limit (issue #316). The SDK compares exact stroops
 * against the manifest and challenge used by this payment (issue #725).
 *
 * preferred_mode maps to ModeSelectOptions.forceMode.
 */
export async function handlePayForData(
  args: PayForDataArgs,
  deps: HandlerDeps,
): Promise<ToolResult> {
  const { url, max_amount, preferred_mode, method, headers, body } = args
  const { client } = deps

  const maxStroops = parseUsdc(max_amount)
  if (maxStroops === null || maxStroops === 0n) {
    return err(
      `max_amount must be a positive USDC amount as a decimal string with at most 7 decimal places, ` +
        `e.g. "0.01" (received ${JSON.stringify(max_amount) ?? 'nothing'})`,
    )
  }

  const built = buildPaymentRequest({ method, headers, body })
  if ('error' in built) return err(built.error)

  // Bind the payment itself to the registered payee of a verified listed origin.
  const payeeCheck = await registeredPayeeFor(url, deps)
  if ('error' in payeeCheck) return err(payeeCheck.error)

  const modeOptions = {
    maxAmount: max_amount,
    ...(preferred_mode && { forceMode: preferred_mode }),
    ...(built.request && { request: built.request }),
    ...(payeeCheck.expectedPayee && { expectedPayee: payeeCheck.expectedPayee }),
  }

  let result: PaymentResult
  try {
    result = await client.pay(url, modeOptions)
  } catch (error) {
    if (error instanceof RouteDockPolicyRejectError && error.reason === 'max_amount_exceeded') {
      return err('Provider cost exceeds max_amount ' + max_amount + ' USDC')
    }
    // Vault policy rejections (#814) are final: the vault's on-chain policy
    // refused the payee, amount, function or session window, so a retry simply
    // fails again and burns another simulation. Report the reason and say so.
    if (
      error instanceof RouteDockPolicyRejectError &&
      typeof error.reason === 'string' &&
      error.reason.startsWith('vault_')
    ) {
      return err(
        `Agent vault rejected this payment (${error.reason}): ${error.message} ` +
          `Do not retry the same URL: the vault policy will reject it again. Raise the ` +
          `vault's policy for this payee, amount or function, or pay another way.`,
      )
    }
    if (error instanceof RouteDockPaidResponseError) {
      return {
        content: [{ type: 'text', text: JSON.stringify({
          success: false,
          paid: true,
          error: error.message + ' Do not retry the same URL: payment was already accepted.',
          mode: error.mode,
          amount: error.amount,
          tx_hash: error.txHash,
          ...(error.contentType !== undefined ? { content_type: error.contentType } : {}),
        }, null, 2) }],
        isError: true,
      }
    }
    throw error
  }

  return ok({
    success: true,
    paid: !(result.txHash === null && result.amount === '0'),
    ...(result.contentType !== undefined ? { content_type: result.contentType } : {}),
    mode: result.mode,
    amount: result.amount,
    tx_hash: result.txHash,
    timestamp: result.timestamp,
    data: result.data,
  })
}

// ---------------------------------------------------------------------------
// open_session
// ---------------------------------------------------------------------------

export interface OpenSessionArgs {
  url: string
  max_rate: string
  initial_deposit?: string
}

/**
 * `usdcToStroops` throws on a malformed amount; the open_session preflight wants
 * a nullable result so it can answer with a tool error instead of a stack (#825).
 */
function stroopsOrNull(amount: string): bigint | null {
  try {
    return usdcToStroops(amount)
  } catch {
    return null
  }
}

/**
 * Turn a manifest failure from the SDK into a tool message, or return null when
 * the error is something else and should keep propagating (#825).
 */
function manifestFailureMessage(error: unknown, origin: string): string | null {
  if (error instanceof RouteDockManifestTimeoutError) {
    return (
      `Provider manifest at ${origin} did not answer in time. RouteDock aborts a manifest fetch ` +
      `after its manifest timeout, so this provider is too slow to open a session against right now.`
    )
  }
  if (error instanceof RouteDockSignatureError) {
    return (
      `Provider manifest at ${origin} failed signature verification. RouteDock will not open a ` +
      `session against a manifest it cannot verify.`
    )
  }
  if (error instanceof RouteDockManifestError) {
    return `Provider manifest at ${origin} is not usable: ${error.message}`
  }
  return null
}

/**
 * Resolve a bare provider origin to its streaming endpoint using the manifest.
 *
 * The SDK uses the URL handed to openSession as the exact voucher and DELETE
 * target, so a bare origin pays for vouchers that hit a 404 (issue #317).
 * Prefers `endpoints.stream`, else the sole endpoint. The result must stay on
 * the requested origin so a manifest cannot redirect the session elsewhere.
 */
function resolveSessionEndpoint(
  origin: string,
  manifest: RouteDockManifest | null,
): { url: string } | { error: string } {
  const raw = manifest?.endpoints
  const endpoints =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const entries = Object.entries(endpoints)

  const listing =
    entries.length > 0
      ? entries
          .map(([name, e]) => `${name}: ${String(e?.method)} ${String(e?.path)}`)
          .join(', ')
      : '(none)'
  const fail = (reason: string) => ({
    error:
      `Could not resolve a streaming endpoint for ${origin}: ${reason}. ` +
      `Endpoints in its manifest: ${listing}. ` +
      `Call open_session again with the full endpoint URL (e.g. ${origin}/stream/orderbook).`,
  })

  let chosen: [string, { method?: unknown; path?: unknown }] | undefined
  if (Object.hasOwn(endpoints, 'stream')) {
    chosen = ['stream', endpoints.stream!]
  } else if (entries.length === 1) {
    chosen = entries[0]
  }
  if (!chosen) {
    return fail(
      entries.length === 0
        ? 'the manifest lists no endpoints'
        : `the manifest has no "stream" endpoint and ${entries.length} others to choose from`,
    )
  }

  const [name, endpoint] = chosen
  const method = typeof endpoint?.method === 'string' ? endpoint.method.toUpperCase() : ''
  if (method !== 'GET') {
    return fail(`endpoint "${name}" uses method ${String(endpoint?.method)}, but sessions stream with GET`)
  }
  if (typeof endpoint.path !== 'string') {
    return fail(`endpoint "${name}" has no path`)
  }

  let resolved: URL
  try {
    resolved = new URL(endpoint.path, origin)
  } catch {
    return fail(`endpoint "${name}" has an invalid path`)
  }
  if (resolved.origin !== origin) {
    return fail(`endpoint "${name}" points outside ${origin}`)
  }
  return { url: resolved.href }
}

/**
 * Optionally run the min_deposit preflight, resolve a bare provider origin to
 * its streaming endpoint, then open an MPP session and store the live handle
 * in `openSessions` so stream_session / close_session can find it.
 */
export async function handleOpenSession(
  args: OpenSessionArgs,
  deps: HandlerDeps,
  commitmentSecret: string | undefined,
): Promise<ToolResult> {
  const { url, max_rate, initial_deposit } = args
  const { client, openSessions, fetchManifest } = deps

  if (!commitmentSecret) {
    return err('COMMITMENT_SECRET environment variable is required for session mode')
  }

  // Session vouchers are signed by the wallet key, not by the vault account, so
  // opening one under agent-vault custody would pay from the wrong account
  // (#814). Refuse instead of silently falling back to the hot wallet.
  if (client.custodyMode === 'agent-vault') {
    return err(
      'open_session is not available in agent-vault custody: vouchers are signed by a wallet key, ' +
        'not by the vault account. Use pay_for_data, which pays from the vault and enforces its ' +
        'on-chain spend policies.',
    )
  }

  const maxRateStroops = parseUsdc(max_rate)
  if (maxRateStroops === null || maxRateStroops === 0n) {
    return err(
      `max_rate must be a positive USDC amount as a decimal string with at most 7 decimal places, ` +
        `e.g. "0.01" (received ${JSON.stringify(max_rate) ?? 'nothing'})`,
    )
  }

  const payeeCheck = await registeredPayeeFor(url, deps)
  if ('error' in payeeCheck) return err(payeeCheck.error)

  const parsed = new URL(url)
  const origin = parsed.origin
  const isBareOrigin = parsed.pathname === '' || parsed.pathname === '/'

  // Fetched at most once and shared by the min_deposit check and endpoint resolution.
  // This used to be a raw fetch with no timeout, no status check, no schema or
  // signature validation and no payee binding, so a provider that stalled hung the
  // tool forever and a provider that served different manifests to different
  // requests controlled the path the session's vouchers went to (#825, #725).
  const fetcher =
    fetchManifest ?? ((o: string, payee?: string) => sdkFetchManifest(o, undefined, undefined, payee))
  let cachedManifest: RouteDockManifest | undefined
  const loadManifest = async (): Promise<RouteDockManifest> => {
    cachedManifest ??= await fetcher(origin, payeeCheck.expectedPayee)
    return cachedManifest
  }

  if (initial_deposit) {
    // Exact stroops, the same converter pay_for_data uses for max_amount (#316).
    // parseFloat accepted "1,000" as 1 and let "abc" (NaN) pass the guard.
    const depositStroops = stroopsOrNull(initial_deposit)
    if (depositStroops === null || depositStroops <= 0n) {
      return err(
        `initial_deposit must be a positive USDC amount with at most 7 decimals ` +
          `(for example "5.0"), got ${JSON.stringify(initial_deposit)}`,
      )
    }

    let manifest: RouteDockManifest
    try {
      manifest = await loadManifest()
    } catch (error) {
      const message = manifestFailureMessage(error, origin)
      if (message) return err(message)
      throw error
    }

    const minDeposit =
      manifest.pricing?.['mpp-session']?.min_deposit ??
      manifest.pricing?.['mpp-session-ws']?.min_deposit
    if (minDeposit !== undefined) {
      const minStroops = stroopsOrNull(minDeposit)
      if (minStroops === null) {
        return err(
          `Provider manifest at ${origin} declares a malformed min_deposit ` +
            `${JSON.stringify(minDeposit)}; RouteDock will not open a session against it.`,
        )
      }
      // The manifest schema allows a non-negative price, so "0" means no minimum.
      if (minStroops > 0n && depositStroops < minStroops) {
        return err(
          `initial_deposit ${initial_deposit} is below this provider's min_deposit ${minDeposit}. ` +
            `RouteDock channels are pre-deployed and funded out-of-band before the agent runs — ` +
            `make sure the channel is funded with at least min_deposit before opening a session.`,
        )
      }
    }
  }

  let endpointUrl = url
  if (isBareOrigin) {
    let manifest: RouteDockManifest | null = null
    try {
      manifest = await loadManifest()
    } catch (error) {
      const message = manifestFailureMessage(error, origin)
      if (message) return err(message)
      throw error
    }
    const resolution = resolveSessionEndpoint(origin, manifest)
    if ('error' in resolution) {
      return err(resolution.error)
    }
    endpointUrl = resolution.url
  }

  const openOptions = {
    maxRate: max_rate,
    ...(payeeCheck.expectedPayee && { expectedPayee: payeeCheck.expectedPayee }),
  }

  let session: SessionHandle
  try {
    session = await client.openSession(endpointUrl, openOptions)
  } catch (error) {
    if (error instanceof RouteDockPolicyRejectError) {
      if (error.reason === 'max_rate_exceeded') {
        return err(
          `Provider session rate exceeds max_rate ${max_rate} USDC per voucher. ` +
            `Call quote_provider first to see the provider's advertised session rate.`,
        )
      }
      if (error.reason === 'max_amount_invalid') {
        return err(
          `max_rate must be a positive USDC amount as a decimal string with at most 7 decimal places ` +
            `(received ${JSON.stringify(max_rate) ?? 'nothing'})`,
        )
      }
    }
    throw error
  }
  openSessions.set(session.channelId, session)
  const stats = session.stats()

  return ok({
    success: true,
    channel_id: session.channelId,
    open_tx_hash: session.openTxHash,
    endpoint_url: endpointUrl,
    rate: stats.rate,
    message:
      'Session opened successfully. Use stream_session to pull data and close_session to settle and release the channel collateral.',
  })
}

// ---------------------------------------------------------------------------
// stream_session
// ---------------------------------------------------------------------------

export interface StreamSessionArgs {
  channel_id: string
  max_messages?: number
}

/**
 * Pull up to max_messages items from the async iterator exposed by an open session.
 *
 * A voucher failure mid-batch (cap reached, provider 4xx/5xx) must not discard
 * messages that were already paid for: the handler catches the rejection and
 * returns the partial batch together with the session stats instead of letting
 * the dispatcher replace the whole result with a bare error.
 */
export async function handleStreamSession(
  args: StreamSessionArgs,
  deps: HandlerDeps,
): Promise<ToolResult> {
  const { channel_id, max_messages } = args
  const { client, openSessions } = deps

  if (client.custodyMode === 'agent-vault') {
    return err(
      'stream_session is not available in agent-vault custody: session vouchers are signed by a ' +
        'wallet key, not by the vault account. Use pay_for_data instead.',
    )
  }

  const session = openSessions.get(channel_id)
  if (!session) {
    return err(
      `No open session found for channel_id ${channel_id}. It may have already been closed, ` +
        `auto-closed after its wall-clock lifetime guard, or opened by a different server process.`,
    )
  }

  if (
    max_messages !== undefined &&
    (!Number.isInteger(max_messages) || max_messages < 1 || max_messages > MAX_STREAM_MESSAGES)
  ) {
    return err(
      `max_messages must be an integer between 1 and ${MAX_STREAM_MESSAGES} (received ${max_messages})`,
    )
  }

  const limit = max_messages ?? 1
  const messages: unknown[] = []
  // Snapshot the string now: a session's stats() may hand back the same
  // mutable object it updates while vouchers are issued, so reading it after
  // the stream would make the before/after cumulative equal and report zero.
  const beforeCumulative = session.stats().currentCumulative
  const iterator = session.stream()[Symbol.asyncIterator]()

  try {
    for (let i = 0; i < limit; i++) {
      const { value, done } = await iterator.next()
      if (done) break
      messages.push(value)
    }
  } catch (error) {
    // Return the already-paid messages rather than losing them. Do not rethrow:
    // the dispatcher's catch would drop the batch and the spend it represents.
    const statsAfter = session.stats()
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              success: false,
              error: error instanceof Error ? error.message : String(error),
              channel_id,
              count: messages.length,
              rate: statsAfter.rate,
              spent_this_call: cumulativeSpent(beforeCumulative, statsAfter.currentCumulative),
              total_spent: statsAfter.currentCumulative,
              messages,
              stats: statsAfter,
            },
            null,
            2,
          ),
        },
      ],
      isError: true,
    }
  } finally {
    // Close the generator created for this call so it does not linger.
    await iterator.return?.()
  }

  const statsAfter = session.stats()
  return ok({
    success: true,
    channel_id,
    count: messages.length,
    rate: statsAfter.rate,
    spent_this_call: cumulativeSpent(beforeCumulative, statsAfter.currentCumulative),
    total_spent: statsAfter.currentCumulative,
    messages,
    stats: statsAfter,
  })
}

// ---------------------------------------------------------------------------
// close_session
// ---------------------------------------------------------------------------

export interface CloseSessionArgs {
  channel_id: string
}

/**
 * Settle the channel on-chain with the highest signed voucher, then evict it
 * from the in-process openSessions map.
 */
export async function handleCloseSession(
  args: CloseSessionArgs,
  deps: HandlerDeps,
): Promise<ToolResult> {
  const { channel_id } = args
  const { openSessions } = deps

  const session = openSessions.get(channel_id)
  if (!session) {
    return err(
      `No open session found for channel_id ${channel_id}. It may have already been closed or ` +
        `auto-closed after its wall-clock lifetime guard.`,
    )
  }

  const result = await session.close()
  openSessions.delete(channel_id)

  return ok({
    success: true,
    channel_id,
    close_tx_hash: result.closeTxHash,
    total_paid: result.totalPaid,
    vouchers_issued: result.vouchersIssued,
  })
}

// ---------------------------------------------------------------------------
// check_balance
// ---------------------------------------------------------------------------

export interface CheckBalanceArgs {
  asset_code?: string
  asset_issuer?: string
}

/**
 * Normalized Horizon balance line, flattened across Horizon's discriminated
 * union (BalanceLineNative | BalanceLineAsset | BalanceLineLiquidityPool).
 * exactOptionalPropertyTypes requires explicit `| undefined` on each optional.
 */
export type HorizonBalance = {
  asset_type?: string | undefined
  asset_code?: string | undefined
  asset_issuer?: string | undefined
  balance: string
}

function normalizeBalances(
  balances: ReadonlyArray<HorizonBalance | Horizon.HorizonApi.BalanceLine>,
): HorizonBalance[] {
  return balances.map((b) => ({
    asset_type: b.asset_type,
    asset_code: 'asset_code' in b ? b.asset_code : undefined,
    asset_issuer: 'asset_issuer' in b ? b.asset_issuer : undefined,
    balance: b.balance,
  }))
}

/**
 * Load the Stellar account and return the requested balance.
 * Uses `createHorizonServer` from deps when provided (for tests), otherwise
 * constructs a real Horizon.Server.
 */
export async function handleCheckBalance(
  args: CheckBalanceArgs,
  deps: HandlerDeps,
): Promise<ToolResult> {
  const { asset_code, asset_issuer } = args
  const { stellarSecret, stellarNetwork, createHorizonServer } = deps

  const keypair = Keypair.fromSecret(stellarSecret)
  const horizonUrl = HORIZON_URLS[stellarNetwork]

  const horizonServer = createHorizonServer
    ? createHorizonServer(horizonUrl)
    : new Horizon.Server(horizonUrl)

  const account = await horizonServer.loadAccount(keypair.publicKey())
  // Normalize the discriminated union into a flat shape so asset_code /
  // asset_issuer field access compiles under strictNullChecks.
  const balances = normalizeBalances(account.balances)

  if (asset_code) {
    const matches = balances.filter((b) => b.asset_code === asset_code)

    // Anyone can create an asset with a popular code, so an issuer-less lookup
    // must not grab whichever match Horizon happens to list first (issue #567).
    // USDC resolves to Circle's issuer for this network — the same single source
    // of truth the SDK's trustline preflight uses — and any other code stays
    // ambiguous so the caller sees every issuer that holds it.
    const canonicalIssuer = asset_code === 'USDC' ? USDC_ISSUERS[stellarNetwork] : undefined
    const issuer = asset_issuer ?? canonicalIssuer

    if (issuer) {
      const balance = matches.find((b) => b.asset_issuer === issuer)
      return ok({
        asset: asset_code,
        issuer,
        balance: balance ? balance.balance : '0',
        account: keypair.publicKey(),
        ...(asset_issuer
          ? {}
          : {
              note:
                `asset_issuer was not given, so ${asset_code} was matched to the canonical Circle ` +
                `issuer for ${stellarNetwork}. Same-coded assets from other issuers are ignored — ` +
                'pass asset_issuer to check one of those.',
            }),
      })
    }

    if (matches.length > 1) {
      return ok({
        asset: asset_code,
        ambiguous: true,
        issuers: matches.map((m) => ({ issuer: m.asset_issuer, balance: m.balance })),
        account: keypair.publicKey(),
        note:
          `Several assets share the code ${asset_code} on this account. Pass asset_issuer to get ` +
          'a single balance.',
      })
    }

    const balance = matches[0]
    return ok({
      asset: asset_code,
      ...(balance?.asset_issuer ? { issuer: balance.asset_issuer } : {}),
      balance: balance ? balance.balance : '0',
      account: keypair.publicKey(),
    })
  }

  // Default: native XLM
  const nativeBalance = balances.find((b) => b.asset_type === 'native')
  return ok({
    asset: 'XLM',
    balance: nativeBalance ? nativeBalance.balance : '0',
    account: keypair.publicKey(),
  })
}

// ---------------------------------------------------------------------------
// list_providers
// ---------------------------------------------------------------------------

export interface ListProvidersArgs {
  tags?: string
  network?: 'testnet' | 'mainnet'
  limit?: number
}

/**
 * The registry columns this tool surfaces.  Never `select('*')`: the full
 * `manifest` JSONB is far larger than anything the model needs, and `id` and
 * `payee` are not part of the tool's contract.  `providers` has no `asset`
 * column, so the accepted assets are projected out of the manifest.
 */
const PROVIDER_COLUMNS =
  'name, description, base_url, modes, tags, network, payee, verified, last_seen_at, ' +
  'manifest->asset, manifest->assets'

/**
 * Accepted asset codes for a row.  PostgREST projects `manifest->asset` and
 * `manifest->assets` onto top-level keys, but a caller that hands us a full
 * manifest row works too, so both shapes are read.  `assets` is an
 * AssetConfig[] (`packages/sdk/src/types.ts`) whose `asset` field is the code,
 * not a list of codes.  Order is preserved and duplicates dropped.
 */
function providerAssets(row: ProviderRow): string[] {
  const candidates: Array<string | AssetConfig[] | undefined> = [
    row.asset,
    row.assets,
    row.manifest?.asset,
    row.manifest?.assets,
  ]

  const assets: string[] = []
  for (const candidate of candidates) {
    const values = Array.isArray(candidate) ? candidate : [candidate]
    for (const value of values) {
      const code = typeof value === 'string' ? value : value?.asset
      if (code && !assets.includes(code)) {
        assets.push(code)
      }
    }
  }
  return assets
}

/**
 * Query the Supabase provider registry with optional tag-overlap and network
 * filters.  Tags column is a TEXT[] with a GIN index — we use .overlaps(), not
 * full-text search.
 *
 * `network` defaults to the network this server is configured for
 * (`STELLAR_NETWORK`), because providers registered on the other network cannot
 * be paid from here.  Results are verified-first and bounded by `limit`.
 */
export async function handleListProviders(
  args: ListProvidersArgs,
  deps: HandlerDeps,
): Promise<ToolResult> {
  const { tags, network, limit } = args
  const { supabase, registry } = deps

  if (
    limit !== undefined &&
    (!Number.isInteger(limit) || limit < 1 || limit > MAX_PROVIDER_ROWS)
  ) {
    return err(
      `limit must be an integer between 1 and ${MAX_PROVIDER_ROWS} (received ${limit})`,
    )
  }

  const effectiveNetwork = network ?? deps.stellarNetwork
  const rowLimit = limit ?? MAX_PROVIDER_ROWS

  // The registry serves this server's own network. A request for the other
  // network (browse only; it cannot be paid from here) uses the Supabase query.
  if (registry && effectiveNetwork === deps.stellarNetwork) {
    const wanted = (tags ?? '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)
    // Unverified rows stay in the listing (flagged verified:false), and the tag
    // filter runs in the registry query, before its row limit.
    const all = await registry.listProviders({
      includeUnverified: true,
      ...(wanted.length > 0 && { tags: wanted }),
    })
    const rows = all.slice(0, rowLimit)
    return ok({
      success: true,
      count: rows.length,
      network: effectiveNetwork,
      limit: rowLimit,
      truncated: all.length > rowLimit,
      ...(registry.getHealth ? { registry: registry.getHealth() } : {}),
      providers: rows.map((r) => {
        const assets = r.assets ?? []
        return {
          name: r.name,
          description: r.description,
          network: r.network,
          base_url: r.base_url,
          modes: r.modes,
          tags: r.tags,
          verified: r.verified,
          // The registered payee: the trust anchor pay_for_data / open_session
          // bind the provider's manifest to.
          payee: r.payee,
          source: r.source,
          assets,
          asset: assets[0] ?? null,
        }
      }),
    })
  }

  if (!supabase) {
    return err(
      'SUPABASE_URL and SUPABASE_KEY environment variables are required for provider registry access ' +
        '(or set ROUTEDOCK_REGISTRY_ACCOUNTS to use the on-chain registry)',
    )
  }

  // Build query — start with the explicit column list, apply filters progressively.
  let query: SupabaseQueryBuilder = supabase.from('providers').select(PROVIDER_COLUMNS)

  // One network filter is always applied: the caller's, or this server's own.
  if (query.eq) {
    query = query.eq('network', effectiveNetwork)
  }

  if (tags) {
    const tagList = tags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)
    if (tagList.length > 0 && query.overlaps) {
      // tags column is TEXT[] — array overlap, not textSearch
      query = query.overlaps('tags', tagList) as unknown as SupabaseQueryBuilder
    }
  }

  // Operator-verified providers first (only an admin role can set the flag),
  // then most recently seen. Self-registration alone never makes a provider verified.
  if (query.order) {
    query = query.order('verified', { ascending: false })
    if (query.order) {
      query = query.order('last_seen_at', { ascending: false })
    }
  }

  if (query.limit) {
    query = query.limit(rowLimit)
  }

  const { data, error } = await (query as unknown as PromiseLike<SupabaseQueryResult>)

  if (error) {
    return err(`Failed to fetch providers: ${error.message}`)
  }

  const rows = data ?? []

  return ok({
    success: true,
    count: rows.length,
    network: effectiveNetwork,
    limit: rowLimit,
    // True when the row cap was reached — more providers may exist on this network.
    truncated: rows.length >= rowLimit,
    providers: rows.map((p: ProviderRow) => {
      const assets = providerAssets(p)
      return {
        name: p.name,
        description: p.description,
        network: p.network,
        base_url: p.base_url,
        modes: p.modes,
        tags: p.tags,
        verified: p.verified ?? false,
        payee: p.payee ?? null,
        assets,
        // The primary asset, kept alongside `assets` because single-asset
        // providers — the common case — only advertise one.
        asset: assets[0] ?? null,
      }
    }),
  })
}

// ---------------------------------------------------------------------------
// quote_provider
// ---------------------------------------------------------------------------

export interface QuoteProviderArgs {
  url: string
}

/**
 * Report a provider's per-mode costs and compliance flags from its manifest.
 * Backed by `client.preflight(url)`, which fetches the manifest only: it never
 * pays and never opens a session.
 */
export async function handleQuoteProvider(
  args: QuoteProviderArgs,
  deps: HandlerDeps,
): Promise<ToolResult> {
  const { url } = args
  if (typeof url !== 'string' || url.length === 0) {
    return err('url must be the full URL of a provider endpoint')
  }

  const quote = await deps.client.preflight(url)

  return ok({
    success: true,
    url,
    modes: quote.modes,
    costs: quote.costs,
    compliance: quote.compliance,
  })
}

// ---------------------------------------------------------------------------
// get_spend_status
// ---------------------------------------------------------------------------

/** Report today's spend against the configured caps. Never pays. */
export async function handleGetSpendStatus(deps: HandlerDeps): Promise<ToolResult> {
  const status = await deps.client.getSpendStatus()
  return ok({
    success: true,
    ...status,
    ...(deps.registry?.getHealth ? { registry: deps.registry.getHealth() } : {}),
  })
}
