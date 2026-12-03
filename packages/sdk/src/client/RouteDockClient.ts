import { Keypair, Horizon } from '@stellar/stellar-sdk'
import { fetchManifest, selectMode, invalidateManifest as evictManifest, assertManifestValid, assertEndpointActive, type ModeSelectOptions, type RouteDockLogger } from './ModeRouter.js'
import { X402Client, type X402PreSignHook } from './x402Client.js'
import { MppChargeClient } from './MppChargeClient.js'
import { MppSessionClient } from './MppSessionClient.js'
import {
  assertAgentVaultConfig,
  assertAgentVaultManifest,
  createAgentVaultSigner,
  toAgentVaultPolicyReject,
  type AgentVaultConfig,
} from './AgentVault.js'
import { prepareNulthSigner, NulthPolicyError, type NulthVaultConfig } from './NulthVault.js'
import type { PaymentResult, SessionHandle, SessionOptions, RouteDockManifest, PaymentMode, EstimateCostResult, PreflightResult, UrlPreflightResult, PreflightModeCost } from '../types.js'
import { RouteDockManifestError, RouteDockPaidResponseError, RouteDockPolicyRejectError, RouteDockTrustlineError } from '../errors.js'
import type { RetryPolicy } from '../internal/retry.js'
import { USDC_ISSUERS, usdcToStroops, stroopsToUsdc } from '../internal/usdc.js'
import { HORIZON_URLS } from '../network.js'
import { resolveLogger } from '../internal/logger.js'
import {
  InMemorySpendStore,
  parseDailySpend,
  spendScopeKey,
  type DailySpend,
  type SpendScope,
  type SpendStore,
} from '../store/SpendStore.js'
import { getEligibleAssets, selectAsset } from '../internal/assetUtils.js'

// Commitment secrets are stored here instead of on the instance so they never
// appear in JSON.stringify, structured-clone, or console.log object dumps.
// The WeakMap key is the client instance, so secrets are GC-eligible once the
// instance is collected (or after dispose() is called).
const _secrets = new WeakMap<RouteDockClient, string>()

export interface SpendCap {
  /**
   * Maximum total spend per day (decimal string, e.g. "1.00"), denominated in
   * `asset`.
   *
   * The accumulator is a single USDC number, so the cap only ever counts USDC.
   * When a cap is configured, a payment whose selected asset (see
   * `selectAsset`) is anything other than `asset` is rejected before any
   * trustline check, network call or on-chain deposit with
   * `RouteDockPolicyRejectError('local_cap_asset_mismatch')`. Amounts in other
   * assets are never added to the USDC total, since 5 XLM is not 5 USDC.
   * Manifests that only price in USDC behave exactly as before.
   */
  daily: string
  /** The only asset this cap can account for. */
  asset: 'USDC'
  /**
   * Optional per-endpoint daily spend caps, keyed by endpoint origin URL
   * (e.g. "https://api.openai.com"). Checked before the global `daily` cap.
   * An endpoint not listed here is only subject to the global cap.
   * Both limits are enforced independently — hitting an endpoint cap does
   * not prevent spend on other endpoints, but all spend still counts toward
   * the global cap.
   *
   * Keys are normalized to `new URL(key).origin` when the client is
   * constructed (lowercased host, no trailing slash, no default port), so
   * "https://API.example.com/", "https://api.example.com" and
   * "https://api.example.com:443" are all equivalent. A key that isn't a
   * valid URL, that includes a path/query/hash, or that normalizes to the
   * same origin as another key throws at construction time.
   */
  endpointCaps?: Record<string, string>
}

/**
 * Snapshot of the local daily spend accumulator, returned by
 * {@link RouteDockClient.getSpendStatus}. All amounts are USDC decimal strings.
 */
export interface SpendStatus {
  /** The only asset the accumulator counts. */
  asset: 'USDC'
  /** Configured daily cap, or `null` when the client has no `spendCap`. */
  daily: string | null
  /** Spend recorded for the current UTC day, including payments still in flight. */
  spentToday: string
  /** `daily - spentToday` (never negative), or `null` when there is no `daily` cap. */
  remainingToday: string | null
  /** The UTC day the figures apply to (YYYY-MM-DD). */
  day: string
  /**
   * Per-origin caps and their spend. Present only when `spendCap.endpointCaps`
   * is configured; keys are normalized origins.
   */
  endpoints?: Record<string, { cap: string; spent: string }>
}

/**
 * Normalizes `spendCap.endpointCaps` keys to their URL origin so the exact
 * string-match lookup in `_checkAndReserveSpend` (against `new URL(url).origin`)
 * can't be silently defeated by a trailing slash, a path, a mismatched case,
 * or an explicit default port. Throws a typed config error rather than
 * dropping the cap, since a cap that silently never applies is worse than
 * one that fails loudly at startup.
 */
function normalizeEndpointCaps(
  endpointCaps: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!endpointCaps) return undefined

  const normalized: Record<string, string> = {}
  for (const [key, value] of Object.entries(endpointCaps)) {
    let url: URL
    try {
      url = new URL(key)
    } catch {
      throw new RouteDockManifestError(
        `spendCap.endpointCaps key "${key}" is not a valid URL — use an origin such as "https://api.example.com"`,
      )
    }
    if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
      throw new RouteDockManifestError(
        `spendCap.endpointCaps key "${key}" must be an origin only (no path, query, or hash) — use "${url.origin}"`,
      )
    }
    const origin = url.origin
    if (Object.prototype.hasOwnProperty.call(normalized, origin)) {
      throw new RouteDockManifestError(
        `spendCap.endpointCaps has two keys that both normalize to origin "${origin}" — remove the duplicate`,
      )
    }
    normalized[origin] = value
  }
  return normalized
}

