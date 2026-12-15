import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const exec = promisify(execFile)
test('operator guides have required topics, valid links and no credential literals', async () => {
  const result = await exec(process.execPath, ['scripts/verify-docs.mjs'], { timeout: 120000 })
  const report = JSON.parse(result.stdout)
  assert.equal(report.ok, true)
  assert.equal(report.secretFindings, 0)
  assert.ok(report.documents >= 15)
})
