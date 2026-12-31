/**
 * TypeScript types for the RouteDock manifest format.
 * Derived from packages/sdk/src/schemas/routedock.schema.json (draft-07).
 *
 * Section 5 of ROUTEDOCK_MASTER.md is the canonical specification.
 */
import type { Store } from 'mppx'
import type { Keypair } from '@stellar/stellar-sdk'

export type PaymentMode = 'x402' | 'mpp-charge' | 'mpp-session' | 'mpp-session-ws'

/** Payment asset configuration with optional mode/endpoint scoping */
export interface AssetConfig {
  /** Asset ticker symbol, e.g. "USDC" or "XLM" */
  asset: string
  /** Stellar Asset Contract (SAC) address for this payment asset */
  asset_contract: string
  /** Optional Stellar issuer address (G...) for this payment asset when not a built-in asset (USDC or XLM) */
  asset_issuer?: string
  /** Optional: restrict this asset to specific payment modes. If omitted, available for all modes. */
  modes?: PaymentMode[]
  /** Optional: restrict this asset to specific endpoints (by name). If omitted, available for all endpoints. */
  endpoints?: string[]
}

/**
 * Agent custody mode — declared in routedock.json when provider accepts ZK vault payers.
 * `nulth` = Nulth proof-authorized account (the ZK-account primitive; formerly "covenant-zk").
 */
export type VaultMode = 'local-key' | 'agent-vault' | 'nulth'

/** Per-request pricing config — used by x402 and mpp-charge modes */
export interface PricingConfig {
  /** Cost per request in the payment asset, e.g. "0.001" */
  amount: string
  per: 'request'
  /** x402 facilitator URL (OpenZeppelin Channels). Required for x402 mode. */
  facilitator?: string
  /**
   * Optional per-mode payee override (Stellar G... address). When set, payments
   * for this mode are directed here instead of the top-level manifest `payee`,
   * enabling treasury separation by settlement type (e.g. x402 → facilitator
   * hot wallet, mpp-charge → direct-settlement account). Falls back to the
   * top-level `payee` when omitted.
   */
  payee?: string
}

/** Per-voucher pricing config — used by mpp-session (one-way-channel) mode */
export interface SessionPricingConfig {
  /** Cost per voucher, e.g. "0.0001" */
  rate: string
  per: 'voucher'
  /** Stable Soroban factory address (C...) used to deploy a per-session channel */
  channel_factory: string
  /** Minimum initial deposit to open a channel, e.g. "0.10" */
  min_deposit: string
  /**
   * Ledgers the server has to settle before the funder can reclaim.
   * Default: 17280 (~24h). Do NOT reduce in production — this is a
   * security parameter the server depends on to settle first.
   */
  refund_waiting_period_ledgers: number
}

/** SLA configuration */
export interface SLAConfig {
  uptime_30d_percent: number
  p95_latency_ms: number
  maintenance_windows?: {
    cron: string
    duration_minutes: number
  }[]
}

/** Endpoint descriptor */
export interface EndpointDescriptor {
  method: string
  path: string
  /**
   * Whether this endpoint is retained only for backwards compatibility.
   * The SDK logs a `[RouteDock] WARNING:` line before paying a deprecated
   * endpoint.
   */
  deprecated?: boolean
  /**
   * ISO 8601 timestamp after which callers should stop using this endpoint.
   * The SDK refuses to pay (`RouteDockManifestSunsetError`) once it has passed.
   */
  sunset_at?: string
  headers?: Record<string, string>
  request_schema?: unknown
  response_schema?: unknown
  rate_limit?: {
    requests: number
    window_seconds: number
  }
}