/** Returns a copy of `spendCap` with `endpointCaps` keys normalized to their origin. */
function normalizeSpendCap(spendCap: SpendCap): SpendCap {
  const endpointCaps = normalizeEndpointCaps(spendCap.endpointCaps)
  return endpointCaps === undefined ? spendCap : { ...spendCap, endpointCaps }
}

export type VaultConfig = NulthVaultConfig | AgentVaultConfig

/**
 * One payment refused by policy, as passed to `onPolicyReject`.
 *
 * Covers every `RouteDockPolicyRejectError` thrown from `pay()`, from
 * `openSession()`, and from the per-voucher cap check inside an open session:
 * local daily and per-endpoint caps, `maxAmount`, the x402 `preSignHook`, and
 * vault policy rejections mapped by the SDK.
 */
export interface PolicyRejectEvent {
  /** `RouteDockPolicyRejectError.reason`, e.g. `local_daily_cap_exceeded`. */
  reason: string
  /** The URL passed to `pay()` or `openSession()`. */
  url: string
  /** A discrete payment, opening a session, or one voucher inside an open session. */
  operation: 'pay' | 'open-session' | 'session-voucher'
  /** Payment mode, when it was selected before the rejection. */
  mode?: PaymentMode
  /** Amount the refused payment would have spent (decimal string), when known. */
  amount?: string
  /** Asset of that amount, when known. */
  asset?: string
  /** ISO-8601 time of the rejection, from this process's clock. */
  at: string
}

/**
 * Receives each {@link PolicyRejectEvent}. It runs after the rejection and
 * cannot change it: the payment still throws, a returned promise is not
 * awaited, and a thrown or rejected handler is only logged.
 */
export type PolicyRejectHandler = (event: PolicyRejectEvent) => void | Promise<void>

/** Fields of a {@link PolicyRejectEvent} known by the time a rejection is thrown. */
type PolicyRejectContext = Partial<Pick<PolicyRejectEvent, 'mode' | 'amount' | 'asset'>>

export interface RouteDockClientConfig {
  /** Stellar keypair or raw secret key (S...) — fee payer / fallback signer */
  wallet: Keypair | string
  network: 'testnet' | 'mainnet'
  /** Optional local daily spend cap — checked before every payment, nulth vault payments included */
  spendCap?: SpendCap
  /**
   * Ed25519 secret key (S...) for signing channel commitments. Required for mpp-session.
   *
   * WARNING: Do not log or serialize the config object — it contains this secret in plaintext.
   * The RouteDockClient stores it outside the instance to prevent leakage via JSON.stringify
   * or console.log, but the raw config object is not protected.
   */
  commitmentSecret?: string | undefined
  /** Retry policy for transient failures (network, facilitator 5xx). */
  retryPolicy?: RetryPolicy
  /**
   * Optional guard run before an x402 payment is signed. Rejecting or throwing
   * aborts the payment with `RouteDockPolicyRejectError`. x402 mode only.
   */
  preSignHook?: X402PreSignHook
  /**
   * Durable backing store for the daily spend cap accumulator. Defaults to a
   * non-durable in-memory store that resets on restart (with a startup warning).
   * Inject a persistent implementation for production safety.
   */
  spendStore?: SpendStore
  /** Structured logger for SDK events. Defaults to no-op (silent). */
  logger?: RouteDockLogger
  /**
   * Optional callback for payments refused by policy. Rejections never reach
   * the chain, so this is the only place an operator can keep a record of
   * them (an audit log, a budget report). Called once per rejection; it cannot
   * change the outcome. See {@link PolicyRejectHandler}.
   */
  onPolicyReject?: PolicyRejectHandler
  /**
   * Timeout in milliseconds for manifest fetches. A provider that accepts the TCP
   * connection but never sends a response body will be aborted after this delay.
   * Default: 5000 ms.
   */
  manifestTimeoutMs?: number

  /**
   * Out-of-band trust anchor for manifests: the Stellar payee (G...) the client
   * expects the provider to be (e.g. the account registered in the on-chain
   * provider registry, or a pinned/allowlisted key). When set, every fetched
   * manifest's `payee` must equal this value or payment is refused with
   * `RouteDockSignatureError`. Without it, a self-signed manifest proves nothing
   * about who served it, so set this whenever you obtained a provider address
   * from a registry.
   */
  expectedPayee?: string

  /**
   * Vault custody mode. When `nulth`, payments use a Nulth account as payer
   * with off-chain ZK proofs attached as auth signatures. When `agent-vault`,
   * x402 payments are paid from the AgentVault contract account and signed with
   * the agent key, so the vault's on-chain spend policies apply.
   */
  vault?: VaultConfig
}

/**
 * @deprecated Use {@link usdcToStroops} — the same validated bigint converter,
 * shared across the SDK and nulth-sdk. Kept as a thin alias so existing spend
 * cap code keeps working during migration.
 */
