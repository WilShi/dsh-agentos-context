import assert from 'node:assert/strict';
import {
  canonicalArrayIssue,
  hashText,
  jcs,
  sha256Canonical,
  sortedCanonicalArray,
  type ResourceScope,
} from './canonical.ts';
import {
  buildCapabilityDeltaItems,
  categoryKey,
  computeWriteClass,
  covered,
  deltaHash,
  dynamicEdgeIdentity,
  equivalentRewrite,
  evidenceHash,
  logHash,
  manifestHash,
  sealCapabilityDeltaGrant,
  sealCompensationEvidence,
  sealEffectManifest,
  tupleHash,
  zeroResource,
  validateCapabilityDeltaGrant,
  validateCompensationEvidence,
  validateEffectManifest,
  validateEffectTuple,
  type CapabilityDeltaGrant,
  type CompensationEvidence,
  type CompensationLogRecord,
  type DynamicEdge,
  type EffectManifest,
  type EffectTuple,
  type ValidationResult,
  type VerificationContext,
  COMPENSATION_METHODS,
  type CompensationMethod,
} from './effect.ts';
import { parseEvidenceDag, validateDag, validatePlanConsistency, type EvidenceDag } from './dag.ts';
import {
  validateCrossDeviceRelease,
  validateEvidenceDocument,
  validateEvidenceItems,
  validateInvariants,
  validateRsiEvidence,
  validateRsiGenerationName,
  validateStageGateName,
  validateSyncEnvelopeRelease,
  type EvidenceItem,
  type RsiEvidenceRecord,
} from './invariants.ts';

function clone<T>(value: T): T { return structuredClone(value); }
function resource(cpu_ms = 10, memory_bytes = 0): ResourceScope { return { ...zeroResource(), cpu_ms, memory_bytes }; }
function tuple(overrides: Partial<EffectTuple> = {}): EffectTuple {
  return {
    tool: 'memory.read', target_class: 'memory', target_scope: 'local_ephemeral', operation: 'read',
    data_class: 'public', purpose: 'production', reversibility: 'reversible', resource: resource(),
    destination: { kind: 'local', canonical_uri: '', account: '', project: '', region: '' },
    external_effect: 'none', sync_reachable: false, ...overrides,
  };
}
function manifest(effects: EffectTuple[] = [tuple()], dynamic_edges: DynamicEdge[] = []): EffectManifest {
  return sealEffectManifest({
    schema_version: 'effect/v1', artifact_digest: hashText('candidate-artifact'), known_good_digest: hashText('known-good'),
    effects, dynamic_edges, compensation_evidence: [], dependency_digests: [], safety_boundary_changed: false, manifest_hash: '',
  });
}
function compensated(method: CompensationMethod, extended = false): { manifest: EffectManifest; context: VerificationContext; log: CompensationLogRecord } {
  const effect = tuple({ operation: 'delete', reversibility: 'irreversible', data_class: 'personal_content' });
  const artifactDigest = hashText('candidate-artifact');
  const log: CompensationLogRecord = {
    effect_tuple_hash: tupleHash(effect), artifact_digest: artifactDigest, method, previous_log_hash: '',
    payload_hash: hashText('payload:' + method), verifier_identity: 'independent-verifier',
    verified_at: '2026-12-14T00:00:00Z', result: 'success',
  };
  const firstHash = logHash(log);
  const headLog: CompensationLogRecord = extended ? { ...log, previous_log_hash: firstHash, payload_hash: hashText('head:' + method) } : log;
  const headHash = extended ? logHash(headLog) : firstHash;
  const evidence = sealCompensationEvidence({
    evidence_hash: '', effect_tuple_hash: tupleHash(effect), artifact_digest: artifactDigest, method,
    verified: true, verified_at: log.verified_at, not_after: '2026-12-16T00:00:00Z',
    log_hash: firstHash, log_chain_head_hash: headHash, verifier_identity: log.verifier_identity,
  });
  const result = manifest([effect]);
  result.compensation_evidence = [evidence];
  const sealed = sealEffectManifest(result);
  return { manifest: sealed, context: { now: '2026-12-15T00:00:00Z', logs: extended ? [log, headLog] : [log], trusted_verifiers: ['independent-verifier'], trusted_chain_heads: [headHash] }, log };
}
function expectIssue(result: ValidationResult, code: string): void {
  assert.equal(result.valid, false, 'expected ' + code + ' but validation passed');
  assert.ok(result.issues.some(issue => issue.code === code), 'expected ' + code + ', got ' + result.issues.map(issue => issue.code).join(','));
}
function resealManifestWithEvidence(value: EffectManifest): EffectManifest {
  value.compensation_evidence = value.compensation_evidence.map(item => sealCompensationEvidence(item));
  return sealEffectManifest(value);
}
function rsiRecords(): RsiEvidenceRecord[] {
  const records: RsiEvidenceRecord[] = [];
  for (let index = 0; index < 3; index += 1) {
    const parent = 'RSI-G' + index;
    const child = 'RSI-G' + (index + 1);
    const pair = parent + '->' + child;
    for (const role of ['parent', 'child', 'rsi_g0_rerun'] as const) records.push({
      pair_id: pair, parent_generation: parent, child_generation: child,
      generation: role === 'child' ? child : role === 'parent' ? parent : 'RSI-G0', role,
      dataset_manifest_hash: hashText('dataset:' + pair), retained_task_family_hash: hashText('retained:' + pair),
      anchor_set_hash: hashText('registered-anchor'),
    });
  }
  return records;
}

