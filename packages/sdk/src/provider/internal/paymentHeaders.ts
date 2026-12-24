/**
 * Response headers a payment layer is allowed to add to the route's reply.
 *
 * mppx's HTTP transport attaches its receipt as `Payment-Receipt`
 * (mppx/server Transport.http().respondReceipt). Everything else on the
 * receipt Response belongs to the placeholder body it was built from, most
 * notably `content-type: text/plain;charset=UTF-8`, and must never reach the
 * route: Fastify refuses to serialize an object once a type is set, and
 * Express sends `res.json()` as text/plain (#830).
 */
const PAYMENT_RESPONSE_HEADERS: readonly string[] = ['payment-receipt']

/** Picks the payment headers out of a receipt Response, lower-cased. */
export function pickPaymentHeaders(headers: Headers): Record<string, string> {
  const picked: Record<string, string> = {}
  for (const name of PAYMENT_RESPONSE_HEADERS) {
    const value = headers.get(name)
    if (value !== null) picked[name] = value
  }
  return picked
}

/**
 * Headers that describe the response body. They belong to the route, never to
 * the payment layer, so a replay never re-applies them.
 */
const BODY_HEADERS: readonly string[] = [
  'content-type',
  'content-length',
  'content-encoding',
  'transfer-encoding',
]

/**
 * Filters headers from an idempotency record before they are re-applied on a
 * replay. Records written before #830 can still carry the receipt's
 * Content-Type, so the body headers are dropped on read as well; any other
 * recorded header is replayed as it was stored.
 */
export function filterReplayHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  const filtered: Record<string, string> = {}
  if (!headers) return filtered
  for (const [name, value] of Object.entries(headers)) {
    if (!BODY_HEADERS.includes(name.toLowerCase())) filtered[name] = value
  }
  return filtered
}
