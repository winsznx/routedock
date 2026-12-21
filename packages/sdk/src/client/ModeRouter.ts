import { Validator, type Schema } from '@cfworker/json-schema'
import type { RouteDockManifest, PaymentMode, PaymentRequest } from '../types.js'
import {
  RouteDockError,
  RouteDockManifestError,
  RouteDockManifestTimeoutError,
  RouteDockManifestSunsetError,
  RouteDockNoSupportedModeError,
  RouteDockPolicyRejectError,
  RouteDockClientVersionError,
  httpStatusToError,
  wrapFetchError,
} from '../errors.js'
import { withRetry, type RetryPolicy } from '../internal/retry.js'
import { usdcToStroops } from '../internal/usdc.js'
import { getEligibleAssets } from '../internal/assetUtils.js'
import { noopLogger, type RouteDockLogger } from '../internal/logger.js'
import pkg from '../../package.json' assert { type: 'json' }
import { verifyManifestSignature } from '../manifest/sign.js'
import { assertManifestValid, validateManifestSchema } from '../manifest/validate.js'

// The schema validator and semantic checks live in manifest/validate.ts so the
// provider adapters validate with exactly the same rules. Re-exported because
// the package entry points publish it through `export *`.
export { assertManifestValid }

const SDK_VERSION = pkg.version as string

/** Highest manifest schema major version this client understands. */
const SUPPORTED_MANIFEST_MAJOR = 1

function parseMajorMinor(version: string): [number, number] {
  const parts = version.split('.')
  return [Number.parseInt(parts[0] ?? '0', 10), Number.parseInt(parts[1] ?? '0', 10)]
}

function isVersionBelow(a: string, b: string): boolean {
  const [aMajor, aMinor] = parseMajorMinor(a)
  const [bMajor, bMinor] = parseMajorMinor(b)
  return aMajor < bMajor || (aMajor === bMajor && aMinor < bMinor)
}

function assertClientVersionSupported(manifest: RouteDockManifest, baseUrl: string): void {
  const minVersion = manifest.min_client_version
  if (minVersion && isVersionBelow(SDK_VERSION, minVersion)) {
    throw new RouteDockClientVersionError(
      `SDK version ${SDK_VERSION} is below the minimum required version ${minVersion} for provider at ${baseUrl}. Please upgrade the SDK.`,
    )
  }
}

/**
 * Refuse a manifest whose schema major version is newer than this client
 * understands. Minor bumps within a supported major are additive, so "1.1"
 * and "1.3" keep working; a major bump can redefine existing field names, and
 * reading one with 1.x meanings would route payments on misunderstood fields.
 */
function assertManifestVersionSupported(manifest: RouteDockManifest, baseUrl: string): void {
  const [major] = parseMajorMinor(manifest.routedock)
  if (major > SUPPORTED_MANIFEST_MAJOR) {
    throw new RouteDockClientVersionError(
      `Manifest version ${manifest.routedock} from provider at ${baseUrl} has schema major version ${major}, which is newer than the highest version this SDK supports (${SUPPORTED_MANIFEST_MAJOR}.x). Please upgrade the SDK.`,
    )
  }
}

function assertManifestActive(manifest: RouteDockManifest, baseUrl: string): void {
  const sunsetAt = manifest.sunset_at
  if (!sunsetAt) return

  const sunsetTime = Date.parse(sunsetAt)
  if (!Number.isFinite(sunsetTime)) {
    throw new RouteDockManifestError(
      `Manifest at ${baseUrl} contains an invalid sunset_at timestamp: ${sunsetAt}`,
    )
  }

  if (sunsetTime <= Date.now()) {
    throw new RouteDockManifestSunsetError(
      `Manifest for provider at ${baseUrl} sunset at ${sunsetAt} and can no longer be used`,
    )
  }
}

/**
 * Enforce the per-endpoint `deprecated` and `sunset_at` metadata for the URL
 * being paid.
 *
 * When the caller's HTTP method is known (`method`), only descriptors for that
 * method can speak for the request, so a sunset GET `/infer` no longer blocks
 * an active POST `/infer` (and vice versa). Without a method — `estimateCost()`
 * before a request is chosen, or `openSession()` — a shared path is refused
 * only when every matching descriptor has sunset. Paths the manifest does not
 * list keep today's behavior. Query strings and hashes are ignored because only
 * `URL.pathname` is compared.
 *
 * When the manifest declares the path but none of its descriptors use the
 * request's method, a `RouteDockManifestError` is thrown: the signed manifest
 * never advertised that method on that path, so a payment signed for it would
 * be settled by a middleware that hands off to a route that does not exist (a
 * paid 404). It is thrown here, before mode selection and signing.
 */
