import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { loadEvidenceDirectory, writeReleaseDecision, assertReleaseDecisionFresh } from '../scripts/cross-platform/release.mjs'
import { readJson, writeJson } from '../scripts/cross-platform/common.mjs'
import { rm } from 'node:fs/promises'

test('release decision freshness binds the current evidence and fails stale or forged decisions', async () => {
  const directory = path.resolve('artifacts/cross-platform'), records = await loadEvidenceDirectory(directory), decisionFileName = 'release-decision-freshness-test.json', decisionPath = path.join(directory, decisionFileName)
  try {
    await writeReleaseDecision(directory, records, { decisionFileName })
    const fresh = await assertReleaseDecisionFresh(directory, { decisionFileName })
    assert.equal(fresh.kind, 'DevelopmentRelease')
    assert.equal(fresh.distributable, false)
    const decision = await readJson(decisionPath)
    await writeJson(decisionPath, { ...decision, kind: 'DistributionRelease' })
    await assert.rejects(assertReleaseDecisionFresh(directory, { decisionFileName }), { message: /RELEASE_DECISION_STALE/u })
  } finally { await writeReleaseDecision(directory, records, { decisionFileName }); await rm(decisionPath, { force: true }) }
})
