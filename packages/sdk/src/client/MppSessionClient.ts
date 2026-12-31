/**
 * MppSessionClient — uses @stellar/mpp channel/client for off-chain
 * cumulative commitments against a pre-deployed one-way-channel contract.
 *
 * The channel is deployed and funded before the agent runs. The client
 * signs ed25519 commitments per the one-way-channel protocol — the
 * @stellar/mpp library handles the 402 challenge-response cycle.
 */
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk'
import type { rpc } from '@stellar/stellar-sdk'
import { STELLAR_PUBNET, STELLAR_TESTNET } from '@stellar/mpp'
import { stellar } from '@stellar/mpp/channel/client'
import { Challenge } from 'mppx'
import { Mppx } from 'mppx/client'
import type {
  RouteDockManifest,
  SessionHandle,
  SessionCloseResult,
  SessionStats,
  StreamOptions,
  DisputeStatus,
  SessionOptions,
  SessionEvent,
  SessionEventPayloadMap,
} from '../types.js'
import { DEFAULT_MAX_SESSION_DURATION_MS } from '../types.js'
import {
  RouteDockManifestError,
  RouteDockChannelStateError,
  RouteDockSignatureError,
  RouteDockDisputeError,
  httpStatusToError,
  wrapFetchError,
  wrapMppError,
} from '../errors.js'
import { withRetry, type RetryPolicy } from '../internal/retry.js'
import { consoleLogger, type RouteDockLogger } from '../internal/logger.js'
import { usdcToStroops } from '../internal/usdc.js'
import { bytesToHex, bytesToUtf8 } from '../internal/encoding.js'
import {
  attachSettlementVaultToCredential,
  signSettlementVaultBinding,
} from '../internal/settlementVault.js'
import {
  prepareRequest,
  toRequestInit,
  type PreparedRequest,
} from '../internal/request.js'

const MIN_REFUND_WAITING_PERIOD = 17_280
const STREAM_CLEANUP_TIMEOUT_MS = 3_000

/** Polling parameters for on-chain transaction confirmation. */
export const TX_CONFIRM_INTERVAL_MS = 1_000
export const TX_CONFIRM_TIMEOUT_MS = 30_000

/**
 * Pull a human-readable reason out of a non-ok close response without throwing.
 * Providers answer 409 with `{ error, message }`; anything else yields ''.
 */
async function readCloseErrorDetail(resp: Response): Promise<string> {
  try {
    const raw = await resp.text()
    if (!raw) return ''
    try {
      const parsed = JSON.parse(raw) as { message?: unknown; error?: unknown }
      if (typeof parsed.message === 'string' && parsed.message) return parsed.message
      if (typeof parsed.error === 'string' && parsed.error) return parsed.error
    } catch {
      return raw.slice(0, 200)
    }
    return ''
  } catch {
    return ''
  }
}

/**
 * Polls Soroban RPC server.getTransaction until the transaction succeeds, fails, or times out.
 * Returns the hash on SUCCESS, throws RouteDockDisputeError on FAILED or timeout.
 */
async function confirmTransaction(
  server: Pick<rpc.Server, 'getTransaction'>,
  hash: string,
  label: string,
  timeoutMs: number = TX_CONFIRM_TIMEOUT_MS,
  intervalMs: number = TX_CONFIRM_INTERVAL_MS,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const txResponse = await server.getTransaction(hash)
    const status = txResponse?.status
    if (status === 'SUCCESS') {
      return hash
    }
    if (status === 'FAILED') {
      throw new RouteDockDisputeError(
        `${label} transaction failed on-chain: status FAILED (resultXdr: ${txResponse.resultXdr.toXDR('base64')})`,
      )
    }
    if (Date.now() >= deadline) {
      break
    }
    const remaining = deadline - Date.now()
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, Math.max(1, remaining))))
  }
  throw new RouteDockDisputeError(
    `${label} transaction confirmation timed out after ${timeoutMs}ms (hash: ${hash})`,
  )
}

/** Internal listener shape: every event's payload, unioned. The public on()
 * signature narrows this per event through SessionEventPayloadMap. */
type SessionListener = (payload: SessionEventPayloadMap[SessionEvent]) => void

/** WebSocket-readyState values (mirrors the WHATWG WebSocket constants). */
const WS_CONNECTING = 0
const WS_OPEN = 1

/** A WebSocket socket as consumed by the mpp-session-ws stream. */
export interface WebSocketLike {
  readyState: number
  close(code?: number, reason?: string): void
}

/** Callbacks a WebSocket factory must wire to the underlying socket. */
export interface WebSocketHandlers {
  onOpen(): void
  onMessage(data: string): void
  onClose(code: number, reason: string): void
  onError(): void
}

/**
 * Creates a WebSocket connection with the given handshake headers.
 * Injected for testability; defaults to the runtime WebSocket global
 * (undici in Node ≥ 22 supports handshake headers via its options object).
 */
export type WebSocketFactory = (
  url: string,
  init: { headers: Record<string, string> },
  handlers: WebSocketHandlers,
) => WebSocketLike

function defaultWebSocketFactory(
  url: string,
  init: { headers: Record<string, string> },
  handlers: WebSocketHandlers,
): WebSocketLike {
  // Node ≥ 22 (undici) extends the WebSocket constructor with an options
  // object that carries handshake headers — the DOM types only know the
  // protocols argument, so cast through the constructor's parameter type.
  const socket = new WebSocket(
    url,
    { headers: init.headers } as unknown as ConstructorParameters<typeof WebSocket>[1],
  )
  socket.onopen = () => handlers.onOpen()
  socket.onmessage = (event) => {
    const data = event.data
    if (typeof data === 'string') {
      handlers.onMessage(data)
    } else if (data instanceof ArrayBuffer) {
      handlers.onMessage(bytesToUtf8(new Uint8Array(data)))
    } else {
      // Blob or other binary — best-effort decode.
      void (data as Blob)
        .arrayBuffer()
        .then((buffer) => handlers.onMessage(bytesToUtf8(new Uint8Array(buffer))))
        .catch(() => {
          /* undecodable frame — dropped */
        })
    }
  }
  socket.onclose = (event) => handlers.onClose(event.code, event.reason)
  socket.onerror = () => handlers.onError()
  return socket
}