export function assertEndpointActive(
  manifest: RouteDockManifest,
  url: string,
  logger?: RouteDockLogger,
  method?: string,
): void {
  const pathname = new URL(url).pathname
  const pathMatches = Object.entries(manifest.endpoints).filter(
    ([, descriptor]) => descriptor.path === pathname,
  )
  if (pathMatches.length === 0) return

  const requestedMethod = method?.toUpperCase()
  const matches = requestedMethod
    ? pathMatches.filter(
        ([, descriptor]) => descriptor.method.toUpperCase() === requestedMethod,
      )
    : pathMatches
  if (matches.length === 0) {
    const declared = [...new Set(pathMatches.map(([, d]) => d.method.toUpperCase()))].join(', ')
    throw new RouteDockManifestError(
      `Manifest declares ${pathname} only for ${declared}, but the request uses ${requestedMethod}. ` +
        'Refusing to pay for a method the provider did not advertise: the paid request would reach a route that does not exist. ' +
        `Use a declared method, or have the provider declare ${requestedMethod} ${pathname} in its manifest endpoints.`,
    )
  }

  const now = Date.now()
  const allSunset = matches.every(([, descriptor]) => {
    const sunsetAt = descriptor.sunset_at
    return typeof sunsetAt === 'string' && Date.parse(sunsetAt) <= now
  })
  if (allSunset) {
    const [key, descriptor] = matches[0]!
    throw new RouteDockManifestSunsetError(
      `Endpoint '${key}' (${pathname}) sunset at ${descriptor.sunset_at} and can no longer be used`,
    )
  }

  const deprecated = matches.find(([, descriptor]) => descriptor.deprecated === true)
  if (deprecated && logger) {
    const [key, descriptor] = deprecated
    const sunsetSuffix = descriptor.sunset_at ? `; sunset_at ${descriptor.sunset_at}` : ''
    logger(
      'warn',
      `[RouteDock] WARNING: ${manifest.name} → ${pathname}; endpoint '${key}' is deprecated${sunsetSuffix}`,
    )
  }
}

interface CacheEntry {
  manifest: RouteDockManifest
  fetchedAt: number
  expiresAt: number
}

const CACHE_TTL_MS = 60_000
const DEFAULT_MANIFEST_CACHE_MAX_SIZE = 512
const DEFAULT_MANIFEST_TIMEOUT_MS = 5_000

/**
 * Simple LRU cache backed by Map's insertion-order guarantee.
 * Bounds memory for long-running agents that contact many unique endpoints.
 */
class LruCache<K, V> {
  private map = new Map<K, V>()

  constructor(private maxSize: number) {}

  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined
    const value = this.map.get(key) as V
    this.map.delete(key)
    this.map.set(key, value)
    return value
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key)
    } else if (this.map.size >= this.maxSize) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey)
      }
    }
    this.map.set(key, value)
  }

  setMaxSize(maxSize: number): void {
    this.maxSize = maxSize
    while (this.map.size > this.maxSize) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey === undefined) break
      this.map.delete(oldestKey)
    }
  }

  delete(key: K): void {
    this.map.delete(key)
  }
}

/** In-memory manifest cache keyed by base URL, bounded to avoid unbounded heap growth. */
const manifestCache = new LruCache<string, CacheEntry>(DEFAULT_MANIFEST_CACHE_MAX_SIZE)

/**
 * In-flight manifest fetches keyed by base URL. Concurrent cache misses for
 * the same origin share one HTTP request, one signature verification pass and
 * one schema validation instead of fanning out. Entries are removed as soon
 * as the shared fetch settles — success caches via `manifestCache`, failure
 * leaves nothing behind so the next call retries.
 */
const inflightManifestFetches = new Map<string, Promise<RouteDockManifest>>()

