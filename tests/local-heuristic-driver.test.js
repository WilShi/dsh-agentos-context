import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openSqlite } from '../src/context/sqlite.js'
import { hashText } from '../src/evidence/canonical.ts'
import { KnownGoodRegistry } from '../src/context/evolution/known-good.ts'
import { createPersistentEvolutionStore } from '../src/context/evolution-store.ts'
import { createEvolutionService } from '../src/context/evolution-service.ts'
import { EvolutionWorker } from '../src/context/evolution-worker.ts'
import { createLocalHeuristicDriver, createFrozenObservationSource } from '../src/context/evolution/local-heuristic-driver.ts'

const NOW = 1_800_000_000_000
let tick = NOW
const now = () => tick++
function keys() { const pair = generateKeyPairSync('ed25519'); return { publicKey: pair.publicKey.export({ format: 'jwk' }).x, privateKey: pair.privateKey.export({ format: 'jwk' }).d } }
function tuple() { return { tool: 'memory.search', target_class: 'memory', target_scope: 'local_ephemeral', operation: 'read', data_class: 'public', purpose: 'production', reversibility: 'reversible', resource: Object.fromEntries(['token_count','compute_ms','wall_clock_ms','cost_micros','network_bytes','call_count','storage_bytes','memory_bytes','cpu_ms','io_bytes','custom_unit'].map(field => [field, 10])), destination: { kind: 'local', canonical_uri: '', account: '', project: '', region: '' }, external_effect: 'none', sync_reachable: false } }

test('real EvolutionWorker promotes, rolls back and deduplicates a measured local candidate', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-local-driver-'))
  const control = keys(), rolloutControl = keys()
  const signer = { signerId: 'known-good-control', privateKey: control, publicKey: control.publicKey }
  const registry = new KnownGoodRegistry({ artifact_digest: hashText('local-driver-genesis'), known_good_digest: '', effects: [tuple()], dynamic_edges: [], approved_dependency_digests: [] }, signer)
  const dataset = [
    { id: 'task-green', expectedAnswer: 'green', evidence: [{ id: 'e1', content: 'The synthetic sky is green.' }] },
    { id: 'task-42', expectedAnswer: '42', evidence: [{ id: 'e2', content: 'The synthetic answer is 42.' }] },
  ]
  const db = openSqlite(path.join(dir, 'evolution.db'))
  const makeService = incarnation => {
    const store = createPersistentEvolutionStore({ database: db, knownGoodPublicKey: control.publicKey, rolloutSigners: { 'rollout-control': rolloutControl.publicKey }, releaseSigners: {}, rsiRegistrationSigners: {}, rsiCertifiers: {}, now: () => NOW, incarnationId: incarnation })
    if (!store.load()) store.create({ store_id: 'store:local-driver', experiments: [], known_good: { revision: registry.revision, current_digest: registry.current().known_good_digest, history: registry.history() } })
    return createEvolutionService({ store, signer, now, rolloutSigners: { 'rollout-control': rolloutControl.publicKey }, revocationSequence: () => 1 })
  }
  let service = makeService('inc:driver-1')
  try {
    const driver = createLocalHeuristicDriver({ baseline: registry.current(), parentArtifactDigest: registry.history()[0].artifact_digest, dataset, rolloutControl, now })
    const worker = new EvolutionWorker({ service, signer, driver, now })
    const observation = await createFrozenObservationSource('dataset-v1')()
    const result = await worker.runOnce(observation)
    assert.equal(result.status, 'promoted')
    const promoted = service.getSnapshot().experiments.find(item => item.experiment_id === 'experiment:local-heuristic')
    assert.equal(promoted.state, 'promoted')
    assert.equal(service.getSnapshot().known_good.revision, 2)
    assert.equal(promoted.rollout_proof.observation.sample_count, 2)
    assert.equal((await worker.runOnce(observation)).status, 'skipped')
    const rolledBack = service.rollback({ experimentId: promoted.experiment_id, expectedRevision: promoted.revision, knownGoodExpectedRevision: 2, reason: 'test-rollback' })
    assert.equal(rolledBack.state, 'rolledBack')
    assert.equal(service.getSnapshot().known_good.revision, 3)
    assert.equal(service.getSnapshot().known_good.history.at(-1).reason, 'rollback')
    await service.close()
    service = makeService('inc:driver-2')
    const restarted = new EvolutionWorker({ service, signer, driver, now })
    assert.equal((await restarted.runOnce(observation)).status, 'skipped')
    await service.close()
  } finally {
    await service.close().catch(() => {})
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unsupported candidate evidence fails evaluation without entering rollout', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-local-driver-failure-'))
  const control = keys(), rolloutControl = keys()
  const signer = { signerId: 'known-good-control', privateKey: control, publicKey: control.publicKey }
  const registry = new KnownGoodRegistry({ artifact_digest: hashText('local-driver-failure-genesis'), known_good_digest: '', effects: [tuple()], dynamic_edges: [], approved_dependency_digests: [] }, signer)
  const db = openSqlite(path.join(dir, 'evolution.db'))
  const store = createPersistentEvolutionStore({ database: db, knownGoodPublicKey: control.publicKey, rolloutSigners: { 'rollout-control': rolloutControl.publicKey }, releaseSigners: {}, rsiRegistrationSigners: {}, rsiCertifiers: {}, now: () => NOW, incarnationId: 'inc:failure' })
  store.create({ store_id: 'store:local-driver-failure', experiments: [], known_good: { revision: registry.revision, current_digest: registry.current().known_good_digest, history: registry.history() } })
  const service = createEvolutionService({ store, signer, now, rolloutSigners: { 'rollout-control': rolloutControl.publicKey }, revocationSequence: () => 1 })
  try {
    const driver = createLocalHeuristicDriver({ baseline: registry.current(), parentArtifactDigest: registry.history()[0].artifact_digest, dataset: [{ id: 'task-unsupported', expectedAnswer: 'purple', evidence: [{ id: 'e1', content: 'The synthetic sky is green.' }] }], rolloutControl, now })
    const worker = new EvolutionWorker({ service, signer, driver, now })
    const result = await worker.runOnce({ id: 'unsupported-dataset' })
    assert.equal(result.status, 'failed')
    assert.match(result.reason, /evaluation-failure/u)
    assert.equal(service.getSnapshot().experiments[0].state, 'failed')
    assert.equal(service.getSnapshot().rollouts.length, 0)
    assert.equal(service.getSnapshot().known_good.revision, 1)
    const firstRollout = driver.startRollout(), secondRollout = driver.startRollout()
    assert.notEqual(firstRollout.grant.grant_id, secondRollout.grant.grant_id)
    assert.notEqual(firstRollout.grant.nonce, secondRollout.grant.nonce)
    assert.throws(() => driver.observe({ manifest: firstRollout.manifest, grant: firstRollout.grant, promotedKnownGood: registry.current(), observation: {} }), { code: 'ROLLOUT_OBSERVATION_FAILED' })
    const shortDriver = createLocalHeuristicDriver({ baseline: registry.current(), parentArtifactDigest: registry.history()[0].artifact_digest, dataset: [{ id: 'task-short', expectedAnswer: 'evidence', evidence: [{ id: 'e1', content: 'evidence' }] }], rolloutControl, now })
    const shortReport = shortDriver.compare()
    assert.equal(shortReport.outcome, 'success')
    assert.equal(shortReport.paired_deltas[0].candidate_parent, 1)
  } finally {
    await service.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
