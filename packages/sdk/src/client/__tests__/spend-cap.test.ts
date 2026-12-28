/**
 * Tests for Issue #130: Local daily spend cap security fixes.
 *
 * Verifies:
 *   (a) Spend cap is checked BEFORE payment executes (pre-payment check)
 *   (b) Concurrent pay() calls are serialized via the spend mutex
 *   (c) MPP session voucher spend consults the cap
 *   (d) Rollback of reservation when payment fails
 *   (e) Endpoint caps are enforced
 *
 * Run with: pnpm --filter @routedock/routedock test
 */

import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import assert from 'node:assert/strict'
import { Keypair } from '@stellar/stellar-sdk'
import { RouteDockClient, usdcToMicros } from '../RouteDockClient.js'
import { InMemorySpendStore } from '../../store/SpendStore.js'
import { FileSpendStore } from '../../store/FileSpendStore.js'
import { RouteDockPolicyRejectError, RouteDockManifestError } from '../../errors.js'
import { signManifest } from '../../manifest/sign.js'
import type { RouteDockManifest, PaymentResult } from '../../types.js'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rmSync } from 'node:fs'

// ── Helpers ───────────────────────────────────────────────────────────────────

const PAYEE_KEYPAIR = Keypair.random()

function startTestServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((res) => server.close(() => res())),
      })
    })
  })
}

function makeManifest(
  opts: Partial<{
    modes: Array<'x402' | 'mpp-charge' | 'mpp-session'>
    mppChargeAmount: string
    sessionRate: string
  }> = {},
): { manifest: RouteDockManifest; url: string } {
  const modes = opts.modes ?? ['x402', 'mpp-charge']
  const pricing: RouteDockManifest['pricing'] = {}

  if (modes.includes('x402')) {
    pricing.x402 = { amount: '0.001', per: 'request', facilitator: 'https://channels.openzeppelin.com/x402/testnet' }
  }
  if (modes.includes('mpp-charge')) {
    pricing['mpp-charge'] = { amount: opts.mppChargeAmount ?? '0.0008', per: 'request' }
  }
  if (modes.includes('mpp-session')) {
    pricing['mpp-session'] = {
      rate: opts.sessionRate ?? '0.0001',
      per: 'voucher',
      channel_factory: 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH',
      min_deposit: '0.10',
      refund_waiting_period_ledgers: 17280,
    }
  }

  const manifest = signManifest({
    routedock: '1.0',
    name: 'Spend Cap Test Provider',
    description: 'Provider for spend cap tests',
    modes,
    network: 'testnet',
    asset: 'USDC',
    asset_contract: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
    payee: PAYEE_KEYPAIR.publicKey(),
    pricing,
    endpoints: { test: { method: 'GET', path: '/test' } },
    tags: ['test'],
  }, PAYEE_KEYPAIR.secret())

  return { manifest, url: `http://test-${Keypair.random().publicKey().slice(0, 8)}.example.com` }
}

function makeManifestHandler(manifest: RouteDockManifest) {
  return (req: IncomingMessage, res: ServerResponse) => {
    if (req.url === '/.well-known/routedock.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(manifest))
    } else {
      res.writeHead(404); res.end()
    }
  }
}

function stubTrustlineCache(client: RouteDockClient): void {
  const keypair = (client as any).keypair as Keypair
  const network = (client as any).network as string
  const cacheKey = `${network}:${keypair.publicKey()}:USDC`
  ;(RouteDockClient as any)._trustlineCache.set(cacheKey, {
    exists: true,
    expiresAt: Date.now() + 300_000,
  })
}

function fakeResult(mode: string, amount: string): PaymentResult {
  return {
    data: { ok: true },
    txHash: 'deadbeef',
    mode: mode as any,
    amount,
    timestamp: Date.now(),
  }
}

// ── Test 1: Spend cap is checked BEFORE payment executes ──────────────────────

