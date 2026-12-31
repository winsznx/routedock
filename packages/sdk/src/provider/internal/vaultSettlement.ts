import {
  Account,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  StrKey,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk'
import type { Server as SorobanServer } from '@stellar/stellar-sdk/rpc'
import { createSorobanRpcServer } from './vaultRpc.js'
import type { RouteDockLogger } from '../../internal/logger.js'
import type { VaultSettlementConfig } from '../../internal/vaultConfig.js'
import {
  isSettlementVaultSignature,
  verifySettlementVaultBinding,
  type SettlementVaultBindingParams,
} from '../../internal/settlementVault.js'

export type { VaultSettlementConfig } from '../../internal/vaultConfig.js'

export interface VaultSettlementAddresses {
  payer: string
  payee: string
}

/**
 * Return correctly attributed vault-event participants, or null when the
 * payer could not be extracted. Publishing no audit event is safer than
 * knowingly attributing the provider as both sides of the settlement.
 */
export function resolveVaultSettlementAddresses(
  payer: string | null,
  payee: string,
): VaultSettlementAddresses | null {
  if (!payer) return null
  return { payer, payee }
}

/**
 * Build the `record_session_settlement` transaction for a closed channel.
 *
 * The transaction source is the payee, because the vault authorizes the record
 * with the allowlisted payee's own signature — never the vault admin's. The
 * source-account credential added by `prepareTransaction` therefore satisfies
 * `payee.require_auth()` on the contract, so a provider never needs the admin
 * secret to emit `session_settled`.
 *
 * Kept free of RPC calls so it is unit-testable without a network round trip.
 */
export function buildSessionSettlementTransaction(
  source: Account,
  vaultContractId: string,
  channelId: string,
  addresses: VaultSettlementAddresses,
  amount: bigint,
  voucherCount: number,
  networkPassphrase: string,
): Transaction {
  const vault = new Contract(vaultContractId)
  const op = vault.call(
    'record_session_settlement',
    nativeToScVal(channelId, { type: 'address' }),
    nativeToScVal(addresses.payer, { type: 'address' }),
    nativeToScVal(addresses.payee, { type: 'address' }),
    nativeToScVal(amount, { type: 'i128' }),
    nativeToScVal(voucherCount, { type: 'u32' }),
  )
  return new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(op)
    .setTimeout(30)
    .build()
}

/** Default Soroban RPC endpoints when `vaultSettlement.rpcUrl` is unset. */
const DEFAULT_RPC_URLS: Record<'testnet' | 'mainnet', string> = {
  testnet: 'https://soroban-testnet.stellar.org',
  mainnet: 'https://mainnet.sorobanrpc.com',
}

/**
 * The settlement transaction is built with `.setTimeout(30)`, so it can only
 * be included for ~30 ledgers (~2 min). Polling gives up after this long.
 */
const CONFIRM_TIMEOUT_MS = 120_000

/** Delay between `getTransaction` polls while the transaction is pending. */
const CONFIRM_POLL_MS = 1_000

/** Everything `recordSessionSettlement` needs about a closed session. */
export interface RecordSessionSettlementRequest {
  /**
   * Explicit single-tenant vault override configured by the provider. Used
   * only when the session itself names no vault.
   */
  config?: VaultSettlementConfig | undefined
  network: 'testnet' | 'mainnet'
  /** Payee secret — the vault authorizes the record with the payee's own signature, which is also the tx source. */
  payeeSecretKey: string
  /** The channel contract that was closed. */
  channelId: string
  /** Agent that paid, or null when its address could not be extracted. */
  payer: string | null
  /** Vault named on the session-open credential, authorized by the payer signature. */
  settlementVault?: string | null | undefined
  /** Hex ed25519 signature by the vault agent key over the settlement-vault binding. */
  settlementVaultSignature?: string | null | undefined
  /** Close amount in stroops. */
  amount: bigint
  /** Number of verified vouchers the session received. */
  voucherCount: number
}

export type VaultSettlementResult =
  | { ok: true; txHash: string }
  | { ok: true; alreadyRecorded: true }
  | { ok: true; skipped: true; reason: string }
  | { ok: false; reason: string; txHash?: string }

interface VaultSettlementReporting {
  logger: RouteDockLogger
  /** Same hook the mpp-session callbacks use — receives failures only, never a throw. */
  onCallbackError?: ((err: unknown, cbName: string) => void) | undefined
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Best-effort human-readable reason from a sendTransaction ERROR response. */
function describeSendError(sent: { status: string; errorResult?: unknown }): string {
  const errorResult = sent.errorResult as
    | { result?: () => { switch?: () => { name?: string } } }
    | undefined
  try {
    const name = errorResult?.result?.().switch?.().name
    if (name) return `sendTransaction returned ERROR: ${name}`
  } catch {
    // errorResult shape is RPC-version dependent — fall through to the status.
  }
  return `sendTransaction returned status ${sent.status}`
}

/**
 * Error(Contract, #17) is the vault's `SettlementAlreadyRecorded`. A retried
 * record for the same channel is already done, so it must not be reported as
 * a failure.
 */
function isSettlementAlreadyRecorded(error: unknown): boolean {
  let text: string
  if (error instanceof Error) {
    text = `${error.name}: ${error.message}`
  } else if (typeof error === 'string') {
    text = error
  } else {
    try {
      text = JSON.stringify(error) ?? String(error)
    } catch {
      text = String(error)
    }
  }
  return /Error\(Contract,\s*#17\)|SettlementAlreadyRecorded/i.test(text)
}

/**
 * Check whether the provider's payee is on a vault's allowlist with a
 * `allowlist_sub_cap(payee)` simulation. Read-only: no fee, no transaction.
 */
export async function isPayeeAllowlisted(
  server: SorobanServer,
  source: Account,
  networkPassphrase: string,
  vaultContractId: string,
  payee: string,
): Promise<boolean> {
  const vault = new Contract(vaultContractId)
  const tx = new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(vault.call('allowlist_sub_cap', nativeToScVal(payee, { type: 'address' })))
    .setTimeout(30)
    .build()
  const simulation = await server.simulateTransaction(tx)
  if (rpc.Api.isSimulationError(simulation)) return false
  const retval = (simulation as { result?: { retval?: Parameters<typeof scValToNative>[0] } })
    .result?.retval
  if (!retval) return false
  // `None` is ScVal::Void, which scValToNative maps to null/undefined; `Some(i128)` maps to a bigint.
  const native = scValToNative(retval)
  return native !== null && native !== undefined
}

/**
 * Read a vault's registered agent key with a read-only `agent_pubkey()`
 * simulation. Returns null when the simulation fails or does not return a
 * 32-byte ed25519 public key.
 */
export async function readVaultAgentPublicKey(
  server: SorobanServer,
  source: Account,
  networkPassphrase: string,
  vaultContractId: string,
): Promise<string | null> {
  const vault = new Contract(vaultContractId)
  const tx = new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(vault.call('agent_pubkey'))
    .setTimeout(30)
    .build()
  const simulation = await server.simulateTransaction(tx)
  if (rpc.Api.isSimulationError(simulation)) return null
  const retval = (simulation as { result?: { retval?: Parameters<typeof scValToNative>[0] } })
    .result?.retval
  if (!retval) return null
  let native: unknown
  try {
    native = scValToNative(retval)
  } catch {
    return null
  }
  if (!(native instanceof Uint8Array) || native.length !== 32) return null
  try {
    return StrKey.encodeEd25519PublicKey(
      native as unknown as Parameters<typeof StrKey.encodeEd25519PublicKey>[0],
    )
  } catch {
    return null
  }
}

type ConfirmationStatus = 'success' | 'failed' | 'timeout'

/** Poll `getTransaction` until the transaction is included, fails, or the deadline passes. */
async function waitForConfirmation(
  server: SorobanServer,
  txHash: string,
): Promise<ConfirmationStatus> {
  const deadline = Date.now() + CONFIRM_TIMEOUT_MS
  for (;;) {
    const tx = await server.getTransaction(txHash)
    if (tx.status === 'SUCCESS') return 'success'
    if (tx.status === 'FAILED') return 'failed'
    if (Date.now() >= deadline) return 'timeout'
    await delay(CONFIRM_POLL_MS)
  }
}

/**
 * Record `session_settled` on the agent vault for a cleanly closed channel:
 * build → prepare → sign → send → confirm.
 *
 * This is the single entry point every adapter (Express, Fastify, Hono) uses,
 * so the whole flow is shared instead of one adapter remembering steps the
 * other drops. It NEVER throws and it never leaves a failure unreported:
 * every failure is logged at `error` level with the transaction hash and
 * reason, and forwarded to `onCallbackError` when one is supplied — matching
 * how the other mpp-session callbacks report problems. Callers can therefore
 * run it without blocking or guarding their close response.
 */
export async function recordSessionSettlement(
  request: RecordSessionSettlementRequest,
  { logger, onCallbackError }: VaultSettlementReporting,
): Promise<VaultSettlementResult> {
  const channelId = request.channelId
  const skip = (reason: string, fields: Record<string, unknown> = {}): VaultSettlementResult => {
    logger('debug', '[vault] skipped session_settled record', {
      channelId,
      reason,
      ...fields,
    })
    return { ok: true, skipped: true, reason }
  }
  const reportAlreadyRecorded = (): VaultSettlementResult => {
    logger('debug', '[vault] session_settled already recorded', { channelId })
    return { ok: true, alreadyRecorded: true }
  }
  const reportFailure = (fields: {
    reason: string
    txHash?: string
    error?: unknown
  }): VaultSettlementResult => {
    logger('error', '[vault] failed to record session_settled', {
      channelId: request.channelId,
      ...(fields.txHash ? { txHash: fields.txHash } : {}),
      reason: fields.reason,
      ...(fields.error !== undefined ? { error: fields.error } : {}),
    })
    if (onCallbackError) {
      const err =
        fields.error ??
        new Error(`session_settled vault record failed: ${fields.reason}`)
      onCallbackError(err, 'vaultSettlement')
    }
    return { ok: false, reason: fields.reason, ...(fields.txHash ? { txHash: fields.txHash } : {}) }
  }

  try {
    const payeeKeypair = Keypair.fromSecret(request.payeeSecretKey)
    const payee = payeeKeypair.publicKey()

    // Resolve the target vault per session: the vault named on the verified
    // session-open credential, authorized by the vault agent key signature,
    // wins; the configured contract is only a single-tenant override.
    const sessionVault =
      typeof request.settlementVault === 'string' && request.settlementVault.length > 0
        ? request.settlementVault
        : null
    let target: VaultSettlementConfig
    let targetSource: 'session' | 'override'
    if (sessionVault) {
      if (!StrKey.isValidContract(sessionVault)) {
        return skip('session settlement vault is not a contract id', { vault: sessionVault })
      }
      if (!isSettlementVaultSignature(request.settlementVaultSignature)) {
        return skip('session settlement vault is not signed by the vault agent key', {
          vault: sessionVault,
        })
      }
      target = {
        contract: sessionVault,
        ...(request.config?.rpcUrl ? { rpcUrl: request.config.rpcUrl } : {}),
      }
      targetSource = 'session'
    } else if (request.config) {
      target = request.config
      targetSource = 'override'
    } else {
      return skip('session named no settlement vault')
    }

    const addresses = resolveVaultSettlementAddresses(request.payer, payee)
    if (!addresses) {
      // Publishing no audit event is safer than misattributing the provider
      // as both sides of the settlement.
      logger('warn', '[vault] skipped session_settled record: payer address unavailable', {
        channelId,
      })
      return { ok: false, reason: 'payer address unavailable' }
    }

    const networkPassphrase = request.network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET
    const rpcUrl = target.rpcUrl ?? DEFAULT_RPC_URLS[request.network]
    const server: SorobanServer = await createSorobanRpcServer(rpcUrl)

    const sourceAccount = await server.getAccount(payee)

    if (targetSource === 'session') {
      let vaultAgentKey: string | null
      try {
        vaultAgentKey = await readVaultAgentPublicKey(
          server,
          sourceAccount,
          networkPassphrase,
          target.contract,
        )
      } catch (checkError) {
        return skip('vault agent key check failed', {
          vault: target.contract,
          error: checkError instanceof Error ? checkError.message : String(checkError),
        })
      }
      if (!vaultAgentKey) {
        return skip('session vault did not return an agent public key', {
          vault: target.contract,
        })
      }
      const binding: SettlementVaultBindingParams = {
        network: request.network,
        channelId,
        vault: target.contract,
      }
      if (!verifySettlementVaultBinding(vaultAgentKey, binding, request.settlementVaultSignature)) {
        return skip('session settlement vault is not signed by the vault agent key', {
          vault: target.contract,
        })
      }

      let allowed: boolean
      try {
        allowed = await isPayeeAllowlisted(
          server,
          sourceAccount,
          networkPassphrase,
          target.contract,
          addresses.payee,
        )
      } catch (checkError) {
        return skip('vault allowlist check failed', {
          vault: target.contract,
          error: checkError instanceof Error ? checkError.message : String(checkError),
        })
      }
      if (!allowed) {
        return skip('provider payee is not allowlisted on the session vault', {
          vault: target.contract,
        })
      }
    }

    const tx = buildSessionSettlementTransaction(
      sourceAccount,
      target.contract,
      channelId,
      addresses,
      request.amount,
      request.voucherCount,
      networkPassphrase,
    )
    const preparedTx = await server.prepareTransaction(tx)
    preparedTx.sign(payeeKeypair)

    const sent = await server.sendTransaction(preparedTx)
    if (sent.status === 'ERROR') {
      const reason = describeSendError(sent)
      if (isSettlementAlreadyRecorded(reason)) return reportAlreadyRecorded()
      return reportFailure({
        txHash: sent.hash || preparedTx.hash().toString('hex'),
        reason,
      })
    }
    const txHash = sent.hash || preparedTx.hash().toString('hex')

    const confirmation = await waitForConfirmation(server, txHash)
    if (confirmation === 'success') {
      logger('debug', '[vault] recorded session_settled', {
        channelId,
        txHash,
      })
      return { ok: true, txHash }
    }
    return reportFailure({
      txHash,
      reason:
        confirmation === 'failed'
          ? 'transaction failed on-chain'
          : `confirmation timed out after ${CONFIRM_TIMEOUT_MS}ms`,
    })
  } catch (err) {
    if (isSettlementAlreadyRecorded(err)) return reportAlreadyRecorded()
    const reason = err instanceof Error ? err.message : String(err)
    return reportFailure({ reason, error: err })
  }
}
