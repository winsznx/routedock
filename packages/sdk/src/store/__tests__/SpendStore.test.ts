import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  InMemorySpendStore,
  type DailySpend,
  type SpendStore,
} from '../SpendStore.js'

describe('InMemorySpendStore', () => {
  it('returns null before anything is written', async () => {
    const store = new InMemorySpendStore({ warn: false })
    assert.equal(await store.read(), null)
  })

  it('round-trips a written accumulator', async () => {
    const store = new InMemorySpendStore({ warn: false })
    const state: DailySpend = {
      date: '2026-06-26',
      totalMicros: '5000000',
      endpoints: { 'https://api.example.com': '2000000' },
    }
    await store.write(state)
    assert.deepEqual(await store.read(), state)
  })

  it('does not alias internal state (defensive copy)', async () => {
    const store = new InMemorySpendStore({ warn: false })
    const state: DailySpend = {
      date: '2026-06-26',
      totalMicros: '5000000',
      endpoints: { 'https://api.example.com': '2000000' },
    }
    await store.write(state)

    // Mutating the caller's object must not affect stored state.
    state.totalMicros = '9990000000'
    state.endpoints['https://api.example.com'] = '9990000000'
    const read = await store.read()
    assert.equal(read?.totalMicros, '5000000')
    assert.equal(read?.endpoints['https://api.example.com'], '2000000')

    // Mutating the returned object must not affect stored state.
    read!.totalMicros = '1230000000'
    read!.endpoints['https://api.example.com'] = '1230000000'
    const reread = await store.read()
    assert.equal(reread?.totalMicros, '5000000')
    assert.equal(reread?.endpoints['https://api.example.com'], '2000000')
  })

  it('emits a non-durability warning by default', () => {
    const original = console.warn
    const messages: string[] = []
    console.warn = (msg: string) => messages.push(msg)
    try {
      new InMemorySpendStore()
    } finally {
      console.warn = original
    }
    assert.equal(messages.length, 1)
    assert.match(messages[0]!, /not durable/i)
  })

  it('stays silent when warn is false', () => {
    const original = console.warn
    let called = false
    console.warn = () => {
      called = true
    }
    try {
      new InMemorySpendStore({ warn: false })
    } finally {
      console.warn = original
    }
    assert.equal(called, false)
  })

  it('satisfies the SpendStore interface', () => {
    const store: SpendStore = new InMemorySpendStore({ warn: false })
    assert.equal(typeof store.read, 'function')
    assert.equal(typeof store.write, 'function')
  })
})

describe('InMemorySpendStore — scopes (#763)', () => {
  const rec = (totalMicros: string): DailySpend => ({ date: '2026-06-26', totalMicros, endpoints: {} })

  it('keeps one accumulator per scope', async () => {
    const store = new InMemorySpendStore({ warn: false })
    await store.write(rec('1'), 'testnet:A:USDC')
    await store.write(rec('2'), 'mainnet:A:USDC')
    assert.equal((await store.read('testnet:A:USDC'))?.totalMicros, '1')
    assert.equal((await store.read('mainnet:A:USDC'))?.totalMicros, '2')
    assert.equal(await store.read('testnet:B:USDC'), null)
  })

  it('an unscoped read returns the sole record, and null when several scopes exist', async () => {
    const store = new InMemorySpendStore({ warn: false })
    await store.write(rec('1'), 'a')
    assert.equal((await store.read())?.totalMicros, '1')
    await store.write(rec('2'), 'b')
    assert.equal(await store.read(), null)
  })
})

describe('InMemorySpendStore.update() (#815)', () => {
  const rec = (totalMicros: string): DailySpend => ({
    date: '2026-06-26',
    totalMicros,
    endpoints: { 'https://api.example.com': totalMicros },
  })

  it('creates state from null, returns defensive copies, and accumulates sequentially across concurrent calls', async () => {
    const store = new InMemorySpendStore({ warn: false })
    const results = await Promise.all(
      [1n, 2n, 3n, 4n].map((delta) =>
        store.update((prev) => {
          const base = prev ? BigInt(prev.totalMicros) : 0n
          return {
            date: '2026-06-26',
            totalMicros: (base + delta).toString(),
            endpoints: {},
          }
        }, 'testnet:W1:USDC'),
      ),
    )

    assert.equal(results[3]?.totalMicros, '10')
    results[3]!.totalMicros = '999'
    assert.equal((await store.read('testnet:W1:USDC'))?.totalMicros, '10')
  })

  it('leaves state unchanged when fn returns undefined', async () => {
    const store = new InMemorySpendStore({ warn: false })
    assert.equal(await store.update(() => undefined, 's'), null)
    assert.equal(await store.read('s'), null)

    await store.write(rec('500'), 's')
    const res = await store.update((prev) => {
      assert.equal(prev?.totalMicros, '500')
      prev!.totalMicros = '999'
      return undefined
    }, 's')
    assert.equal(res?.totalMicros, '500')
    assert.equal((await store.read('s'))?.totalMicros, '500')
  })

  it('leaves state unchanged and propagates when fn throws', async () => {
    const store = new InMemorySpendStore({ warn: false })
    await store.write(rec('500'), 's')

    await assert.rejects(
      store.update((prev) => {
        prev!.totalMicros = '999'
        throw new Error('cap_exceeded')
      }, 's'),
      /cap_exceeded/,
    )

    assert.equal((await store.read('s'))?.totalMicros, '500')
  })
})