{
  const { manifest } = makeManifest()
  const server = await startTestServer(makeManifestHandler(manifest))

  try {
    const store = new InMemorySpendStore({ warn: false })
    const client = new RouteDockClient({
      wallet: Keypair.random(),
      network: 'testnet',
      spendCap: { daily: '0.0015', asset: 'USDC' },
      spendStore: store,
    })
    stubTrustlineCache(client)

    let chargePayCalled = false
    ;(client as any).charge.pay = async () => { chargePayCalled = true; return fakeResult('mpp-charge', '0.0008') }

    // First call should succeed (0.0008 <= 0.0015)
    await client.pay(`${server.url}/test`)
    assert.equal(chargePayCalled, true, 'first pay() should execute')

    // Second call should also succeed (0.0008 + 0.0008 = 0.0016 > 0.0015)
    // With the fix, this should throw BEFORE charge.pay is called
    chargePayCalled = false
    let threw = false
    try {
      await client.pay(`${server.url}/test`)
    } catch (err) {
      threw = true
      assert.ok(err instanceof RouteDockPolicyRejectError)
    }
    assert.ok(threw, 'second pay() should throw when over cap')
    assert.equal(chargePayCalled, false, 'charge.pay must NOT be called when cap is exceeded')

    // Spend should only reflect the first successful payment
    const state = await store.read()
    assert.ok(state)
    assert.equal(state.totalMicros, '8000', 'only first payment should be recorded')

    console.log('✓ Test 1: Spend cap is checked BEFORE payment executes (no per-call drain)')
  } finally {
    await server.close()
  }
}

// ── Test 2: Concurrent pay() calls are serialized via mutex ────────────────────

{
  const { manifest } = makeManifest()
  const server = await startTestServer(makeManifestHandler(manifest))

  try {
    const store = new InMemorySpendStore({ warn: false })
    const client = new RouteDockClient({
      wallet: Keypair.random(),
      network: 'testnet',
      spendCap: { daily: '0.0015', asset: 'USDC' },
      spendStore: store,
    })
    stubTrustlineCache(client)

    let callOrder: number[] = []
    let counter = 0
    ;(client as any).charge.pay = async () => {
      const id = ++counter
      callOrder.push(id)
      await new Promise((r) => setTimeout(r, 5))
      return fakeResult('mpp-charge', '0.0008')
    }

    // Launch 3 concurrent pay() calls.
    // With a mutex, only 1 should succeed (0.0008 <= 0.0015),
    // the second should fail (0.0016 > 0.0015), and the third too.
    const results = await Promise.allSettled([
      client.pay(`${server.url}/test`),
      client.pay(`${server.url}/test`),
      client.pay(`${server.url}/test`),
    ])

    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')

    assert.ok(fulfilled.length >= 1, 'at least one concurrent call should succeed')
    assert.ok(rejected.length >= 1, 'at least one concurrent call should be rejected')

    // Spend should not exceed the cap
    const state = await store.read()
    assert.ok(state)
    const total = BigInt(state.totalMicros)
    assert.ok(total <= 15000n, `total spend ${total} should not exceed cap 15000`)

    console.log(`✓ Test 2: Concurrent pay() calls serialized — ${fulfilled.length} succeeded, ${rejected.length} rejected`)
  } finally {
    await server.close()
  }
}

// ── Test 3: Rollback on payment failure ───────────────────────────────────────

{
  const { manifest } = makeManifest()
  const server = await startTestServer(makeManifestHandler(manifest))

  try {
    const store = new InMemorySpendStore({ warn: false })
    const client = new RouteDockClient({
      wallet: Keypair.random(),
      network: 'testnet',
      spendCap: { daily: '0.002', asset: 'USDC' },
      spendStore: store,
    })
    stubTrustlineCache(client)

    // First call fails — should rollback
    ;(client as any).charge.pay = async () => {
      throw new Error('payment failed')
    }
    let threw = false
    try {
      await client.pay(`${server.url}/test`)
    } catch {
      threw = true
    }
    assert.ok(threw, 'first pay() should throw')

    // Spend should be rolled back to zero
    const stateAfterFail = await store.read()
    assert.ok(stateAfterFail)
    assert.equal(stateAfterFail.totalMicros, '0', 'spend should be rolled back after failure')

    // Second call succeeds — should work because spend was rolled back
    ;(client as any).charge.pay = async () => fakeResult('mpp-charge', '0.001')
    const result = await client.pay(`${server.url}/test`)
    assert.equal(result.amount, '0.001', 'second pay() should succeed after rollback')

    const stateAfterSuccess = await store.read()
    assert.ok(stateAfterSuccess)
    assert.equal(stateAfterSuccess.totalMicros, '8000', 'spend should reflect only the successful payment')

    console.log('✓ Test 3: Spend reservation is rolled back on payment failure')
  } finally {
    await server.close()
  }
}

