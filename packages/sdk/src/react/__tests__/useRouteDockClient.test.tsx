import { describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
GlobalRegistrator.register()
import * as RTL from '@testing-library/react'
const { renderHook } = RTL
import { Keypair } from '@stellar/stellar-sdk'
import { useRouteDockClient } from '../useRouteDockClient.js'
import { RouteDockClient, type RouteDockClientConfig, type VaultConfig } from '../../client/RouteDockClient.js'
import { signManifest } from '../../manifest/sign.js'
import { RouteDockPolicyRejectError, RouteDockSignatureError } from '../../errors.js'
import { InMemorySpendStore } from '../../store/SpendStore.js'
import type { RouteDockManifest } from '../../types.js'

const wallet = Keypair.random().secret()

function makeSignedManifest(signer: Keypair, amount = '0.001'): RouteDockManifest {
  return signManifest(
    {
      routedock: '1.0',
      name: 'Test Provider',
      description: 'Manifest used by useRouteDockClient tests',
      modes: ['x402'],
      network: 'testnet',
      asset: 'USDC',
      asset_contract: 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
      payee: signer.publicKey(),
      pricing: { x402: { amount, per: 'request', facilitator: 'https://facilitator.example' } },
      endpoints: { price: { method: 'GET', path: '/price' } },
      tags: ['test'],
    },
    signer.secret(),
  )
}

function stubTrustlineCache(secret: string): void {
  const pubkey = Keypair.fromSecret(secret).publicKey()
  const cacheKey = `testnet:${pubkey}:USDC`
  ;(RouteDockClient as unknown as { _trustlineCache: Map<string, { exists: true; expiresAt: number }> })._trustlineCache.set(
    cacheKey,
    { exists: true, expiresAt: Date.now() + 300_000 },
  )
}

function renderWith(initial: RouteDockClientConfig) {
  return renderHook(({ config }: { config: RouteDockClientConfig }) => useRouteDockClient(config), {
    initialProps: { config: initial },
  })
}

function baseConfig(): RouteDockClientConfig {
  return { wallet, network: 'testnet' }
}

describe('useRouteDockClient', () => {
  it('returns a memoized RouteDockClient instance', () => {
    const { result, rerender } = renderHook(() =>
      useRouteDockClient({ wallet, network: 'testnet' }),
    )
    const first = result.current

    rerender()

    assert.ok(first instanceof RouteDockClient)
    assert.equal(result.current, first, 'identity is stable across rerenders')
  })

  it('rebuilds when wallet changes', () => {
    const a = Keypair.random().secret()
    const b = Keypair.random().secret()
    const { result, rerender } = renderHook(
      ({ secret }: { secret: string }) =>
        useRouteDockClient({ wallet: secret, network: 'testnet' }),
      { initialProps: { secret: a } },
    )
    const first = result.current

    rerender({ secret: b })

    assert.notEqual(result.current, first)
  })

  it('keeps the same client for a structurally equal config with new object identities', () => {
    const payee = Keypair.random().publicKey()
    const { result, rerender } = renderWith({
      ...baseConfig(),
      spendCap: {
        daily: '1.00',
        asset: 'USDC',
        endpointCaps: {
          'https://api.example.com': '0.10',
          'https://b.example.com': '0.20',
        },
      },
      retryPolicy: { maxAttempts: 4, baseDelayMs: 250, maxDelayMs: 30_000 },
      expectedPayee: payee,
    })
    const first = result.current

    rerender({
      config: {
        ...baseConfig(),
        spendCap: {
          daily: '1.00',
          asset: 'USDC',
          endpointCaps: {
            'https://B.example.com/': '0.20',
            'https://api.example.com:443': '0.10',
          },
        },
        retryPolicy: { maxAttempts: 4, baseDelayMs: 250, maxDelayMs: 30_000 },
        expectedPayee: payee,
      },
    })

    assert.equal(result.current, first)
  })

  it('rebuilds when network changes', () => {
    const { result, rerender } = renderWith(baseConfig())
    const first = result.current

    rerender({ config: { ...baseConfig(), network: 'mainnet' } })

    assert.notEqual(result.current, first)
  })

  it('rebuilds when spendCap daily changes', () => {
    const { result, rerender } = renderWith({
      ...baseConfig(),
      spendCap: { daily: '1.00', asset: 'USDC' },
    })
    const first = result.current

    rerender({ config: { ...baseConfig(), spendCap: { daily: '2.00', asset: 'USDC' } } })
    const second = result.current
    assert.notEqual(second, first)

    rerender({ config: { ...baseConfig(), spendCap: { daily: '2.00', asset: 'USDC' } } })
    assert.equal(result.current, second)
  })

  it('rebuilds when spendCap.endpointCaps is added or changed', async () => {
    const signer = Keypair.random()
    const signed = makeSignedManifest(signer, '0.25')
    const origin = `https://cap-${signer.publicKey().slice(0, 8).toLowerCase()}.example`
    const spendStore = new InMemorySpendStore({ warn: false })
    stubTrustlineCache(wallet)
    const fetchMock = mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response(JSON.stringify(signed), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )

    try {
      const { result, rerender } = renderWith({
        ...baseConfig(),
        spendStore,
        spendCap: { daily: '1.00', asset: 'USDC' },
      })
      const first = result.current

      rerender({
        config: {
          ...baseConfig(),
          spendStore,
          spendCap: {
            daily: '1.00',
            asset: 'USDC',
            endpointCaps: { [origin]: '0.10' },
          },
        },
      })
      assert.notEqual(result.current, first)

      const capped = result.current
      rerender({
        config: {
          ...baseConfig(),
          spendStore,
          spendCap: {
            daily: '1.00',
            asset: 'USDC',
            endpointCaps: { [origin]: '0.20' },
          },
        },
      })
      assert.notEqual(result.current, capped)

      await assert.rejects(
        result.current.pay(`${origin}/price`),
        (err: unknown) =>
          err instanceof RouteDockPolicyRejectError && err.reason === 'local_endpoint_cap_exceeded',
      )
    } finally {
      fetchMock.mock.restore()
    }
  })

  it('rebuilds when commitmentSecret changes', () => {
    const { result, rerender } = renderWith({ ...baseConfig(), commitmentSecret: Keypair.random().secret() })
    const first = result.current

    rerender({ config: { ...baseConfig(), commitmentSecret: Keypair.random().secret() } })

    assert.notEqual(result.current, first)
  })

  it('rebuilds when any retryPolicy scalar changes', () => {
    const { result, rerender } = renderWith({
      ...baseConfig(),
      retryPolicy: { maxAttempts: 4, baseDelayMs: 250, maxDelayMs: 30_000 },
    })
    const first = result.current

    rerender({
      config: { ...baseConfig(), retryPolicy: { maxAttempts: 5, baseDelayMs: 250, maxDelayMs: 30_000 } },
    })
    const afterAttempts = result.current
    assert.notEqual(afterAttempts, first)

    rerender({
      config: { ...baseConfig(), retryPolicy: { maxAttempts: 5, baseDelayMs: 300, maxDelayMs: 30_000 } },
    })
    const afterBaseDelay = result.current
    assert.notEqual(afterBaseDelay, afterAttempts)

    rerender({
      config: { ...baseConfig(), retryPolicy: { maxAttempts: 5, baseDelayMs: 300, maxDelayMs: 40_000 } },
    })
    assert.notEqual(result.current, afterBaseDelay)
  })

  it('rebuilds when retryPolicy callbacks change identity', () => {
    const onRetryA = () => {}
    const onRetryB = () => {}
    const loggerA = () => {}
    const loggerB = () => {}
    const { result, rerender } = renderWith({
      ...baseConfig(),
      retryPolicy: { onRetry: onRetryA, logger: loggerA },
    })
    const first = result.current

    rerender({ config: { ...baseConfig(), retryPolicy: { onRetry: onRetryB, logger: loggerA } } })
    const afterOnRetry = result.current
    assert.notEqual(afterOnRetry, first)

    rerender({ config: { ...baseConfig(), retryPolicy: { onRetry: onRetryB, logger: loggerB } } })
    assert.notEqual(result.current, afterOnRetry)
  })

  it('rebuilds when preSignHook identity changes', () => {
    const hookA = () => ({ approve: true } as const)
    const hookB = () => ({ approve: true } as const)
    const { result, rerender } = renderWith({ ...baseConfig(), preSignHook: hookA })
    const first = result.current

    rerender({ config: { ...baseConfig(), preSignHook: hookB } })

    assert.notEqual(result.current, first)
  })

  it('rebuilds when spendStore identity changes', () => {
    const storeA = { read: async () => null, write: async () => {} }
    const storeB = { read: async () => null, write: async () => {} }
    const { result, rerender } = renderWith({ ...baseConfig(), spendStore: storeA })
    const first = result.current

    rerender({ config: { ...baseConfig(), spendStore: storeB } })

    assert.notEqual(result.current, first)
  })

  it('rebuilds when logger identity changes', () => {
    const loggerA = () => {}
    const loggerB = () => {}
    const { result, rerender } = renderWith({ ...baseConfig(), logger: loggerA })
    const first = result.current

    rerender({ config: { ...baseConfig(), logger: loggerB } })

    assert.notEqual(result.current, first)
  })

  it('rebuilds when manifestTimeoutMs changes', () => {
    const { result, rerender } = renderWith({ ...baseConfig(), manifestTimeoutMs: 5000 })
    const first = result.current

    rerender({ config: { ...baseConfig(), manifestTimeoutMs: 10_000 } })

    assert.notEqual(result.current, first)
  })

  it('rebuilds when expectedPayee changes and enforces the new trust anchor', async () => {
    const signer = Keypair.random()
    const signed = makeSignedManifest(signer, '0.001')
    const origin = `https://anchor-${signer.publicKey().slice(0, 8).toLowerCase()}.example`
    const fetchMock = mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response(JSON.stringify(signed), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )

    try {
      const { result, rerender } = renderWith(baseConfig())
      const first = result.current
      const wrongPayee = Keypair.random().publicKey()

      rerender({ config: { ...baseConfig(), expectedPayee: wrongPayee } })

      assert.notEqual(result.current, first)
      await assert.rejects(result.current.pay(`${origin}/price`), RouteDockSignatureError)
    } finally {
      fetchMock.mock.restore()
    }
  })

  it('rebuilds when vault config changes', () => {
    const vaultA: VaultConfig = {
      mode: 'nulth',
      nulthAccount: Keypair.random().publicKey(),
      witnessSecret: Keypair.random().secret(),
      allowedPayees: [Keypair.random().publicKey()],
      dailyCapUsdc: '1.00',
    }
    const { result, rerender } = renderWith({ ...baseConfig(), vault: vaultA })
    const first = result.current

    rerender({
      config: {
        ...baseConfig(),
        vault: {
          ...vaultA,
          nulthAccount: Keypair.random().publicKey(),
          allowedPayees: [...vaultA.allowedPayees, Keypair.random().publicKey()],
        },
      },
    })

    assert.notEqual(result.current, first)
  })

  it('handles agent-vault config changes (vaultContract by value, agentSecret by value or Keypair identity)', () => {
    const contractA = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA'
    const contractB = 'CCK4XOW3YKQUEZFONUTINKMSNW7SNMRQZURME5U3UP7E6WNGK7UHUCAH'
    const secretA = Keypair.random().secret()
    const secretB = Keypair.random().secret()

    // String agentSecret: structurally equal object keeps instance; changing fields rebuilds
    const { result, rerender } = renderWith({
      ...baseConfig(),
      vault: { mode: 'agent-vault', vaultContract: contractA, agentSecret: secretA },
    })
    const initial = result.current

    rerender({
      config: {
        ...baseConfig(),
        vault: { mode: 'agent-vault', vaultContract: contractA, agentSecret: secretA },
      },
    })
    assert.equal(result.current, initial)

    rerender({
      config: {
        ...baseConfig(),
        vault: { mode: 'agent-vault', vaultContract: contractB, agentSecret: secretA },
      },
    })
    const afterContract = result.current
    assert.notEqual(afterContract, initial)

    rerender({
      config: {
        ...baseConfig(),
        vault: { mode: 'agent-vault', vaultContract: contractB, agentSecret: secretB },
      },
    })
    const afterSecretString = result.current
    assert.notEqual(afterSecretString, afterContract)

    // Keypair agentSecret: keyed by identity
    const kpA = Keypair.fromSecret(secretA)
    const kpASameSecretDifferentInstance = Keypair.fromSecret(secretA)
    rerender({
      config: {
        ...baseConfig(),
        vault: { mode: 'agent-vault', vaultContract: contractB, agentSecret: kpA },
      },
    })
    const withKeypair = result.current
    assert.notEqual(withKeypair, afterSecretString)

    rerender({
      config: {
        ...baseConfig(),
        vault: { mode: 'agent-vault', vaultContract: contractB, agentSecret: kpA },
      },
    })
    assert.equal(result.current, withKeypair)

    rerender({
      config: {
        ...baseConfig(),
        vault: {
          mode: 'agent-vault',
          vaultContract: contractB,
          agentSecret: kpASameSecretDifferentInstance,
        },
      },
    })
    assert.notEqual(result.current, withKeypair)
  })

  it('preserves default in-memory spend across expectedPayee and logger rebuilds, and isolates wallet/network changes (#815)', async () => {
    const signerA = Keypair.random()
    const signerB = Keypair.random()
    const manifestA = makeSignedManifest(signerA, '0.60')
    const manifestB = makeSignedManifest(signerB, '0.60')
    const originA = `https://spend-a-${signerA.publicKey().slice(0, 8).toLowerCase()}.example`
    const originB = `https://spend-b-${signerB.publicKey().slice(0, 8).toLowerCase()}.example`

    const walletA = Keypair.random().secret()
    const walletB = Keypair.random().secret()
    stubTrustlineCache(walletA)
    stubTrustlineCache(walletB)

    const fetchMock = mock.method(
      globalThis,
      'fetch',
      async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const body = url.startsWith(originA) ? manifestA : manifestB
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    )

    try {
      const logger1 = () => {}
      const { result, rerender } = renderWith({
        wallet: walletA,
        network: 'testnet',
        spendCap: { daily: '1.00', asset: 'USDC' },
        expectedPayee: signerA.publicKey(),
        logger: logger1,
      })
      const initialClient = result.current

      // Stub x402 payment execution to settle 0.60 USDC without hitting Stellar RPC.
      ;(initialClient as unknown as { x402: { pay: () => Promise<unknown> } }).x402.pay = async () => ({
        data: { ok: true },
        txHash: 'tx-1',
        mode: 'x402',
        amount: '0.60',
        timestamp: Date.now(),
      })

      await initialClient.pay(`${originA}/price`)
      const initialSpent = (await initialClient.getSpendStatus()).spentToday
      assert.equal(initialSpent, '0.6')

      // Rerender with a new expectedPayee (rebuilds client) — spentToday must survive.
      rerender({
        config: {
          wallet: walletA,
          network: 'testnet',
          spendCap: { daily: '1.00', asset: 'USDC' },
          expectedPayee: signerB.publicKey(),
          logger: logger1,
        },
      })
      const afterPayeeChange = result.current
      assert.notEqual(afterPayeeChange, initialClient)
      assert.equal((await afterPayeeChange.getSpendStatus()).spentToday, initialSpent)

      // A second 0.60 payment against the rebuilt client must be blocked by the preserved cap.
      await assert.rejects(
        afterPayeeChange.pay(`${originB}/price`),
        (err: unknown) =>
          err instanceof RouteDockPolicyRejectError && err.reason === 'local_daily_cap_exceeded',
      )

      // Rerender with a new inline logger identity — spentToday must still survive.
      const logger2 = () => {}
      rerender({
        config: {
          wallet: walletA,
          network: 'testnet',
          spendCap: { daily: '1.00', asset: 'USDC' },
          expectedPayee: signerB.publicKey(),
          logger: logger2,
        },
      })
      const afterLoggerChange = result.current
      assert.notEqual(afterLoggerChange, afterPayeeChange)
      assert.equal((await afterLoggerChange.getSpendStatus()).spentToday, initialSpent)

      // Rerender with a different network — must start an isolated zeroed scope.
      rerender({
        config: {
          wallet: walletA,
          network: 'mainnet',
          spendCap: { daily: '1.00', asset: 'USDC' },
          expectedPayee: signerB.publicKey(),
          logger: logger2,
        },
      })
      assert.equal((await result.current.getSpendStatus()).spentToday, '0')

      // Rerender with a different wallet — must start an isolated zeroed scope.
      rerender({
        config: {
          wallet: walletB,
          network: 'testnet',
          spendCap: { daily: '1.00', asset: 'USDC' },
          expectedPayee: signerB.publicKey(),
          logger: logger2,
        },
      })
      assert.equal((await result.current.getSpendStatus()).spentToday, '0')
    } finally {
      fetchMock.mock.restore()
    }
  })
})