/**
 * Override the manifest cache's max size (default 512). Affects the shared,
 * process-wide cache used by all RouteDockClient instances.
 */
export function configureManifestCache(maxSize: number): void {
  if (!Number.isInteger(maxSize) || maxSize <= 0) {
    throw new RouteDockManifestError('Invalid manifest cache size: ' + maxSize)
  }
  manifestCache.setMaxSize(maxSize)
}

/**
 * Evict a provider's cached manifest immediately, forcing the next
 * `fetchManifest(baseUrl)` to re-fetch and re-validate it. Use when a
 * provider signals that their manifest changed (e.g. after a config update
 * or a failed payment due to a mode change) so the next request does not
 * keep routing on a stale cached copy for the remainder of the TTL.
 *
 * The cache is keyed by base URL as passed to `fetchManifest` — callers that
 * pass a full URL (e.g. `RouteDockClient.invalidateManifest`) must normalize
 * to the origin before calling this.
 */
export function invalidateManifest(baseUrl: string): void {
  manifestCache.delete(baseUrl)
}

/**
 * Per-entry freshness from response headers, per RFC 9111:
 * `Cache-Control: no-store` and `no-cache` disable caching outright and take
 * precedence over everything else — the client has no revalidation path, so
 * `no-cache` (which permits reuse only after revalidation) is treated the
 * same as `no-store`. Otherwise, `max-age` wins over `Expires`, and both win
 * over the default TTL. Missing or unparseable directives fall back to the
 * default TTL (60s). `max-age=0` yields an immediately-stale entry, disabling
 * caching for that response.
 */
function ttlFromHeaders(headers: Headers, now: number): number {
  const cacheControl = headers.get('cache-control')
  if (cacheControl) {
    const directives = cacheControl.split(',').map((directive) => directive.trim().toLowerCase())
    if (directives.includes('no-store') || directives.includes('no-cache')) {
      return 0
    }
    const maxAge = /max-age=(\d+)/i.exec(cacheControl)
    if (maxAge) {
      return Number.parseInt(maxAge[1]!, 10) * 1000
    }
  }
  const expires = headers.get('expires')
  if (expires) {
    const expiresTime = Date.parse(expires)
    if (Number.isFinite(expiresTime)) {
      return expiresTime - now
    }
  }
  return CACHE_TTL_MS
}

export type { RouteDockLogger, RouteDockLogLevel, RouteDockLogFields } from '../internal/logger.js'

export interface ModeSelectOptions {
  /**
   * Per-call trust anchor: the payee (G...) this one call expects, overriding
   * the client-wide `expectedPayee`. Lets one agent bind each provider to its
   * own registered payee (issue #729) and makes the payment itself, not just a
   * preliminary check, refuse a manifest signed by another key.
   */
  expectedPayee?: string
  /** Request URL or endpoint path used to filter modes by eligible assets. */
  endpoint?: string
  /** Force mpp-session if the provider supports it */
  sustained?: boolean
  session?: boolean
  /**
   * Preferred streaming transport for sustained sessions. When 'websocket',
   * the mpp-session-ws variant is preferred when the provider advertises it;
   * when 'sse' (or omitted), the classic mpp-session mode is preferred.
   * Either transport falls back to the other session variant when the
   * preferred one is not advertised.
   */
  transport?: 'sse' | 'websocket'
  /** Prefer the lowest-cost supported per-request mode when set to 'cost'. */
  optimize?: 'cost'
  /** Optional maximum acceptable per-request amount for cost-based selection. */
  budget_per_request?: string
  /**
   * Maximum amount for a discrete pay() call, as a decimal string with at
   * most 7 decimal places. The manifest price is checked before spend is
   * reserved, and the unsigned challenge amount is checked before signing.
   * Throws RouteDockPolicyRejectError('max_amount_exceeded') when over the
   * ceiling, or 'max_amount_invalid' when the ceiling is malformed.
   */
  maxAmount?: string
  /**
   * Override mode selection and use this specific mode.
   * Throws RouteDockNoSupportedModeError if the provider does not support it.
   */
  forceMode?: PaymentMode
  /** Structured logger for mode selection events. Defaults to no-op. */
  logger?: RouteDockLogger
  /**
   * HTTP request replayed to the provider. Use it for POST endpoints:
   *
   * ```ts
   * await client.pay(url, {
   *   request: {
   *     method: 'POST',
   *     headers: { 'content-type': 'application/json' },
   *     body: JSON.stringify(input),
   *   },
   * })
   * ```
   *
   * The method/headers/body are sent on the unpaid probe, the paid request and
   * every retry; SDK payment headers always override caller headers. The method
   * also scopes the per-endpoint sunset check.
   */
  request?: PaymentRequest
}

