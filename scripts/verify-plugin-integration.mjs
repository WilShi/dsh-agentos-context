process.env.AGENTOS_RECOVERY_SECRET = Buffer.alloc(32, 19).toString('base64url')
import { createLocalHost } from '../desktop/local-host.mjs'
import { mkdtempSync, cpSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const realDb = path.join(os.homedir(), '.agentos-context/context.db')
const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-integ-'))
cpSync(realDb, path.join(dir, 'context.db'))
let host
const out = { ok: false }
try {
  const scope = 'local:/Users/wilson/Documents/Code'
  host = await createLocalHost({ dataDir: dir, scopeId: scope, credentials: { resolve: async () => undefined, describe: async () => ({ configured: false }) }, config: { embeddingProvider: 'off', sourceAutoStart: false, enableKnowledge: true, allowRemoteModels: false } })
  const health = await host.rpc('ops/health', {})
  out.health = health.ok ? { storage: health.value.storage, integrity: health.value.integrity, scopes: health.value.scopes, documents: health.value.documents } : health.error
  const mem = await host.rpc('memories', { scopeId: scope, limit: 5 })
  out.memories = mem.ok ? { count: (mem.value.items ?? []).length, total: mem.value.total, sample: (mem.value.items ?? []).slice(0,3).map(i => ({ content: String(i.content).slice(0,60), kind: i.kind, lifecycle: i.lifecycle })) } : mem.error
  const search = await host.rpc('memory/search', { scopeId: scope, query: '项目', limit: 3 })
  out.search = search.ok ? { hits: (search.value.items ?? search.value.results ?? []).length } : search.error
  out.ok = !!(health.ok && mem.ok && (mem.value.items ?? []).length > 0)
} catch (e) { out.error = String(e && e.message || e).slice(0,300) }
finally { await host?.close(); rmSync(dir, { recursive: true, force: true }) }
console.log(JSON.stringify(out, null, 2))