// ── Test 4: Endpoint caps are enforced ────────────────────────────────────────

{
  const { manifest } = makeManifest()
  const server = await startTestServer(makeManifestHandler(manifest))

  try {
    const store = new InMemorySpendStore({ warn: false })
    const client = new RouteDockClient({
      wallet: Keypair.random(),
      network: 'testnet',
      spendCap: {
        daily: '1.00',
        asset: 'USDC',
        endpointCaps: { [server.url]: '0.0015' },
      },
      spendStore: store,
    })
    stubTrustlineCache(client)

    let chargePayCalled = false
    ;(client as any).charge.pay = async () => { chargePayCalled = true; return fakeResult('mpp-charge', '0.0008') }

    // First call succeeds (0.0008 <= 0.0015 endpoint cap)
    await client.pay(`${server.url}/test`)
    assert.equal(chargePayCalled, true)

    // Second call exceeds endpoint cap (0.0008 + 0.0008 = 0.0016 > 0.0015)
    chargePayCalled = false
    let threw = false
    try {
      await client.pay(`${server.url}/test`)
    } catch (err) {
      threw = true
      assert.ok(err instanceof RouteDockPolicyRejectError)
      assert.equal((err as RouteDockPolicyRejectError).reason, 'local_endpoint_cap_exceeded')
    }
    assert.ok(threw, 'should throw on endpoint cap exceeded')
    assert.equal(chargePayCalled, false, 'charge.pay must NOT be called when endpoint cap is exceeded')

    console.log('✓ Test 4: Endpoint caps are enforced independently of global cap')
  } finally {
    await server.close()
  }
}

// ── Test 4b: free x402 responses do not consume the spend cap ─────────────────

// #325 (regression of #139): pay() reserves the manifest price before dispatch,
// but an x402 route answering a plain 200 with no 402 challenge pays nothing and
// returns { txHash: null, amount: '0' }. That reservation must be released, or
// repeated free calls drain the local budget and eventually lock the client out.
{
  const { manifest } = makeManifest({ modes: ['x402'] })
  const server = await startTestServer(makeManifestHandler(manifest))

  try {
    const store = new InMemorySpendStore({ warn: false })
    const client = new RouteDockClient({
      wallet: Keypair.random(),
      network: 'testnet',
      spendCap: {
        daily: '0.0015',
        asset: 'USDC',
        endpointCaps: { [server.url]: '0.0015' },
      },
      spendStore: store,
    })
    stubTrustlineCache(client)

    // x402 price is 0.001 (10000 microUSDC); the cap is 0.0015, so a leaked
    // reservation fails the second call with RouteDockPolicyRejectError.
    ;(client as any).x402.pay = async () => ({
      data: { free: true },
      txHash: null,
      mode: 'x402',
      amount: '0',
      paid: false,
      timestamp: Date.now(),
    })

    for (let i = 0; i < 3; i++) {
      const result = await client.pay(`${server.url}/test`, { forceMode: 'x402' })
      assert.equal(result.amount, '0', 'free response should report amount 0')
    }

    const state = await store.read()
    assert.ok(state)
    assert.equal(state.totalMicros, '0', 'free responses must not consume the daily cap')
    assert.equal(
      state.endpoints[server.url],
      undefined,
      'free responses must not consume the endpoint cap',
    )

    console.log('✓ Test 4b: free x402 responses release their reservation')
  } finally {
    await server.close()
  }
}

