/**
 * Shared detection for "the channel is already closed on-chain" close errors.
 *
 * Both providers (the DELETE close path) and the SessionReconciler have to tell
 * a close that failed because the channel was already settled apart from a
 * genuine close failure, and must agree on the wording: an idempotent retry is
 * a success (or a terminal 409), never a 500 (#819).
 */

/** Matches the "channel already closed" wording mapped in mppCompatibility. */
export const ALREADY_CLOSED_PATTERN =
  /channel has been closed|channel is closed|already closed|finalized/i

/**
 * True when `err` (a channelClose rejection) means the channel was already
 * closed on-chain, so a retry can never succeed.
 */
export function isChannelAlreadyClosed(err: unknown): boolean {
  const message =
    err instanceof Error ? err.message : typeof err === 'string' ? err : String(err)
  return ALREADY_CLOSED_PATTERN.test(message)
}
