import { isHash } from './canonical.ts';
import { COMPENSATION_METHODS, EFFECT_SCHEMA_VERSION, type EvidenceIssue, type ValidationResult } from './effect.ts';
import { REQUIRED_EDGES, validateDag, validatePlanConsistency, type EvidenceDag } from './dag.ts';

export const RSI_GENERATIONS = ['RSI-G0', 'RSI-G1', 'RSI-G2', 'RSI-G3'] as const;
export type RsiGeneration = typeof RSI_GENERATIONS[number];
export type RsiRole = 'parent' | 'child' | 'rsi_g0_rerun';

export interface RsiEvidenceRecord {
  pair_id: string;
  parent_generation: string;
  child_generation: string;
  generation: string;
  role: RsiRole;
  dataset_manifest_hash: string;
  retained_task_family_hash: string;
  anchor_set_hash: string;
}

export type EvidenceStatus = 'Pass' | 'Fail' | 'Pending' | 'Missing' | 'NA';
export interface EvidenceItem {
  task_id: string;
  evidence_id: string;
  status: EvidenceStatus;
  reason: string;
  evidence_links: string[];
  source_digest: string;
  artifact_digest: string;
  policy_digest: string;
  evaluator_digest: string;
  generated_at: string;
  depends_on: string[];
}

export interface EvidenceDocumentOptions {
  sourceText?: string;
  rsiEvidence?: unknown;
  evidenceItems?: unknown;
}