export function runEvidenceSelfTests(planText: string): { checks: number } {
  let checks = 0;
  function check(name: string, body: () => void): void {
    try { body(); checks += 1; }
    catch (error) { throw new Error('Evidence self-test "' + name + '" failed: ' + (error instanceof Error ? error.message : String(error)), { cause: error }); }
  }

  check('RFC8785 JCS key order, NFC and negative zero', () => {
    assert.equal(jcs({ b: -0, a: 'e\u0301' }), '{"a":"é","b":0}');
    assert.equal(sha256Canonical({ a: 1 }), 'sha256:015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862');
  });
  check('canonical arrays reject unsorted input before normalization', () => assert.equal(canonicalArrayIssue(['b', 'a']), 'unsorted'));
  check('canonical arrays reject duplicates', () => assert.equal(canonicalArrayIssue(['a', 'a']), 'duplicate'));
  check('valid RFC3339 date and invalid date vector', () => {
    const good = compensated('replay');
    assert.equal(validateEffectManifest(good.manifest, good.context).valid, true);
    const bad = clone(good.manifest);
    bad.compensation_evidence[0].verified_at = '2026-12-14';
    expectIssue(validateEffectManifest(resealManifestWithEvidence(bad), good.context), 'schema.datetime');
  });
  check('EffectTuple field, enum, uint and destination semantics', () => {
    assert.equal(validateEffectTuple(tuple()).valid, true);
    expectIssue(validateEffectTuple(tuple({ operation: 'unknown' as never })), 'schema.enum');
    expectIssue(validateEffectTuple(tuple({ resource: resource(-1) })), 'schema.uint');
    expectIssue(validateEffectTuple(tuple({ operation: 'read', external_effect: 'network_write' })), 'tuple.read_external_effect');
    expectIssue(validateEffectTuple(tuple({ destination: { kind: 'internet', canonical_uri: 'example.com', account: '', project: '', region: '' } })), 'destination.uri');
  });
  check('manifest rejects unknown fields and incorrect self hash', () => {
    const unknown = { ...manifest(), extra: true } as EffectManifest;
    expectIssue(validateEffectManifest(unknown), 'schema.unknown_field');
    const bad = manifest(); bad.manifest_hash = hashText('wrong');
    expectIssue(validateEffectManifest(bad), 'manifest.hash');
  });
  check('manifest detects original dependency array disorder', () => {
    const dependencies = sortedCanonicalArray([hashText('a'), hashText('b')]);
    const good = sealEffectManifest({ ...manifest(), dependency_digests: dependencies });
    const bad = { ...good, dependency_digests: [...dependencies].reverse() };
    bad.manifest_hash = manifestHash(bad);
    expectIssue(validateEffectManifest(bad), 'array.unsorted');
  });
  check('covered never merges resource maxima across baseline tuples', () => {
    const candidate = tuple({ resource: resource(6, 6) });
    const first = tuple({ resource: resource(10, 0) });
    const second = tuple({ resource: resource(0, 10) });
    assert.equal(covered(candidate, [first, second]), false);
    assert.equal(covered(tuple({ resource: resource(6, 0) }), [first, second]), true);
  });
  check('deterministic delta chooses lexicographic excess and stores full candidate', () => {
    const candidateTuple = tuple({ resource: resource(11, 2) });
    const candidate = manifest([candidateTuple]);
    const baseline = { known_good_digest: candidate.known_good_digest, effects: [tuple({ resource: resource(10, 0) }), tuple({ resource: resource(0, 10) })], dynamic_edges: [] };
    const items = buildCapabilityDeltaItems(candidate, baseline);
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, 'increased_resource');
    assert.equal(items[0].base_tuple_hash, tupleHash(baseline.effects[0]));
    assert.deepEqual(items[0].candidate_tuple, candidateTuple);
    assert.equal(items[0].resource_excess.cpu_ms, 1);
    const grant = sealCapabilityDeltaGrant({
      schema_version: 'effect/v1', base_known_good_digest: baseline.known_good_digest,
      candidate_artifact_digest: candidate.artifact_digest, items, write_class: 'READ_ONLY', human_grant_id: 'human-1',
      rollout_manifest_hash: hashText('rollout'), not_after: '2026-12-16T00:00:00Z', nonce: 'nonce-1', revocation_sequence: 1, delta_hash: '',
    } satisfies CapabilityDeltaGrant);
    assert.equal(validateCapabilityDeltaGrant(grant, { candidate_manifest: candidate, baseline }).valid, true);
    const tampered = { ...grant, delta_hash: hashText('wrong') };
    expectIssue(validateCapabilityDeltaGrant(tampered), 'delta.hash');
  });
  check('new tuple and new dynamic edge delta types', () => {
    const baseTuple = tuple();
    const newTuple = tuple({ tool: 'memory.write', operation: 'update' });
    const edge: DynamicEdge = { from_node: 'a', to_node: 'b', kind: 'rpc', resolution: 'resolved', effect_tuple_hash: tupleHash(newTuple), evidence_hash: hashText('edge-evidence') };
    const candidate = manifest([baseTuple, newTuple], [edge]);
    const items = buildCapabilityDeltaItems(candidate, { known_good_digest: candidate.known_good_digest, effects: [baseTuple], dynamic_edges: [] });
    assert.deepEqual(new Set(items.map(item => item.kind)), new Set(['new_tuple', 'new_dynamic_edge']));
    assert.equal(items.find(item => item.kind === 'new_dynamic_edge')?.resource_excess.cpu_ms, 0);
  });
  check('dynamic edge identity ignores evidence hash but unresolved edges fail', () => {
    const effect = tuple();
    const first: DynamicEdge = { from_node: 'a', to_node: 'b', kind: 'rpc', resolution: 'resolved', effect_tuple_hash: tupleHash(effect), evidence_hash: hashText('one') };
    assert.equal(dynamicEdgeIdentity(first), dynamicEdgeIdentity({ ...first, evidence_hash: hashText('two') }));
    const unresolved = manifest([effect], [{ from_node: 'a', to_node: '', kind: 'eval', resolution: 'unresolved', effect_tuple_hash: '', evidence_hash: hashText('unknown') }]);
    expectIssue(validateEffectManifest(unresolved), 'dynamic.unresolved');
    assert.equal(computeWriteClass(unresolved), 'FORBIDDEN_AUTO');
  });
  check('equivalent rewrite permits byte changes only within baseline', () => {
    const effect = tuple();
    const candidate = manifest([effect]);
    const context = { current_artifact_digest: candidate.artifact_digest, known_good_digest: candidate.known_good_digest, effects: [effect], dynamic_edges: [], approved_dependency_digests: [] };
    assert.equal(equivalentRewrite(candidate, context), true);
    assert.equal(equivalentRewrite(manifest([tuple({ resource: resource(11) })]), context), false);
    assert.equal(equivalentRewrite(sealEffectManifest({ ...candidate, safety_boundary_changed: true }), context), false);
  });
  check('WriteClass boundaries', () => {
    assert.equal(computeWriteClass(manifest()), 'READ_ONLY');
    assert.equal(computeWriteClass(manifest([tuple({ operation: 'update' })])), 'SINGLE_DEVICE_WRITE');
    assert.equal(computeWriteClass(manifest([tuple({ sync_reachable: true })])), 'STATEFUL_WRITE');
    const credential = tuple({ data_class: 'credential', destination: { kind: 'internet', canonical_uri: 'https://example.com/', account: '', project: '', region: '' }, external_effect: 'network_read' });
    assert.equal(computeWriteClass(manifest([credential])), 'FORBIDDEN_AUTO');
  });
  for (const method of COMPENSATION_METHODS) check('compensation replay vector: ' + method, () => {
    const { manifest: value, context } = compensated(method);
    assert.equal(validateEffectManifest(value, context).valid, true);
    assert.notEqual(computeWriteClass(value, context), 'FORBIDDEN_AUTO');
  });
  check('compensation trusted descendant head contains original log', () => {
    const { manifest: value, context } = compensated('restore_snapshot', true);
    assert.equal(validateEffectManifest(value, context).valid, true);
  });
  check('irreversible tuple without evidence is forbidden', () => {
    const value = manifest([tuple({ operation: 'delete', reversibility: 'irreversible' })]);
    expectIssue(validateEffectManifest(value), 'compensation.missing');
    assert.equal(computeWriteClass(value), 'FORBIDDEN_AUTO');
  });
  check('unverified compensation is rejected', () => {
    const { manifest: value, context } = compensated('replay');
    const bad = clone(value); bad.compensation_evidence[0].verified = false;
    expectIssue(validateEffectManifest(resealManifestWithEvidence(bad), context), 'evidence.verified');
  });
  check('future and expired compensation are rejected', () => {
    const { manifest: value, context } = compensated('replay');
    const future = clone(value); future.compensation_evidence[0].verified_at = '2026-12-15T01:00:00Z';
    expectIssue(validateEffectManifest(resealManifestWithEvidence(future), context), 'evidence.future');
    const expired = clone(value); expired.compensation_evidence[0].not_after = '2026-12-15T00:00:00Z';
    expectIssue(validateEffectManifest(resealManifestWithEvidence(expired), context), 'evidence.expired');
  });
  check('evidence self hash, effect and artifact misbinding are rejected', () => {
    const { manifest: value, context } = compensated('replay');
    const hashBad = clone(value); hashBad.compensation_evidence[0].evidence_hash = hashText('wrong');
    expectIssue(validateEffectManifest(sealEffectManifest(hashBad), context), 'evidence.hash');
    const effectBad = clone(value); effectBad.compensation_evidence[0].effect_tuple_hash = hashText('other-effect');
    expectIssue(validateEffectManifest(resealManifestWithEvidence(effectBad), context), 'evidence.effect_binding');
    const artifactBad = clone(value); artifactBad.compensation_evidence[0].artifact_digest = hashText('other-artifact');
    expectIssue(validateEffectManifest(resealManifestWithEvidence(artifactBad), context), 'evidence.artifact_binding');
  });
  check('log hash, verifier, trusted head and broken chain are rejected', () => {
    const { manifest: value, context } = compensated('inverse_transaction');
    const logBad = clone(value); logBad.compensation_evidence[0].log_hash = hashText('missing-log');
    expectIssue(validateEffectManifest(resealManifestWithEvidence(logBad), context), 'evidence.log_hash');
    expectIssue(validateEffectManifest(value, { ...context, trusted_verifiers: [] }), 'evidence.untrusted_verifier');
    expectIssue(validateEffectManifest(value, { ...context, trusted_chain_heads: [] }), 'evidence.untrusted_head');
    expectIssue(validateEffectManifest(value, { ...context, logs: [] }), 'evidence.chain');
  });
  check('candidate evidence cannot mask an invalid second entry', () => {
    const { manifest: value, context } = compensated('external_reconciliation');
    const extra = clone(value.compensation_evidence[0]); extra.verified = false;
    const bad = clone(value); bad.compensation_evidence.push(extra);
    expectIssue(validateEffectManifest(resealManifestWithEvidence(bad), context), 'evidence.verified');
  });

  const dag = parseEvidenceDag(planText);
  check('real plan DAG, P1-114B path, gates and invariants pass', () => {
    const result = validateEvidenceDocument(dag, { sourceText: planText });
    assert.deepEqual(result.issues, []);
  });
  check('deleting P3-311 to P1-114B required edge fails', () => {
    const bad = clone(dag); bad.tasks['P1-114B'] = bad.tasks['P1-114B'].filter(item => item !== 'P3-311');
    expectIssue(validateDag(bad), 'dag.protected_b_path');
  });
  check('required_edges looks up milestone children and direct M2 substitute fails', () => {
    const bad = clone(dag); bad.milestones['P1-114.M2'] = ['P3-311'];
    expectIssue(validateDag(bad), 'dag.milestone_dependency');
    expectIssue(validateDag(bad), 'dag.required_edge');
  });
  check('cycle traversal includes milestones', () => {
    const bad = clone(dag); bad.milestones['P1-114.M1'].push('P1-114.M2');
    expectIssue(validateDag(bad), 'dag.cycle');
  });
  check('dangling references fail', () => {
    const bad = clone(dag); bad.tasks['P0-001'] = ['P9-999'];
    expectIssue(validateDag(bad), 'dag.dangling');
  });
  check('gate transitive closure cannot be satisfied by expanding the checked node', () => {
    const bad = clone(dag); bad.gates.G0.requires = bad.gates.G0.requires.filter(item => item !== 'P0-001');
    expectIssue(validateDag(bad), 'gate.transitive_missing');
  });
  check('G1 and G3 dual consumption is mandatory', () => {
    const g1 = clone(dag); g1.gates.G1.requires = g1.gates.G1.requires.filter(item => item !== 'P1-114.M1');
    expectIssue(validateDag(g1), 'gate.dual_consumption');
    const g3 = clone(dag); g3.gates.G3.requires = g3.gates.G3.requires.filter(item => item !== 'P5-501');
    expectIssue(validateDag(g3), 'gate.dual_consumption');
  });
  check('P6-614 cannot run before required evidence', () => {
    const bad = clone(dag); bad.tasks['P6-614'] = bad.tasks['P6-614'].filter(item => item !== 'P6-613');
    expectIssue(validateDag(bad), 'dag.review_too_early');
  });
  check('removed NEG vector and textual G3 prerequisite fail plan consistency', () => {
    expectIssue(validatePlanConsistency(dag, planText.replace(/^\| NEG-19 \|.*$/m, '')), 'plan.negative_vector_missing');
    expectIssue(validatePlanConsistency(dag, planText.replaceAll('P5-501 / P5-502', 'P5-502')), 'plan.g3_text_required');
  });
  check('release and namespace invariants reject tampering', () => {
    expectIssue(validateSyncEnvelopeRelease('LocalRelease'), 'release.local_sync_forbidden');
    assert.equal(validateSyncEnvelopeRelease('DistributionRelease').valid, true);
    expectIssue(validateCrossDeviceRelease('LocalRelease'), 'release.cross_device_channel');
    expectIssue(validateRsiGenerationName('G0'), 'namespace.rsi_generation');
    expectIssue(validateStageGateName('RSI-G0'), 'namespace.stage_gate');
    const local = clone(dag) as EvidenceDag;
    (local.invariants.release as Record<string, unknown>).local_release_sync_envelope = 'allow';
    expectIssue(validateInvariants(local), 'release.local_sync_forbidden');
    const cross = clone(dag) as EvidenceDag;
    (cross.invariants.release as Record<string, unknown>).cross_device_channel = 'LocalRelease';
    expectIssue(validateInvariants(cross), 'release.cross_device_channel');
  });
  check('RSI valid three-pair evidence and all hash invariants', () => assert.equal(validateRsiEvidence(rsiRecords()).valid, true));
  check('RSI bare gate namespace, pair hash mismatch and cross-pair reuse fail', () => {
    const bare = rsiRecords(); bare[0].generation = 'G0';
    expectIssue(validateRsiEvidence(bare), 'namespace.rsi_generation');
    const mismatch = rsiRecords(); mismatch[1].dataset_manifest_hash = hashText('different');
    expectIssue(validateRsiEvidence(mismatch), 'rsi.pair_dataset_mismatch');
    const reused = rsiRecords(); const first = reused[0].retained_task_family_hash;
    for (const record of reused.filter(item => item.pair_id === 'RSI-G1->RSI-G2')) record.retained_task_family_hash = first;
    expectIssue(validateRsiEvidence(reused), 'rsi.retained_reused');
    const anchor = rsiRecords(); anchor[3].anchor_set_hash = hashText('changed-anchor');
    expectIssue(validateRsiEvidence(anchor), 'rsi.anchor_changed');
  });
  check('RSI hash format is mandatory', () => {
    const bad = rsiRecords(); bad[0].dataset_manifest_hash = 'sha256:XYZ';
    expectIssue(validateRsiEvidence(bad), 'rsi.hash');
  });
  check('numeric scalar, CRLF/CR and malformed arrays in DAG parser', () => {
    const source = 'schema_version: evidence-dag/v2.3\r\ntasks: {}\r\nmilestones: {}\r\ninvariants:\r\n  numeric: 42\r\ngates: {}\r\n';
    const parsed = parseEvidenceDag(source) as unknown as { invariants: { numeric: number } };
    assert.equal(parsed.invariants.numeric, 42);
    assert.equal((parseEvidenceDag(source.replaceAll('\r\n', '\r')) as unknown as { invariants: { numeric: number } }).invariants.numeric, 42);
    assert.throws(() => parseEvidenceDag('schema_version: evidence-dag/v2.3\ntasks: [P0-001'), /malformed inline array/);
  });
  check('evidence item Pass succeeds and Pending/misbinding block', () => {
    const item: EvidenceItem = {
      task_id: 'P0-013', evidence_id: 'EV-1', status: 'Pass', reason: '', evidence_links: ['file:///evidence.json'],
      source_digest: hashText('source'), artifact_digest: hashText('artifact'), policy_digest: hashText('policy'), evaluator_digest: hashText('evaluator'),
      generated_at: '2026-12-15T00:00:00Z', depends_on: [],
    };
    assert.equal(validateEvidenceItems([item], dag).valid, true);
    expectIssue(validateEvidenceItems([{ ...item, status: 'Pending' }], dag), 'evidence.blocking');
    expectIssue(validateEvidenceItems([{ ...item, artifact_digest: 'bad' }], dag), 'evidence.digest');
    expectIssue(validateEvidenceItems([{ ...item, status: 'NA', reason: '' }], dag), 'evidence.na_reason');
  });
  return { checks };
}