/** The subset of the mppx client used by the WebSocket transport. */
interface WsMppxLike {
  rawFetch: typeof globalThis.fetch
  createCredential: (
    response: Response,
    context?: { cumulativeAmount: string },
  ) => Promise<string>
}

/**
 * Validates a provider challenge, reserves the next cumulative amount, and hands
 * it to `create` as an explicit context. Passed into the WebSocket transport,
 * which runs outside the openSession closure and its reservation state.
 */
type GuardedCredentialCreator = (
  challenge: Challenge.Challenge,
  create: (cumulativeAmount: string) => Promise<string>,
) => Promise<string>

/** Parses a base-10 integer string; null when malformed (never throws). */
function parseIntegerString(value: string): bigint | null {
  return /^\d+$/.test(value) ? BigInt(value) : null
}

/**
 * Client-side cumulative store key — mirrors the entry @stellar/mpp's channel
 * client writes, so a session can seed its baseline from the same entry.
 */
function clientCumulativeStoreKey(networkId: string, channel: string): string {
  return `stellar:channel:client:${networkId}:${channel}:cumulative`
}

/** Mirrors @stellar/mpp's resolveNetworkId for the store key (default testnet). */
function resolveStoreNetworkId(network: string | undefined): string {
  return network === STELLAR_PUBNET ? STELLAR_PUBNET : STELLAR_TESTNET
}

export class MppSessionClient {
  constructor(
    private readonly keypair: Keypair,
    private readonly network: 'testnet' | 'mainnet',
    private readonly retryPolicy?: RetryPolicy,
    private readonly webSocketFactory: WebSocketFactory = defaultWebSocketFactory,
    private readonly logger: RouteDockLogger = consoleLogger,
  ) {}

