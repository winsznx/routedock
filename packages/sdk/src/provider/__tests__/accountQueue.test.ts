import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  DEFAULT_HOLD_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  SettlementBusyError,
  settlementAttemptWindow,
  withAccount,
  withAnyAccount,
} from '../internal/accountQueue.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A run that records how many runs overlap on each address. */
function tracker() {
  const active = new Map<string, number>()
  const maxActive = new Map<string, number>()
  const order: string[] = []
  return {
    order,
    maxActive,
    run: (label: string, ms: number) => async (address: string) => {
      const now = (active.get(address) ?? 0) + 1
      active.set(address, now)
      maxActive.set(address, Math.max(maxActive.get(address) ?? 0, now))
      order.push(`${label}@${address}`)
      await sleep(ms)
      active.set(address, active.get(address)! - 1)
      return label
    },
  }
}

describe('accountQueue', () => {
  it('never overlaps two runs on one account, and serves them in arrival order', async () => {
    const account = randomUUID()
    const t = tracker()
    const results = await Promise.all(
      ['a', 'b', 'c', 'd'].map((label) => withAnyAccount('testnet', [account], t.run(label, 20))),
    )
    assert.deepEqual(results, ['a', 'b', 'c', 'd'])
    assert.equal(t.maxActive.get(account), 1)
    assert.deepEqual(t.order, ['a', 'b', 'c', 'd'].map((l) => `${l}@${account}`))
  })

  it('spreads runs over free accounts', async () => {
    const accounts = [randomUUID(), randomUUID(), randomUUID()]
    const t = tracker()
    const started = Date.now()
    await Promise.all([1, 2, 3].map((n) => withAnyAccount('testnet', accounts, t.run(String(n), 100))))
    assert.ok(Date.now() - started < 250, 'three runs on three accounts ran in parallel')
    for (const account of accounts) assert.equal(t.maxActive.get(account), 1)
  })

  it('keys lanes by network as well as address', async () => {
    const account = randomUUID()
    const started = Date.now()
    await Promise.all([
      withAccount('testnet', account, () => sleep(100)),
      withAccount('mainnet', account, () => sleep(100)),
    ])
    assert.ok(Date.now() - started < 180)
  })

  it('releases the lane when a run throws', async () => {
    const account = randomUUID()
    await assert.rejects(withAccount('testnet', account, async () => { throw new Error('boom') }), /boom/)
    assert.equal(await withAccount('testnet', account, async () => 'next'), 'next')
  })

  it('hands the lane on when a run exceeds the hold timeout', async () => {
    const account = randomUUID()
    void withAccount('testnet', account, () => new Promise(() => {}), { holdTimeoutMs: 50 })
    const started = Date.now()
    assert.equal(await withAccount('testnet', account, async () => 'next'), 'next')
    assert.ok(Date.now() - started < 500)
  })

  it('throws SettlementBusyError after the wait timeout', async () => {
    const account = randomUUID()
    const holder = withAccount('testnet', account, () => sleep(200))
    await assert.rejects(
      withAccount('testnet', account, async () => 'late', { waitTimeoutMs: 30 }),
      (err: unknown) => err instanceof SettlementBusyError && err.retryAfterSeconds > 0,
    )
    await holder
    // The timed-out waiter left the queue: the lane is free again.
    assert.equal(await withAccount('testnet', account, async () => 'free', { waitTimeoutMs: 30 }), 'free')
  })

  it('shares one wait budget between the attempts of a settlement', async () => {
    const next = settlementAttemptWindow({ waitTimeoutMs: 60, holdTimeoutMs: 10 })
    assert.deepEqual(next(), { waitTimeoutMs: 60, holdTimeoutMs: 10 })
    await sleep(20)
    const second = next()
    assert.ok(second && second.waitTimeoutMs < 60, 'a retry only gets what is left')
    await sleep(60)
    assert.equal(next(), null, 'no attempt starts once the budget is spent')
  })

  it('finishes a settlement within the 120 s settlement claim TTL', () => {
    assert.ok(DEFAULT_WAIT_TIMEOUT_MS + DEFAULT_HOLD_TIMEOUT_MS < 120_000)
  })
})
