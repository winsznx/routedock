import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseSettlementSigners } from '../worker.js'

describe('STELLAR_SETTLEMENT_SIGNERS (#834)', () => {
  it('is unset when the variable is missing or blank', () => {
    assert.equal(parseSettlementSigners(undefined), undefined)
    assert.equal(parseSettlementSigners(''), undefined)
    assert.equal(parseSettlementSigners(' , ,'), undefined)
  })

  it('splits a comma-separated list and trims each key', () => {
    assert.deepEqual(parseSettlementSigners(' SA1 ,SA2,,SA3 '), ['SA1', 'SA2', 'SA3'])
  })
})
