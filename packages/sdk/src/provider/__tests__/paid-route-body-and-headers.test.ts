/**
 * #830: after a payment settles, the route must get its request body and keep
 * control of its response type, on every adapter.
 *
 * Each case runs a real HTTP round trip through the real adapter and real
 * mppx (Mppx.create, challenge HMAC, credential codec, receipt transport).
 * Only the on-chain `verify` step of the Stellar charge and channel methods is
 * stubbed, and it waits 150 ms first: an instant stub lets a drained body
 * race past the check and hide the bug.
 *
 * Runs in its own process because it mocks '@stellar/mpp/*' modules.
 */

import { mock, describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import express from 'express'
import Fastify from 'fastify'
import { Hono } from 'hono'
import { Keypair } from '@stellar/stellar-sdk'
import { Challenge, Credential, Receipt } from 'mppx'
import type { PaymentMode, RouteDockManifest } from '../../types.js'
import {
  manifestForOptions,
  TEST_ASSET_CONTRACT,
  TEST_CHANNEL_CONTRACT,
} from './helpers/manifestFixture.js'

const VERIFY_DELAY_MS = 150
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type ServerMethod = { verify: (...args: unknown[]) => Promise<unknown> } & Record<string, unknown>

/** Keeps the real method (schema, request hook) and swaps in a slow, always-valid verify. */
function slowVerify(method: ServerMethod, reference: () => string): ServerMethod {
  return {
    ...method,
    verify: async () => {
      await sleep(VERIFY_DELAY_MS)
      return Receipt.from({
        method: 'stellar',
        reference: reference(),
        status: 'success',
        timestamp: new Date().toISOString(),
      })
    },
  }
}

let chargeRef = 0
const actualCharge = await import('@stellar/mpp/charge/server')
const chargeStellar = Object.assign(
  (o: never) => slowVerify(actualCharge.stellar.charge(o) as never, () => `charge-tx-${++chargeRef}`),
  { charge: (o: never) => slowVerify(actualCharge.stellar.charge(o) as never, () => `charge-tx-${++chargeRef}`) },
)
mock.module('@stellar/mpp/charge/server', {
  namedExports: { ...actualCharge, stellar: chargeStellar },
})

const actualChannel = await import('@stellar/mpp/channel/server')
const channelStellar = Object.assign(
  (o: never) => slowVerify(actualChannel.stellar.channel(o) as never, () => 'voucher-ref'),
  { channel: (o: never) => slowVerify(actualChannel.stellar.channel(o) as never, () => 'voucher-ref') },
)
let closeCalls: Array<{ amount: bigint; signature: Uint8Array }> = []
mock.module('@stellar/mpp/channel/server', {
  namedExports: {
    ...actualChannel,
    stellar: channelStellar,
    close: async (opts: { amount: bigint; signature: Uint8Array }) => {
      closeCalls.push({ amount: opts.amount, signature: opts.signature })
      return 'mock-close-tx-hash'
    },
  },
})

const { routedock } = await import('../routedockMiddleware.js')
const { routedockFastify } = await import('../fastify.js')
const { routedockHono } = await import('../hono.js')

const payee = Keypair.random()
const commitment = Keypair.random()

type Mode = Extract<PaymentMode, 'mpp-charge' | 'mpp-session'>
type Adapter = 'express-before-parser' | 'express-after-parser' | 'fastify' | 'hono'
type SessionStore = NonNullable<Parameters<typeof routedock>[0]['sessionStore']>

function providerOptions(mode: Mode) {
  const pricing =
    mode === 'mpp-charge'
      ? { 'mpp-charge': '0.0008' }
      : { 'mpp-session': { rate: '0.0001', channelFactory: TEST_CHANNEL_CONTRACT } }
  const base = {
    modes: [mode] as PaymentMode[],
    pricing,
    asset: 'USDC',
    assetContract: TEST_ASSET_CONTRACT,
    payee: payee.publicKey(),
    network: 'testnet' as const,
    payeeSecretKey: payee.secret(),
    commitmentPublicKey: commitment.publicKey(),
    logger: () => {},
  }
  const manifest: RouteDockManifest = manifestForOptions({ ...base, name: 'Body Test Service' })
  return { ...base, manifest }
}

/** Reads a Node request stream to the end. */
async function readAll(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

const sha = (buf: Uint8Array) => createHash('sha256').update(buf).digest('hex')

/**
 * Every adapter serves the same routes:
 *   GET  /object  → JSON object
 *   POST /echo    → echoes the parsed JSON body
 *   GET  /csv     → sets its own text/csv type
 *   POST /raw     → hashes the unparsed body (octet-stream or multipart)
 */
async function startExpress(mode: Mode, parserFirst: boolean, sessionStore?: SessionStore): Promise<Server> {
  const app = express()
  const jsonOnly = express.json({ type: 'application/json' })
  if (parserFirst) app.use(jsonOnly)
  app.use(routedock({ ...providerOptions(mode), ...(sessionStore ? { sessionStore } : {}) }))
  if (!parserFirst) app.use(jsonOnly)
  app.get('/object', (_req, res) => { res.json({ ok: true }) })
  app.post('/echo', (req, res) => { res.json({ received: req.body ?? null }) })
  app.get('/csv', (_req, res) => { res.type('text/csv').send('a,b\n1,2\n') })
  app.post('/raw', async (req, res) => {
    const body = await readAll(req)
    res.json({ length: body.length, sha: sha(body) })
  })
  return listen(createServer(app))
}

async function startFastify(mode: Mode, sessionStore?: SessionStore): Promise<Server> {
  const app = Fastify()
  await app.register(
    routedockFastify({ ...providerOptions(mode), ...(sessionStore ? { sessionStore } : {}) }),
  )
  app.addContentTypeParser(
    ['application/octet-stream', 'multipart/form-data'],
    { parseAs: 'buffer' },
    (_req, body, done) => done(null, body),
  )
  app.get('/object', async () => ({ ok: true }))
  app.post('/echo', async (request) => ({ received: request.body ?? null }))
  app.get('/csv', async (_request, reply) => reply.type('text/csv').send('a,b\n1,2\n'))
  app.post('/raw', async (request) => {
    const body = request.body as Buffer
    return { length: body.length, sha: sha(body) }
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  return app.server
}

async function startHono(mode: Mode, sessionStore?: SessionStore): Promise<Server> {
  const app = new Hono()
  app.use('*', routedockHono({ ...providerOptions(mode), ...(sessionStore ? { sessionStore } : {}) }))
  app.get('/object', (c) => c.json({ ok: true }))
  app.post('/echo', async (c) => c.json({ received: await c.req.json() }))
  app.get('/csv', (c) => c.body('a,b\n1,2\n', 200, { 'Content-Type': 'text/csv' }))
  app.post('/raw', async (c) => {
    const body = new Uint8Array(await c.req.arrayBuffer())
    return c.json({ length: body.length, sha: sha(body) })
  })
  // Minimal Node → fetch bridge, so Hono runs behind the same HTTP client.
  // The body is read up front: a 402 never reads it, and a half-read body
  // left on a keep-alive socket would stall the next request on it.
  const server = createServer(async (req, res) => {
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
    const headers = new Headers()
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!)
    const body = hasBody ? await readAll(req) : undefined
    const request = new Request(`http://${req.headers.host}${req.url}`, {
      method: req.method!,
      headers,
      ...(body ? { body: new Uint8Array(body) } : {}),
    })
    const response = await app.fetch(request)
    const outHeaders: Record<string, string> = {}
    response.headers.forEach((v, k) => { outHeaders[k] = v })
    res.writeHead(response.status, outHeaders)
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  return listen(server)
}

function listen(server: Server): Promise<Server> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

function start(adapter: Adapter, mode: Mode, sessionStore?: SessionStore): Promise<Server> {
  switch (adapter) {
    case 'express-before-parser': return startExpress(mode, false, sessionStore)
    case 'express-after-parser': return startExpress(mode, true, sessionStore)
    case 'fastify': return startFastify(mode, sessionStore)
    case 'hono': return startHono(mode, sessionStore)
  }
}

function baseUrl(server: Server): string {
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

/** Copies a Buffer body into a plain Uint8Array, which fetch's types accept. */
function requestInit(init: { method: string; headers?: Record<string, string>; body?: Buffer | string }): RequestInit {
  return {
    method: init.method,
    ...(init.headers ? { headers: init.headers } : {}),
    ...(init.body !== undefined
      ? { body: typeof init.body === 'string' ? init.body : new Uint8Array(init.body) }
      : {}),
  }
}

/** Fails a request that hangs instead of letting the suite stall. */
const TIMEOUT_MS = 5_000

/**
 * Pays for one request the way a client does: send it, take the 402
 * challenge, answer with a credential, resend. Bodies are resent as given.
 */
async function paidFetch(
  url: string,
  mode: Mode,
  init: { method: string; headers?: Record<string, string>; body?: Buffer | string },
  reuseAuthorization?: string,
): Promise<{ res: Response; authorization: string }> {
  let authorization = reuseAuthorization
  if (!authorization) {
    const unpaid = await fetch(url, { ...requestInit(init), signal: AbortSignal.timeout(TIMEOUT_MS) })
    assert.equal(unpaid.status, 402, 'unpaid request should get a 402 challenge')
    await unpaid.arrayBuffer()
    const challenge = Challenge.fromResponse(unpaid)
    const payload =
      mode === 'mpp-charge'
        ? { type: 'hash', hash: randomBytes(32).toString('hex') }
        : { action: 'voucher', amount: '1000000', signature: randomBytes(64).toString('hex') }
    authorization = Credential.serialize(Credential.from({ challenge, payload }))
  }
  const res = await fetch(url, {
    ...requestInit(init),
    headers: { ...init.headers, authorization },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  return { res, authorization }
}

const ADAPTERS: Adapter[] = ['express-before-parser', 'express-after-parser', 'fastify', 'hono']
const MODES: Mode[] = ['mpp-charge', 'mpp-session']

for (const mode of MODES) {
  for (const adapter of ADAPTERS) {
    describe(`#830 ${adapter}, ${mode}`, () => {
      let server: Server
      let url: string
      let sessionStore: SessionStore | null = null
      before(async () => {
        sessionStore = mode === 'mpp-session' ? actualChannel.Store.memory() : null
        server = await start(adapter, mode, sessionStore ?? undefined)
        url = baseUrl(server)
      })
      after(async () => {
        server.closeAllConnections?.()
        await new Promise<void>((r) => server.close(() => r()))
      })

      it('a paid GET returning an object answers 200 application/json', async () => {
        const { res } = await paidFetch(`${url}/object`, mode, { method: 'GET' })
        const text = await res.text()
        assert.equal(res.status, 200, text)
        assert.match(res.headers.get('content-type') ?? '', /^application\/json/)
        assert.deepEqual(JSON.parse(text), { ok: true })
        if (mode === 'mpp-charge') {
          assert.ok(res.headers.get('payment-receipt'), 'Payment-Receipt header is sent')
        }
      })

      it('a paid POST reaches the route with its JSON body intact', async () => {
        const sent = { prompt: 'hello', n: 3 }
        const { res } = await paidFetch(`${url}/echo`, mode, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(sent),
        })
        const text = await res.text()
        assert.equal(res.status, 200, text)
        assert.match(res.headers.get('content-type') ?? '', /^application\/json/)
        assert.deepEqual(JSON.parse(text), { received: sent })
      })

      it('a route that sets its own content type keeps it', async () => {
        const { res } = await paidFetch(`${url}/csv`, mode, { method: 'GET' })
        assert.equal(res.status, 200)
        assert.match(res.headers.get('content-type') ?? '', /^text\/csv/)
        assert.equal(await res.text(), 'a,b\n1,2\n')
      })

      for (const [kind, contentType] of [
        ['raw stream', 'application/octet-stream'],
        ['multipart upload', 'multipart/form-data; boundary=xyz'],
      ] as const) {
        it(`a paid ${kind} POST reaches the route unchanged`, async () => {
          const body =
            kind === 'raw stream'
              ? randomBytes(256 * 1024)
              : Buffer.from(
                  '--xyz\r\nContent-Disposition: form-data; name="file"; filename="a.bin"\r\n' +
                    'Content-Type: application/octet-stream\r\n\r\n' +
                    randomBytes(4096).toString('base64') +
                    '\r\n--xyz--\r\n',
                )
          const { res } = await paidFetch(`${url}/raw`, mode, {
            method: 'POST',
            headers: { 'content-type': contentType },
            body,
          })
          const text = await res.text()
          assert.equal(res.status, 200, text)
          assert.deepEqual(JSON.parse(text), { length: body.length, sha: sha(body) })
        })
      }

      if (mode === 'mpp-charge') {
        it('an idempotent replay keeps the route content type', async () => {
          const first = await paidFetch(`${url}/object`, mode, { method: 'GET' })
          await first.res.text()
          assert.equal(first.res.status, 200)
          const replay = await paidFetch(`${url}/object`, mode, { method: 'GET' }, first.authorization)
          const text = await replay.res.text()
          assert.equal(replay.res.status, 200, text)
          assert.match(replay.res.headers.get('content-type') ?? '', /^application\/json/)
          assert.equal(
            replay.res.headers.get('payment-receipt'),
            first.res.headers.get('payment-receipt'),
            'the replay re-sends the original receipt',
          )
          assert.deepEqual(JSON.parse(text), { ok: true })
        })
      }

      if (mode === 'mpp-session' && adapter !== 'hono') {
        it('DELETE close reads the voucher from its body when verified state exists', async () => {
          await sessionStore!.put(`stellar:channel:cumulative:${TEST_CHANNEL_CONTRACT}`, {
            amount: '5000000',
          })
          await sessionStore!.put(`routedock:session:voucher:${TEST_CHANNEL_CONTRACT}`, {
            amount: '5000000',
            signature: 'ab'.repeat(64),
            payer: null,
            voucherCount: 1,
            sessionOpened: true,
          })
          closeCalls = []
          const res = await fetch(`${url}/echo`, {
            method: 'DELETE',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ amount: '6000000', signature: 'cd'.repeat(64) }),
            signal: AbortSignal.timeout(TIMEOUT_MS),
          })
          const text = await res.text()
          assert.equal(res.status, 200, text)
          assert.deepEqual(JSON.parse(text), { closeTxHash: 'mock-close-tx-hash' })
          assert.equal(closeCalls.length, 1)
          assert.equal(closeCalls[0]!.amount, 6000000n, 'the higher body amount must be read')
        })
      }
    })
  }
}

describe('#830 idempotency records', () => {
  it('a record written before the fix replays without its receipt Content-Type', async () => {
    const { filterReplayHeaders, pickPaymentHeaders } = await import('../internal/paymentHeaders.js')
    assert.deepEqual(
      filterReplayHeaders({
        'content-type': 'text/plain;charset=UTF-8',
        'Content-Length': '0',
        'payment-receipt': 'r',
        'X-Payment-Response': 'x',
      }),
      { 'payment-receipt': 'r', 'X-Payment-Response': 'x' },
    )
    assert.deepEqual(
      pickPaymentHeaders(new Headers({ 'content-type': 'text/plain', 'payment-receipt': 'r' })),
      { 'payment-receipt': 'r' },
    )
  })
})
