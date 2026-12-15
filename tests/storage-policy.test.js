import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assertSqliteLocation, assertBackupLayout, inspectAtRestEncryption } from '../src/context/storage-policy.ts'

test('live SQLite rejects cloud and network paths while encrypted backup objects remain separate', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-storage-policy-'))
  try {
    const cloud = path.join(dir, 'Dropbox')
    mkdirSync(cloud, { recursive: true })
    const sqlitePath = path.join(cloud, 'context.db')
    assert.throws(() => assertSqliteLocation(sqlitePath), { code: 'CLOUD_SQLITE_FORBIDDEN' })
    assert.equal(existsSync(sqlitePath), false)
    const link = path.join(dir, 'safe-link')
    symlinkSync(cloud, link, 'dir')
    assert.throws(() => assertSqliteLocation(path.join(link, 'context.db')), { code: 'CLOUD_SQLITE_FORBIDDEN' })
    assert.throws(() => assertSqliteLocation('//server/share/context.db'), { code: 'NETWORK_SQLITE_FORBIDDEN' })
    assert.equal(assertSqliteLocation(path.join(dir, 'context.db')).cloudSync, false)
    assert.equal(assertBackupLayout({ backupDir: path.join(cloud, 'backups'), stagingDir: path.join(dir, 'staging') }).backup.kind, 'encrypted-backup')
    assert.equal(inspectAtRestEncryption({ keyVaultMetadataEncrypted: true }).databasePayloadEncryption, 'unencrypted')
    assert.equal(inspectAtRestEncryption({ keyVaultMetadataEncrypted: true }).backupEncryption, 'encrypted-recovery-package')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
