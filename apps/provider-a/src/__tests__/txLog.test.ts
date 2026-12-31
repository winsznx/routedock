import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { toTxLogRow } from '../worker.js'

/**
 * provider-a records the x402 payer on settlement (issue #730).
 *
 * `onSettled(txHash, amount, mode, payer)` writes this row to `tx_log`; the
 * regression was that agent_address came back null for x402 settlements, so the
 * payer could not be attributed.
 */
describe('provider-a tx_log row (payer attribution, #730)', () => {
  it('records the payer as agent_address', () => {
    const row = toTxLogRow({
      txHash: 'abc123',
      amount: '0.0100000',
      mode: 'x402',
      payer: 'GPAYER5A2S6HUC4D4DSWPRWNO75CLNHS2SIPS2BPCCP55Z5N7Z36DJD',
      network: 'testnet',
      providerUrl: 'https://api-a.routedock.xyz/price',
      settledAt: '2026-12-04T00:00:00.000Z',
    })

    assert.equal(row.agent_address, 'GPAYER5A2S6HUC4D4DSWPRWNO75CLNHS2SIPS2BPCCP55Z5N7Z36DJD')
    assert.notEqual(row.agent_address, null)
    assert.equal(row.tx_type, 'x402_settle')
    assert.equal(row.tx_hash, 'abc123')
    assert.equal(row.amount, 0.01)
    assert.equal(row.mode, 'x402')
    assert.equal(row.network, 'testnet')
    assert.equal(row.metadata.settled_at, '2026-12-04T00:00:00.000Z')
  })

  it('maps mpp-charge settlements to tx_type mpp_charge', () => {
    const row = toTxLogRow({
      txHash: 'def456',
      amount: '0.02',
      mode: 'mpp-charge',
      payer: 'GPAYER',
      network: 'mainnet',
      providerUrl: 'https://api-a.routedock.xyz/price',
    })

    assert.equal(row.tx_type, 'mpp_charge')
    assert.equal(row.agent_address, 'GPAYER')
  })

  it('falls back to null agent_address when the facilitator reports no payer', () => {
    const row = toTxLogRow({
      txHash: 'ghi789',
      amount: '0.01',
      mode: 'x402',
      payer: null,
      network: 'testnet',
      providerUrl: 'https://api-a.routedock.xyz/price',
    })

    assert.equal(row.agent_address, null)
  })
})
