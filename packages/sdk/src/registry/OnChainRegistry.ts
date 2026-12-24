import { Horizon } from '@stellar/stellar-sdk'
import { base64ToUtf8 } from '../internal/encoding.js'

export interface OnChainProviderInfo {
  account: string
  endpoint: string
  tags: string[]
}

function tryDecodeBase64(value: string): string {
  if (
    value.startsWith('http://') ||
    value.startsWith('https://') ||
    value.startsWith('/') ||
    value.startsWith('[')
  ) {
    return value
  }
  try {
    const decoded = base64ToUtf8(value)
    if (decoded.length > 0 && decoded !== value) return decoded
  } catch {
    // not valid base64 — return as-is
  }
  return value
}

export interface OnChainAccountError {
  account: string
  reason: string
  timedOut: boolean
}

export interface OnChainListResult {
  providers: OnChainProviderInfo[]
  errors: OnChainAccountError[]
}

function isAccountNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const record = err as { name?: unknown; message?: unknown; response?: { status?: unknown } }
  if (record.name === 'NotFoundError') return true
  if (record.response?.status === 404) return true
  if (typeof record.message === 'string' && /\bnot found\b/i.test(record.message)) return true
  return false
}

export class OnChainRegistry {
  private readonly horizon: Horizon.Server
  private readonly knownAccounts: string[]
  private readonly timeoutMs: number

  constructor(options: {
    horizonUrl: string
    knownAccounts: string[]
    timeoutMs?: number
  }) {
    // A local or standalone Horizon (http://localhost:8000) is plain HTTP.
    this.horizon = new Horizon.Server(options.horizonUrl, {
      allowHttp: options.horizonUrl.startsWith('http://'),
    })
    this.knownAccounts = options.knownAccounts
    this.timeoutMs = options.timeoutMs ?? 10_000
  }

  get accountCount(): number {
    return this.knownAccounts.length
  }

  /**
   * stellar-sdk 14.6.1 has no way to cancel the underlying Horizon request, so
   * we stop waiting on it instead: the promise returned here rejects once
   * `timeoutMs` elapses, even though the request may still be in flight. The
   * timer is always cleared, including on the error path.
   */
  private loadAccountWithTimeout(
    accountId: string,
  ): ReturnType<Horizon.Server['loadAccount']> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Horizon loadAccount timed out after ${this.timeoutMs}ms`)),
        this.timeoutMs,
      )
    })

    return Promise.race([this.horizon.loadAccount(accountId), timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer)
    })
  }

  async listProvidersWithStatus(): Promise<OnChainListResult> {
    // Load all accounts concurrently so the worst case is one `timeoutMs`, not
    // `knownAccounts.length * timeoutMs`. allSettled preserves input order, so
    // results come back in `knownAccounts` order regardless of completion order.
    const settled = await Promise.allSettled(
      this.knownAccounts.map((accountId) => this.loadAccountWithTimeout(accountId)),
    )

    const providers: OnChainProviderInfo[] = []
    const errors: OnChainAccountError[] = []

    for (let i = 0; i < settled.length; i++) {
      const outcome = settled[i]!
      const accountId = this.knownAccounts[i]!
      if (outcome.status !== 'fulfilled') {
        // Missing accounts (404 / NotFoundError) legitimately have no on-chain entry yet;
        // timeouts and other Horizon failures mean we could not verify the account.
        if (!isAccountNotFoundError(outcome.reason)) {
          const reason =
            outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
          errors.push({
            account: accountId,
            reason,
            timedOut: reason.includes('timed out'),
          })
        }
        continue
      }

      const account = outcome.value

      const dataEntries = account.data_attr as Record<string, string> | undefined
      if (!dataEntries) continue

      const rawEndpoint = dataEntries['routedock_endpoint']
      if (!rawEndpoint) continue

      const endpoint = tryDecodeBase64(rawEndpoint)
      if (!endpoint.startsWith('http://') && !endpoint.startsWith('https://')) continue

      let tags: string[] = []
      const rawTags = dataEntries['routedock_tags']
      if (rawTags) {
        const decoded = tryDecodeBase64(rawTags)
        try {
          const parsed = JSON.parse(decoded)
          // Only string entries are tags; anything else in the array is dropped.
          if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === 'string')
        } catch {
          tags = decoded.split(',').map((t) => t.trim()).filter(Boolean)
        }
      }

      providers.push({ account: accountId, endpoint, tags })
    }

    return { providers, errors }
  }

  async listProviders(): Promise<OnChainProviderInfo[]> {
    const { providers } = await this.listProvidersWithStatus()
    return providers
  }
}
