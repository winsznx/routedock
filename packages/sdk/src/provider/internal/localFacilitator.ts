/**
 * The local x402 facilitator the Express, Fastify and Hono adapters verify and
 * settle with (#831).
 *
 * It is `@x402/stellar`'s `ExactStellarScheme` with two changes, both limited to
 * payers that are contract accounts (`C...`, e.g. an AgentVault):
 *
 * 1. **Payer events.** Upstream refuses a payment whose simulation emits any
 *    contract event other than the asset's `transfer`. A vault runs
 *    `__check_auth` during the transfer and publishes its own
 *    `payment_authorized` event, so every vault payment was refused with
 *    `invalid_exact_stellar_payload_event_not_transfer`. Events emitted **by the
 *    payer contract itself** are now dropped before the upstream check. Every
 *    other rule stays: exactly one `transfer`, emitted by the asset contract,
 *    with the expected `from`, `to` and amount. An event from any third contract
 *    is still refused.
 * 2. **Fee limit.** A contract payer gets {@link CONTRACT_PAYER_MAX_FEE_STROOPS}
 *    instead of upstream's 50,000, because `__check_auth` adds instructions,
 *    storage writes and, about once a month, TTL extensions (see the constant).
 *
 * A `G...` payer goes through an unchanged upstream instance: same events rule,
 * same 50,000 stroop limit.
 */
import { Address, StrKey, Transaction, xdr } from '@stellar/stellar-sdk'
import { ExactStellarScheme } from '@x402/stellar/exact/facilitator'
import { getNetworkPassphrase } from '@x402/stellar'

type FacilitatorOptions = NonNullable<ConstructorParameters<typeof ExactStellarScheme>[1]>
type FacilitatorSigner = ConstructorParameters<typeof ExactStellarScheme>[0][number]
type VerifyArgs = Parameters<ExactStellarScheme['verify']>
type SettleArgs = Parameters<ExactStellarScheme['settle']>

/** Upstream's default limit, kept for `G...` payers. */
export const ACCOUNT_PAYER_MAX_FEE_STROOPS = 50_000

/**
 * Highest client fee, in stroops (0.1 XLM), the local facilitator pays for one
 * payment from a contract payer.
 *
 * Worked from mainnet's Soroban fee settings (ledger 66,132,591): live state is
 * about 1.66 GB against a 3 GB target, so rent is at its 1,000 stroop/KB floor.
 * - A typical vault payment is about 30,000: ~10M instructions (3 per 10k),
 *   5 entry writes (1,250 each), two ~0.6 KB temporary spend windows with
 *   18,000 ledgers of rent (~4,400 each), events, and transaction size.
 * - About once every 500,000 ledgers (~29 days) the payment also extends the
 *   vault instance and the payee's allowlist entry from 1.5M to 2M ledgers of
 *   TTL. That persistent rent is roughly 250,000-300,000 more, so this payment
 *   is about 330,000, well past upstream's 50,000.
 *
 * 1,000,000 is three times that, so it still fits if rent rises from the floor
 * as state grows. It is also what the sponsor can lose per accepted payment, so
 * it is kept for contract payers only. Settle pays the client's fee or this
 * limit, whichever is lower.
 */
export const CONTRACT_PAYER_MAX_FEE_STROOPS = 1_000_000

export type LocalFacilitatorOptions = Omit<
  FacilitatorOptions,
  'areFeesSponsored' | 'maxTransactionFeeStroops'
> & {
  /** Fee limit for `G...` payers. Default {@link ACCOUNT_PAYER_MAX_FEE_STROOPS}. */
  accountPayerMaxFeeStroops?: number
  /** Fee limit for `C...` payers. Default {@link CONTRACT_PAYER_MAX_FEE_STROOPS}. */
  contractPayerMaxFeeStroops?: number
}

export interface LocalFacilitator {
  verify(...args: VerifyArgs): ReturnType<ExactStellarScheme['verify']>
  settle(...args: SettleArgs): ReturnType<ExactStellarScheme['settle']>
}

/** The private upstream hook the payer-event filter wraps. */
type EventValidator = (
  events: readonly xdr.DiagnosticEvent[],
  fromAddress: string,
  toAddress: string,
  expectedAmount: bigint,
  expectedAsset: string,
) => unknown