/** Full RouteDock discovery manifest — served at /.well-known/routedock.json */
export interface RouteDockManifest {
  /**
   * Manifest schema version (major.minor), e.g. "1.0", "1.1", "2.0".
   * Clients reject a manifest whose major version is higher than the highest
   * one they support (`RouteDockClientVersionError`); any minor of a supported
   * major is accepted, since minor bumps are additive.
   */
  routedock: string
  /**
   * Minimum SDK client version (major.minor) required to use this manifest.
   * Clients below this version must refuse to pay.
   */
  min_client_version?: string
  /**
   * Payment modes still listed in `modes` for backwards compatibility
   * but deprecated for new integrations.
   */
  deprecated_modes?: PaymentMode[]
  /** ISO 8601 timestamp after which this manifest version is no longer supported. */
  sunset_at?: string
  /** Human-readable provider name */
  name: string
  /** Human-readable description of the provider's data or service */
  description: string
  /** Payment modes supported by this provider */
  modes: PaymentMode[]
  /** Stellar network this provider operates on */
  network: 'testnet' | 'mainnet'
  /** Asset ticker symbol, e.g. "USDC" */
  asset: string
  /** Stellar Asset Contract (SAC) address for the payment asset */
  asset_contract: string
  /** Optional Stellar issuer address (G...) for the payment asset when not a built-in asset (USDC or XLM) */
  asset_issuer?: string
  /**
   * Payment assets accepted by this provider. Each asset can be scoped to specific
   * modes and endpoints. When present, assets[0] must match the root-level
   * asset and asset_contract.
   */
  assets?: AssetConfig[]
  /**
   * Stellar address (G...) that receives payments. Used as the default
   * recipient for all modes. Individual per-request modes (x402, mpp-charge)
   * may override this via `pricing.<mode>.payee` for treasury separation.
   * Note: mpp-session settlements always land in the server signer's account
   * (the channel pays out to the closer), so they cannot be redirected by a
   * manifest field and always use this top-level `payee` for discovery display.
   */
  payee: string
  /** Pricing configuration per supported payment mode */
  pricing: {
    x402?: PricingConfig
    'mpp-charge'?: PricingConfig
    'mpp-session'?: SessionPricingConfig
    /**
     * WebSocket transport variant of mpp-session. The channel is opened and the
     * first voucher negotiated over HTTP exactly like mpp-session, then the
     * connection upgrades to WebSocket for push-based streaming (OpenAI-style
     * inference providers). Same SessionPricingConfig shape — only the
     * streaming transport differs.
     */
    'mpp-session-ws'?: SessionPricingConfig
  }
  /** Service Level Agreement for the provider */
  sla?: SLAConfig
  /** Map of endpoint name to endpoint descriptors */
  endpoints: Record<string, EndpointDescriptor>
  /** Capability tags indexed with trigram search in the provider registry */
  tags: string[]
  /**
   * Optional vault custody mode declared by the provider.
   * When set to `nulth`, the provider accepts payers using Nulth smart accounts.
   */
  vault?: VaultMode
  /**
   * Optional Nulth smart account address (C...) that this provider is linked to.
   * Used by the client to verify the nulth_account before sending proofs.
   */
  nulth_account?: string
  /** Optional protocol features this provider supports */
  capabilities?: {
    /** Supported streaming transports */
    streaming?: ('sse' | 'websocket')[]
    /** Whether webhook callbacks are supported */
    webhooks?: boolean
    /** Whether idempotency keys are supported */
    idempotency_keys?: boolean
    /** Supported content types for request/response */
    content_types?: string[]
  }
  /**
   * IATA airport codes or UN/LOCODE identifiers for regions where this provider
   * has infrastructure (e.g. ["IAD", "AMS"]). Used by agents to select the
   * nearest provider and reduce mpp-session round-trip latency.
   */
  regions?: string[]
  /**
   * Provider-declared p50 latency in milliseconds per region code.
   * Keys must be a subset of `regions`. Agents can use these hints to
   * rank providers by expected round-trip cost before opening a session.
   * Example: { "IAD": 14, "AMS": 22 }
   */
  latency_hints?: Record<string, number>
  /**
   * Base64 Ed25519 signature of the payee keypair over the SHA-256 digest of
   * this manifest with the `signature` field omitted. Clients must verify this
   * before trusting any routing field (payee, endpoints, pricing).
   */
  signature?: string
  /** Canonical manifest-signature format. Version 2 signs nested fields recursively. */
  signature_version?: '2'
  /** Optional hierarchical categories from a published taxonomy (e.g. "data/price/crypto") */
  categories?: string[]
}