/**
 * Fetch, validate, and cache a RouteDock manifest from `baseUrl`.
 *
 * `expectedPayee`, when provided, is the out-of-band trust anchor for the
 * manifest (e.g. the account this provider registered on-chain): the fetched
 * manifest's `payee` must equal it or `RouteDockSignatureError` is thrown.
 * Callers that obtained a payee from a registry/pinned allowlist MUST pass it;
 * without it the self-signed signature alone proves nothing about who served
 * the manifest.
 *
 * Concurrent calls that miss the cache for the same `baseUrl` share one
 * in-flight HTTP request instead of fanning out (the cache is process-wide,
 * so this also holds across `RouteDockClient` instances). The first caller's
 * `retryPolicy` and `manifestTimeoutMs` govern the shared request; the
 * per-caller checks above still run for every caller after it settles.
 */
export async function fetchManifest(
  baseUrl: string,
  retryPolicy?: RetryPolicy,
  manifestTimeoutMs = DEFAULT_MANIFEST_TIMEOUT_MS,
  expectedPayee?: string,
): Promise<RouteDockManifest> {
  const cached = manifestCache.get(baseUrl)
  if (cached && Date.now() < cached.expiresAt) {
    // Re-assert the trust anchor even on cache hits: the manifest content is
    // immutable, but `expectedPayee` is per-caller, so a caller with a
    // different anchor must still have the binding enforced.
    verifyManifestSignature(cached.manifest, expectedPayee)
    assertClientVersionSupported(cached.manifest, baseUrl)
    assertManifestVersionSupported(cached.manifest, baseUrl)
    assertManifestValid(cached.manifest, baseUrl)
    assertManifestActive(cached.manifest, baseUrl)
    return cached.manifest
  }

  // Deduplicate concurrent misses: the first caller starts the fetch, the
  // rest join the shared promise. The shared fetch runs only caller-
  // independent work (HTTP, JSON parse, schema validation, caching); the
  // per-caller checks run below after every caller awaits it, so a caller
  // with a different trust anchor is still enforced. A rejected shared fetch
  // rejects every waiter and is never cached — the next call retries with
  // its own retry policy and timeout.
  let inflight = inflightManifestFetches.get(baseUrl)
  if (!inflight) {
    inflight = fetchAndCacheManifest(baseUrl, retryPolicy, manifestTimeoutMs).finally(() => {
      inflightManifestFetches.delete(baseUrl)
    })
    inflightManifestFetches.set(baseUrl, inflight)
  }

  const manifest = await inflight

  // Same per-caller checks as the cache-hit path, so joining an in-flight
  // fetch weakens nothing.
  verifyManifestSignature(manifest, expectedPayee)
  assertClientVersionSupported(manifest, baseUrl)
  assertManifestVersionSupported(manifest, baseUrl)
  assertManifestValid(manifest, baseUrl)
  assertManifestActive(manifest, baseUrl)
  return manifest
}

/**
 * Fetch, validate and cache a manifest with no cache lookup and no
 * deduplication. Callers go through `fetchManifest`, which owns both.
 * The first caller's `retryPolicy` and `manifestTimeoutMs` govern the shared
 * request when this is fanned in from concurrent callers.
 */