export const usdcToMicros = usdcToStroops

/**
 * Well-known Stellar asset issuers, keyed by asset code then network.
 * Used by the trustline preflight to produce exact remediation commands.
 */
const ASSET_ISSUERS: Record<string, Record<string, string>> = {
  USDC: USDC_ISSUERS,
}

function getAssetIssuer(asset: string, network: string): string {
  return ASSET_ISSUERS[asset]?.[network] ?? ''
}

/** Trustline cache TTL — 5 minutes, since trustlines are rarely added at runtime. */
const TRUSTLINE_CACHE_TTL_MS = 300_000

interface TrustlineCacheEntry {
  exists: true
  expiresAt: number
}

export class RouteDockClient {
  /** Per-(account,asset) trustline existence cache keyed by `${network}:${pubkey}:${asset}` */
  private static _trustlineCache = new Map<string, TrustlineCacheEntry>()

  private readonly keypair: Keypair
  private readonly network: 'testnet' | 'mainnet'
  private readonly spendCap: SpendCap | undefined
  private readonly retryPolicy: RetryPolicy | undefined
  private readonly logger: RouteDockLogger | undefined
  private readonly manifestTimeoutMs: number | undefined
  private readonly expectedPayee: string | undefined
  private readonly vault: VaultConfig | undefined
  private readonly onPolicyReject: PolicyRejectHandler | undefined
  /** Rejections already reported, so a voucher rejection that also aborts openSession() fires once. */
  private readonly _reportedRejects = new WeakSet<RouteDockPolicyRejectError>()

  /**
   * Durable backing store for the local daily spend accumulator (keyed by
   * YYYY-MM-DD). Totals are persisted as decimal strings of microUSDC
   * (1 USDC = 10^7) so stores stay JSON-safe with no precision loss.
   */
  private readonly spendStore: SpendStore

  private x402: X402Client
  private readonly charge: MppChargeClient
  private readonly session: MppSessionClient

  /**
   * Promise-chain mutex for serializing read-modify-write on the spend
   * accumulator. Each pay() call awaits the previous one, preventing
   * concurrent read-modify-write races that could overrun the cap.
   */
  private _spendMutex: Promise<unknown> = Promise.resolve()

  /**
   * Pending spend reservations keyed by reserveId. Used by _rollbackSpend
   * to revert the accumulator when a payment fails after reservation.
   */
  private _pendingReserves = new Map<string, { endpointKey: string; amountMicros: bigint; scope: SpendScope }>()

  constructor(config: RouteDockClientConfig) {
    this.keypair =
      typeof config.wallet === 'string' ? Keypair.fromSecret(config.wallet) : config.wallet
    this.network = config.network
    this.spendCap = config.spendCap ? normalizeSpendCap(config.spendCap) : undefined
    this.retryPolicy = config.retryPolicy
    // Only warn about non-durability when a spend cap is actually configured.
    this.spendStore =
      config.spendStore ??
      new InMemorySpendStore({
        warn: !!config.spendCap,
        ...(config.logger && { logger: config.logger }),
      })
    this.logger = config.logger
    this.manifestTimeoutMs = config.manifestTimeoutMs
    this.expectedPayee = config.expectedPayee
    this.onPolicyReject = config.onPolicyReject

    if (config.commitmentSecret) {
      _secrets.set(this, config.commitmentSecret)
    }
    if (config.vault?.mode === 'agent-vault') assertAgentVaultConfig(config.vault)
    this.vault = config.vault

    const secretKey = this.keypair.secret()
    // Carry the client's logger into retry diagnostics so a consumer that
    // silences the SDK silences the retry path too.
    const retryPolicy = this.logger ? { ...this.retryPolicy, logger: this.logger } : this.retryPolicy
    this.x402 = new X402Client(secretKey, this.network, retryPolicy, config.preSignHook, this.logger)
    this.charge = new MppChargeClient(this.keypair, this.network, retryPolicy)
    this.session = new MppSessionClient(this.keypair, this.network, retryPolicy, undefined, this.logger)
  }

  /** Fetch manifest and select mode — shared by pay() and estimateCost(). */
  private async _resolveManifest(
    url: string,
    options?: ModeSelectOptions,
  ): Promise<{ manifest: RouteDockManifest; mode: PaymentMode }> {
    const baseUrl = new URL(url).origin
    const manifest = await fetchManifest(baseUrl, this.retryPolicy, this.manifestTimeoutMs, this.expectedPayee)
    assertEndpointActive(manifest, url, this.logger, options?.request?.method)
    const mode = selectMode(manifest, { ...options, endpoint: url })
    return { manifest, mode }
  }