  async openSession(
    url: string,
    manifest: RouteDockManifest,
    commitmentSecret: string,
    options?: SessionOptions,
    onSpend?: (amount: string) => Promise<void>,
  ): Promise<SessionHandle> {
    const mode = options?.mode ?? 'mpp-session'
    const pricing = manifest.pricing[mode]
    if (!pricing) {
      throw new RouteDockManifestError(`manifest.pricing.${mode} missing`)
    }

    const refundPeriod = pricing.refund_waiting_period_ledgers
    if (refundPeriod < MIN_REFUND_WAITING_PERIOD) {
      throw new RouteDockManifestError(
        `refund_waiting_period_ledgers ${refundPeriod} < minimum ${MIN_REFUND_WAITING_PERIOD}`,
      )
    }

    const commitmentKey = Keypair.fromSecret(commitmentSecret)
    const channelFactory = pricing.channel_factory
    const agentPublicKey = this.keypair.publicKey()
    const agentKeypair = this.keypair

    const settlementVault = options?.settlementVault
    if (settlementVault !== undefined && !StrKey.isValidContract(settlementVault)) {
      throw new RouteDockChannelStateError(
        `settlementVault must be a valid Soroban contract id (C...): ${settlementVault}`,
      )
    }
    let settlementVaultBinding: ReturnType<typeof signSettlementVaultBinding> | null = null
    if (settlementVault) {
      let signer = agentKeypair
      if (options?.settlementVaultAgentSecret !== undefined) {
        try {
          signer =
            typeof options.settlementVaultAgentSecret === 'string'
              ? Keypair.fromSecret(options.settlementVaultAgentSecret)
              : options.settlementVaultAgentSecret
        } catch (cause) {
          throw new RouteDockChannelStateError(
            'settlementVaultAgentSecret must be a valid Stellar secret key (S...) or Keypair',
            { cause },
          )
        }
      }
      settlementVaultBinding = signSettlementVaultBinding(signer, {
        network: this.network,
        channelId: channelFactory,
        vault: settlementVault,
      })
    }

    // ── Per-voucher challenge guard ─────────────────────────────────────────
    // The provider authors the 402 challenge and the channel client signs the
    // cumulative amount it contains, so an unchecked challenge lets a provider
    // name a cumulative just under the channel deposit and drain it with one
    // voucher. Every challenge is validated against the signed manifest here,
    // and the signed value is always this client's own arithmetic.
    let rateStroops: bigint
    try {
      rateStroops = usdcToStroops(pricing.rate)
    } catch (err) {
      throw new RouteDockManifestError(
        `manifest.pricing.${mode}.rate is not a valid USDC amount: "${pricing.rate}"`,
        { cause: err },
      )
    }

    const store = options?.store
    const defaultStoreNetworkId = this.network === 'mainnet' ? STELLAR_PUBNET : STELLAR_TESTNET
    // Next cumulative this client is willing to sign. null until the first
    // challenge seeds it (or seeded immediately when a store is supplied).
    let reservedCumulative: bigint | null = null
    // Memoized store read, so concurrent vouchers or open-time seeding share
    // one lookup and cannot seed from a stale baseline.
    let storeSeed: Promise<bigint> | undefined

    const seedFromStore = (networkId: string, channel: string): Promise<bigint> => {
      storeSeed ??= Promise.resolve(
        store!.get(clientCumulativeStoreKey(networkId, channel)),
      ).then((stored) => {
        if (stored && typeof stored === 'object' && 'amount' in stored) {
          const raw = (stored as { amount: unknown }).amount
          const amount = typeof raw === 'string' ? parseIntegerString(raw) : null
          if (amount === null) {
            throw new RouteDockChannelStateError(
              `Stored cumulative for channel ${channel} is not an integer string: ${JSON.stringify(raw)}`,
            )
          }
          return amount
        }
        return 0n
      })
      return storeSeed
    }

    const resumedCumulativeStroops = store
      ? await seedFromStore(defaultStoreNetworkId, channelFactory)
      : 0n
    if (store) {
      reservedCumulative = resumedCumulativeStroops
    }

    let currentCumulative = resumedCumulativeStroops
    let vouchersIssued = 0
    let closed = false

    /**
     * Validates a provider challenge and reserves the next cumulative amount.
     * Throws RouteDockChannelStateError before anything can be signed. The
     * reservation is advanced synchronously once validation settles, so
     * concurrent vouchers each get a distinct value.
     */
    const reserveNextCumulative = async (challenge: Challenge.Challenge): Promise<bigint> => {
      // challenge.request is an untyped record on the generic Challenge type,
      // so every field is read defensively rather than trusted.
      const request = challenge.request

      const channelValue = request['channel']
      if (typeof channelValue !== 'string' || channelValue !== channelFactory) {
        throw new RouteDockChannelStateError(
          `Challenge names channel ${String(channelValue)}, but the manifest channel_factory is ${channelFactory}`,
        )
      }

      const amountValue = request['amount']
      const amount = typeof amountValue === 'string' ? parseIntegerString(amountValue) : null
      if (amount === null) {
        throw new RouteDockChannelStateError(
          `Challenge request.amount is not a base-10 integer string: ${JSON.stringify(amountValue)}`,
        )
      }
      if (amount !== rateStroops) {
        throw new RouteDockChannelStateError(
          `Challenge request.amount ${amount} does not match the manifest rate ${rateStroops} stroops per voucher`,
        )
      }

      const methodDetailsValue = request['methodDetails']
      const methodDetails =
        methodDetailsValue !== null && typeof methodDetailsValue === 'object'
          ? (methodDetailsValue as Record<string, unknown>)
          : undefined

      let serverReported = 0n
      if (methodDetails && 'cumulativeAmount' in methodDetails) {
        const rawCumulative = methodDetails['cumulativeAmount']
        const parsed =
          typeof rawCumulative === 'string' ? parseIntegerString(rawCumulative) : null
        if (parsed === null) {
          throw new RouteDockChannelStateError(
            `Challenge methodDetails.cumulativeAmount is not a base-10 integer string: ${JSON.stringify(rawCumulative)}`,
          )
        }
        serverReported = parsed
      }

      let baseline = reservedCumulative
      if (baseline === null) {
        if (store) {
          const challengedNetwork = methodDetails?.['network']
          const seeded = await seedFromStore(
            resolveStoreNetworkId(
              typeof challengedNetwork === 'string' ? challengedNetwork : undefined,
            ),
            channelValue,
          )
          // Another concurrent voucher may have seeded while this one awaited.
          baseline = reservedCumulative ?? seeded
        } else if (serverReported === 0n) {
          baseline = 0n
        } else {
          throw new RouteDockChannelStateError(
            `Challenge reports cumulative ${serverReported} for a channel this client has no baseline for. ` +
              'Pass a `store` in SessionOptions so the signed cumulative survives restarts, or close the channel before reusing it.',
          )
        }
      }

      if (serverReported > baseline) {
        throw new RouteDockChannelStateError(
          `Challenge reports cumulative ${serverReported}, above the locally reserved baseline ${baseline}`,
        )
      }

      const next = baseline + rateStroops
      reservedCumulative = next
      return next
    }

    /**
     * Releases a reservation whose credential was never created, so the next
     * voucher re-uses the value instead of paying a gap. Only the most recent
     * reservation can be released — an earlier one has been superseded, and
     * re-issuing it would duplicate a cumulative.
     */
    const releaseReservation = (reserved: bigint): void => {
      if (reservedCumulative === reserved) {
        reservedCumulative = reserved - rateStroops
      }
    }

    /**
     * Spend is counted here, at the point of signing, so the local cap sees one
     * charge per signed cumulative. A request that fails before this point
     * (non-402 probe, rejected challenge, network error) never touches the cap,
     * and a cap rejection releases the reservation before the commitment key
     * signs anything.
     */
    const createGuardedCredential: GuardedCredentialCreator = async (challenge, create) => {
      if (closed) {
        throw new RouteDockChannelStateError('session closed')
      }
      const next = await reserveNextCumulative(challenge)
      try {
        if (closed) {
          throw new RouteDockChannelStateError('session closed')
        }
        if (onSpend) await onSpend(pricing.rate)
        if (closed) {
          throw new RouteDockChannelStateError('session closed')
        }
        const credential = await create(next.toString())
        return settlementVaultBinding
          ? attachSettlementVaultToCredential(
              credential,
              settlementVaultBinding,
              agentPublicKey,
            )
          : credential
      } catch (err) {
        releaseReservation(next)
        throw err
      }
    }

    const activeSocketTeardowns = new Set<() => void>()
    const activeStreamControllers = new Set<AbortController>()

    // Bound before the handle literal so the transport can be selected inside
    // the SessionHandle (whose `this` is the handle, not this client).
    const streamWs = (
      u: string,
      m: WsMppxLike,
      createCredential: GuardedCredentialCreator,
      request: PreparedRequest,
      assertOpen: () => void,
    ): AsyncIterable<unknown> =>
      this.streamWebSocket(
        u,
        m,
        createCredential,
        request,
        assertOpen,
        activeSocketTeardowns,
      )

    // vouchersIssued and currentCumulative both move on the channel client's
    // 'signed' event, so stats() always reports currentCumulative / rate
    // vouchers, however many attempts a voucher request took.
    const channelMethod = stellar.channel({
      commitmentKey,
      sourceAccount: this.keypair.publicKey(),
      ...(store ? { store } : {}),
      onProgress(event) {
        if (event.type === 'signed') {
          currentCumulative = BigInt(event.cumulativeAmount)
          vouchersIssued++
        }
      },
    })

    /**
     * Builds an mppx client whose onChallenge runs the guard and hands every
     * credential it signs to `onCredential`. The HTTP transport builds one per
     * voucher request so a retry can replay that request's own credential.
     */
    const createMppx = (onCredential?: (credential: string) => void) =>
      Mppx.create({
        polyfill: false,
        methods: [channelMethod],
        // mppx runs onChallenge on the HTTP path only (createCredential skips
        // it), so the WebSocket path runs the same guard inside streamWebSocket.
        onChallenge: async (challenge, helpers) => {
          const credential = await createGuardedCredential(challenge, (cumulativeAmount) =>
            helpers.createCredential({ cumulativeAmount }),
          )
          onCredential?.(credential)
          return credential
        },
      })

    const mppx = createMppx()

    const retryPolicy = this.retryPolicy

    // ── Wall-clock lifetime guard ────────────────────────────────────────────
    // An orphaned session (e.g. a stalled agent loop) keeps channel collateral
    // locked on-chain. Auto-close after maxDurationMs so funds are never
    // stranded indefinitely. The timer is cleared as soon as the session is
    // closed manually so a normal lifecycle never triggers the guard.
    const maxDurationMs = options?.maxDurationMs ?? DEFAULT_MAX_SESSION_DURATION_MS
    const listeners = new Map<SessionEvent, Set<SessionListener>>()
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    let closePromise: Promise<SessionCloseResult> | null = null
    // A close the provider answered with a terminal 409 (channel already closed
    // on-chain, or a voucher the provider never verified). Retained so a
    // retried close() rejects with the same reason instead of sending another
    // DELETE at a channel that can never settle again (#819).
    let closeTerminalError: Error | null = null

    const closeActiveSockets = (): void => {
      for (const teardown of activeSocketTeardowns) {
        teardown()
      }
      activeSocketTeardowns.clear()
    }

    const abortActiveStreams = (): void => {
      for (const controller of activeStreamControllers) {
        controller.abort(new RouteDockChannelStateError('session closed'))
      }
      activeStreamControllers.clear()
    }

    const emit = <E extends SessionEvent>(
      event: E,
      payload: SessionEventPayloadMap[E],
    ): void => {
      const set = listeners.get(event)
      if (!set) return
      for (const listener of set) {
        try {
          const returned: unknown = listener(payload)
          // A listener may be declared async despite the void signature; its
          // rejection would otherwise surface as an unhandled rejection.
          if (returned && typeof (returned as PromiseLike<unknown>).then === 'function') {
            void Promise.resolve(returned).catch(() => {
              /* async listener rejected — swallowed, like a synchronous throw */
            })
          }
        } catch {
          // A misbehaving listener must not break session teardown.
        }
      }
    }

    const clearSessionTimer = (): void => {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId)
        timeoutId = undefined
      }
    }

    const network = this.network

    const handle: SessionHandle = {
      channelId: channelFactory,
      // The channel is pre-deployed and funded before the agent runs, so the
      // client never issues the channel-open transaction and has no hash for
      // it. Report null rather than the contract address (a non-transaction
      // identifier that produces broken explorer links downstream).
      openTxHash: null,

      /**
       * Live session snapshot. `vouchersIssued` counts vouchers signed by this
       * handle, `resumedCumulative` holds any prior cumulative seeded from
       * `options.store`, and `currentCumulative` is the combined channel total
       * that `close()` settles on-chain.
       */
      stats() {
        return {
          vouchersIssued,
          // Same conversion as SessionCloseResult.totalPaid so a per-session
          // sub-cap can be compared against stats().currentCumulative directly.
          currentCumulative: (Number(currentCumulative) / 1e7).toFixed(7),
          resumedCumulative: (Number(resumedCumulativeStroops) / 1e7).toFixed(7),
          channelId: channelFactory,
          openTxHash: null,
        }
      },

      async *stream(options?: StreamOptions): AsyncIterable<unknown> {
        // close() flips this guard, whether the caller invoked it or the
        // maxDurationMs lifetime guard fired it. Once set, the stream must stop
        // issuing vouchers over either transport: a value signed after close()
        // would sit above the cumulative close() is committing on-chain. Throws
        // RouteDockChannelStateError('session closed') so the consumer can tell
        // why the stream ended.
        const assertOpen = (): void => {
          if (closed) {
            throw new RouteDockChannelStateError('session closed')
          }
        }

        // Refuse immediately before buffering the request body, checking spend,
        // or probing the provider — applies to both mpp-session and mpp-session-ws.
        assertOpen()

        // Buffer the caller's request once per stream so every voucher request
        // and every retry sends the same method/headers/body.
        const prepared = await prepareRequest(options?.request)
        assertOpen()

        // The local daily spend cap is checked inside createGuardedCredential,
        // once per signed voucher, so neither transport charges it up front.

        if (mode === 'mpp-session-ws') {
          // WebSocket transport: one connection per stream() call, with one
          // voucher negotiated over HTTP before the upgrade. Each signed
          // connection counts as one voucher issued.
          assertOpen()
          for await (const item of streamWs(
            url,
            mppx,
            createGuardedCredential,
            prepared,
            assertOpen,
          )) {
            yield item
          }
          return
        }

        const concurrency = Math.max(1, options?.concurrency ?? 1)

        const abortController = new AbortController()
        activeStreamControllers.add(abortController)

        // Shared fetch-one helper — retries on transient errors. Each call signs
        // at most one cumulative: once its credential exists, every retry
        // replays it instead of answering a fresh 402 with a higher cumulative.
        // Only the unpaid probe may retry through mppx.fetch.
        const doFetch = (): Promise<unknown> => {
          let credential: string | undefined
          const voucherMppx = createMppx((signed) => {
            credential = signed
          })
          return withRetry(async () => {
            assertOpen()
            const replay = credential !== undefined
            let resp: Response
            try {
              // mppx swaps any caller Authorization header for the signed
              // voucher credential, so the payment header always wins. The
              // replay path re-sends the caller's method/body explicitly. The
              // abort signal stays on the same request.
              resp = credential !== undefined
                ? await voucherMppx.rawFetch(url, {
                    ...toRequestInit(prepared, { Authorization: credential }),
                    signal: abortController.signal,
                  })
                : await voucherMppx.fetch(url, {
                    ...toRequestInit(prepared),
                    signal: abortController.signal,
                  })
            } catch (err) {
              if (abortController.signal.aborted) {
                if (closed) {
                  throw err instanceof RouteDockChannelStateError
                    ? err
                    : new RouteDockChannelStateError('session closed', { cause: err })
                }
                throw err
              }
              throw wrapMppError(err, 'Voucher request')
            }
            if (replay && resp.status === 402) {
              // The provider rejected or never recorded the voucher this
              // request already signed. Signing a higher cumulative here would
              // pay twice for one item, so stop and surface it.
              throw new RouteDockChannelStateError(
                'Voucher request failed: provider answered the replayed voucher with HTTP 402; ' +
                  'refusing to sign a higher cumulative for the same request',
              )
            }
            if (!resp.ok) {
              if (resp.status >= 500 || resp.status === 429 || resp.status === 503) {
                throw httpStatusToError(
                  `Voucher request failed: HTTP ${resp.status}`,
                  resp.status,
                  resp,
                )
              }
              throw new RouteDockChannelStateError(
                `Voucher request failed: HTTP ${resp.status}`,
              )
            }
            try {
              return await resp.json()
            } catch (cause) {
              if (closed && abortController.signal.aborted) {
                throw new RouteDockChannelStateError('session closed', { cause })
              }
              throw new RouteDockChannelStateError(
                `Voucher response was not valid JSON (HTTP ${resp.status})`,
                { cause },
              )
            }
          }, retryPolicy)
        }

        if (concurrency === 1) {
          // Default: strictly sequential.
          // The next voucher is not issued until the provider returns HTTP 200
          // for the current one, preventing out-of-order sequence numbers.
          try {
            while (true) {
              // A closed session must not issue another voucher, even if the
              // consumer keeps pulling the iterator.
              assertOpen()
              const data = await doFetch()
              yield data
            }
          } finally {
            activeStreamControllers.delete(abortController)
            abortController.abort()
          }
        } else {
          // Pipelined: maintain a sliding window of `concurrency` in-flight
          // requests. Results are yielded in issue order to preserve voucher
          // sequence integrity. The caller opts in knowing the provider supports
          // concurrent vouchers.
          const queue: Array<Promise<unknown>> = []
          try {
            for (let i = 0; i < concurrency; i++) {
              // Stop filling the window as soon as the session is closed.
              assertOpen()
              const p = doFetch()
              p.catch(() => {})
              queue.push(p)
            }

            while (true) {
              // Checked before the shift and the refill below, so a closed
              // session neither yields nor queues a new doFetch().
              assertOpen()
              const data = await queue.shift()!
              assertOpen()
              // Replenish the window immediately after draining one slot.
              const p = doFetch()
              p.catch(() => {})
              queue.push(p)
              yield data
            }
          } finally {
            activeStreamControllers.delete(abortController)
            abortController.abort()
            // Bound cleanup so hanging requests cannot stall consumer loop indefinitely
            let timer: ReturnType<typeof setTimeout> | undefined
            try {
              await Promise.race([
                Promise.allSettled(queue),
                new Promise((resolve) => {
                  timer = setTimeout(resolve, STREAM_CLEANUP_TIMEOUT_MS)
                  timer.unref?.()
                }),
              ])
            } finally {
              if (timer) {
                clearTimeout(timer)
              }
            }
            queue.length = 0
          }
        }
      },

      close(): Promise<SessionCloseResult> {
        // Cancel the lifetime guard and tear down any open WebSockets or
        // in-flight HTTP stream requests right away so no new vouchers are
        // signed while the settlement request is running.
        clearSessionTimer()
        closed = true
        closeActiveSockets()
        abortActiveStreams()

        // Idempotent close: return the in-flight or already-resolved settlement
        // promise so duplicate, concurrent, or post-auto-close calls never send
        // a second DELETE against an already-settled channel (#726).
        if (closePromise) return closePromise
        // Terminal close failure: replay it rather than re-DELETE (#819).
        if (closeTerminalError) return Promise.reject(closeTerminalError)

        const runClose = async (): Promise<SessionCloseResult> => {
          const settledCumulative = currentCumulative
          const settledVouchersIssued = vouchersIssued

          const { rpc: rpcMod, Contract, nativeToScVal, TransactionBuilder, BASE_FEE } =
            await import('@stellar/stellar-sdk')
          const rpcUrl = network === 'testnet'
            ? 'https://soroban-testnet.stellar.org'
            : 'https://soroban.stellar.org'
          const server = new rpcMod.Server(rpcUrl)
          const contract = new Contract(channelFactory)
          const passphrase = network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET

          const account = await withRetry(async () => {
            try {
              return await server.getAccount(agentPublicKey)
            } catch (err) {
              throw wrapFetchError(err, 'Horizon getAccount')
            }
          }, retryPolicy)

          const simResult = await withRetry(async () => {
            try {
              const simTx = new TransactionBuilder(account, {
                fee: BASE_FEE,
                networkPassphrase: passphrase,
              })
                .addOperation(
                  contract.call(
                    'prepare_commitment',
                    nativeToScVal(settledCumulative, { type: 'i128' }),
                  ),
                )
                .setTimeout(30)
                .build()
              return await server.simulateTransaction(simTx)
            } catch (err) {
              throw wrapFetchError(err, 'prepare_commitment RPC')
            }
          }, retryPolicy)

          if (rpcMod.Api.isSimulationError(simResult)) {
            throw new RouteDockChannelStateError(
              `prepare_commitment simulation failed: ${simResult.error}`,
            )
          }

          const commitmentBytes = (
            simResult as { result?: { retval?: { bytes: () => Buffer } } }
          ).result?.retval?.bytes()
          if (!commitmentBytes) {
            throw new RouteDockChannelStateError('prepare_commitment returned no bytes')
          }

          let signature: Buffer
          try {
            signature = commitmentKey.sign(commitmentBytes)
          } catch (err) {
            throw new RouteDockSignatureError('Channel close commitment signing failed', {
              cause: err,
            })
          }

          const closeData = await withRetry(async () => {
            let closeResp: Response
            try {
              closeResp = await fetch(url, {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  amount: settledCumulative.toString(),
                  signature: bytesToHex(signature),
                }),
              })
            } catch (err) {
              throw wrapFetchError(err, 'Channel close request')
            }

            if (!closeResp.ok) {
              if (
                closeResp.status >= 500 ||
                closeResp.status === 429 ||
                closeResp.status === 503
              ) {
                throw httpStatusToError(
                  `Channel close failed: HTTP ${closeResp.status}`,
                  closeResp.status,
                  closeResp,
                )
              }

              // 409 Conflict is terminal, not retryable: the provider already
              // considers this channel closed (or refuses the amount because a
              // higher verified voucher exists). Surface the provider's reason
              // and stop — retrying can never succeed (#819).
              if (closeResp.status === 409) {
                const detail = await readCloseErrorDetail(closeResp)
                const err = new RouteDockChannelStateError(
                  detail
                    ? `Channel close rejected: ${detail}`
                    : 'Channel close rejected: HTTP 409',
                )
                closeTerminalError = err
                throw err
              }

              throw new RouteDockChannelStateError(
                `Channel close failed: HTTP ${closeResp.status}`,
              )
            }

            let body: { closeTxHash?: string }
            try {
              body = (await closeResp.json()) as { closeTxHash?: string }
            } catch (cause) {
              throw new RouteDockChannelStateError(
                `Channel close response was not valid JSON (HTTP ${closeResp.status})`,
                { cause },
              )
            }
            const closeTxHash = body.closeTxHash ?? null
            if (!closeTxHash) {
              throw new RouteDockChannelStateError(
                'Channel close response missing closeTxHash',
              )
            }
            return { closeTxHash, body }
          }, retryPolicy)

          const totalPaid = (Number(settledCumulative) / 1e7).toFixed(7)
          return {
            closeTxHash: closeData.closeTxHash,
            totalPaid,
            vouchersIssued: settledVouchersIssued,
          }
        }

        const pending = runClose()
        closePromise = pending
        // Clear on failure so callers can retry a failed close; retain on
        // success so later calls resolve to the same SessionCloseResult.
        pending.catch(() => {
          if (closePromise === pending) {
            closePromise = null
          }
        })
        return pending
      },

      /**
       * Request refund from the channel contract (initiates dispute).
       * Returns the transaction hash only after on-chain confirmation (SUCCESS).
       */
      async requestRefund(options?: { timeoutMs?: number; intervalMs?: number }): Promise<string> {
        const { rpc: rpcMod, Contract, TransactionBuilder, BASE_FEE } = await import('@stellar/stellar-sdk')
        const rpcUrl = network === 'testnet'
          ? 'https://soroban-testnet.stellar.org'
          : 'https://soroban.stellar.org'
        const server = new rpcMod.Server(rpcUrl)
        const contract = new Contract(channelFactory)
        const passphrase = network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET

        try {
          const account = await server.getAccount(agentPublicKey)
          const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: passphrase })
            .addOperation(contract.call('request_refund'))
            .setTimeout(30)
            .build()

          const simResult = await server.simulateTransaction(tx)
          if (rpcMod.Api.isSimulationError(simResult)) {
            throw new RouteDockDisputeError(`request_refund simulation failed: ${(simResult as any).error}`)
          }

          const preparedTx = await server.prepareTransaction(tx)
          preparedTx.sign(agentKeypair)

          const result = await server.sendTransaction(preparedTx)
          if (result.status === 'ERROR') {
            const errDetail = (result as any).errorResult ? JSON.stringify((result as any).errorResult) : 'status ERROR'
            throw new RouteDockDisputeError(`Refund request transaction failed: ${errDetail}`)
          }
          if (result.status === 'TRY_AGAIN_LATER') {
            throw new RouteDockDisputeError('Refund request transaction rejected with TRY_AGAIN_LATER: transaction not queued')
          }
          if (!result.hash) {
            throw new RouteDockDisputeError('Refund request transaction not sent')
          }

          return await confirmTransaction(
            server,
            result.hash,
            'Refund request',
            options?.timeoutMs,
            options?.intervalMs,
          )
        } catch (err) {
          if (err instanceof RouteDockDisputeError) throw err
          throw new RouteDockDisputeError(`Failed to request refund: ${err instanceof Error ? err.message : String(err)}`)
        }
      },

      /**
       * Server-side counter-mechanism to settle with latest voucher before refund window expires.
       * Returns the transaction hash only after on-chain confirmation (SUCCESS).
       */
      async settleWithLatestVoucher(options?: { timeoutMs?: number; intervalMs?: number }): Promise<string> {
        const { rpc: rpcMod, Contract, nativeToScVal, TransactionBuilder, BASE_FEE } = await import('@stellar/stellar-sdk')
        const rpcUrl = network === 'testnet'
          ? 'https://soroban-testnet.stellar.org'
          : 'https://soroban.stellar.org'
        const server = new rpcMod.Server(rpcUrl)
        const contract = new Contract(channelFactory)
        const passphrase = network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET

        try {
          const account = await server.getAccount(agentPublicKey)
          const simTx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: passphrase })
            .addOperation(contract.call('prepare_commitment', nativeToScVal(currentCumulative, { type: 'i128' })))
            .setTimeout(30)
            .build()
          const simResult = await server.simulateTransaction(simTx)
          if (rpcMod.Api.isSimulationError(simResult)) {
            throw new RouteDockDisputeError(`prepare_commitment simulation failed: ${(simResult as any).error}`)
          }
          const commitmentBytes = (simResult as any).result?.retval?.bytes()
          if (!commitmentBytes) throw new RouteDockDisputeError('prepare_commitment returned no bytes')

          const signature = commitmentKey.sign(commitmentBytes)

          const settleAccount = await server.getAccount(agentPublicKey)
          const settleTx = new TransactionBuilder(settleAccount, { fee: BASE_FEE, networkPassphrase: passphrase })
            .addOperation(
              contract.call(
                'settle_with_signature',
                nativeToScVal(currentCumulative, { type: 'i128' }),
                nativeToScVal(signature),
              ),
            )
            .setTimeout(30)
            .build()

          const preparedSettleTx = await server.prepareTransaction(settleTx)
          preparedSettleTx.sign(agentKeypair)
          const settleResult = await server.sendTransaction(preparedSettleTx)
          if (settleResult.status === 'ERROR') {
            const errDetail = (settleResult as any).errorResult ? JSON.stringify((settleResult as any).errorResult) : 'status ERROR'
            throw new RouteDockDisputeError(`Settlement transaction failed: ${errDetail}`)
          }
          if (settleResult.status === 'TRY_AGAIN_LATER') {
            throw new RouteDockDisputeError('Settlement transaction rejected with TRY_AGAIN_LATER: transaction not queued')
          }
          if (!settleResult.hash) {
            throw new RouteDockDisputeError('Settlement transaction not sent')
          }

          return await confirmTransaction(
            server,
            settleResult.hash,
            'Settlement',
            options?.timeoutMs,
            options?.intervalMs,
          )
        } catch (err) {
          if (err instanceof RouteDockDisputeError) throw err
          throw new RouteDockDisputeError(`Failed to settle with latest voucher: ${err instanceof Error ? err.message : String(err)}`)
        }
      },

      async getDisputeStatus(): Promise<DisputeStatus> {
        const { rpc: rpcMod, Contract, TransactionBuilder, BASE_FEE } = await import('@stellar/stellar-sdk')
        const rpcUrl = network === 'testnet'
          ? 'https://soroban-testnet.stellar.org'
          : 'https://soroban.stellar.org'
        const server = new rpcMod.Server(rpcUrl)
        const contract = new Contract(channelFactory)
        const passphrase = network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET

        try {
          const account = await server.getAccount(agentPublicKey)
          const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: passphrase })
            .addOperation(contract.call('get_channel_state'))
            .setTimeout(30)
            .build()

          const simResult = await server.simulateTransaction(tx)
          if (rpcMod.Api.isSimulationError(simResult)) {
            throw new RouteDockChannelStateError(`Failed to query channel state: ${(simResult as any).error}`)
          }

          const retval = (simResult as any).result?.retval
          if (!retval) {
            throw new RouteDockChannelStateError('No channel state returned')
          }

          if (typeof retval === 'object' && retval !== null) {
            const status = (retval as Record<string, unknown>).status
            if (status === 'open') return 'open'
            if (status === 'in_refund_window') return 'in-refund-window'
            if (status === 'refundable') return 'refundable'
            if (status === 'settled') return 'settled'
          }

          return 'open'
        } catch (err) {
          if (err instanceof RouteDockChannelStateError) throw err
          throw new RouteDockChannelStateError(`Failed to get dispute status: ${err instanceof Error ? err.message : String(err)}`)
        }
      },

      on<E extends SessionEvent>(
        event: E,
        listener: (payload: SessionEventPayloadMap[E]) => void,
      ): () => void {
        let set = listeners.get(event)
        if (!set) {
          set = new Set()
          listeners.set(event, set)
        }
        // Safe by construction: on() only stores a listener under its own
        // event, and emit() only ever calls it with that event's payload.
        const stored = listener as SessionListener
        set.add(stored)
        return () => {
          set?.delete(stored)
        }
      },
    }

    // Arm the lifetime guard once the handle exists. A non-finite or <= 0
    // budget disables the guard (caller opted out).
    if (Number.isFinite(maxDurationMs) && maxDurationMs > 0) {
      timeoutId = setTimeout(() => {
        if (closed) return
        emit('session:timeout', { maxDurationMs })
        // Best-effort auto-close. A rejection cannot be thrown into a timer
        // callback (nothing would catch it), so it is surfaced as a
        // 'session:close-failed' event and a warning — the caller has no other
        // way to learn the collateral is still locked. On success, emit
        // 'session:closed' so subscribers (e.g. React's useSession) can clear
        // their handle and avoid closing a settled channel twice (#728).
        void handle.close().then(
          (result) => {
            emit('session:closed', result)
          },
          (error: unknown) => {
            emit('session:close-failed', { maxDurationMs, error })
            this.logger(
              'warn',
              `RouteDock: maxDuration auto-close failed after ${maxDurationMs}ms — ` +
                'the channel may still hold collateral; retry close() or call requestRefund().',
              { error },
            )
          },
        )
      }, maxDurationMs)
      // Don't keep a Node process alive solely for this safety timer.
      ;(timeoutId as { unref?: () => void }).unref?.()
    }

    return handle
  }

  /**
   * mpp-session-ws streaming transport.
   *
   * Mirrors the issue's three-step sequence:
   *   1. open the channel — probe the provider URL over HTTP;
   *   2. negotiate the voucher — sign the mppx 402 challenge into a credential;
   *   3. upgrade the HTTP connection to WebSocket — hand the signed voucher to
   *      the provider as the Authorization header of the WebSocket handshake.
   *
   * Each server frame is yielded (JSON frames parsed; raw strings yielded
   * as-is). The stream ends when the server closes the socket with a normal
   * close code (1000/1001); abnormal closes and connection failures surface as
   * RouteDockChannelStateError.
   */
  private async *streamWebSocket(
    url: string,
    mppx: WsMppxLike,
    createCredential: GuardedCredentialCreator,
    request: PreparedRequest,
    assertOpen?: () => void,
    activeSocketTeardowns?: Set<() => void>,
  ): AsyncIterable<unknown> {
    assertOpen?.()

    // ── 1 + 2: channel establishment + voucher negotiation over HTTP ────────
    // The caller's method/body apply to this probe only; the WebSocket upgrade
    // below is always a GET handshake.
    const probeInit = toRequestInit(request)
    let probe: Response
    try {
      probe = await mppx.rawFetch(url, probeInit)
    } catch (err) {
      throw wrapFetchError(err, 'Voucher request')
    }
    if (probe.status !== 402) {
      if (probe.status >= 500 || probe.status === 429 || probe.status === 503) {
        throw httpStatusToError(
          `Voucher request failed: HTTP ${probe.status}`,
          probe.status,
          probe,
        )
      }
      throw new RouteDockChannelStateError(
        `Voucher request failed: expected HTTP 402 challenge, got HTTP ${probe.status}`,
      )
    }

    assertOpen?.()

    let credential: string
    try {
      // mppx.createCredential does not run onChallenge, so the WebSocket path
      // validates the probe challenge with the same guard before signing — an
      // inflated challenge must never reach the commitment key.
      credential = await createCredential(Challenge.fromResponse(probe), (cumulativeAmount) =>
        mppx.createCredential(probe, { cumulativeAmount }),
      )
    } catch (err) {
      throw wrapMppError(err, 'Voucher credential')
    }

    assertOpen?.()

    // ── 3: upgrade the HTTP connection to WebSocket ─────────────────────────
    const wsUrl = url.replace(/^http/, 'ws')

    type WsEvent =
      | { type: 'open' }
      | { type: 'message'; data: string }
      | { type: 'close'; code: number; reason: string }
      | { type: 'error' }

    const queue: WsEvent[] = []
    const waiters: Array<(event: WsEvent) => void> = []

    const drain = (): void => {
      while (queue.length > 0 && waiters.length > 0) {
        const waiter = waiters.shift()!
        waiter(queue.shift()!)
      }
    }
    const nextEvent = (): Promise<WsEvent> =>
      queue.length > 0
        ? Promise.resolve(queue.shift()!)
        : new Promise((resolve) => {
            waiters.push(resolve)
          })

    const socket = this.webSocketFactory(
      wsUrl,
      { headers: { authorization: credential } },
      {
        onOpen: () => {
          queue.push({ type: 'open' })
          drain()
        },
        onMessage: (data) => {
          queue.push({ type: 'message', data })
          drain()
        },
        onClose: (code, reason) => {
          queue.push({ type: 'close', code, reason })
          drain()
        },
        onError: () => {
          queue.push({ type: 'error' })
          drain()
        },
      },
    )

    let socketClosed = false
    const closeSocket = (reason: string): void => {
      if (socketClosed) return
      socketClosed = true
      if (socket.readyState === WS_CONNECTING || socket.readyState === WS_OPEN) {
        socket.close(1000, reason)
      }
    }
    const teardownOnSessionClose = (): void => {
      closeSocket('session closed')
      queue.push({ type: 'close', code: 1000, reason: 'session closed' })
      drain()
    }
    activeSocketTeardowns?.add(teardownOnSessionClose)

    try {
      // Await the upgrade: 'open' means the provider accepted the signed
      // voucher and switched protocols; error/close before open is a rejected
      // handshake.
      for (;;) {
        const event = await nextEvent()
        if (event.type === 'open') break
        if (event.type === 'error') {
          throw new RouteDockChannelStateError(
            'WebSocket upgrade failed: connection error',
          )
        }
        if (event.type === 'close') {
          assertOpen?.()
          throw new RouteDockChannelStateError(
            `WebSocket upgrade failed: server closed the connection before upgrading (code ${event.code})`,
          )
        }
      }

      // Stream frames until the provider closes the socket.
      for (;;) {
        const event = await nextEvent()
        if (event.type === 'message') {
          let parsed: unknown = event.data
          try {
            parsed = JSON.parse(event.data)
          } catch {
            // Non-JSON frame — yield the raw payload.
          }
          yield parsed
          continue
        }
        if (event.type === 'error') {
          throw new RouteDockChannelStateError('WebSocket connection error')
        }
        // A second 'open' cannot arrive after the upgrade; guard only to keep
        // the union narrow for the close branch below.
        if (event.type === 'open') continue
        // close — normal codes end the stream; abnormal codes are errors.
        if (event.code === 1000 || event.code === 1001) {
          return
        }
        throw new RouteDockChannelStateError(
          `WebSocket stream ended abnormally (code ${event.code}${event.reason ? `: ${event.reason}` : ''})`,
        )
      }
    } finally {
      activeSocketTeardowns?.delete(teardownOnSessionClose)
      // Consumer stopped iterating or the stream ended — tear down the socket
      // so the provider sees a clean close and can flag/settle the channel.
      closeSocket('stream ended')
    }
  }
}