async function fetchAndCacheManifest(
  baseUrl: string,
  retryPolicy?: RetryPolicy,
  manifestTimeoutMs = DEFAULT_MANIFEST_TIMEOUT_MS,
): Promise<RouteDockManifest> {
  const url = baseUrl.replace(/\/$/, '') + '/.well-known/routedock.json'

  return withRetry(async () => {
    let raw: unknown
    let resp: Response
    let expiresAt = 0
    try {
      resp = await fetch(url, { signal: AbortSignal.timeout(manifestTimeoutMs) })
      if (!resp.ok) {
        if (resp.status >= 500 || resp.status === 429 || resp.status === 503) {
          throw httpStatusToError(
            `Manifest fetch failed: HTTP ${resp.status} from ${url}`,
            resp.status,
            resp,
          )
        }
        throw new RouteDockManifestError(
          `Manifest fetch failed: HTTP ${resp.status} from ${url}`,
        )
      }
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new RouteDockManifestTimeoutError(
          `Manifest fetch timed out after ${manifestTimeoutMs}ms from ${url}`,
          { cause: err },
        )
      }
      if (err instanceof RouteDockError) throw err
      throw wrapFetchError(err, `Manifest fetch error from ${url}`)
    }

    const now = Date.now()
    expiresAt = now + ttlFromHeaders(resp.headers, now)

    try {
      raw = await resp.json()
    } catch (err) {
      throw new RouteDockManifestError(`Manifest at ${url} is not valid JSON`, { cause: err })
    }

    validateManifestSchema(raw, url)

    const manifest = raw as unknown as RouteDockManifest
    // Caller-independent gates run before caching so a manifest nobody could
    // use (malformed, wrong schema version, past sunset, bad self-signature)
    // is never cached. The per-caller trust-anchor binding is deliberately
    // not checked here — expectedPayee differs per caller — and runs in
    // fetchManifest after the shared promise settles.
    assertManifestValid(manifest, baseUrl)
    verifyManifestSignature(manifest)
    assertClientVersionSupported(manifest, baseUrl)
    assertManifestVersionSupported(manifest, baseUrl)
    assertManifestActive(manifest, baseUrl)
    manifestCache.set(baseUrl, { manifest, fetchedAt: Date.now(), expiresAt })
    return manifest
  }, retryPolicy)
}

interface ModeSelection {
  mode: PaymentMode
  reason?: 'cost-optimized'
}

function selectFromModes(
  modes: PaymentMode[],
  manifest: RouteDockManifest,
  options: ModeSelectOptions,
): ModeSelection | undefined {
  if (options.sustained || options.session) {
    // Prefer the session variant matching the requested transport, falling
    // back to the other session variant when the preferred one is missing.
    if (options.transport === 'websocket') {
      if (modes.includes('mpp-session-ws')) return { mode: 'mpp-session-ws' }
      if (modes.includes('mpp-session')) return { mode: 'mpp-session' }
    } else {
      if (modes.includes('mpp-session')) return { mode: 'mpp-session' }
      if (modes.includes('mpp-session-ws')) return { mode: 'mpp-session-ws' }
    }
  }

  if (options.optimize === 'cost') {
    // A caller-supplied ceiling must be a well-formed USDC decimal string.
    // Validating up front keeps a malformed value ('abc', '$0.01', '') from
    // parsing to NaN/Infinity and silently disabling the budget guard, which
    // would let the cheapest mode be selected at any price.
    let budgetStroops: bigint | null = null
    if (options.budget_per_request !== undefined) {
      try {
        budgetStroops = usdcToStroops(options.budget_per_request)
      } catch {
        throw new RouteDockPolicyRejectError('invalid_budget_per_request')
      }
    }

    const candidates = (['x402', 'mpp-charge'] as Array<'x402' | 'mpp-charge'>)
      .filter((mode) => modes.includes(mode))
      .flatMap((mode) => {
        const amount = manifest.pricing[mode]?.amount
        if (typeof amount !== 'string') return []
        try {
          return [{ mode: mode as PaymentMode, amountStroops: usdcToStroops(amount) }]
        } catch {
          // Unparseable pricing can't be compared against a budget — drop it.
          return []
        }
      })

    if (candidates.length > 0) {
      const affordableCandidates =
        budgetStroops === null
          ? candidates
          : candidates.filter((candidate) => candidate.amountStroops <= budgetStroops)

      const cheapestCandidate = [...affordableCandidates].sort((a, b) =>
        a.amountStroops < b.amountStroops ? -1 : a.amountStroops > b.amountStroops ? 1 : 0,
      )[0]
      if (cheapestCandidate) {
        return { mode: cheapestCandidate.mode, reason: 'cost-optimized' }
      }

      // All candidates exceed the caller's budget ceiling — error instead of
      // silently falling through to an over-budget mode.
      if (budgetStroops !== null) {
        throw new RouteDockPolicyRejectError('budget_per_request_exceeded')
      }
    }
  }

  if (modes.includes('mpp-charge')) return { mode: 'mpp-charge' }
  if (modes.includes('x402')) return { mode: 'x402' }
  return undefined
}