/** Result returned by client.pay() for any payment mode */
export interface PaymentResult {
  /** Parsed JSON body from the provider, or its original text when it is not JSON. */
  data: unknown
  /** Provider response Content-Type, when present. */
  contentType?: string
  /** On-chain Stellar transaction hash, or null for session voucher calls */
  txHash: string | null
  /** Payment mode that was used for this call */
  mode: PaymentMode
  /** Amount paid in the payment asset (decimal string) */
  amount: string
  /**
   * Whether this call was a real payment. Both `X402Client` and
   * `MppChargeClient` set it: `true` after a signed payment, `false` when a 2xx
   * answered without a payment challenge (a free path). `RouteDockClient`
   * releases the spend reservation only when this is `false`.
   */
  paid?: boolean
  /** Unix timestamp (ms) when the payment completed */
  timestamp: number
}

/** Result returned by client.preflight() — summary of trustline status and provider capabilities */
export interface PreflightResult {
  /** Whether the trustline exists on-chain for the payer */
  hasTrustline: boolean
  /** Payment asset ticker, e.g. "USDC" */
  asset: string
  /** Payment modes supported by this provider */
  modes: PaymentMode[]
  /** Regions where this provider has infrastructure */
  regions?: string[]
  /** Provider-declared p50 latency in milliseconds per region code */
  latency_hints?: Record<string, number>
  /** Optional protocol features supported by this provider */
  capabilities?: RouteDockManifest['capabilities']
}

/** Estimated cost of one payment mode, as declared by the provider manifest */
export interface PreflightModeCost {
  /** Payment mode this cost applies to */
  mode: PaymentMode
  /** Charge per unit in the payment asset (decimal string): per request, or per voucher for session modes */
  amount: string
  /** Billing unit for `amount` */
  per: 'request' | 'voucher'
  /** Payment asset ticker that would be used for this mode, e.g. "USDC" */
  asset: string
  /** Minimum channel deposit (decimal string) — session modes only */
  min_deposit?: string
}

/** Deprecation / sunset signals surfaced by client.preflight(url) */
export interface PreflightComplianceFlags {
  /** Modes still listed for backwards compatibility but deprecated */
  deprecated_modes: PaymentMode[]
  /** Manifest-level sunset timestamp (ISO 8601), when the provider declares one */
  sunset_at?: string
  /** Whether an endpoint matching the URL path is marked deprecated */
  endpoint_deprecated: boolean
  /** Sunset timestamp (ISO 8601) of the endpoint matching the URL path, when declared */
  endpoint_sunset_at?: string
}

/** Result returned by client.preflight(url) — manifest compatibility check with no money movement */
export interface UrlPreflightResult {
  /** Provider modes with an eligible asset for the requested URL; other modes are omitted. */
  modes: PaymentMode[]
  /** Estimated cost for each asset-eligible mode */
  costs: PreflightModeCost[]
  /** Deprecation / sunset flags */
  compliance: PreflightComplianceFlags
}

/** Result returned by client.estimateCost() — the expected charge without submitting any transaction */
export interface EstimateCostResult {
  /** Expected charge in the payment asset (decimal string, e.g. "0.001") */
  amount: string
  /** Payment asset ticker, e.g. "USDC" */
  asset: string
  /** Payment mode that would be used */
  mode: PaymentMode
  /** Full manifest — available for approval-gate / budget-routing decisions */
  manifest: RouteDockManifest
  /** Regions where this provider has infrastructure */
  regions?: string[]
  /** Provider-declared p50 latency in milliseconds per region code */
  latency_hints?: Record<string, number>
  /** Optional protocol features supported by this provider */
  capabilities?: RouteDockManifest['capabilities']
}

