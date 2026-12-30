import type { Method } from 'mppx'
import { withAccount } from './accountQueue.js'

/**
 * Queues the channel method's own on-chain submissions (the open and close
 * actions, which @stellar/mpp builds on the envelope signer's account) on that
 * account's lane, shared with every other settlement in the process (#834).
 * Vouchers submit nothing and skip the queue.
 */
export function queueChannelSubmissions(
  method: Method.AnyServer,
  network: string,
  envelopeSigner: string,
): Method.AnyServer {
  return {
    ...method,
    async verify(parameters: Parameters<Method.AnyServer['verify']>[0]) {
      const action = (parameters as { credential?: { payload?: { action?: unknown } } }).credential
        ?.payload?.action
      if (action === 'open' || action === 'close') {
        return withAccount(network, envelopeSigner, () => method.verify(parameters))
      }
      return method.verify(parameters)
    },
  } as Method.AnyServer
}