function logSelection(
  manifest: RouteDockManifest,
  selection: ModeSelection,
  log: RouteDockLogger,
  deprecated: boolean,
): void {
  const reason = selection.reason ? ` (${selection.reason})` : ''
  if (deprecated) {
    log(
      'warn',
      `[RouteDock] WARNING: ${manifest.name} → ${selection.mode}${reason}; selected deprecated mode because no active supported mode is available`,
    )
    return
  }
  log('info', `[RouteDock] ${manifest.name} → ${selection.mode}${reason}`)
}

/**
 * Deterministic mode selection per Section 6.3 of ROUTEDOCK_MASTER.md.
 *
 * Modes without an eligible asset for `options.endpoint` are excluded first.
 * Active modes are always considered before modes listed in `deprecated_modes`.
 * Deprecated modes remain usable as a compatibility fallback and produce a
 * logger warning when selected. An explicit forceMode remains authoritative,
 * but also warns when the forced mode is deprecated.
 */
export function selectMode(
  manifest: RouteDockManifest,
  options: ModeSelectOptions = {},
): PaymentMode {
  const modes = manifest.modes.filter((mode) =>
    getEligibleAssets(manifest, mode, options.endpoint).length > 0,
  )
  const log = options.logger ?? noopLogger
  const deprecatedSet = new Set(manifest.deprecated_modes ?? [])

  if (options.forceMode) {
    if (!manifest.modes.includes(options.forceMode)) {
      throw new RouteDockNoSupportedModeError(
        `Provider does not support forced mode: ${options.forceMode} (available: ${manifest.modes.join(', ')})`,
      )
    }
    if (!modes.includes(options.forceMode)) {
      throw new RouteDockNoSupportedModeError(
        `Forced mode ${options.forceMode} has no eligible asset${options.endpoint ? ` for endpoint '${options.endpoint}'` : ''}`,
      )
    }
    if (deprecatedSet.has(options.forceMode)) {
      log(
        'warn',
        `[RouteDock] WARNING: ${manifest.name} → ${options.forceMode} (forced); selected mode is deprecated`,
      )
    } else {
      log('info', `[RouteDock] ${manifest.name} → ${options.forceMode} (forced)`)
    }
    return options.forceMode
  }

  const activeModes = modes.filter((mode) => !deprecatedSet.has(mode))
  const deprecatedModes = modes.filter((mode) => deprecatedSet.has(mode))

  const activeSelection = selectFromModes(activeModes, manifest, options)
  if (activeSelection) {
    logSelection(manifest, activeSelection, log, false)
    return activeSelection.mode
  }

  const deprecatedSelection = selectFromModes(deprecatedModes, manifest, options)
  if (deprecatedSelection) {
    logSelection(manifest, deprecatedSelection, log, true)
    return deprecatedSelection.mode
  }

  throw new RouteDockNoSupportedModeError(
    `No supported payment mode found in manifest (modes: ${modes.join(', ')})`,
  )
}

/**
 * Rank a list of provider manifests by estimated p50 round-trip latency for a given target region.
 * Manifests declaring latency_hints for the target region are sorted ascending by latency (lowest first).
 * Manifests that list the region in `regions` without an explicit latency hint come next.
 * Manifests not advertising the target region come last.
 */
export function rankProvidersByLatency(
  manifests: RouteDockManifest[],
  targetRegion: string,
): RouteDockManifest[] {
  return [...manifests].sort((a, b) => {
    const latA = a.latency_hints?.[targetRegion]
    const latB = b.latency_hints?.[targetRegion]
    const inRegionsA = a.regions?.includes(targetRegion) ?? false
    const inRegionsB = b.regions?.includes(targetRegion) ?? false

    // Both have numeric latency hints
    if (latA !== undefined && latB !== undefined) {
      return latA - latB
    }
    if (latA !== undefined) return -1
    if (latB !== undefined) return 1

    // Neither has explicit latency hint, check regions inclusion
    if (inRegionsA && !inRegionsB) return -1
    if (!inRegionsA && inRegionsB) return 1

    return 0
  })
}