/**
 * Drop the contract events the payer contract emitted itself. A `G...` payer
 * gets the list back unchanged, so nothing is relaxed for it.
 */
export function withoutPayerContractEvents(
  events: readonly xdr.DiagnosticEvent[],
  fromAddress: string,
): xdr.DiagnosticEvent[] {
  if (!StrKey.isValidContract(fromAddress)) return [...events]
  return events.filter((diagnostic) => {
    try {
      const event = diagnostic.event()
      if (event.type().name !== 'contract') return true
      const contractId = event.contractId()
      if (!contractId) return true
      const id = StrKey.encodeContract(
        contractId as unknown as Parameters<typeof StrKey.encodeContract>[0],
      )
      return id !== fromAddress
    } catch {
      // An event this filter cannot read goes to the upstream check, which refuses it.
      return true
    }
  })
}

/**
 * The `from` argument of the payload's `transfer`, when it is a contract
 * address. Anything unreadable returns `undefined`, which routes the payment to
 * the unchanged upstream instance; that instance then refuses what is malformed.
 */
export function contractPayerOf(payload: VerifyArgs[0], network: string): string | undefined {
  try {
    const envelope = (payload as { payload?: { transaction?: unknown } }).payload?.transaction
    if (typeof envelope !== 'string') return undefined
    const passphrase = getNetworkPassphrase(network as Parameters<typeof getNetworkPassphrase>[0])
    const tx = new Transaction(envelope, passphrase)
    if (tx.operations.length !== 1) return undefined
    const op = tx.operations[0]
    if (op?.type !== 'invokeHostFunction') return undefined
    const func = op.func
    if (func.switch().name !== 'hostFunctionTypeInvokeContract') return undefined
    const from = func.invokeContract().args()[0]
    if (!from || from.switch().name !== 'scvAddress') return undefined
    const address = Address.fromScAddress(from.address()).toString()
    return StrKey.isValidContract(address) ? address : undefined
  } catch {
    return undefined
  }
}

/** Upstream scheme whose event check ignores the contract payer's own events. */
function contractPayerScheme(
  signers: FacilitatorSigner[],
  options: FacilitatorOptions,
): ExactStellarScheme {
  const facilitator = new ExactStellarScheme(signers, options)
  const hooks = facilitator as unknown as { validateSimulationEvents?: EventValidator }
  const upstream = hooks.validateSimulationEvents
  if (typeof upstream === 'function') {
    hooks.validateSimulationEvents = (events, fromAddress, toAddress, expectedAmount, expectedAsset) =>
      upstream.call(
        facilitator,
        withoutPayerContractEvents(events, fromAddress),
        fromAddress,
        toAddress,
        expectedAmount,
        expectedAsset,
      )
  }
  return facilitator
}

/**
 * Build the local facilitator. Fees are always sponsored. A payment is verified
 * and settled by the instance its payer type selects.
 */
export function createLocalFacilitator(
  signers: FacilitatorSigner[],
  options: LocalFacilitatorOptions = {},
): LocalFacilitator {
  const { accountPayerMaxFeeStroops, contractPayerMaxFeeStroops, ...rest } = options
  const accountPayer = new ExactStellarScheme(signers, {
    ...rest,
    areFeesSponsored: true,
    maxTransactionFeeStroops: accountPayerMaxFeeStroops ?? ACCOUNT_PAYER_MAX_FEE_STROOPS,
  })
  const contractPayer = contractPayerScheme(signers, {
    ...rest,
    areFeesSponsored: true,
    maxTransactionFeeStroops: contractPayerMaxFeeStroops ?? CONTRACT_PAYER_MAX_FEE_STROOPS,
  })
  const pick = (payload: VerifyArgs[0], requirements: VerifyArgs[1]): ExactStellarScheme =>
    contractPayerOf(payload, requirements.network) ? contractPayer : accountPayer
  return {
    verify: (payload, requirements) => pick(payload, requirements).verify(payload, requirements),
    settle: (payload, requirements) => pick(payload, requirements).settle(payload, requirements),
  }
}
