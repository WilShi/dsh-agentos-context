import path from 'node:path'
import os from 'node:os'
import { createContextStore } from '../context/store.js'
import { createContextService } from '../context/service.js'
import { LibKnowledgeStore } from '../knowledge-store.js'
import { createSharedContextAdapter } from './shared-context.ts'

export function createLocalHarnessAdapter(options: { dbPath?: string, knowledgeDbPath?: string, defaultScopeId?: string, authorizedScopeIds?: string[], harness?: string, enableKnowledge?: boolean } = {}) {
  const home = process.env.OPENCONTEXT_HOME ?? path.join(os.homedir(), '.agentos')
  const dbPath = options.dbPath ?? process.env.OPENCONTEXT_CONTEXT_DB_PATH ?? path.join(home, 'context.db')
  const defaultScopeId = options.defaultScopeId ?? process.env.AGENTOS_SCOPE_ID ?? 'local'
  const authorizedScopeIds = options.authorizedScopeIds ?? (process.env.AGENTOS_AUTHORIZED_SCOPES?.split(',').filter(Boolean) ?? [defaultScopeId])
  const store = createContextStore({ dbPath })
  const legacy = { list: async () => [], get: async () => [], search: async () => [], dispose: async () => {} }
  const service = createContextService({ store, legacy, config: {}, defaultScope: () => defaultScopeId, sessions: undefined, vectorIndex: undefined, observability: undefined, localWriter: undefined })
  const knowledgeDbPath = options.knowledgeDbPath ?? (dbPath === ':memory:' ? ':memory:' : path.join(path.dirname(dbPath), 'dsh-knowledge.db'))
  let knowledge = null
  if (options.enableKnowledge !== false) {
    try { knowledge = new LibKnowledgeStore({ dbPath: knowledgeDbPath, forceBuiltin: true, provider: null }) } catch { knowledge = null }
  }
  const adapter = createSharedContextAdapter({ service, knowledge, dbPath, knowledgeDbPath, defaultScopeId, authorizedScopeIds, harness: options.harness ?? 'local' })
  return { adapter, service, knowledge, close: async () => { await service.close(); if (knowledge) await knowledge.close() } }
}
