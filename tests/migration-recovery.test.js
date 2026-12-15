import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openSqlite } from '../src/context/sqlite.js'
import { createContextStore } from '../src/context/store.js'
import { createContextService } from '../src/context/service.js'
import { LibKnowledgeStore } from '../src/knowledge-store.js'
import { createOperationsController, verifyRecoveryPackage, restoreRecoveryPackage } from '../src/context/operations.js'

const scope = 'local:migration'

test('v1 schema migrates to v2 and a full encrypted backup restores searchable data', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-migration-recovery-'))
  const dbPath = path.join(dir, 'context.db')
  const knowledgePath = path.join(dir, 'dsh-knowledge.db')
  const backupDir = path.join(dir, 'backups')
  const destinationDir = path.join(dir, 'restored')
  const initial = openSqlite(dbPath)
  initial.exec('DROP INDEX ctx_memory_layer; ALTER TABLE ctx_memory_revisions DROP COLUMN layer; ALTER TABLE ctx_memory_revisions DROP COLUMN importance; ALTER TABLE ctx_memory_revisions DROP COLUMN expires_at; PRAGMA user_version=1;')
  initial.close()
  const legacy = new DatabaseSync(dbPath)
  legacy.exec('PRAGMA foreign_keys=ON')
  legacy.prepare('INSERT INTO ctx_scopes(id,label) VALUES (?,?)').run(scope, 'Synthetic migration')
  legacy.prepare('INSERT INTO ctx_objects(scope_id,id,kind) VALUES (?,?,?)').run(scope, 'memory:legacy', 'memory')
  legacy.prepare('INSERT INTO ctx_objects(scope_id,id,kind) VALUES (?,?,?)').run(scope, 'source:legacy', 'source')
  legacy.prepare('INSERT INTO ctx_sources(scope_id,id,content,recorded_at,record_json) VALUES (?,?,?,?,?)').run(scope, 'source:legacy', 'synthetic source', 1, '{}')
  legacy.prepare('INSERT INTO ctx_memories(scope_id,id) VALUES (?,?)').run(scope, 'memory:legacy')
  legacy.prepare('INSERT INTO ctx_memory_revisions(scope_id,id,revision,source_id,content,lifecycle,epistemic,recorded_at,valid_from,valid_to,record_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(scope, 'memory:legacy', 1, 'source:legacy', 'legacy memory marker', 'active', 'supported', 1, 1, null, JSON.stringify({ id: 'memory:legacy', scopeId: scope, sourceId: 'source:legacy', kind: 'fact', revision: 1, content: 'legacy memory marker', lifecycle: 'active', epistemic: 'supported', recordedAt: 1, validFrom: 1, validTo: null, expiresAt: null }))
  legacy.close()
  const store = createContextStore({ dbPath })
  const service = createContextService({ store, legacy: { list: async () => [], get: async () => [], search: async () => [], dispose: async () => {} }, config: {}, defaultScope: () => scope })
  const knowledge = new LibKnowledgeStore({ dbPath: knowledgePath, forceBuiltin: true, provider: null })
  let backup
  try {
    const migrated = store.getMemory(scope, 'memory:legacy')
    assert.equal(migrated.content, 'legacy memory marker')
    assert.equal(migrated.layer, 'semantic')
    assert.equal(migrated.importance, 0.5)
    assert.equal(migrated.revision, 1)
    assert.equal((await service.search({ scopeId: scope, query: 'legacy memory marker' })).length, 1)
    await knowledge.uploadDocument({ scopeId: scope, userId: scope, filename: 'migration.md', mimeType: 'text/markdown', content: 'synthetic knowledge marker', metadata: {} })
    const operations = createOperationsController({ dbPath, knowledgeDbPath: knowledgePath, service, backupDir, disasterRecovery: true, legacyOptional: true, localWriter: store.localWriter, knowledgeLocalWriter: knowledge.localWriter })
    backup = await operations.backup({ name: 'migration-full.db' })
    assert.equal(backup.integrity.ok, true)
    assert.equal(backup.manifest.authorities.some(row => row.id === 'context'), true)
    assert.equal(backup.manifest.authorities.some(row => row.id === 'knowledge'), true)
    const verified = await verifyRecoveryPackage({ backupDir, backupId: backup.backupId, recoverySecret: backup.recoverySecret })
    assert.equal(verified.ok, true)
    const restored = await restoreRecoveryPackage({ backupDir, backupId: backup.backupId, recoverySecret: backup.recoverySecret, destinationDir })
    assert.equal(restored.ok, true)
    const restoredStore = createContextStore({ dbPath: path.join(destinationDir, 'context.db') })
    const restoredKnowledge = new LibKnowledgeStore({ dbPath: path.join(destinationDir, 'dsh-knowledge.db'), forceBuiltin: true, provider: null })
    try {
      assert.equal(restoredStore.getMemory(scope, 'memory:legacy').content, 'legacy memory marker')
      const hits = await restoredKnowledge.searchKnowledge({ scopeId: scope, userId: scope, query: 'synthetic knowledge marker', searchMode: 'keyword' })
      assert.equal(hits.chunks.length > 0, true)
    } finally {
      await restoredStore.close()
      await restoredKnowledge.close()
    }
  } finally {
    await service.close()
    await knowledge.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
