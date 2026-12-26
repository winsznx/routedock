import type { rpc } from '@stellar/stellar-sdk'
import type { Network } from '../../network.js'

const RPC_URLS: Record<Network, string> = {
  testnet: 'https://soroban-testnet.stellar.org',
  mainnet: 'https://soroban.stellar.org',
}

const MPP_NETWORK: Record<Network, 'stellar:testnet' | 'stellar:pubnet'> = {
  testnet: 'stellar:testnet',
  mainnet: 'stellar:pubnet',
}

/** What the channel contract shows happened to a channel that is already closed. */
export interface ClosedChannelObservation {
  /** `settled` when the recipient withdrew funds; `refunded` when the funder reclaimed the deposit. */
  outcome: 'settled' | 'refunded'
  /** Total stroops the contract paid to the recipient, when known. */
  withdrawn?: bigint
  /** Transaction hash that settled the channel, when it can be found. */
  txHash?: string | null
}

export interface ClosedChannelReadContext {
  channelId: string
  network: Network
  payee: string
  expectedAmount: bigint
}

export type ClosedChannelReader = (
  context: ClosedChannelReadContext,
) => Promise<ClosedChannelObservation>

/**
 * Inspect an already-closed channel through the same Soroban RPC `close()` uses.
 *
 * The one-way-channel contract drains its balance both when the payee closes
 * and when the funder refunds after the waiting period, so `balance == 0` alone
 * cannot tell them apart. Read `withdrawn()` instead: a positive amount means
 * the payee was paid; zero means the deposit went back to the funder. The
 * settlement tx hash is then looked up in the contract's `withdraw` events on a
 * best-effort basis because RPC event retention can expire before the
 * reconciler runs.
 */
export async function readClosedChannel(
  context: ClosedChannelReadContext,
): Promise<ClosedChannelObservation> {
  const { channelId, network, payee } = context
  const { getChannelState } = await import('@stellar/mpp/channel/server')
  const state = await getChannelState({
    channel: channelId,
    network: MPP_NETWORK[network],
    sourceAccount: payee,
  })
  if (state.to !== payee) {
    throw new Error(`Channel ${channelId} pays ${state.to}, not ${payee}`)
  }
  if (state.closeEffectiveAtLedger === null) {
    throw new Error(`Channel ${channelId} has no close effective ledger`)
  }

  const { BASE_FEE, Contract, Networks, TransactionBuilder, rpc: rpcMod, scValToNative } =
    await import('@stellar/stellar-sdk')
  const server = new rpcMod.Server(RPC_URLS[network])
  const source = await server.getAccount(payee)
  const passphrase = network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: passphrase })
    .addOperation(new Contract(channelId).call('withdrawn'))
    .setTimeout(30)
    .build()
  const simulation = await server.simulateTransaction(tx)
  if (rpcMod.Api.isSimulationError(simulation)) {
    throw new Error(`withdrawn() simulation failed: ${simulation.error}`)
  }
  const retval = simulation.result?.retval
  if (!retval) {
    throw new Error('withdrawn() simulation returned no value')
  }
  const nativeWithdrawn = scValToNative(retval)
  const withdrawn =
    typeof nativeWithdrawn === 'bigint' ? nativeWithdrawn : BigInt(String(nativeWithdrawn))

  if (withdrawn > 0n) {
    const startLedger = Math.max(1, state.closeEffectiveAtLedger - state.refundWaitingPeriod)
    const txHash = await findLatestWithdrawalTx(server, channelId, payee, startLedger)
    return { outcome: 'settled', withdrawn, txHash }
  }
  if (state.balance > 0n) {
    throw new Error(
      `Channel ${channelId} is closed with nothing withdrawn and ${state.balance} stroops still held`,
    )
  }
  return { outcome: 'refunded', withdrawn }
}

async function findLatestWithdrawalTx(
  server: rpc.Server,
  channelId: string,
  payee: string,
  startLedger: number,
): Promise<string | null> {
  const { scValToNative } = await import('@stellar/stellar-sdk')
  const decode = (value: Parameters<typeof scValToNative>[0]): unknown => {
    try {
      return scValToNative(value)
    } catch {
      return undefined
    }
  }

  let cursor: string | undefined
  let txHash: string | null = null
  try {
    for (let page = 0; page < 20; page++) {
      const filters = [{ type: 'contract' as const, contractIds: [channelId], topics: [['*']] }]
      const request: rpc.Api.GetEventsRequest = cursor
        ? { filters, cursor }
        : { filters, startLedger }
      const response = await server.getEvents(request)
      for (const event of response.events) {
        const firstTopic = event.topic[0]
        if (!firstTopic || decode(firstTopic) !== 'withdraw') continue
        const data = decode(event.value)
        if (typeof data !== 'object' || data === null) continue
        const fields = data as Record<string, unknown>
        if (String(fields.to) !== payee) continue
        const amount =
          typeof fields.amount === 'bigint' ? fields.amount : BigInt(String(fields.amount ?? 0))
        if (amount > 0n) txHash = event.txHash
      }
      if (!response.cursor || response.cursor === cursor) break
      cursor = response.cursor
    }
  } catch {
    return txHash
  }
  return txHash
}