// ── Test 4c: a paid x402 result still commits when the txHash is absent ───────

// The rollback above keys on `paid: false`. A facilitator may omit
// `X-Payment-Response`, leaving txHash null on a genuinely paid call, so the
// amount must still be recorded.
{
  const { manifest } = makeManifest({ modes: ['x402'] })
  const server = await startTestServer(makeManifestHandler(manifest))

  try {
    const store = new InMemorySpendStore({ warn: false })
    const client = new RouteDockClient({
      wallet: Keypair.random(),
      network: 'testnet',
      spendCap: { daily: '1.00', asset: 'USDC' },
      spendStore: store,
    })
    stubTrustlineCache(client)

    ;(client as any).x402.pay = async () => ({
      data: { ok: true },
      txHash: null,
      mode: 'x402',
      amount: '0.001',
      paid: true,
      timestamp: Date.now(),
    })

    await client.pay(`${server.url}/test`, { forceMode: 'x402' })

    const state = await store.read()
    assert.ok(state)
    assert.equal(state.totalMicros, '10000', 'paid x402 spend must be recorded without a txHash')

    console.log('✓ Test 4c: paid x402 spend is recorded even when txHash is absent')
  } finally {
    await server.close()
  }
}

// ── Test 4d: ten unchallenged mpp-charge 200s do not consume the spend cap ───

// #817: a 2xx with no 402 challenge returns amount '0' and paid: false. Even a
// Payment-Receipt header that sets txHash must not commit the manifest price.
{
  const { manifest } = makeManifest({ modes: ['mpp-charge'], mppChargeAmount: '0.0008' })
  const server = await startTestServer(makeManifestHandler(manifest))

  try {
    const store = new InMemorySpendStore({ warn: false })
    const client = new RouteDockClient({
      wallet: Keypair.random(),
      network: 'testnet',
      spendCap: { daily: '0.0015', asset: 'USDC' },
      spendStore: store,
    })
    stubTrustlineCache(client)

    ;(client as any).charge.pay = async () => ({
      data: { ok: true },
      txHash: 'free-receipt-tx',
      mode: 'mpp-charge',
      amount: '0',
      paid: false,
      timestamp: Date.now(),
    })

    for (let i = 0; i < 10; i++) {
      const result = await client.pay(`${server.url}/test`, { forceMode: 'mpp-charge' })
      assert.equal(result.amount, '0', 'unchallenged response should report amount 0')
      assert.equal(result.paid, false, 'unchallenged response should report paid false')
    }

    const status = await client.getSpendStatus()
    assert.equal(status.spentToday, '0', 'ten unchallenged mpp-charge 200s must not spend the cap')
    assert.equal((await store.read())?.endpoints[server.url], undefined)

    console.log('✓ Test 4d: unchallenged mpp-charge 200s release their reservation')
  } finally {
    await server.close()
  }
}

// ── Test 5: MPP session voucher spend consults the cap ────────────────────────

// Test 5a: RouteDockClient passes onSpend to MppSessionClient when spendCap is set
{
  const { manifest } = makeManifest({ modes: ['mpp-session'], sessionRate: '0.0001' })
  const server = await startTestServer(makeManifestHandler(manifest))

  try {
    const store = new InMemorySpendStore({ warn: false })
    const client = new RouteDockClient({
      wallet: Keypair.random(),
      network: 'testnet',
      spendCap: { daily: '0.001', asset: 'USDC' },
      commitmentSecret: Keypair.random().secret(),
      spendStore: store,
    })
    stubTrustlineCache(client)

    let onSpendPassed = false
    const origOpenSession = (client as any).session.openSession.bind((client as any).session)
    ;(client as any).session.openSession = async (url: string, manifest: any, secret: string, opts: any, onSpend?: any) => {
      onSpendPassed = onSpend !== undefined && typeof onSpend === 'function'
      return origOpenSession(url, manifest, secret, opts, onSpend)
    }

    const handle = await client.openSession(`${server.url}/stream`, { maxDurationMs: 0 })
    assert.ok(onSpendPassed, 'onSpend callback should be passed when spendCap is set')
    assert.equal(handle.channelId, manifest.pricing['mpp-session']!.channel_factory)

    console.log('✓ Test 5a: RouteDockClient passes onSpend to MppSessionClient when spendCap is set')
  } finally {
    await server.close()
  }
}