  /**
   * Serialize async work through the per-instance spend mutex so concurrent
   * pay() calls cannot interleave read-modify-write on the accumulator.
   */
  private _withSpendMutex<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this._spendMutex
    let next: Promise<T>
    next = prev.then(fn, fn)
    this._spendMutex = next.then(() => {}, () => {})
    return next
  }

  /**
   * Check a provider before committing to a payment. Neither form submits a
   * transaction or moves money.
   *
   * - `preflight(url)` fetches and validates the provider's manifest and
   *   returns the asset-eligible modes for that URL, their estimated costs, and
   *   deprecation/sunset flags. It does not check the payer's trustline.
   *   Throws the same manifest errors as `pay()` / `estimateCost()` when the
   *   manifest is unreachable, invalid, unsupported by this SDK version, or
   *   sunset (including a sunset endpoint matching the URL path).
   * - `preflight(manifest, mode?, endpoint?)` checks that the payer has a
   *   trustline for the payment asset and surfaces manifest metadata
   *   (regions, latency hints, capabilities). For approval gates and manual
   *   trustline remediation.
   */
  preflight(url: string): Promise<UrlPreflightResult>
  preflight(
    manifest: RouteDockManifest,
    mode?: PaymentMode,
    endpoint?: string,
  ): Promise<PreflightResult>
  async preflight(
    target: string | RouteDockManifest,
    mode?: PaymentMode,
    endpoint?: string,
  ): Promise<PreflightResult | UrlPreflightResult> {
    if (typeof target === 'string') return this._preflightUrl(target)
    const manifest = target
    assertManifestValid(manifest)
    const selectedAsset = mode
      ? selectAsset(manifest, mode, endpoint).asset
      : manifest.asset
    await this._checkTrustline(manifest, selectedAsset)
    return {
      hasTrustline: true,
      asset: selectedAsset,
      modes: manifest.modes,
      ...(manifest.regions && { regions: manifest.regions }),
      ...(manifest.latency_hints && { latency_hints: manifest.latency_hints }),
      ...(manifest.capabilities && { capabilities: manifest.capabilities }),
    }
  }

  /** Manifest-only preflight for a URL — no trustline check, no payment. */
  private async _preflightUrl(url: string): Promise<UrlPreflightResult> {
    const baseUrl = new URL(url).origin
    const manifest = await fetchManifest(baseUrl, this.retryPolicy, this.manifestTimeoutMs, this.expectedPayee)
    assertEndpointActive(manifest, url)

    const eligibleModes = manifest.modes.filter((mode) => getEligibleAssets(manifest, mode, url).length > 0)
    const costs: PreflightModeCost[] = eligibleModes.map((mode) => {
      const asset = selectAsset(manifest, mode, url).asset
      switch (mode) {
        case 'x402':
        case 'mpp-charge': {
          const pricing = manifest.pricing[mode]!
          return { mode, amount: pricing.amount, per: 'request', asset }
        }
        case 'mpp-session':
        case 'mpp-session-ws': {
          const pricing = manifest.pricing[mode]!
          return { mode, amount: pricing.rate, per: 'voucher', asset, min_deposit: pricing.min_deposit }
        }
        default:
          throw new RouteDockManifestError(`Unknown payment mode: ${mode as string}`)
      }
    })

    const pathname = new URL(url).pathname
    const matches = Object.values(manifest.endpoints).filter((descriptor) => descriptor.path === pathname)
    const endpointSunsets = matches
      .map((descriptor) => descriptor.sunset_at)
      .filter((value): value is string => typeof value === 'string')
      .sort((a, b) => Date.parse(a) - Date.parse(b))

    return {
      modes: eligibleModes,
      costs,
      compliance: {
        deprecated_modes: manifest.deprecated_modes ?? [],
        ...(manifest.sunset_at && { sunset_at: manifest.sunset_at }),
        endpoint_deprecated: matches.some((descriptor) => descriptor.deprecated === true),
        ...(endpointSunsets[0] && { endpoint_sunset_at: endpointSunsets[0] }),
      },
    }
  }

  /**
   * Verify via Horizon that the payer account has a trustline for the
   * payment asset declared in the manifest. Throws RouteDockTrustlineError
   * with an exact Stellar CLI change-trust remediation command when the
   * trustline is missing. Results are cached per (account, asset) so the
   * per-payment overhead is one RPC call amortized to zero after the first.
   */
  private async _checkTrustline(
    manifest: RouteDockManifest,
    targetAsset: string = manifest.asset,
  ): Promise<void> {
    const cacheKey = `${this.network}:${this.keypair.publicKey()}:${targetAsset}`
    const cached = RouteDockClient._trustlineCache.get(cacheKey)
    if (cached && Date.now() < cached.expiresAt) return

    const server = new Horizon.Server(HORIZON_URLS[this.network])
    try {
      const account = await server.loadAccount(this.keypair.publicKey())
      const balances = account.balances as unknown[]
      const expectedIssuer = getAssetIssuer(targetAsset, this.network)
      const hasTrustline = balances.some(
        (b) =>
          typeof b === 'object' &&
          b !== null &&
          ((targetAsset === 'XLM' && (b as Record<string, unknown>).asset_type === 'native') ||
            ('asset_code' in b &&
              (b as Record<string, unknown>).asset_code === targetAsset &&
              (!expectedIssuer || (b as Record<string, unknown>).asset_issuer === expectedIssuer))),
      )
      if (!hasTrustline) {
        const remediation = expectedIssuer
          ? `Run: stellar tx new --source ${this.keypair.publicKey()} --network ${this.network} change-trust --asset ${targetAsset}:${expectedIssuer} --limit 100000`
          : `Establish a trustline for ${targetAsset} with the appropriate issuer on ${this.network}`
        throw new RouteDockTrustlineError(targetAsset, expectedIssuer || 'unknown', remediation)
      }
      RouteDockClient._trustlineCache.set(cacheKey, {
        exists: true,
        expiresAt: Date.now() + TRUSTLINE_CACHE_TTL_MS,
      })
    } catch (err) {
      if (err instanceof RouteDockTrustlineError) throw err
      this.logger?.(
        'warn',
        `[RouteDock] Trustline preflight: could not verify trustline for ${targetAsset} — continuing`,
      )
    }
  }

  /**
   * Pay for one request at `url`. Fetches manifest, selects payment mode,
   * runs trustline preflight, reserves local spend cap BEFORE executing the
   * payment, then commits the spend record once the paid request succeeds,
   * including response delivery failures. Rolls back the
   * reservation if the on-chain payment fails, and also when the call
   * completes without paying anything (an x402 endpoint answering a plain
   * 200 with no challenge). Concurrent pay() calls are serialized through a
   * per-instance mutex to prevent spend-cap overrun.
   */
  async pay(url: string, options?: ModeSelectOptions): Promise<PaymentResult> {
    const ctx: PolicyRejectContext = {}
    try {
      return await this._pay(url, options, ctx)
    } catch (err) {
      this._reportPolicyReject(err, { url, operation: 'pay', ...ctx })
      throw err
    }
  }

  private async _pay(url: string, options: ModeSelectOptions | undefined, ctx: PolicyRejectContext): Promise<PaymentResult> {
    const maxAmount = options?.maxAmount
    const baseUrl = new URL(url).origin
    const manifest = await fetchManifest(baseUrl, this.retryPolicy, this.manifestTimeoutMs, this.expectedPayee)
    const request = options?.request
    assertEndpointActive(manifest, url, this.logger, request?.method)
    const mode = selectMode(manifest, { ...options, endpoint: url, ...(this.logger && { logger: this.logger }) })
    ctx.mode = mode

    const selectedAsset = selectAsset(manifest, mode, url).asset
    ctx.asset = selectedAsset

    // Fail closed before any network call if the cap can't account for this asset.
    this._assertCapAsset(selectedAsset)

    let amount: string
    switch (mode) {
      case 'x402':
        amount = manifest.pricing.x402!.amount
        break
      case 'mpp-charge':
        amount = manifest.pricing['mpp-charge']!.amount
        break
      case 'mpp-session':
      case 'mpp-session-ws':
        throw new RouteDockManifestError(
          `Use client.openSession() for ${mode} mode — client.pay() only handles discrete payments`,
        )
      default:
        throw new RouteDockManifestError(`Unknown payment mode: ${mode as string}`)
    }
    ctx.amount = amount

    if (maxAmount !== undefined) {
      let ceiling: bigint
      try {
        ceiling = usdcToStroops(maxAmount)
      } catch (cause) {
        throw new RouteDockPolicyRejectError('max_amount_invalid', { cause })
      }
      if (usdcToStroops(amount) > ceiling) {
        throw new RouteDockPolicyRejectError('max_amount_exceeded')
      }
    }

    await this._checkTrustline(manifest, selectedAsset)

    // Reserve before dispatching so no path can spend outside the cap.
    const reserveId = await this._checkAndReserveSpend(amount, baseUrl, selectedAsset)

    let result: PaymentResult
    try {
      if (this.vault?.mode === 'agent-vault') {
        result = await this._payWithAgentVault(this.vault, url, manifest, mode, request, maxAmount)
      } else if (this.vault?.mode === 'nulth') {
        // Mode/prover validation errors thrown here must also release the
        // reservation, which is why the call sits inside this try block.
        result = await this._payWithNulthVault(url, manifest, mode, request, maxAmount)
      } else {
        switch (mode) {
          case 'x402':
            result = await this.x402.pay(url, manifest, request, maxAmount)
            break
          case 'mpp-charge':
            result = await this.charge.pay(url, manifest, request, maxAmount)
            break
          default:
            throw new RouteDockManifestError(`Unknown payment mode: ${mode as string}`)
        }
      }
    } catch (err) {
      if (err instanceof RouteDockPaidResponseError) {
        // Delivery failed after the paid request succeeded: retain its spend.
        await this._commitSpend(reserveId)
      } else {
        await this._rollbackSpend(reserveId).catch(() => undefined)
      }
      throw err
    }

    // A real payment keeps its reservation. `X402Client` returns
    // `{ txHash: null, amount: '0' }` only from its non-402 branch, where
    // nothing was signed or paid (a plain 200, e.g. a path outside the
    // paywall), so that reservation must be released rather than charged
    // against the daily and endpoint caps. Paid results carry the manifest
    // price even when the facilitator omits the settlement header, so they
    // still commit. See #325 (regression of #139).
    if (result.txHash === null && result.amount === '0') {
      await this._rollbackSpend(reserveId)
    } else {
      await this._commitSpend(reserveId)
    }
    return result
  }

  /** Agent vault path — x402 paid from the vault contract, signed with the agent key */
  private async _payWithAgentVault(
    vault: AgentVaultConfig,
    url: string,
    manifest: import('../types.js').RouteDockManifest,
    mode: import('../types.js').PaymentMode,
    request?: import('../types.js').PaymentRequest,
    maxAmount?: string,
  ): Promise<PaymentResult> {
    if (mode !== 'x402') {
      throw new RouteDockManifestError(
        `agent-vault currently supports x402 mode only, not ${mode} — force x402 via { forceMode: "x402" }`,
      )
    }
    assertAgentVaultManifest(manifest, this.network)

    try {
      return await this.x402.withSigner(createAgentVaultSigner(vault)).pay(url, manifest, request, maxAmount)
    } catch (err) {
      throw toAgentVaultPolicyReject(err) ?? err
    }
  }

  /** Nulth ZK vault path — proof built off-chain, attached as auth signature */
  private async _payWithNulthVault(
    url: string,
    manifest: import('../types.js').RouteDockManifest,
    mode: import('../types.js').PaymentMode,
    request?: import('../types.js').PaymentRequest,
    maxAmount?: string,
  ): Promise<PaymentResult> {
    const prover = (this.vault as NulthVaultConfig | undefined)?.prover ?? 'mock';
    if (this.network === 'mainnet' && prover === 'mock') {
      throw new RouteDockManifestError('nulth vault uses a MOCK Groth16 prover and cannot be used on mainnet');
    }
    if (mode !== 'x402') {
      throw new RouteDockManifestError(
        'nulth vault currently supports x402 mode — force x402 via { forceMode: "x402" }',
      )
    }

    try {
      const { signer } = await prepareNulthSigner(this.vault as NulthVaultConfig, manifest, mode, this.network)
      const x402 = this.x402.withSigner(signer)
      const result = await x402.pay(url, manifest, request, maxAmount)
      return result
    } catch (err) {
      if (err instanceof NulthPolicyError) {
        throw new RouteDockPolicyRejectError((err as NulthPolicyError).code)
      }
      throw err
    }
  }

  /**
   * Resolve manifest and compute the expected charge WITHOUT submitting any
   * transaction. Safe to call before committing — for approval gates and
   * budget-aware routing.
   */
  async estimateCost(url: string, options?: ModeSelectOptions): Promise<EstimateCostResult> {
    const { manifest, mode } = await this._resolveManifest(url, options)

    let amount: string
    switch (mode) {
      case 'x402':
        amount = manifest.pricing.x402!.amount
        break
      case 'mpp-charge':
        amount = manifest.pricing['mpp-charge']!.amount
        break
      case 'mpp-session':
        amount = manifest.pricing['mpp-session']!.rate
        break
      case 'mpp-session-ws':
        amount = manifest.pricing['mpp-session-ws']!.rate
        break
      default:
        throw new RouteDockManifestError(`Unknown payment mode: ${mode as string}`)
    }

    const selectedAsset = selectAsset(manifest, mode, url).asset

    return {
      amount,
      asset: selectedAsset,
      mode,
      manifest,
      ...(manifest.regions && { regions: manifest.regions }),
      ...(manifest.latency_hints && { latency_hints: manifest.latency_hints }),
      ...(manifest.capabilities && { capabilities: manifest.capabilities }),
    }
  }

  /**
   * Open a sustained MPP session at `url`. Verifies mpp-session is supported
   * before opening a channel. Returns a SessionHandle for streaming + closing.
   *
   * By default the session auto-closes after a wall-clock timeout (1h) so an
   * orphaned channel cannot keep collateral locked on-chain — override or
   * disable via `options.maxDurationMs`.
   */
  async openSession(url: string, options?: SessionOptions): Promise<SessionHandle> {
    const ctx: PolicyRejectContext = {}
    try {
      return await this._openSession(url, options, ctx)
    } catch (err) {
      this._reportPolicyReject(err, { url, operation: 'open-session', ...ctx })
      throw err
    }
  }

  private async _openSession(url: string, options: SessionOptions | undefined, ctx: PolicyRejectContext): Promise<SessionHandle> {
    const baseUrl = new URL(url).origin
    const manifest = await fetchManifest(baseUrl, this.retryPolicy, this.manifestTimeoutMs, this.expectedPayee)
    assertEndpointActive(manifest, url, this.logger)

    const mode = options?.mode ?? 'mpp-session'
    ctx.mode = mode
    if (!manifest.modes.includes(mode)) {
      throw new RouteDockManifestError(
        `Provider at ${baseUrl} does not support ${mode} mode`,
      )
    }

    // The channel address is not on the vault's allowlist and the vault rejects
    // create-contract contexts, so a session cannot be funded from it (#721).
    if (this.vault?.mode === 'agent-vault') {
      throw new RouteDockManifestError(
        `agent-vault does not support ${mode} yet — sessions cannot be opened from a vault`,
      )
    }

    const secret = _secrets.get(this)
    if (!secret) {
      throw new RouteDockManifestError(
        'commitmentSecret is required in RouteDockClientConfig for mpp-session mode',
      )
    }

    const endpointKey = new URL(url).origin

    // Reject before the channel opens (opening deposits on-chain), so a
    // non-capped asset never gets as far as locking funds.
    let onSpend: ((amount: string) => Promise<void>) | undefined
    if (this.spendCap) {
      const sessionAsset = selectAsset(manifest, mode, url).asset
      ctx.asset = sessionAsset
      this._assertCapAsset(sessionAsset)
      onSpend = async (amount: string) => {
        try {
          await this._recordSessionSpend(amount, endpointKey, sessionAsset)
        } catch (err) {
          this._reportPolicyReject(err, { url, operation: 'session-voucher', mode, amount, asset: sessionAsset })
          throw err
        }
      }
    }

    return this.session.openSession(url, manifest, secret, options, onSpend)
  }

  /**
   * Pass a policy rejection to `onPolicyReject`, once. Anything else (network,
   * manifest, provider errors) is ignored. The handler cannot affect the
   * payment: its promise is not awaited and its failures are only logged.
   */
  private _reportPolicyReject(err: unknown, ctx: Omit<PolicyRejectEvent, 'reason' | 'at'>): void {
    if (!this.onPolicyReject || !(err instanceof RouteDockPolicyRejectError)) return
    if (this._reportedRejects.has(err)) return
    this._reportedRejects.add(err)

    const event: PolicyRejectEvent = { reason: err.reason, ...ctx, at: new Date().toISOString() }
    const logFailure = (error: unknown) =>
      this.logger?.('warn', '[RouteDock] onPolicyReject handler failed', { error })
    try {
      const pending = this.onPolicyReject(event)
      if (pending && typeof pending.then === 'function') pending.then(undefined, logFailure)
    } catch (error) {
      logFailure(error)
    }
  }

  /**
   * The local cap accumulates one USDC total. Refuse to count any other asset
   * against it (or let it through uncounted) when a cap is configured.
   */
  private _assertCapAsset(asset: string): void {
    if (this.spendCap && asset !== this.spendCap.asset) {
      throw new RouteDockPolicyRejectError('local_cap_asset_mismatch', {
        cause: new Error(
          `spendCap is denominated in ${this.spendCap.asset} but the selected payment asset is ${asset}`,
        ),
      })
    }
  }

  /**
   * Record spend for an MPP session voucher. MppSessionClient calls this once
   * per voucher, after the challenge passes the guard and the next cumulative
   * is reserved, and before the commitment key signs it. Enforces the same
   * local daily and per-endpoint caps as discrete pay() calls; a cap
   * rejection throws, and the session releases the reservation without
   * signing.
   */
  private async _recordSessionSpend(amount: string, endpointKey: string, asset: string): Promise<void> {
    const reserveId = await this._checkAndReserveSpend(amount, endpointKey, asset)
    if (reserveId) {
      // Committed immediately: the voucher is signed right after this
      // returns, and a retry replays that same voucher rather than signing
      // another. If signing itself fails, this one rate stays counted, so
      // the cap can over-count by a voucher but never under-count.
      await this._commitSpend(reserveId)
    }
  }

  /**
   * Remove the commitment secret from memory and make it eligible for GC.
   * Call when this client instance is no longer needed — particularly in
   * long-lived processes or Worker threads.
   */
  dispose(): void {
    _secrets.delete(this)
  }

  /**
   * Evict the cached manifest for `url` immediately, so the next pay() /
   * estimateCost() / openSession() call re-fetches it instead of routing on
   * the stale cached copy. Use when a provider signals their manifest
   * changed (e.g. after a config update) and the change must take effect
   * before the cache TTL expires.
   */
  invalidateManifest(url: string): void {
    evictManifest(new URL(url).origin)
  }

  /**
   * Report how much of the local daily spend cap has been used, without paying
   * anything. The read goes through the same mutex as reserve/rollback, so it
   * never observes a half-applied update from a payment in this client.
   *
   * Spend is recorded when a payment is reserved, so a payment in flight
   * counts and a rolled-back (failed) payment does not. A stored accumulator
   * from an earlier UTC day reads as zero. With no `spendCap` configured,
   * `daily` and `remainingToday` are `null`.
   */
  async getSpendStatus(): Promise<SpendStatus> {
    const scope = this.spendCap ? this._spendScope(this.spendCap) : undefined
    const stored = parseDailySpend(await this._withSpendMutex(() => this.spendStore.read(scope)))
    const day = new Date().toISOString().slice(0, 10)
    const current = stored && stored.date === day ? stored : null

    const spent = BigInt(current?.totalMicros ?? '0')
    const spendCap = this.spendCap

    let remainingToday: string | null = null
    if (spendCap) {
      const cap = usdcToStroops(spendCap.daily)
      remainingToday = stroopsToUsdc(spent >= cap ? 0n : cap - spent)
    }

    const status: SpendStatus = {
      asset: 'USDC',
      daily: spendCap ? spendCap.daily : null,
      spentToday: stroopsToUsdc(spent),
      remainingToday,
      day,
    }

    if (spendCap?.endpointCaps) {
      status.endpoints = Object.fromEntries(
        Object.entries(spendCap.endpointCaps).map(([origin, cap]) => [
          origin,
          { cap, spent: stroopsToUsdc(BigInt(current?.endpoints[origin] ?? '0')) },
        ]),
      )
    }

    return status
  }

  /**
   * Accumulator scope for this client: the cap bounds one wallet's spend on one
   * network in one asset, so those three identify the record in a shared store.
   */
  private _spendScope(spendCap: SpendCap): SpendScope {
    return spendScopeKey(this.network, this.keypair.publicKey(), spendCap.asset)
  }

  /**
   * Reserve spend against local daily caps BEFORE dispatching payment.
   * Returns a reserveId that must be passed to _commitSpend() on success
   * or _rollbackSpend() on failure.
   *
   * The entire read-check-write is serialized through the per-instance
   * mutex (_withSpendMutex) so concurrent pay() calls cannot interleave
   * and overrun the cap.
   *
   * Enforcement order:
   *   1. Per-endpoint cap (if `endpointCaps[endpointKey]` is set) — checked first.
   *   2. Global daily cap — checked second.
   *
   * Both limits are independent: a payment is only reserved after **both** pass.
   * All spend (regardless of endpoint) counts toward the global accumulator.
   */
  private async _checkAndReserveSpend(amount: string, endpointKey: string, asset: string): Promise<string> {
    if (!this.spendCap) return ''
    this._assertCapAsset(asset)

    const spendCap = this.spendCap
    const scope = this._spendScope(spendCap)
    const amountMicros = usdcToStroops(amount)

    // Pure function of the previous state: a store that retries (optimistic
    // concurrency) may call it more than once, so it must have no side effects.
    const reserve = (stored: DailySpend | null): DailySpend => {
      // Never trust what a store returns: a malformed record rejects the payment
      // (typed) instead of resetting the cap or growing its headroom.
      const prev = parseDailySpend(stored)
      const today = new Date().toISOString().slice(0, 10)
      const current: DailySpend =
        prev && prev.date === today
          ? { ...prev, endpoints: { ...prev.endpoints } }
          : { date: today, totalMicros: '0', endpoints: {} }

      const total = BigInt(current.totalMicros)

      // 1. Per-endpoint cap check
      const endpointCapStr = spendCap.endpointCaps?.[endpointKey]
      if (endpointCapStr !== undefined) {
        const endpointCapMicros = usdcToStroops(endpointCapStr)
        const endpointTotal = BigInt(current.endpoints[endpointKey] ?? '0')
        if (endpointTotal + amountMicros > endpointCapMicros) {
          throw new RouteDockPolicyRejectError('local_endpoint_cap_exceeded')
        }
      }

      // 2. Global daily cap check
      const globalCapMicros = usdcToStroops(spendCap.daily)
      if (total + amountMicros > globalCapMicros) {
        throw new RouteDockPolicyRejectError('local_daily_cap_exceeded')
      }

      // Both checks passed — reserve the spend (tentatively record)
      current.totalMicros = (total + amountMicros).toString()
      if (endpointCapStr !== undefined) {
        current.endpoints[endpointKey] =
          (BigInt(current.endpoints[endpointKey] ?? '0') + amountMicros).toString()
      }
      return current
    }

    return this._withSpendMutex(async () => {
      const store = this.spendStore
      if (store.update) {
        // Atomic across processes: read, check and write happen under the
        // store's own lock, so two clients sharing one store cannot both pass
        // the check against the same total.
        await store.update(reserve, scope)
      } else {
        await store.write(reserve(await store.read(scope)), scope)
      }
      const reserveId = `${Date.now()}-${Math.random().toString(36).slice(2)}`
      this._pendingReserves.set(reserveId, { endpointKey, amountMicros, scope })
      return reserveId
    })
  }

  /**
   * Commit a previously reserved spend after payment succeeds. For discrete
   * pay() calls this is a no-op (the spend was already recorded by reserve).
   * Reserved for future use if the committed amount differs from the reserved.
   */
  private async _commitSpend(reserveId: string): Promise<void> {
    this._pendingReserves.delete(reserveId)
  }

  /**
   * Rollback a previously reserved spend when payment fails. Reverts the
   * tentative accumulator write done by _checkAndReserveSpend.
   */
  private async _rollbackSpend(reserveId: string): Promise<void> {
    if (!this.spendCap || !reserveId) return

    const reserve = this._pendingReserves.get(reserveId)
    if (!reserve) return
    this._pendingReserves.delete(reserveId)

    const { endpointKey, amountMicros, scope } = reserve

    // Pure function of the previous state (see _checkAndReserveSpend).
    // Returns undefined when there is nothing to roll back (e.g. day rollover).
    let clamped = false
    const release = (stored: DailySpend | null): DailySpend | undefined => {
      const prev = parseDailySpend(stored)
      const today = new Date().toISOString().slice(0, 10)
      if (!prev || prev.date !== today) return undefined

      clamped = false
      const persisted: DailySpend = { ...prev, endpoints: { ...prev.endpoints } }
      // Floor at zero: a rollback must never leave a negative total, which
      // would raise the effective cap.
      const newTotal = BigInt(persisted.totalMicros) - amountMicros
      if (newTotal < 0n) clamped = true
      persisted.totalMicros = (newTotal < 0n ? 0n : newTotal).toString()

      if (persisted.endpoints[endpointKey]) {
        const newEndpointTotal = BigInt(persisted.endpoints[endpointKey]) - amountMicros
        if (newEndpointTotal < 0n) clamped = true
        if (newEndpointTotal <= 0n) {
          delete persisted.endpoints[endpointKey]
        } else {
          persisted.endpoints[endpointKey] = newEndpointTotal.toString()
        }
      }
      return persisted
    }

    await this._withSpendMutex(async () => {
      const store = this.spendStore
      if (store.update) {
        await store.update(release, scope)
      } else {
        const next = release(await store.read(scope))
        if (next) await store.write(next, scope)
      }
    })

    if (clamped) {
      resolveLogger(this.logger)(
        'warn',
        `[RouteDock] Spend rollback for ${endpointKey} would have gone negative; clamped to zero. ` +
          'The persisted spend accumulator was lower than the reservation being released.',
      )
    }
  }
}

