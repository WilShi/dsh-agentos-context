import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createFileConnector } from '../src/connectors/file-connector.js'

test('SDK file connector follows only in-root links and rejects outside symlink targets', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-file-connector-security-')), root = path.join(dir, 'root'), outside = path.join(dir, 'outside')
  mkdirSync(root); mkdirSync(outside)
  writeFileSync(path.join(root, 'inside.txt'), 'inside safe')
  writeFileSync(path.join(root, 'empty.txt'), '')
  writeFileSync(path.join(outside, 'secret.txt'), 'outside secret marker')
  symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'leak.txt'))
  symlinkSync(outside, path.join(root, 'outside-dir'))
  symlinkSync(path.join(root, 'inside.txt'), path.join(root, 'good-link.txt'))
  const connector = createFileConnector({ root })
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.equal(await connector.readText('good-link.txt'), 'inside safe')
  assert.equal(await connector.readText('empty.txt'), '')
  await assert.rejects(connector.readText('leak.txt'), { code: 'PATH_OUTSIDE_ROOT' })
  await assert.rejects(connector.readText('outside-dir/secret.txt'), { code: 'PATH_OUTSIDE_ROOT' })
  await assert.rejects(connector.list({ directory: 'outside-dir' }), { code: 'PATH_OUTSIDE_ROOT' })
  await assert.rejects(connector.readText('inside.txt', { maxBytes: 3 }), { code: 'CONNECTOR_LIMIT' })
  const calls = []
  await assert.rejects(connector.capture({ path: 'leak.txt', scopeId: 'local:test', backend: { captureSource: async input => { calls.push(input); return input } } }), { code: 'PATH_OUTSIDE_ROOT' })
  assert.equal(calls.length, 0)
  const captured = await connector.capture({ path: 'good-link.txt', scopeId: 'local:test', backend: { captureSource: async input => { calls.push(input); return input } } })
  assert.equal(captured.content, 'inside safe')
  assert.equal(calls.length, 1)
})
