import test from 'node:test'
import assert from 'node:assert/strict'
import { percentile, summarize, sloStatus, DATA_TIERS } from '../scripts/benchmark-utils.mjs'

test('benchmark percentiles and SLO degradation are deterministic', () => {
  assert.equal(percentile([5, 1, 3, 2, 4], 0.5), 3)
  assert.equal(percentile([5, 1, 3, 2, 4], 0.95), 5)
  assert.deepEqual(summarize([1, 2, 3]), { samples: 3, p50: 2, p95: 3, p99: 3, max: 3 })
  assert.equal(sloStatus(40, 50, 100), 'Pass')
  assert.equal(sloStatus(75, 50, 100), 'Degraded')
  assert.equal(sloStatus(125, 50, 100), 'Fail')
  assert.equal(sloStatus(null, 50, 100), 'Pending')
  assert.deepEqual(DATA_TIERS, { small: 100, medium: 1000, large: 10000 })
})
