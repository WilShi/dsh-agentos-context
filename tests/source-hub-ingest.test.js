import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { SourceRegistry, SourceStateStore, FileFetcher, SourceFetcherHub, EvidenceStore, openSourceDatabase } from '../src/context/sources/index.ts'

test('public hub ingestion does not commit state before evidence succeeds', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agentos-hub-ingest-'))
  const root = path.join(home, 'Documents'); mkdirSync(root)
  const database = openSourceDatabase(path.join(home, 'context.db')), registry = new SourceRegistry({ database, homeDirectory: home }), evidence = new EvidenceStore({ database, registry }), state = new SourceStateStore({ database })
  const hub = new SourceFetcherHub({ registry, evidenceStore: evidence, stateStore: state, fileFetcher: new FileFetcher({ registry, stateStore: state }) })
  const source = registry.register({ type: 'file', root, scope: 'local' })
  const file = path.join(root, 'safe.md')
  writeFileSync(file, 'one')
  const uri = pathToFileURL(realpathSync(file)).href
  const original = evidence.ingest
  try {
    evidence.ingest = () => { throw new Error('HUB_COMMIT_INJECTED') }
    await assert.rejects(hub.ingest(source.id), /HUB_COMMIT_INJECTED/u)
    assert.equal(state.get(source.id, uri), null)
    evidence.ingest = original
    await hub.ingest(source.id)
    const firstHash = state.get(source.id, uri).contentHash
    assert.ok(firstHash)
    writeFileSync(file, 'two')
    evidence.ingest = () => { throw new Error('HUB_COMMIT_INJECTED_SECOND') }
    await assert.rejects(hub.ingest(source.id), /HUB_COMMIT_INJECTED_SECOND/u)
    assert.equal(state.get(source.id, uri).contentHash, firstHash)
    evidence.ingest = original
    await hub.ingest(source.id)
    assert.notEqual(state.get(source.id, uri).contentHash, firstHash)
    assert.equal(evidence.db.all('SELECT id FROM evidence_revisions').length, 2)
  } finally { evidence.ingest = original; await hub.scheduler?.close?.(); database.close(); rmSync(home, { recursive: true, force: true }) }
})