/** Result returned by session.close() */
export interface SessionCloseResult {
  /** On-chain transaction hash for the channel close */
  closeTxHash: string
  /**
   * Total cumulative amount settled on-chain (decimal string), including any
   * prior cumulative amount resumed from {@link SessionOptions.store}.
   */
  totalPaid: string
  /**
   * Number of vouchers issued during this session (excludes vouchers signed in
   * an earlier session before resuming from a store).
   */
  vouchersIssued: number
}

/**
 * Live session statistics returned by {@link SessionHandle.stats}.
 * Read at any point during the session — no need to close it first.
 */
export interface SessionStats {
  /**
   * Number of vouchers issued so far in this session (excludes vouchers
   * signed in an earlier session before resuming from a store).
   */
  vouchersIssued: number
  /**
   * Cumulative amount authorized across the channel so far (any prior spend
   * resumed from {@link SessionOptions.store} plus vouchers signed in this
   * session), in payment-asset decimal units (e.g. "0.0005000"). Matches the
   * units and total of {@link SessionCloseResult.totalPaid}, so a per-session
   * sub-cap or settlement check can compare against it directly.
   */
  currentCumulative: string
  /**
   * Prior cumulative amount seeded from {@link SessionOptions.store} when
   * resuming a channel, in payment-asset decimal units (e.g. "0.0005000").
   * `"0.0000000"` for a fresh session or when no store was supplied.
   * Subtracting this from `currentCumulative` yields the spend from this
   * handle's `vouchersIssued`.
   */
  resumedCumulative?: string
  /** Stellar channel contract address (C...) */
  channelId: string
  /**
   * Transaction hash of the on-chain channel-open call, or null for a
   * pre-deployed channel (no open transaction was issued).
   */
  openTxHash: string | null
}

/** Default wall-clock lifetime of a session before it auto-closes (1h). */
export const DEFAULT_MAX_SESSION_DURATION_MS = 3_600_000

/** Options accepted by client.openSession() */
export interface SessionOptions {
  /**
   * Per-call trust anchor: the payee (G...) this one call expects, overriding
   * the client-wide `expectedPayee`. Lets one agent bind each provider to its
   * own registered payee (issue #729) and makes the payment itself, not just a
   * preliminary check, refuse a manifest signed by another key.
   */
  expectedPayee?: string
  /**
   * Session payment mode. Defaults to 'mpp-session' (SSE-style one HTTP
   * request per voucher). Set to 'mpp-session-ws' to negotiate the channel
   * and first voucher over HTTP and then upgrade the connection to WebSocket
   * for push-based streaming. Requires the provider's manifest to advertise
   * the selected mode.
   */
  mode?: 'mpp-session' | 'mpp-session-ws'
  /**
   * Maximum wall-clock lifetime of the session in milliseconds. When the
   * timer fires, the session emits 'session:timeout' and auto-closes so an
   * orphaned channel cannot keep collateral locked on-chain indefinitely.
   * Defaults to {@link DEFAULT_MAX_SESSION_DURATION_MS} (1h). Pass 0 or
   * Infinity to disable the guard (not recommended).
   */
  maxDurationMs?: number
  /**
   * Optional persistent store for the client-side cumulative baseline.
   *
   * Every challenge is validated against what this client has already signed,
   * so without a store a session refuses a challenge that reports a non-zero
   * cumulative — it cannot tell how much a channel already owes from an earlier
   * session (e.g. across an agent restart that skipped `close()`). Supply a
   * store to resume such a channel, or close it first.
   */
  store?: Store.Store
  /**
   * Optional agent vault contract id (C...) that should receive this session's
   * `session_settled` record. Sessions are funded from the wallet even when
   * the client also has a vault, so this is a separate per-session choice.
   *
   * The client signs a binding of the network, channel and vault with the
   * vault's agent keypair (or the wallet keypair when the wallet is the vault's
   * registered agent key) and sends it on the session-open credential. The
   * provider reads the named vault's `agent_pubkey()`, verifies the signature
   * against that key, and checks its own payee is allowlisted on the vault
   * before recording. Without this option the provider only records when its
   * operator configured a single-tenant `vaultSettlement` override.
   */
  settlementVault?: string
  /**
   * Vault agent keypair (S... or Keypair) used to sign the settlement-vault
   * binding. Required when `settlementVault` is set and the session wallet key
   * differs from the vault's on-chain `agent_pubkey()`. Defaults to the
   * session wallet keypair.
   */
  settlementVaultAgentSecret?: string | Keypair
}