// Test 5b: _recordSessionSpend enforces cap (called by onSpend before each voucher)
{
  const store = new InMemorySpendStore({ warn: false })
  const client = new RouteDockClient({
    wallet: Keypair.random(),
    network: 'testnet',
    spendCap: { daily: '0.0005', asset: 'USDC' },
    spendStore: store,
  })

  // _recordSessionSpend is private; access via any for testing
  const record = (amount: string) => (client as any)._recordSessionSpend(amount, 'https://api.test.com', 'USDC') as Promise<void>

  // Record 5 vouchers at 0.0001 each (total 0.0005 — at cap)
  for (let i = 0; i < 5; i++) {
    await record('0.0001')
  }

  const state = await store.read()
  assert.ok(state)
  assert.equal(state.totalMicros, '5000', '5 vouchers at 0.0001 should equal 5000 microUSDC')

  // 6th voucher should exceed cap
  let threw = false
  try {
    await record('0.0001')
  } catch (err) {
    threw = true
    assert.ok(err instanceof RouteDockPolicyRejectError)
  }
  assert.ok(threw, '6th voucher should exceed daily cap')

  console.log('✓ Test 5b: Session voucher spend enforced via _recordSessionSpend')
}

// ── Test 6: No cap enforcement when spendCap is undefined ─────────────────────

{
  const { manifest } = makeManifest()
  const server = await startTestServer(makeManifestHandler(manifest))

  try {
    const client = new RouteDockClient({
      wallet: Keypair.random(),
      network: 'testnet',
      // No spendCap
    })
    stubTrustlineCache(client)

    let callCount = 0
    ;(client as any).charge.pay = async () => { callCount++; return fakeResult('mpp-charge', '0.0008') }

    // Should never throw when no cap is configured
    for (let i = 0; i < 10; i++) {
      await client.pay(`${server.url}/test`)
    }
    assert.equal(callCount, 10, 'all 10 calls should succeed without a spend cap')

    console.log('✓ Test 6: No cap enforcement when spendCap is undefined')
  } finally {
    await server.close()
  }
}

// ── Test 7: Rollback restores endpoint spend ──────────────────────────────────

{
  const { manifest } = makeManifest({ mppChargeAmount: '0.0003' })
  const server = await startTestServer(makeManifestHandler(manifest))

  try {
    const store = new InMemorySpendStore({ warn: false })
    const client = new RouteDockClient({
      wallet: Keypair.random(),
      network: 'testnet',
      spendCap: {
        daily: '1.00',
        asset: 'USDC',
        endpointCaps: { [server.url]: '0.001' },
      },
      spendStore: store,
    })
    stubTrustlineCache(client)

    // First call succeeds (0.0003 = 3000 microUSDC)
    ;(client as any).charge.pay = async () => fakeResult('mpp-charge', '0.0003')
    await client.pay(`${server.url}/test`)

    let state = await store.read()
    assert.ok(state)
    assert.equal(state.totalMicros, '3000')
    assert.equal(state.endpoints[server.url], '3000')

    // Second call fails — should rollback
    ;(client as any).charge.pay = async () => { throw new Error('payment failed') }
    try {
      await client.pay(`${server.url}/test`)
    } catch {}

    state = await store.read()
    assert.ok(state)
    assert.equal(state.totalMicros, '3000', 'total should be rolled back to pre-failure value')
    assert.equal(state.endpoints[server.url], '3000', 'endpoint spend should be rolled back')

    // Third call succeeds — endpoint cap still allows it (3000 + 3000 = 6000 < 10000)
    ;(client as any).charge.pay = async () => fakeResult('mpp-charge', '0.0003')
    await client.pay(`${server.url}/test`)

    state = await store.read()
    assert.ok(state)
    assert.equal(state.totalMicros, '6000', 'total should reflect first + third payment')
    assert.equal(state.endpoints[server.url], '6000', 'endpoint should reflect first + third payment')

    console.log('✓ Test 7: Rollback correctly restores both global and endpoint spend')
  } finally {
    await server.close()
  }
}

