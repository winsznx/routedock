import type { IncomingMessage, ServerResponse } from 'node:http'

/**
 * Builds the fetch `Request` mppx verifies a payment against, without the body.
 *
 * mppx's own `Request.fromNodeListener` wraps the Node request in a
 * ReadableStream whose `start` attaches a `data` listener, which switches the
 * stream into flowing mode at once. The body then drains while the payment is
 * verified, and the app's parser (express.json(), Fastify's content parser,
 * multer, a raw stream reader) finds nothing, or waits forever (#830).
 *
 * Payment verification reads only the method, URL and headers: the HTTP
 * transport takes the credential from `Authorization`, and any digest is
 * bound by the challenge HMAC, not recomputed from the body. So the request
 * is built without one and the Node stream is left untouched for the route.
 * The signal aborts when the response closes before it finished, matching
 * mppx's own conversion.
 */
export function toBodylessFetchRequest(req: IncomingMessage, res: ServerResponse): Request {
  const controller = new AbortController()
  const onClose = () => {
    if (!res.writableFinished) controller.abort()
  }
  res.once('close', onClose)

  const headers = new Headers()
  const raw = req.rawHeaders
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i]!
    if (name.startsWith(':')) continue
    headers.append(name, raw[i + 1]!)
  }

  const encrypted = 'encrypted' in req.socket && (req.socket as { encrypted?: boolean }).encrypted
  const protocol = encrypted ? 'https:' : 'http:'
  const authority = req.headers[':authority']
  const host =
    headers.get('host') ?? (typeof authority === 'string' ? authority : undefined) ?? 'localhost'

  return new Request(new URL(normalizeRequestTarget(req.url), `${protocol}//${host}`), {
    method: req.method ?? 'GET',
    headers,
    signal: controller.signal,
  })
}

/** Keeps only path and query of an absolute-form target, as mppx does. */
function normalizeRequestTarget(url: string | undefined): string {
  if (!url) return '/'
  try {
    const absolute = new URL(url)
    if (absolute.protocol === 'http:' || absolute.protocol === 'https:') {
      return `${absolute.pathname}${absolute.search}`
    }
  } catch {
    // origin-form target ("/path?x"), used as is
  }
  return url
}

/** Largest close body read when no parser ran first; a close carries two short fields. */
const MAX_CLOSE_BODY_BYTES = 64 * 1024

/**
 * Returns the parsed JSON body of a request the payment layer answers itself
 * (the mpp-session DELETE close). Uses `req.body` when a parser already ran
 * (express.json() mounted first); otherwise reads the untouched stream, which
 * is the normal case for Fastify (its onRequest hook runs before parsing) and
 * for Express with routedock() mounted before express.json(). Resolves to
 * undefined when there is no JSON body or it does not parse.
 */
export async function readJsonBodyOnce(req: IncomingMessage): Promise<unknown> {
  const parsed = (req as IncomingMessage & { body?: unknown }).body
  if (parsed !== undefined) return parsed
  if (req.readableEnded || req.readableFlowing) return undefined
  const contentLength = req.headers['content-length']
  const hasBody =
    (contentLength !== undefined && contentLength !== '0') || req.headers['transfer-encoding'] !== undefined
  if (!hasBody) return undefined
  const contentType = req.headers['content-type'] ?? ''
  if (!/\bjson\b/i.test(contentType)) return undefined

  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of req as AsyncIterable<Buffer | string>) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      size += buf.length
      if (size > MAX_CLOSE_BODY_BYTES) return undefined
      chunks.push(buf)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    return undefined
  }
}
