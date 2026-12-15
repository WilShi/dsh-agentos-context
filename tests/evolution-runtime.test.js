import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openSqlite } from '../src/context/sqlite.js'
import { hashText, RESOURCE_FIELDS } from '../src/evidence/canonical.ts'
import { sealEffectManifest } from '../src/evidence/effect.ts'
import { KnownGoodRegistry } from '../src/context/evolution/known-good.ts'
import { createEvolutionRuntime, defaultEvolutionKnownGood, evolutionServiceSigner } from '../src/context/evolution-runtime.ts'

const NOW = 1_800_000_000_000
function tuple() { return { tool: 'memory.search', target_class: 'memory', target_scope: 'local_ephemeral', operation: 'read', data_class: 'public', purpose: 'production', reversibility: 'reversible', resource: Object.fromEntries(RESOURCE_FIELDS.map(field => [field, 10])), destination: { kind: 'local', canonical_uri: '', account: '', project: '', region: '' }, external_effect: 'none', sync_reachable: false } }

test('evolution runtime initializes an isolated signer and restores persisted experiments', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-evolution-runtime-'))
  const db = openSqlite(':memory:')
  const options = { database: db, directory: dir, secret: Buffer.alloc(32, 7), signerId: 'test-evolution', now: () => NOW }
  let runtime = await createEvolutionRuntime(options)
  const signer = evolutionServiceSigner(runtime.vault.getSigner())
  const initial = defaultEvolutionKnownGood(signer.publicKey)
  const genesis = new KnownGoodRegistry(initial, signer).current()
  const manifest = sealEffectManifest({ schema_version: 'effect/v1', artifact_digest: hashText('runtime-candidate'), known_good_digest: genesis.known_good_digest, effects: [tuple()], dynamic_edges: [], compensation_evidence: [], dependency_digests: [], safety_boundary_changed: false, manifest_hash: '' })
  runtime.service.createCandidate({ experimentId: 'exp:runtime', candidateId: 'candidate:runtime', manifest, parentArtifactDigest: genesis.artifact_digest, knownGood: initial })
  assert.equal(runtime.service.getSnapshot().experiments.length, 1)
  assert.equal(JSON.stringify(runtime.vault.publicState).includes('privateKey'), false)
  await runtime.close()
  runtime = await createEvolutionRuntime(options)
  assert.equal(runtime.service.getSnapshot().experiments[0].experiment_id, 'exp:runtime')
  await runtime.close()
  db.close()
  rmSync(dir, { recursive: true, force: true })
})