// ── Test 8: usdcToMicros precision ────────────────────────────────────────────

{
  assert.equal(usdcToMicros('1.00').toString(), '10000000')
  assert.equal(usdcToMicros('0.0000001').toString(), '1')
  assert.equal(usdcToMicros('0.0001').toString(), '1000')
  assert.equal(usdcToMicros('0.001').toString(), '10000')
  assert.equal(usdcToMicros('0.01').toString(), '100000')

  // 8 decimal places should throw
  let threw = false
  try {
    usdcToMicros('0.00000001')
  } catch {
    threw = true
  }
  assert.ok(threw, 'usdcToMicros should reject amounts with more than 7 decimal places')

  console.log('✓ Test 8: usdcToMicros handles precision correctly')
}

// ── Test 9: FileSpendStore durability ────────────────────────────────────────

{
  const tmpPath = join(tmpdir(), `routedock-test-spend-${Date.now()}.json`)
  try {
    const store = new FileSpendStore(tmpPath)
    assert.equal(await store.read(), null, 'non-existent store should return null')

    const state = {
      date: '2026-08-26',
      totalMicros: '5000000',
      endpoints: { 'https://api.example.com': '5000000' },
    }

    await store.write(state)

    // Second store reading the same file
    const store2 = new FileSpendStore(tmpPath)
    const readState = await store2.read()
    assert.ok(readState)
    assert.equal(readState.date, '2026-08-26')
    assert.equal(readState.totalMicros, '5000000')
    assert.equal(readState.endpoints['https://api.example.com'], '5000000')

    console.log('✓ Test 9: FileSpendStore persists and reads spend accumulator across instances')
  } finally {
    try {
      rmSync(tmpPath)
    } catch {}
  }
}

// ── Test 10: endpointCaps keys are normalized to origin (Issue #414) ──────────

{
  const { manifest } = makeManifest()
  const server = await startTestServer(makeManifestHandler(manifest))

  try {
    // A trailing slash must normalize to the same origin the runtime lookup
    // uses (new URL(url).origin), so the cap configured under that form is
    // still enforced end-to-end against a real request.
    const trailingSlashKey = `${server.url}/`

    const store = new InMemorySpendStore({ warn: false })
    const client = new RouteDockClient({
      wallet: Keypair.random(),
      network: 'testnet',
      spendCap: {
        daily: '1.00',
        asset: 'USDC',
        endpointCaps: { [trailingSlashKey]: '0.0015' },
      },
      spendStore: store,
    })
    stubTrustlineCache(client)
    ;(client as any).charge.pay = async () => fakeResult('mpp-charge', '0.0008')

    await client.pay(`${server.url}/test`)

    let threw = false
    try {
      await client.pay(`${server.url}/test`)
    } catch (err) {
      threw = true
      assert.ok(err instanceof RouteDockPolicyRejectError)
      assert.equal((err as RouteDockPolicyRejectError).reason, 'local_endpoint_cap_exceeded')
    }
    assert.ok(threw, `endpoint cap keyed "${trailingSlashKey}" should still be enforced against ${server.url}`)

    // An uppercase host and an explicit default port must normalize to the
    // same origin as their canonical form. server.url is a bare IP:port, so
    // uppercasing it proves nothing — instead, pair each variant against the
    // canonical "https://api.example.com" key and confirm the constructor
    // rejects the collision, which is only possible if the variant actually
    // normalized to that origin.
    for (const variant of ['https://API.example.com', 'https://api.example.com:443']) {
      assert.throws(
        () =>
          new RouteDockClient({
            wallet: Keypair.random(),
            network: 'testnet',
            spendCap: {
              daily: '1.00',
              asset: 'USDC',
              endpointCaps: { 'https://api.example.com': '0.10', [variant]: '0.20' },
            },
          }),
        (err: unknown) =>
          err instanceof RouteDockManifestError && err.message.includes('"https://api.example.com"'),
        `"${variant}" should normalize to the same origin as "https://api.example.com"`,
      )
    }

    console.log('✓ Test 10: endpointCaps keys normalize to origin (trailing slash, uppercase host, default port)')
  } finally {
    await server.close()
  }
}

