import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createContextStore } from '../src/context/store.js'
import { createContextService } from '../src/context/service.js'
import { LibKnowledgeStore } from '../src/knowledge-store.js'
import { createOperationsController } from '../src/context/operations.js'

test('operations health includes knowledge database integrity and degrades on a missing authority', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-health-knowledge-'))
  const store = createContextStore({ dbPath: path.join(dir, 'context.db') })
  const service = createContextService({ store, legacy: { list: async () => [], get: async () => [], search: async () => [], dispose: async () => {} }, config: {}, defaultScope: () => 'local:test' })
  const knowledge = new LibKnowledgeStore({ dbPath: path.join(dir, 'knowledge.db'), forceBuiltin: true, provider: null })
  try {
    await knowledge.listDocuments({ scopeId: 'local:test', userId: 'local:test', limit: 1 })
    const healthy = await createOperationsController({ dbPath: path.join(dir, 'context.db'), knowledgeDbPath: path.join(dir, 'knowledge.db'), service, backupDir: path.join(dir, 'backups') }).health()
    assert.equal(healthy.status, 'healthy')
    assert.equal(healthy.knowledgeIntegrity.ok, true)
    const degraded = await createOperationsController({ dbPath: path.join(dir, 'context.db'), knowledgeDbPath: path.join(dir, 'missing-knowledge.db'), service, backupDir: path.join(dir, 'backups') }).health()
    assert.equal(degraded.status, 'degraded')
    assert.equal(degraded.knowledgeIntegrity.ok, false)
  } finally {
    await service.close()
    await knowledge.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
