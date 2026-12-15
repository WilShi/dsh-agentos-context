import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { openSqlite } from '../src/context/sqlite.js'
import { hashText, RESOURCE_FIELDS } from '../src/evidence/canonical.ts'
import { sealEffectManifest } from '../src/evidence/effect.ts'
import { KnownGoodRegistry } from '../src/context/evolution/known-good.ts'
import { createPersistentEvolutionStore } from '../src/context/evolution-store.ts'
import { createEvolutionService } from '../src/context/evolution-service.ts'

const NOW = 1_800_000_000_000
function keys() { const pair = generateKeyPairSync('ed25519'); return { publicKey: pair.publicKey.export({ format: 'jwk' }).x, privateKey: pair.privateKey.export({ format: 'jwk' }).d } }
function tuple() { return { tool: 'memory.search', target_class: 'memory', target_scope: 'local_ephemeral', operation: 'read', data_class: 'public', purpose: 'production', reversibility: 'reversible', resource: Object.fromEntries(RESOURCE_FIELDS.map(field => [field, 10])), destination: { kind: 'local', canonical_uri: '', account: '', project: '', region: '' }, external_effect: 'none', sync_reachable: false } }
function manifest(id, knownGoodDigest) { return sealEffectManifest({ schema_version: 'effect/v1', artifact_digest: hashText(id), known_good_digest: knownGoodDigest, effects: [tuple()], dynamic_edges: [], compensation_evidence: [], dependency_digests: [], safety_boundary_changed: false, manifest_hash: '' }) }

test('multiple draft candidates append without replacing existing experiments', async () => {
  const db = openSqlite(':memory:')
  const control = keys()
  const signer = { signerId: 'control', privateKey: control, publicKey: control.publicKey }
  const initial = { artifact_digest: hashText('genesis'), known_good_digest: '', effects: [tuple()], dynamic_edges: [], approved_dependency_digests: [] }
  const registry = new KnownGoodRegistry(initial, signer)
  const genesis = registry.current()
  const store = createPersistentEvolutionStore({ database: db, knownGoodPublicKey: control.publicKey, now: () => NOW })
  const service = createEvolutionService({ store, signer, initialKnownGood: initial, now: () => NOW })
  try {
    const first = service.createCandidate({ experimentId: 'exp:1', candidateId: 'candidate:1', manifest: manifest('candidate-1', genesis.known_good_digest), parentArtifactDigest: genesis.artifact_digest, knownGood: initial })
    const second = service.createCandidate({ experimentId: 'exp:2', candidateId: 'candidate:2', manifest: manifest('candidate-2', genesis.known_good_digest), parentArtifactDigest: genesis.artifact_digest })
    assert.equal(first.state, 'draft')
    assert.equal(second.state, 'draft')
    assert.equal(service.getSnapshot().experiments.length, 2)
    assert.deepEqual(service.listExperiments().map(row => row.experiment_id), ['exp:1', 'exp:2'])
    service.startComparison({ experimentId: 'exp:1', expectedRevision: 1 })
    assert.equal(service.getSnapshot().experiments[0].state, 'comparing')
    assert.equal(service.getSnapshot().experiments[1].state, 'draft')
    assert.equal(service.getSnapshot().decisions.filter(row => row.action === 'create-candidate').length, 2)
    assert.throws(() => service.startComparison({ experimentId: 'exp:1', expectedRevision: 1 }), { code: 'INVALID_STATE_TRANSITION' })
  } finally {
    await service.close()
    db.close()
  }
})
