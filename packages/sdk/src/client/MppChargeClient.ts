import { Keypair } from '@stellar/stellar-sdk'
import { stellar } from '@stellar/mpp/charge/client'
import { Mppx } from 'mppx/client'
import { Receipt } from 'mppx'
import type { RouteDockManifest, PaymentResult, PaymentRequest } from '../types.js'
import {
  RouteDockManifestError,
  RouteDockPaidResponseError,
  RouteDockPolicyRejectError,
  httpStatusToError,
  isAlreadyUsedRejection,
  paidResponseError,
  paymentRejectedError,
  wrapMppError,
} from '../errors.js'
import { stroopsToUsdc } from '../internal/usdc.js'
import { readPaymentResponse } from '../internal/paidResponse.js'
import { selectAsset } from '../internal/assetUtils.js'
import { withRetry, type RetryPolicy } from '../internal/retry.js'
import { prepareRequest, toRequestInit } from '../internal/request.js'
import { checkChargeChallenge, type Caip2Network } from './challenge.js'

export class MppChargeClient {
  constructor(
    private readonly keypair: Keypair,
    private readonly network: 'testnet' | 'mainnet',
    private readonly retryPolicy?: RetryPolicy,
  ) {}

  async pay(
    url: string,
    manifest: RouteDockManifest,
    request?: PaymentRequest,
    maxAmount?: string,
  ): Promise<PaymentResult> {
    const pricing = manifest.pricing['mpp-charge']
    if (!pricing) {
      throw new RouteDockManifestError('manifest.pricing.mpp-charge missing')
    }

    const assetContract = selectAsset(manifest, 'mpp-charge', url).asset_contract
    const caip2: Caip2Network =
      this.network === 'mainnet' ? 'stellar:pubnet' : 'stellar:testnet'

    // Buffered once outside withRetry so the 402 probe, the paid retry inside
    // mppx and any RouteDock-level retry all send the same body.
    const prepared = await prepareRequest(request)
    const policy = { assetContract, ...(maxAmount !== undefined && { maxAmount }) }

    let signedAmount: string | undefined
    // The credential is created at most once per pay() call. Every retry after
    // the first reuses it, so the provider's idempotency store can replay the
    // cached settlement instead of charging a second time.
    let credential: string | undefined

    const mppx = Mppx.create({
      polyfill: false,
      methods: [
        stellar.charge({
          keypair: this.keypair,
          mode: 'pull',
        }),
      ],
      onChallenge: async (challenge, { createCredential }) => {
        // Bind the unsigned challenge to the signed manifest before signing.
        const request = challenge.request
        const rejection = checkChargeChallenge(request, manifest, caip2, pricing.amount, policy)
        if (rejection) throw rejection

        const amount = request['amount']
        if (typeof amount !== 'string') {
          throw new RouteDockPolicyRejectError('challenge_amount_invalid')
        }
        signedAmount = stroopsToUsdc(BigInt(amount))
        credential ??= await createCredential()
        return credential
      },
    })

    return withRetry(async (): Promise<PaymentResult> => {
      let response: Response
      try {
        // mppx replaces any caller Authorization header with the signed
        // credential it obtains from the 402 challenge, so payment headers win.
        // The credential path re-sends the caller's method/body explicitly.
        response = credential
          ? await mppx.rawFetch(url, toRequestInit(prepared, { Authorization: credential }))
          : await mppx.fetch(url, toRequestInit(prepared))
      } catch (err) {
        throw wrapMppError(err, 'MPP charge request')
      }

      if (!response.ok) {
        // A Payment-Receipt on a non-2xx response proves the charge already
        // settled; keep the spend and surface a non-retryable paid error (#809).
        const settledTxHash = readSettlementHash(response)
        if (settledTxHash !== null) {
          throw await paidResponseError('MPP charge payment', response, {
            txHash: settledTxHash,
            mode: 'mpp-charge',
            amount: signedAmount ?? pricing.amount,
          })
        }

        if (response.status >= 500 || response.status === 429 || response.status === 503) {
          throw httpStatusToError(
            `MPP charge failed: HTTP ${response.status}`,
            response.status,
            response,
          )
        }
        const rejection = await paymentRejectedError('MPP charge failed', response.status, response)
        if (isAlreadyUsedRejection(rejection)) {
          throw new RouteDockPaidResponseError(
            'MPP charge payment: the provider reports this payment was already used; it settled earlier in this request. Do not retry this payment.',
            {
              txHash: null,
              mode: 'mpp-charge',
              amount: signedAmount ?? pricing.amount,
              status: response.status,
              reason: rejection.providerError ?? rejection.reason ?? 'Payment already used',
            },
          )
        }
        throw rejection
      }

      // A 2xx with no 402 challenge means mppx returned the response unchanged
      // and `onChallenge` never ran: no credential was created, so nothing was
      // signed. That is a free path under the same origin (or a route outside
      // the paywall), not a payment, so it reports amount '0' and txHash null,
      // the same shape X402Client returns for a free path, and sets `paid: false`
      // so RouteDockClient releases the spend reservation instead of charging
      // the manifest price against the caps. See #817.
      const signed = signedAmount
      const paid = signed !== undefined
      // Only read the settlement hash on a paid response. An unchallenged 2xx
      // that carries a Payment-Receipt header is still free, so txHash must be
      // null and downstream callers must not treat it as a payment.
      const txHash = paid ? readSettlementHash(response) : null

      const amount = signed ?? '0'
      const body = await readPaymentResponse(
        response,
        paid ? { txHash, mode: 'mpp-charge', amount } : undefined,
      )
      return {
        ...body,
        txHash,
        mode: 'mpp-charge',
        amount,
        paid,
        timestamp: Date.now(),
      }
    }, this.retryPolicy)
  }
}

function readSettlementHash(response: Response): string | null {
  try {
    const receipt = Receipt.fromResponse(response)
    if (receipt.status !== undefined && receipt.status !== 'success') return null
    return typeof receipt.reference === 'string' && receipt.reference.length > 0
      ? receipt.reference
      : null
  } catch {
    return null
  }
}
