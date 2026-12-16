import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { apply } from '../src/plugin.js'
import { getOrCreateIdentity } from '../src/context/key-vault.ts'
import { verifyRecoveryPackage, restoreRecoveryPackage } from '../src/context/operations.js'
import { createContextStore } from '../src/context/store.js'
import { createContextService } from '../src/context/service.js'
import { LibKnowledgeStore } from '../src/knowledge-store.js'

const scope = 'local:recovery'
test('production G1 backup restores searchable data and the complete tombstone ledger', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-g1-recovery-'))
  const previousHome = process.env.OPENCONTEXT_HOME, previousRecovery = process.env.AGENTOS_RECOVERY_SECRET
  process.env.OPENCONTEXT_HOME = dir
  process.env.AGENTOS_RECOVERY_SECRET = Buffer.alloc(32, 19).toString('base64url')
  const identity = await getOrCreateIdentity({ directory: path.join(dir, 'security'), deviceId: 'device:local', scope: 'local', recoverySecret: process.env.AGENTOS_RECOVERY_SECRET })
  await identity.vault.close()
  process.env.AGENTOS_RECOVERY_SECRET = identity.recoverySecret
  const effects = [], routes = []
  const ctx = {
    logger: { info() {}, warn() {} }, credentials: { resolve: async () => undefined, describe: async () => ({ configured: false }) },
    tools: { register() { return () => {} } }, agents: {}, agentDefaultModel: {}, systemPrompt: {}, llm: {}, sessions: { get() { return undefined } },
    commands: { register() { return () => {} } }, skills: { register() { return () => {} } }, connection: { fetch: { register(route) { routes.push(route); return () => {} } } },
    settings: { configure() { return () => {} } }, plugin() { return () => {} }, inject(_deps, fn) { fn(ctx); return () => {} },
    on() { return () => {} }, effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
    get(key) { if (key === 'commands') return this.commands; if (key === 'skill') return { register() { return () => {} } }; return this[key] },
  }
  let restoredStore, restoredKnowledge
  async function rpc(method, payload = {}) {
    const route = routes.find(item => item.path.endsWith('/' + method))
    const response = await route.fetch(new Request('http://127.0.0.1' + route.path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: 'recovery-' + randomUUID(), method: 'agentos-context/v1/' + method, payload }) }), { peer: { principal: { kind: 'owner' } } })
    const envelope = await response.json()
    assert.equal(envelope.result.ok, true, JSON.stringify(envelope.result.error))
    return envelope.result.value
  }
  try {
    await apply(ctx, { contextDbPath: path.join(dir, 'context.db'), enableKnowledge: true, enableInsights: false, capturePrompts: false, captureToolResults: false, autoSummarize: false, sourceAutoStart: false })
    const active = await rpc('memory/save', { scopeId: scope, content: 'recovery active marker', kind: 'fact' })
    const retired = await rpc('memory/save', { scopeId: scope, content: 'recovery retired marker', kind: 'fact' })
    await rpc('memory/retire', { scopeId: scope, id: retired.item.id, expectedRevision: retired.item.revision, reason: 'G1 tombstone test' })
    await rpc('document/upload', { scopeId: scope, filename: 'recovery.md', mimeType: 'text/markdown', content: 'recovery knowledge marker', metadata: {} })
    const backup = await rpc('ops/backup', { name: 'g1-recovery.db' })
    const secret = backup.recoverySecret ?? identity.recoverySecret
    assert.equal(backup.manifest.revocationLedger.entries.length >= 1, true)
    assert.equal(backup.manifest.tombstoneHighWaterMark >= 1, true)
    assert.equal(backup.manifest.ledgerCoverage.end >= 1, true)
    assert.equal(backup.manifest.derived.every(row => row.included !== true), true)
    for (const dispose of effects.reverse()) if (typeof dispose === 'function') await dispose()
    const verified = await verifyRecoveryPackage({ manifestPath: backup.manifestPath, recoveryPackagePath: backup.recoveryPackagePath, recoverySecret: secret })
    assert.equal(verified.ok, true)
    const destinationDir = path.join(dir, 'restored')
    const restored = await restoreRecoveryPackage({ manifestPath: backup.manifestPath, recoveryPackagePath: backup.recoveryPackagePath, recoverySecret: secret, destinationDir })
    assert.equal(restored.ok, true)
    restoredStore = createContextStore({ dbPath: path.join(destinationDir, 'context.db') })
    restoredKnowledge = new LibKnowledgeStore({ dbPath: path.join(destinationDir, 'dsh-knowledge.db'), forceBuiltin: true, provider: null })
    const restoredService = createContextService({ store: restoredStore, legacy: { list: async () => [], get: async () => [], search: async () => [], dispose: async () => {} }, config: {}, defaultScope: () => scope })
    assert.equal((await restoredService.search({ scopeId: scope, query: 'recovery active marker' })).length, 1)
    const retiredHits = await restoredService.search({ scopeId: scope, query: 'recovery retired marker', includeHistorical: false })
    assert.equal(retiredHits.some(hit => hit.id === retired.item.id), false)
    assert.equal(restoredStore.getMemory(scope, retired.item.id).lifecycle, 'retired')
    assert.equal((await restoredKnowledge.searchKnowledge({ scopeId: scope, userId: scope, query: 'recovery knowledge marker', searchMode: 'keyword' })).chunks.length > 0, true)
    const restoredLedger = JSON.parse(readFileSync(path.join(destinationDir, 'revocation-ledger.json'), 'utf8'))
    assert.equal(restoredLedger.entries.length, backup.manifest.revocationLedger.entries.length)
    await restoredService.close()
    const tamperedPath = backup.manifestPath + '.tampered.json'
    const tampered = JSON.parse(readFileSync(backup.manifestPath, 'utf8'))
    tampered.revocationLedger.entries.pop()
    writeFileSync(tamperedPath, JSON.stringify(tampered))
    await assert.rejects(verifyRecoveryPackage({ manifestPath: tamperedPath, recoveryPackagePath: backup.recoveryPackagePath, recoverySecret: secret }))
    console.log(JSON.stringify({ ok: true, ledgerEntries: backup.manifest.revocationLedger.entries.length, tombstoneHighWaterMark: backup.manifest.tombstoneHighWaterMark, restoredMemory: true, restoredKnowledge: true, ledgerTamperRejected: true }))
  } finally {
    for (const dispose of effects.reverse()) if (typeof dispose === 'function') await dispose()
    await Promise.resolve(restoredStore?.close()).catch(() => {})
    await Promise.resolve(restoredKnowledge?.close()).catch(() => {})
    if (previousHome === undefined) delete process.env.OPENCONTEXT_HOME; else process.env.OPENCONTEXT_HOME = previousHome
    if (previousRecovery === undefined) delete process.env.AGENTOS_RECOVERY_SECRET; else process.env.AGENTOS_RECOVERY_SECRET = previousRecovery
    rmSync(dir, { recursive: true, force: true })
  }
})