/**
 * Lifecycle events emitted by a SessionHandle.
 *
 * - 'session:timeout' — the maxDurationMs budget elapsed; auto-close started.
 * - 'session:closed' — auto-close settled and closed the channel.
 * - 'session:close-failed' — that auto-close rejected. The channel may still
 *   hold collateral, so the caller should retry close() or fall back to
 *   requestRefund().
 */
export type SessionEvent = 'session:timeout' | 'session:closed' | 'session:close-failed'

/** Payload delivered with the 'session:timeout' event. */
export interface SessionTimeoutPayload {
  /** The wall-clock budget (ms) that elapsed before auto-close was triggered. */
  maxDurationMs: number
}

/** Payload delivered with the 'session:closed' event. */
export type SessionClosedPayload = SessionCloseResult

/** Payload delivered with the 'session:close-failed' event. */
export interface SessionCloseFailedPayload {
  /** The wall-clock budget (ms) that elapsed before auto-close was triggered. */
  maxDurationMs: number
  /**
   * The rejection thrown by the failed auto-close. Typed `unknown` because the
   * close path wraps transport, RPC, and channel-state failures, and a rejection
   * is not guaranteed to be an Error.
   */
  error: unknown
}

/**
 * Maps each lifecycle event to the payload its listener receives, so on() can
 * narrow the callback argument per event.
 */
export interface SessionEventPayloadMap {
  'session:timeout': SessionTimeoutPayload
  'session:closed': SessionClosedPayload
  'session:close-failed': SessionCloseFailedPayload
}

/**
 * HTTP request fields RouteDock replays to the provider on the caller's behalf.
 *
 * A payment is more than one round-trip — an unpaid probe that elicits the 402
 * challenge, the paid retry, and retries of either — so the body is buffered
 * once (when it is not already replayable) and reused for every attempt. The
 * supported bodies are strings, ArrayBuffers/typed arrays, `Blob`, `FormData`
 * and `URLSearchParams`; a `ReadableStream` is drained up front, which makes it
 * unsuitable for a streaming upload.
 *
 * Payment headers the SDK sets itself (`PAYMENT-SIGNATURE` / `X-PAYMENT` for
 * x402, `Authorization` for MPP) always win over a caller header with the same
 * name.
 */
export interface PaymentRequest {
  /** HTTP method, e.g. `'POST'`. Defaults to `'GET'`. */
  method?: string
  /** Additional request headers. SDK payment headers take precedence. */
  headers?: HeadersInit
  /** Request body, replayed on every attempt. */
  body?: BodyInit
}

/**
 * Options for SessionHandle.stream().
 */
export interface StreamOptions {
  /**
   * Maximum number of voucher requests outstanding at once before backpressure
   * is applied. Default: 1 (strictly sequential — safe for all providers).
   * Increase only when the provider explicitly advertises support for concurrent
   * vouchers; out-of-order sequence numbers will cause payment failures otherwise.
   */
  concurrency?: number
  /**
   * HTTP request replayed for every voucher request. Use this when the streamed
   * endpoint expects a POST body. For `mpp-session-ws` only the HTTP voucher
   * probe uses it — the WebSocket upgrade is always a GET handshake.
   */
  request?: PaymentRequest
}

