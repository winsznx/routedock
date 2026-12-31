/**
 * Per-session settlement vault resolution (issue #821).
 *
 * `recordSessionSettlement` is the single resolver every adapter (Express,
 * Fastify, Hono) calls. These tests exercise the resolution rules directly:
 * the vault named on the session-open credential must be signed by the vault's
 * agent key, the provider payee must be allowlisted on it, the config override
 * is single-tenant only, and the vault's SettlementAlreadyRecorded (error #17)
 * is idempotent success.
 */

import { mock, describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  Account,
  Address,
  Keypair,
  Networks,
  StrKey,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk'
import type { RouteDockLogFields, RouteDockLogLevel, RouteDockLogger } from '../../internal/logger.js'
import { signSettlementVaultBinding } from '../../internal/settlementVault.js'
import type { RecordSessionSettlementRequest } from '../internal/vaultSettlement.js'

const payeeKeypair = Keypair.random()
const payerKeypair = Keypair.random()
const otherKeypair = Keypair.random()
// Mint contract ids from random ed25519 keys (`new Contract()` rejects G...).
const VAULT_A = StrKey.encodeContract(Keypair.random().rawPublicKey())
const VAULT_B = StrKey.encodeContract(Keypair.random().rawPublicKey())
const CHANNEL = 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH'

interface SimCall {
  contractId: string
  fn: string
}

const state = {
  allowlisted: new Set<string>(),
  vaultAgentKeys: new Map<string, Keypair>(),
  simCalls: [] as SimCall[],
  rpcCreates: 0,
  preparedTx: null as Transaction | null,
  sentTx: null as Transaction | null,
  prepareError: undefined as string | undefined,
  sendStatus: 'PENDING' as 'PENDING' | 'ERROR',
  sendError: undefined as unknown,
  txStatus: 'SUCCESS',
}

function resetState(): void {
  state.allowlisted = new Set<string>()
  state.vaultAgentKeys = new Map<string, Keypair>()
  state.simCalls = []
  state.rpcCreates = 0
  state.preparedTx = null
  state.sentTx = null
  state.prepareError = undefined
  state.sendStatus = 'PENDING'
  state.sendError = undefined
  state.txStatus = 'SUCCESS'
}

function decodedInvoke(tx: Transaction): { contractId: string; fn: string; args: unknown[] } {
  const parsed = TransactionBuilder.fromXDR(tx.toXDR(), Networks.TESTNET)
  assert.equal(parsed.operations.length, 1, 'exactly one operation expected')
  const op = parsed.operations[0] as unknown as {
    func?: {
      invokeContract(): {
        contractAddress(): xdr.ScAddress
        functionName(): string | Buffer
        args(): Array<Parameters<typeof scValToNative>[0]>
      }
    }
  }
  const invoke = op.func?.invokeContract()
  assert.ok(invoke, 'operation should carry a host function')
  const rawName = invoke.functionName()
  return {
    contractId: Address.fromScAddress(invoke.contractAddress()).toString(),
    fn: typeof rawName === 'string' ? rawName : Buffer.from(rawName).toString(),
    args: invoke.args().map((arg) => scValToNative(arg)),
  }
}

class MockSorobanServer {
  async getAccount(publicKey: string): Promise<Account> {
    return new Account(publicKey, '0')
  }

  async simulateTransaction(tx: Transaction): Promise<unknown> {
    const call = decodedInvoke(tx)
    state.simCalls.push({ contractId: call.contractId, fn: call.fn })
    if (call.fn === 'agent_pubkey') {
      const agentKey = state.vaultAgentKeys.get(call.contractId) ?? payerKeypair
      return {
        result: {
          retval: nativeToScVal(Buffer.from(agentKey.rawPublicKey()), { type: 'bytes' }),
        },
      }
    }
    return {
      result: {
        retval: state.allowlisted.has(call.contractId)
          ? nativeToScVal(1_000_000n, { type: 'i128' })
          : xdr.ScVal.scvVoid(),
      },
    }
  }

  async prepareTransaction(tx: Transaction): Promise<Transaction> {
    if (state.prepareError) throw new Error(state.prepareError)
    state.preparedTx = tx
    return tx
  }

  async sendTransaction(tx: Transaction): Promise<{ status: string; hash: string; errorResult?: unknown }> {
    state.sentTx = tx
    return {
      status: state.sendStatus,
      hash: tx.hash().toString('hex'),
      ...(state.sendError !== undefined ? { errorResult: state.sendError } : {}),
    }
  }

  async getTransaction(): Promise<{ status: string }> {
    return { status: state.txStatus }
  }
}

mock.module('../internal/vaultRpc.js', {
  namedExports: {
    createSorobanRpcServer: async () => {
      state.rpcCreates++
      return new MockSorobanServer()
    },
  },
})

const { recordSessionSettlement } = await import('../internal/vaultSettlement.js')

interface LogLine {
  level: RouteDockLogLevel
  message: string
  fields?: RouteDockLogFields | undefined
}

function makeLogger(): { logs: LogLine[]; logger: RouteDockLogger } {
  const logs: LogLine[] = []
  const logger: RouteDockLogger = (level, message, fields) => {
    logs.push({ level, message, fields })
  }
  return { logs, logger }
}

function baseRequest(
  overrides: Partial<RecordSessionSettlementRequest> = {},
): RecordSessionSettlementRequest {
  return {
    network: 'testnet' as const,
    payeeSecretKey: payeeKeypair.secret(),
    channelId: CHANNEL,
    payer: payerKeypair.publicKey(),
    amount: 5000n,
    voucherCount: 2,
    ...overrides,
  }
}

function signedVault(overrides: { vault?: string; signer?: Keypair } = {}) {
  const vault = overrides.vault ?? VAULT_A
  const binding = signSettlementVaultBinding(overrides.signer ?? payerKeypair, {
    network: 'testnet',
    channelId: CHANNEL,
    vault,
  })
  return { settlementVault: binding.vault, settlementVaultSignature: binding.signature }
}

describe('recordSessionSettlement — per-session vault resolution', () => {
  beforeEach(resetState)

  it('records on the vault-agent-signed session vault after simulating agent_pubkey and allowlist_sub_cap', async () => {
    state.allowlisted = new Set([VAULT_A])
    const { logs, logger } = makeLogger()

    const result = await recordSessionSettlement(
      baseRequest(signedVault()),
      { logger },
    )

    assert.equal(result.ok, true)
    assert.ok('txHash' in result && result.txHash, 'expected a settlement tx hash')
    assert.deepEqual(state.simCalls, [
      { contractId: VAULT_A, fn: 'agent_pubkey' },
      { contractId: VAULT_A, fn: 'allowlist_sub_cap' },
    ])
    assert.ok(state.preparedTx, 'a record transaction should have been prepared')
    const call = decodedInvoke(state.preparedTx)
    assert.equal(call.contractId, VAULT_A, 'record must target the session vault')
    assert.equal(call.fn, 'record_session_settlement')
    assert.deepEqual(call.args, [
      CHANNEL,
      payerKeypair.publicKey(),
      payeeKeypair.publicKey(),
      5000n,
      2,
    ])
    assert.equal(logs.filter((line) => line.level === 'error').length, 0)
  })

  it('produces no record transaction for an allowlisted vault signed by a key other than its agent key', async () => {
    const vaultAgentKeypair = Keypair.random()
    state.allowlisted = new Set([VAULT_A])
    state.vaultAgentKeys = new Map([[VAULT_A, vaultAgentKeypair]])
    const { logs, logger } = makeLogger()

    const result = await recordSessionSettlement(
      baseRequest({
        config: { contract: VAULT_B },
        ...signedVault({ signer: otherKeypair }),
      }),
      { logger },
    )

    assert.equal(result.ok, true)
    assert.ok('skipped' in result && result.skipped)
    assert.equal(state.rpcCreates, 1)
    assert.deepEqual(state.simCalls, [{ contractId: VAULT_A, fn: 'agent_pubkey' }])
    assert.equal(state.preparedTx, null)
    assert.equal(state.sentTx, null)
    const debug = logs.find((line) => line.level === 'debug')
    assert.match(String(debug?.fields?.reason), /not signed by the vault agent key/)
  })

  it('accepts a vault-agent signature when the vault agent key differs from the session payer', async () => {
    const vaultAgentKeypair = Keypair.random()
    state.allowlisted = new Set([VAULT_A])
    state.vaultAgentKeys = new Map([[VAULT_A, vaultAgentKeypair]])
    const { logger } = makeLogger()
    const binding = signSettlementVaultBinding(vaultAgentKeypair, {
      network: 'testnet',
      channelId: CHANNEL,
      vault: VAULT_A,
    })

    const result = await recordSessionSettlement(
      baseRequest({
        settlementVault: binding.vault,
        settlementVaultSignature: binding.signature,
      }),
      { logger },
    )

    assert.equal(result.ok, true)
    assert.ok('txHash' in result && result.txHash)
    assert.deepEqual(state.simCalls, [
      { contractId: VAULT_A, fn: 'agent_pubkey' },
      { contractId: VAULT_A, fn: 'allowlist_sub_cap' },
    ])
    assert.ok(state.preparedTx)
    assert.equal(decodedInvoke(state.preparedTx).args[1], payerKeypair.publicKey())
  })

  it('skips an unsigned session vault claim instead of falling back to the single-tenant override', async () => {
    state.allowlisted = new Set([VAULT_A])
    const { logs, logger } = makeLogger()

    const result = await recordSessionSettlement(
      baseRequest({ config: { contract: VAULT_B }, settlementVault: VAULT_A }),
      { logger },
    )

    assert.equal(result.ok, true)
    assert.ok('skipped' in result && result.skipped)
    assert.equal(state.rpcCreates, 0, 'an unsigned claim must not reach the RPC')
    assert.equal(state.preparedTx, null)
    const debug = logs.find((line) => line.level === 'debug')
    assert.match(String(debug?.fields?.reason), /not signed by the vault agent key/)
  })

  it('skips without sending when the provider payee is not allowlisted on the session vault', async () => {
    state.allowlisted = new Set<string>()
    const { logs, logger } = makeLogger()

    const result = await recordSessionSettlement(
      baseRequest(signedVault()),
      { logger },
    )

    assert.equal(result.ok, true)
    assert.ok('skipped' in result && result.skipped)
    assert.deepEqual(state.simCalls, [
      { contractId: VAULT_A, fn: 'agent_pubkey' },
      { contractId: VAULT_A, fn: 'allowlist_sub_cap' },
    ])
    assert.equal(state.preparedTx, null, 'no record transaction may be prepared')
    assert.equal(state.sentTx, null)
    const debug = logs.find((line) => line.level === 'debug')
    assert.match(String(debug?.fields?.reason), /not allowlisted/)
  })

  it('skips without RPC when no vault is named and no single-tenant override is configured', async () => {
    const { logs, logger } = makeLogger()

    const result = await recordSessionSettlement(baseRequest(), { logger })

    assert.equal(result.ok, true)
    assert.ok('skipped' in result && result.skipped)
    assert.equal(state.rpcCreates, 0)
    const debug = logs.find((line) => line.level === 'debug')
    assert.match(String(debug?.fields?.reason), /named no settlement vault/)
  })

  it('uses the single-tenant override when the session names no vault, without an allowlist simulation', async () => {
    state.allowlisted = new Set<string>()
    const { logger } = makeLogger()

    const result = await recordSessionSettlement(
      baseRequest({ config: { contract: VAULT_B } }),
      { logger },
    )

    assert.equal(result.ok, true)
    assert.equal(state.simCalls.length, 0, 'the override is operator config; no simulation required')
    assert.ok(state.preparedTx)
    assert.equal(decodedInvoke(state.preparedTx).contractId, VAULT_B)
  })

  it('prefers the vault-agent-signed session vault over the single-tenant override', async () => {
    state.allowlisted = new Set([VAULT_A])
    const { logger } = makeLogger()

    const result = await recordSessionSettlement(
      baseRequest({ config: { contract: VAULT_B }, ...signedVault() }),
      { logger },
    )

    assert.equal(result.ok, true)
    assert.ok(state.preparedTx)
    assert.equal(decodedInvoke(state.preparedTx).contractId, VAULT_A)
  })

  it('treats the vault SettlementAlreadyRecorded contract error (17) as success', async () => {
    state.allowlisted = new Set([VAULT_A])
    state.prepareError = 'HostError: Error(Contract, #17)'
    const { logs, logger } = makeLogger()
    const callbacks: string[] = []

    const result = await recordSessionSettlement(
      baseRequest(signedVault()),
      { logger, onCallbackError: (_err, name) => callbacks.push(name) },
    )

    assert.equal(result.ok, true)
    assert.ok('alreadyRecorded' in result && result.alreadyRecorded)
    assert.deepEqual(callbacks, [], 'already-recorded must not surface as a failure')
    assert.equal(logs.filter((line) => line.level === 'error').length, 0)
  })

  it('treats a sendTransaction ERROR carrying contract error 17 as success', async () => {
    state.allowlisted = new Set([VAULT_A])
    state.sendStatus = 'ERROR'
    state.sendError = {
      result: () => ({ switch: () => ({ name: 'Error(Contract, #17)' }) }),
    }
    const { logger } = makeLogger()
    const callbacks: string[] = []

    const result = await recordSessionSettlement(
      baseRequest(signedVault()),
      { logger, onCallbackError: (_err, name) => callbacks.push(name) },
    )

    assert.equal(result.ok, true)
    assert.ok('alreadyRecorded' in result && result.alreadyRecorded)
    assert.deepEqual(callbacks, [])
  })
})
