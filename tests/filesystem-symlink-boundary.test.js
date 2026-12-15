import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assertSafeRelativePath } from '../src/context/filesystem-policy.ts'

test('resolved non-cloud symlink targets cannot escape the authorized root', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agentos-root-')), outside = mkdtempSync(path.join(os.tmpdir(), 'agentos-outside-'))
  try {
    mkdirSync(path.join(root, 'nested'))
    symlinkSync(outside, path.join(root, 'nested', 'escape'), 'dir')
    assert.throws(() => assertSafeRelativePath(root, 'nested/escape/context.db'), { code: 'PATH_ESCAPE_FORBIDDEN' })
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) }
})