// ── Test 11: invalid endpointCaps keys throw at construction ─────────────────

{
  const invalidUrlThrew = (() => {
    try {
      new RouteDockClient({
        wallet: Keypair.random(),
        network: 'testnet',
        spendCap: { daily: '1.00', asset: 'USDC', endpointCaps: { 'not a url': '0.10' } },
      })
      return false
    } catch (err) {
      return err instanceof RouteDockManifestError && (err as Error).message.includes('not a url')
    }
  })()
  assert.ok(invalidUrlThrew, 'an unparseable endpointCaps key should throw a typed error naming the key')

  const pathThrew = (() => {
    try {
      new RouteDockClient({
        wallet: Keypair.random(),
        network: 'testnet',
        spendCap: {
          daily: '1.00',
          asset: 'USDC',
          endpointCaps: { 'https://api.example.com/price': '0.10' },
        },
      })
      return false
    } catch (err) {
      return err instanceof RouteDockManifestError
    }
  })()
  assert.ok(pathThrew, 'an endpointCaps key with a path should throw')

  const duplicateThrew = (() => {
    try {
      new RouteDockClient({
        wallet: Keypair.random(),
        network: 'testnet',
        spendCap: {
          daily: '1.00',
          asset: 'USDC',
          endpointCaps: {
            'https://api.example.com': '0.10',
            'https://API.example.com/': '0.20',
          },
        },
      })
      return false
    } catch (err) {
      return err instanceof RouteDockManifestError
    }
  })()
  assert.ok(duplicateThrew, 'two endpointCaps keys normalizing to the same origin should throw')

  console.log('✓ Test 11: invalid or ambiguous endpointCaps keys throw a typed config error')
}

// ── Test 12: Two clients sharing one InMemorySpendStore enforce cap atomically (#815)

{
  const { manifest } = makeManifest({ modes: ['mpp-charge'], mppChargeAmount: '0.60' })
  const server = await startTestServer(makeManifestHandler(manifest))

  try {
    const sharedWallet = Keypair.random()
    const sharedStore = new InMemorySpendStore({ warn: false })
    const clientA = new RouteDockClient({
      wallet: sharedWallet,
      network: 'testnet',
      spendCap: { daily: '1.00', asset: 'USDC' },
      spendStore: sharedStore,
    })
    const clientB = new RouteDockClient({
      wallet: sharedWallet,
      network: 'testnet',
      spendCap: { daily: '1.00', asset: 'USDC' },
      spendStore: sharedStore,
    })
    stubTrustlineCache(clientA)
    stubTrustlineCache(clientB)
    ;(clientA as any).charge.pay = async () => fakeResult('mpp-charge', '0.60')
    ;(clientB as any).charge.pay = async () => fakeResult('mpp-charge', '0.60')

    const results = await Promise.allSettled([
      clientA.pay(`${server.url}/test`),
      clientB.pay(`${server.url}/test`),
    ])

    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')

    assert.equal(fulfilled.length, 1, 'exactly one concurrent 0.60 payment should fit under 1.00 cap')
    assert.equal(rejected.length, 1, 'the second concurrent 0.60 payment must be rejected')
    assert.ok(rejected[0]!.reason instanceof RouteDockPolicyRejectError)
    assert.equal((rejected[0]!.reason as RouteDockPolicyRejectError).reason, 'local_daily_cap_exceeded')

    const state = await sharedStore.read()
    assert.ok(state)
    assert.equal(state.totalMicros, '6000000', 'shared store must record only the winning 0.60 payment')

    console.log('✓ Test 12: Concurrent pay() across two clients sharing InMemorySpendStore enforces cap atomically')
  } finally {
    await server.close()
  }
}

console.log('\nAll spend-cap tests passed.')

