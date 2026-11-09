import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createContextStore } from '../src/context/store.js'
import { createContextService } from '../src/context/service.js'
import { createOperationsController, checkDatabaseIntegrity } from '../src/context/operations.js'

test('operations health, SQLite backup and integrity verification work', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'agentos-ops-'))
  const dbPath = path.join(root, 'context.db')
  const store = createContextStore({ dbPath })
  const service = createContextService({ store, legacy: { list: async () => [], get: async () => [], search: async () => [], dispose: async () => {} }, config: {}, defaultScope: () => 'local:test' })
  t.after(() => service.close())
  const saved = service.saveMemory({ scopeId: 'local:test', content: 'User prefers concise answers', kind: 'preference' })
  const operations = createOperationsController({ dbPath, service, backupDir: path.join(root, 'backups') })
  const health = await operations.health()
  assert.equal(health.status, 'healthy')
  assert.equal(health.integrity.ok, true)
  const backup = await operations.backup({ name: 'verify.db' })
  assert.equal(backup.integrity.ok, true)
  const backupStore = createContextStore({ dbPath: backup.path })
  assert.equal(backupStore.getMemory('local:test', saved.id).content, saved.content)
  backupStore.close()
  assert.equal((await checkDatabaseIntegrity(backup.path)).ok, true)
  await assert.rejects(operations.backup({ name: '../escape.db' }), { code: 'INVALID_BACKUP_NAME' })
})