function result(issues: EvidenceIssue[]): ValidationResult { return { valid: issues.length === 0, issues }; }
function add(issues: EvidenceIssue[], code: string, path: string, message: string): void { issues.push({ code, path, message }); }
function isObject(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function merge(...results: ValidationResult[]): ValidationResult { return result(results.flatMap(item => item.issues)); }
function exact(value: unknown, expected: unknown, code: string, path: string, issues: EvidenceIssue[]): void {
  if (JSON.stringify(value) !== JSON.stringify(expected)) add(issues, code, path, 'expected ' + JSON.stringify(expected));
}
function stringArray(value: unknown): value is string[] { return Array.isArray(value) && value.every(entry => typeof entry === 'string'); }

export function validateStageGateName(value: unknown): ValidationResult {
  const issues: EvidenceIssue[] = [];
  if (typeof value !== 'string' || !/^G[0-6]$/.test(value)) add(issues, 'namespace.stage_gate', '$.stage_gate', 'stage gate must match ^G[0-6]$ and cannot use an RSI generation');
  return result(issues);
}

export function validateRsiGenerationName(value: unknown): ValidationResult {
  const issues: EvidenceIssue[] = [];
  if (typeof value !== 'string' || !/^RSI-G[0-3]$/.test(value)) add(issues, 'namespace.rsi_generation', '$.generation', 'RSI generation must match ^RSI-G[0-3]$; bare G0-G3 is forbidden');
  return result(issues);
}

export function validateSyncEnvelopeRelease(channel: unknown): ValidationResult {
  const issues: EvidenceIssue[] = [];
  if (channel !== 'DistributionRelease') add(issues, 'release.local_sync_forbidden', '$.release_channel', 'only DistributionRelease may enter SyncEnvelope; LocalRelease and candidates are forbidden');
  return result(issues);
}

export function validateCrossDeviceRelease(channel: unknown): ValidationResult {
  const issues: EvidenceIssue[] = [];
  if (channel !== 'DistributionRelease') add(issues, 'release.cross_device_channel', '$.release_channel', 'cross-device release must be DistributionRelease');
  return result(issues);
}

export function validateRsiEvidence(value: unknown): ValidationResult {
  const issues: EvidenceIssue[] = [];
  if (!Array.isArray(value)) { add(issues, 'rsi.schema', '$.rsi_evidence', 'RSI evidence must be an array'); return result(issues); }
  const records = value as Array<Partial<RsiEvidenceRecord>>;
  const expectedPairs = ['RSI-G0->RSI-G1', 'RSI-G1->RSI-G2', 'RSI-G2->RSI-G3'];
  const retainedByPair = new Map<string, string>();
  const anchors = new Set<string>();
  records.forEach((record, index) => {
    const path = '$.rsi_evidence[' + index + ']';
    if (!isObject(record)) { add(issues, 'rsi.schema', path, 'record must be an object'); return; }
    for (const field of ['pair_id', 'parent_generation', 'child_generation', 'generation', 'role', 'dataset_manifest_hash', 'retained_task_family_hash', 'anchor_set_hash']) if (!Object.hasOwn(record, field)) add(issues, 'rsi.required', path + '.' + field, 'missing RSI evidence field');
    for (const field of ['dataset_manifest_hash', 'retained_task_family_hash', 'anchor_set_hash'] as const) if (!isHash(record[field])) add(issues, 'rsi.hash', path + '.' + field, 'expected RFC 8785/JCS SHA-256 digest');
    issues.push(...validateRsiGenerationName(record.generation).issues.map(issue => ({ ...issue, path: path + '.generation' })));
    issues.push(...validateRsiGenerationName(record.parent_generation).issues.map(issue => ({ ...issue, path: path + '.parent_generation' })));
    issues.push(...validateRsiGenerationName(record.child_generation).issues.map(issue => ({ ...issue, path: path + '.child_generation' })));
    if (!['parent', 'child', 'rsi_g0_rerun'].includes(record.role as string)) add(issues, 'rsi.role', path + '.role', 'unknown pair role');
    if (record.pair_id !== record.parent_generation + '->' + record.child_generation) add(issues, 'rsi.pair_binding', path + '.pair_id', 'pair_id must equal parent->child');
    if (!expectedPairs.includes(record.pair_id as string)) add(issues, 'rsi.pair_sequence', path + '.pair_id', 'pairs must be RSI-G0→G1, G1→G2 and G2→G3');
    if (record.role === 'parent' && record.generation !== record.parent_generation) add(issues, 'rsi.parent_binding', path + '.generation', 'parent role must use parent generation');
    if (record.role === 'child' && record.generation !== record.child_generation) add(issues, 'rsi.child_binding', path + '.generation', 'child role must use child generation');
    if (record.role === 'rsi_g0_rerun' && record.generation !== 'RSI-G0') add(issues, 'rsi.rerun_binding', path + '.generation', 'pair control rerun must use RSI-G0');
    if (typeof record.anchor_set_hash === 'string') anchors.add(record.anchor_set_hash);
    if (typeof record.retained_task_family_hash === 'string') {
      if (retainedByPair.has(record.pair_id as string) && retainedByPair.get(record.pair_id as string) !== record.retained_task_family_hash) add(issues, 'rsi.pair_retained_mismatch', path + '.retained_task_family_hash', 'parent, child and RSI-G0 rerun must share the retained family');
      retainedByPair.set(record.pair_id as string, record.retained_task_family_hash);
    }
  });
  if (anchors.size > 1) add(issues, 'rsi.anchor_changed', '$.rsi_evidence.anchor_set_hash', 'anchor_set_hash must be shared across all generations');
  for (const pair of expectedPairs) {
    const pairRecords = records.filter(record => record?.pair_id === pair);
    if (pairRecords.length !== 3) add(issues, 'rsi.pair_incomplete', '$.rsi_evidence.' + pair, 'each pair requires parent, child and RSI-G0 rerun records');
    for (const role of ['parent', 'child', 'rsi_g0_rerun']) if (pairRecords.filter(record => record.role === role).length !== 1) add(issues, 'rsi.pair_role', '$.rsi_evidence.' + pair + '.' + role, 'pair must have exactly one ' + role + ' record');
    if (pairRecords.length > 0) {
      const dataset = pairRecords[0].dataset_manifest_hash;
      const retained = pairRecords[0].retained_task_family_hash;
      for (const record of pairRecords) {
        if (record.dataset_manifest_hash !== dataset) add(issues, 'rsi.pair_dataset_mismatch', '$.rsi_evidence.' + pair, 'parent, child and RSI-G0 rerun must share dataset_manifest_hash');
        if (record.retained_task_family_hash !== retained) add(issues, 'rsi.pair_retained_mismatch', '$.rsi_evidence.' + pair, 'parent, child and RSI-G0 rerun must share retained_task_family_hash');
      }
    }
  }
  const retainedOwners = new Map<string, string>();
  for (const [pair, hash] of retainedByPair) {
    if (retainedOwners.has(hash) && retainedOwners.get(hash) !== pair) add(issues, 'rsi.retained_reused', '$.rsi_evidence.' + pair, 'retained task family hash must be unique per parent→child pair');
    retainedOwners.set(hash, pair);
  }
  return result(issues);
}

export function validateInvariants(dag: EvidenceDag, options: EvidenceDocumentOptions = {}): ValidationResult {
  const issues: EvidenceIssue[] = [];
  const root = dag.invariants;
  if (!isObject(root)) { add(issues, 'invariants.schema', '$.invariants', 'missing machine invariants'); return result(issues); }
  const release = root.release;
  if (!isObject(release)) add(issues, 'invariants.release', '$.invariants.release', 'missing release invariants');
  else {
    exact(release.effect_schema, EFFECT_SCHEMA_VERSION, 'release.effect_schema', '$.invariants.release.effect_schema', issues);
    exact(release.local_release_sync_envelope, 'forbid', 'release.local_sync_forbidden', '$.invariants.release.local_release_sync_envelope', issues);
    exact(release.cross_device_channel, 'DistributionRelease', 'release.cross_device_channel', '$.invariants.release.cross_device_channel', issues);
    for (const field of ['device_id', 'device_generation', 'os', 'arch']) if (!stringArray(release.local_target_required) || !release.local_target_required.includes(field)) add(issues, 'release.local_target', '$.invariants.release.local_target_required', 'LocalRelease target requires ' + field);
  }
  const compensation = root.compensation_evidence;
  if (!isObject(compensation)) add(issues, 'invariants.compensation', '$.invariants.compensation_evidence', 'missing compensation invariants');
  else {
    exact(compensation.schema, EFFECT_SCHEMA_VERSION, 'compensation.schema', '$.invariants.compensation_evidence.schema', issues);
    exact(compensation.methods, [...COMPENSATION_METHODS], 'compensation.methods', '$.invariants.compensation_evidence.methods', issues);
    for (const field of ['evidence_hash', 'effect_tuple_hash', 'artifact_digest', 'method', 'verified', 'verified_at', 'not_after', 'log_hash', 'log_chain_head_hash', 'verifier_identity']) if (!stringArray(compensation.required_fields) || !compensation.required_fields.includes(field)) add(issues, 'compensation.required_fields', '$.invariants.compensation_evidence.required_fields', 'missing required field ' + field);
    for (const field of ['irreversible_requires_valid_log_evidence', 'reject_expired_unverified_or_misbound_entries']) exact(compensation[field], true, 'compensation.flag', '$.invariants.compensation_evidence.' + field, issues);
  }
  const namespaces = root.namespaces;
  if (!isObject(namespaces)) add(issues, 'invariants.namespaces', '$.invariants.namespaces', 'missing namespaces');
  else {
    exact(namespaces.stage_gate, '^G[0-6]$', 'namespace.stage_gate', '$.invariants.namespaces.stage_gate', issues);
    exact(namespaces.rsi_generation, '^RSI-G[0-3]$', 'namespace.rsi_generation', '$.invariants.namespaces.rsi_generation', issues);
    exact(namespaces.rsi_generations, [...RSI_GENERATIONS], 'namespace.rsi_generations', '$.invariants.namespaces.rsi_generations', issues);
  }
  const rsi = root.rsi_evidence;
  if (!isObject(rsi)) add(issues, 'invariants.rsi', '$.invariants.rsi_evidence', 'missing RSI invariants');
  else {
    exact(rsi.canonicalization, 'RFC8785/JCS', 'rsi.canonicalization', '$.invariants.rsi_evidence.canonicalization', issues);
    exact(rsi.hash_pattern, '^sha256:[0-9a-f]{64}$', 'rsi.hash_pattern', '$.invariants.rsi_evidence.hash_pattern', issues);
    for (const field of ['dataset_manifest_hash', 'retained_task_family_hash', 'anchor_set_hash']) if (!stringArray(rsi.required_fields) || !rsi.required_fields.includes(field)) add(issues, 'rsi.required', '$.invariants.rsi_evidence.required_fields', 'missing hash field ' + field);
    for (const field of ['one_fresh_retained_family_per_parent_child_pair', 'same_dataset_for_parent_child_and_rsi_g0_rerun', 'parent_child_and_rsi_g0_rerun_share_retained_task_family_hash', 'retained_task_family_unique_per_pair', 'anchor_set_shared_across_generations']) exact(rsi[field], true, 'rsi.flag', '$.invariants.rsi_evidence.' + field, issues);
  }
  const protectedEdges = root.protected_edges;
  if (!Array.isArray(protectedEdges)) add(issues, 'invariants.protected_edges', '$.invariants.protected_edges', 'protected_edges must be an array');
  else {
    const declarations = new Set(protectedEdges.filter(Array.isArray).map(edge => JSON.stringify(edge)));
    for (const [parent, child] of REQUIRED_EDGES.filter(([parent]) => ['P1-110', 'P1-115', 'P1-114.M2', 'P3-311', 'P1-114B'].includes(parent))) {
      if (!declarations.has(JSON.stringify([parent, child]))) add(issues, 'invariants.protected_edge_removed', '$.invariants.protected_edges', 'missing protected declaration ' + parent + ' -> ' + child);
      const dependencies = dag.tasks[child] ?? dag.milestones[child];
      if (!dependencies?.includes(parent)) add(issues, 'invariants.protected_edge_dag', '$.invariants.protected_edges', 'DAG lacks protected edge ' + parent + ' -> ' + child);
    }
  }
  const gateRequired = root.gate_required;
  if (!isObject(gateRequired) || !stringArray(gateRequired.G3)) add(issues, 'invariants.g3', '$.invariants.gate_required.G3', 'G3 machine prerequisites are missing');
  else for (const task of ['P5-501', 'P5-502']) {
    if (!gateRequired.G3.includes(task)) add(issues, 'invariants.g3_required', '$.invariants.gate_required.G3', 'G3 machine gate requires ' + task);
    if (!dag.gates.G3?.requires.includes(task)) add(issues, 'invariants.g3_dag', '$.gates.G3.requires', 'G3 DAG gate requires ' + task);
  }
  if (options.rsiEvidence !== undefined) issues.push(...validateRsiEvidence(options.rsiEvidence).issues);
  return result(issues);
}

export function validateEvidenceItems(value: unknown, dag: EvidenceDag): ValidationResult {
  const issues: EvidenceIssue[] = [];
  if (!Array.isArray(value)) { add(issues, 'evidence.schema', '$.evidence', 'evidence items must be an array'); return result(issues); }
  const required = ['task_id', 'evidence_id', 'status', 'reason', 'evidence_links', 'source_digest', 'artifact_digest', 'policy_digest', 'evaluator_digest', 'generated_at', 'depends_on'];
  const ids = new Set<string>();
  const knownTasks = new Set([...Object.keys(dag.tasks), ...Object.keys(dag.milestones), ...Object.keys(dag.gates)]);
  for (const [index, raw] of value.entries()) {
    const path = '$.evidence[' + index + ']';
    if (!isObject(raw)) { add(issues, 'evidence.schema', path, 'evidence item must be an object'); continue; }
    for (const field of required) if (!Object.hasOwn(raw, field)) add(issues, 'evidence.required', path + '.' + field, 'missing required evidence field');
    for (const field of Object.keys(raw)) if (!required.includes(field)) add(issues, 'evidence.unknown_field', path + '.' + field, 'unknown evidence field');
    if (typeof raw.task_id !== 'string' || !knownTasks.has(raw.task_id)) add(issues, 'evidence.task_binding', path + '.task_id', 'unknown task/milestone/gate binding');
    if (typeof raw.evidence_id !== 'string' || !raw.evidence_id) add(issues, 'evidence.id', path + '.evidence_id', 'evidence_id must be non-empty');
    else if (ids.has(raw.evidence_id)) add(issues, 'evidence.duplicate', path + '.evidence_id', 'duplicate evidence_id');
    else ids.add(raw.evidence_id);
    if (!['Pass', 'Fail', 'Pending', 'Missing', 'NA'].includes(raw.status as string)) add(issues, 'evidence.status', path + '.status', 'unknown evidence status');
    if (['Fail', 'Pending', 'Missing'].includes(raw.status as string)) add(issues, 'evidence.blocking', path + '.status', raw.status + ' blocks the gate');
    if (typeof raw.reason !== 'string' || (raw.status === 'NA' && !raw.reason)) add(issues, 'evidence.na_reason', path + '.reason', 'NA evidence requires a reason');
    if (!stringArray(raw.evidence_links) || (raw.status === 'Pass' && raw.evidence_links.length === 0)) add(issues, 'evidence.links', path + '.evidence_links', 'Pass evidence requires at least one evidence link');
    for (const field of ['source_digest', 'artifact_digest', 'policy_digest', 'evaluator_digest']) if (!isHash(raw[field])) add(issues, 'evidence.digest', path + '.' + field, 'invalid evidence digest binding');
    if (typeof raw.generated_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(raw.generated_at) || !Number.isFinite(Date.parse(raw.generated_at))) add(issues, 'evidence.datetime', path + '.generated_at', 'invalid evidence generation time');
    if (!stringArray(raw.depends_on)) add(issues, 'evidence.dependencies', path + '.depends_on', 'depends_on must be a string array');
  }
  for (const [index, raw] of value.entries()) if (isObject(raw) && stringArray(raw.depends_on)) for (const dependency of raw.depends_on) if (!ids.has(dependency)) add(issues, 'evidence.dependency_dangling', '$.evidence[' + index + '].depends_on', 'unknown dependency evidence ID ' + dependency);
  return result(issues);
}

export function validateEvidenceDocument(dag: EvidenceDag, options: EvidenceDocumentOptions = {}): ValidationResult {
  const results = [validateDag(dag), validateInvariants(dag, options)];
  if (options.sourceText !== undefined) results.push(validatePlanConsistency(dag, options.sourceText));
  if (options.evidenceItems !== undefined) results.push(validateEvidenceItems(options.evidenceItems, dag));
  return merge(...results);
}
