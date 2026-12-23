/**
 * Matches the "channel already closed" wording mapped in mppCompatibility and
 * returned by @stellar/mpp when close() hits a channel that is already closed
 * on-chain. Kept in its own module so handler tests that mock mppCompatibility
 * do not need to stub this helper.
 */
export const CHANNEL_ALREADY_CLOSED_PATTERN = /channel has been closed|channel is closed|already closed|finalized/i

export function formatChannelError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    const serialized = JSON.stringify(error)
    return serialized === undefined ? String(error) : serialized
  } catch {
    return String(error)
  }
}

/** True when a channel close failed because the channel is already closed. */
export function isChannelAlreadyClosedError(error: unknown): boolean {
  return CHANNEL_ALREADY_CLOSED_PATTERN.test(formatChannelError(error))
}