/** Handle for a live MPP session returned by client.openSession() */
export interface SessionHandle {
  /** Stellar channel contract address (C...) */
  channelId: string
  /**
   * Transaction hash of the on-chain channel-open call, or null.
   * The one-way-channel contract is deployed and funded before the agent
   * runs, so openSession() performs no on-chain open and has no hash to
   * report — it returns null rather than a non-transaction identifier.
   */
  openTxHash: string | null
  /**
   * Async generator of streamed data.
   *
   * mpp-session: each iteration sends a voucher over HTTP and yields the
   * parsed response body. With default concurrency (1) the next voucher is not
   * issued until the provider returns HTTP 200 for the previous one.
   *
   * mpp-session-ws: opens the channel and negotiates the first voucher over
   * HTTP, upgrades the connection to WebSocket, and yields each server frame
   * (JSON frames parsed, raw strings yielded as-is). The stream ends when the
   * server closes the socket with a normal close code.
   *
   * Once close() has been called (manually or by the maxDurationMs lifetime
   * guard), the next next() on an mpp-session iterator rejects with a
   * RouteDockChannelStateError whose message is "session closed" instead of
   * signing another voucher. Pipelined streams (concurrency > 1) stop refilling
   * their in-flight window the same way.
   * UNAUDITED: uses stellar-experimental/one-way-channel contract.
   */
  stream(options?: StreamOptions): AsyncIterable<unknown>
  /**
   * Snapshot of live session statistics (vouchers issued, cumulative amount
   * authorized, channel identity). Values are updated synchronously on every
   * stream() yield, so callers can log spend or enforce a per-session sub-cap
   * without terminating the session.
   */
  stats(): SessionStats
  /** Close the channel on-chain with the highest signed voucher */
  close(): Promise<SessionCloseResult>
  /**
   * Request refund from the channel contract (initiates dispute).
   * Returns the transaction hash only after on-chain confirmation (SUCCESS).
   */
  requestRefund(options?: { timeoutMs?: number; intervalMs?: number }): Promise<string>
  /**
   * Server-side counter-mechanism to settle with latest voucher before refund window expires.
   * Returns the transaction hash only after on-chain confirmation (SUCCESS).
   */
  settleWithLatestVoucher(options?: { timeoutMs?: number; intervalMs?: number }): Promise<string>
  /** Get the current dispute status of the channel */
  getDisputeStatus(): Promise<DisputeStatus>
  /**
   * Subscribe to a session lifecycle event (e.g. 'session:timeout').
   * Returns an unsubscribe function. Throwing inside the listener is caught;
   * a rejected promise it returns is swallowed the same way.
   */
  on<E extends SessionEvent>(
    event: E,
    listener: (payload: SessionEventPayloadMap[E]) => void,
  ): () => void
}

/**
 * Durable session state stored in Supabase (sessions table).
 * cumulative_amount is a decimal string to avoid float precision loss.
 * The monotonic invariant is enforced both here and at the DB level via trigger.
 */
export interface SessionState {
  channel_id: string
  payee: string
  payer: string
  channel_contract: string
  network: 'testnet' | 'mainnet'
  /** Monotonically increasing cumulative amount — stored as string to preserve precision */
  cumulative_amount: string
  last_signature: string
  status: 'open' | 'closing' | 'closed' | 'failed' | 'refunded'
  opened_at: string
  updated_at: string
  settlement_tx_hash: string | null
}

// Error types live in ./errors.js — re-exported from package entry points.
export {
  RouteDockError,
  RouteDockManifestError,
  RouteDockTrustlineError,
  RouteDockInsufficientBalanceError,
  RouteDockNoSupportedModeError,
  RouteDockClientVersionError,
  RouteDockFacilitatorError,
  RouteDockNetworkError,
  RouteDockSignatureError,
  RouteDockVoucherMonotonicityError,
  RouteDockPolicyRejectError,
  RouteDockChannelStateError,
  RouteDockDisputeError,
  RouteDockRefundWindowError,
  RouteDockPolicyRejectedError,
  RouteDockSessionError,
} from './errors.js'

/** Dispute status of a channel */
export type DisputeStatus = 'open' | 'in-refund-window' | 'refundable' | 'settled'

