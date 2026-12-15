import {
  RESOURCE_FIELDS,
  canonicalArrayIssue,
  deepNfcIssues,
  isHash,
  isUint,
  jcs,
  sha256Canonical,
  sha256Sorted,
  sortedCanonicalArray,
  withoutField,
  type ResourceScope,
} from './canonical.ts';

export const EFFECT_SCHEMA_VERSION = 'effect/v1';
export const COMPENSATION_METHODS = ['replay', 'inverse_transaction', 'restore_snapshot', 'external_reconciliation'] as const;
export const WRITE_CLASSES = ['READ_ONLY', 'SINGLE_DEVICE_WRITE', 'STATEFUL_WRITE', 'FORBIDDEN_AUTO'] as const;

export type CompensationMethod = typeof COMPENSATION_METHODS[number];
export type WriteClass = typeof WRITE_CLASSES[number];

export interface EvidenceIssue { code: string; path: string; message: string }
export interface ValidationResult { valid: boolean; issues: EvidenceIssue[] }

export interface Destination {
  kind: 'none' | 'local' | 'loopback' | 'lan' | 'internet' | 'relay' | 'provider';
  canonical_uri: string;
  account: string;
  project: string;
  region: string;
}

export interface EffectTuple {
  tool: string;
  target_class: 'filesystem' | 'database' | 'memory' | 'process' | 'network' | 'device' | 'provider' | 'artifact';
  target_scope: 'local_ephemeral' | 'local_authoritative' | 'shared_replica' | 'global_authoritative' | 'external';
  operation: 'read' | 'create' | 'update' | 'delete' | 'execute' | 'export' | 'admin';
  data_class: 'none' | 'public' | 'personal_metadata' | 'personal_content' | 'sensitive_content' | 'credential' | 'hidden_evaluation' | 'executable_artifact';
  purpose: 'production' | 'shadow' | 'evaluation' | 'tuning' | 'health_check' | 'rollout' | 'backup' | 'sync' | 'migration';
  reversibility: 'reversible' | 'compensable' | 'irreversible';
  resource: ResourceScope;
  destination: Destination;
  external_effect: 'none' | 'network_read' | 'network_write' | 'os_mutation' | 'third_party_mutation';
  sync_reachable: boolean;
}

export interface DynamicEdge {
  from_node: string;
  to_node: string;
  kind: 'static' | 'dynamic_import' | 'eval' | 'monkey_patch' | 'ffi' | 'reflection' | 'rpc';
  resolution: 'resolved' | 'unresolved';
  effect_tuple_hash: string;
  evidence_hash: string;
}

export interface CompensationEvidence {
  evidence_hash: string;
  effect_tuple_hash: string;
  artifact_digest: string;
  method: CompensationMethod;
  verified: boolean;
  verified_at: string;
  not_after: string;
  log_hash: string;
  log_chain_head_hash: string;
  verifier_identity: string;
}

export interface EffectManifest {
  schema_version: typeof EFFECT_SCHEMA_VERSION;
  artifact_digest: string;
  known_good_digest: string;
  effects: EffectTuple[];
  dynamic_edges: DynamicEdge[];
  compensation_evidence: CompensationEvidence[];
  dependency_digests: string[];
  safety_boundary_changed: boolean;
  manifest_hash: string;
}

export interface CompensationLogRecord {
  effect_tuple_hash: string;
  artifact_digest: string;
  method: CompensationMethod;
  previous_log_hash: string;
  payload_hash: string;
  verifier_identity: string;
  verified_at: string;
  result: string;
}

export interface VerificationContext {
  now: string | Date;
  logs: readonly CompensationLogRecord[];
  trusted_verifiers: readonly string[];
  trusted_chain_heads: readonly string[];
}

export interface CapabilityDeltaItem {
  kind: 'new_tuple' | 'increased_resource' | 'new_dynamic_edge';
  base_tuple_hash: string;
  candidate_tuple: EffectTuple | null;
  added_edge: DynamicEdge | null;
  resource_excess: ResourceScope;
}

export interface CapabilityDeltaGrant {
  schema_version: typeof EFFECT_SCHEMA_VERSION;
  base_known_good_digest: string;
  candidate_artifact_digest: string;
  items: CapabilityDeltaItem[];
  write_class: WriteClass;
  human_grant_id: string;
  rollout_manifest_hash: string;
  not_after: string;
  nonce: string;
  revocation_sequence: number;
  delta_hash: string;
}

export interface EffectBaseline {
  known_good_digest: string;
  effects: readonly EffectTuple[];
  dynamic_edges: readonly DynamicEdge[];
  approved_dependency_digests?: readonly string[];
}

const TARGET_CLASSES = ['filesystem', 'database', 'memory', 'process', 'network', 'device', 'provider', 'artifact'];
const TARGET_SCOPES = ['local_ephemeral', 'local_authoritative', 'shared_replica', 'global_authoritative', 'external'];
const OPERATIONS = ['read', 'create', 'update', 'delete', 'execute', 'export', 'admin'];
const DATA_CLASSES = ['none', 'public', 'personal_metadata', 'personal_content', 'sensitive_content', 'credential', 'hidden_evaluation', 'executable_artifact'];
const PURPOSES = ['production', 'shadow', 'evaluation', 'tuning', 'health_check', 'rollout', 'backup', 'sync', 'migration'];
const REVERSIBILITY = ['reversible', 'compensable', 'irreversible'];
const DESTINATION_KINDS = ['none', 'local', 'loopback', 'lan', 'internet', 'relay', 'provider'];
const EXTERNAL_EFFECTS = ['none', 'network_read', 'network_write', 'os_mutation', 'third_party_mutation'];
const EDGE_KINDS = ['static', 'dynamic_import', 'eval', 'monkey_patch', 'ffi', 'reflection', 'rpc'];
const RESOLUTIONS = ['resolved', 'unresolved'];

const TUPLE_FIELDS = ['tool', 'target_class', 'target_scope', 'operation', 'data_class', 'purpose', 'reversibility', 'resource', 'destination', 'external_effect', 'sync_reachable'];
const DESTINATION_FIELDS = ['kind', 'canonical_uri', 'account', 'project', 'region'];
const EDGE_FIELDS = ['from_node', 'to_node', 'kind', 'resolution', 'effect_tuple_hash', 'evidence_hash'];
const EVIDENCE_FIELDS = ['evidence_hash', 'effect_tuple_hash', 'artifact_digest', 'method', 'verified', 'verified_at', 'not_after', 'log_hash', 'log_chain_head_hash', 'verifier_identity'];
const MANIFEST_FIELDS = ['schema_version', 'artifact_digest', 'known_good_digest', 'effects', 'dynamic_edges', 'compensation_evidence', 'dependency_digests', 'safety_boundary_changed', 'manifest_hash'];
const DELTA_ITEM_FIELDS = ['kind', 'base_tuple_hash', 'candidate_tuple', 'added_edge', 'resource_excess'];
const GRANT_FIELDS = ['schema_version', 'base_known_good_digest', 'candidate_artifact_digest', 'items', 'write_class', 'human_grant_id', 'rollout_manifest_hash', 'not_after', 'nonce', 'revocation_sequence', 'delta_hash'];
const LOG_FIELDS = ['effect_tuple_hash', 'artifact_digest', 'method', 'previous_log_hash', 'payload_hash', 'verifier_identity', 'verified_at', 'result'];

function result(issues: EvidenceIssue[]): ValidationResult { return { valid: issues.length === 0, issues }; }
function add(issues: EvidenceIssue[], code: string, path: string, message: string): void { issues.push({ code, path, message }); }
function isObject(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }

function checkObject(value: unknown, fields: readonly string[], path: string, issues: EvidenceIssue[]): value is Record<string, unknown> {
  if (!isObject(value)) { add(issues, 'schema.type', path, 'expected an object'); return false; }
  for (const field of fields) if (!Object.hasOwn(value, field)) add(issues, 'schema.required', path + '.' + field, 'required field is missing');
  for (const field of Object.keys(value)) if (!fields.includes(field)) add(issues, 'schema.unknown_field', path + '.' + field, 'unknown fields cannot participate in automatic release');
  return true;
}

function checkEnum(value: unknown, values: readonly string[], path: string, issues: EvidenceIssue[]): void {
  if (typeof value !== 'string' || !values.includes(value)) add(issues, 'schema.enum', path, 'expected one of ' + values.join(', '));
}
function checkString(value: unknown, path: string, issues: EvidenceIssue[], nonEmpty = false): void {
  if (typeof value !== 'string' || (nonEmpty && value.length === 0)) add(issues, 'schema.type', path, nonEmpty ? 'expected a non-empty string' : 'expected a string');
}
function checkBoolean(value: unknown, path: string, issues: EvidenceIssue[]): void {
  if (typeof value !== 'boolean') add(issues, 'schema.type', path, 'expected a boolean');
}
function checkHash(value: unknown, path: string, issues: EvidenceIssue[]): void {
  if (!isHash(value)) add(issues, 'schema.hash', path, 'expected sha256: followed by 64 lowercase hex characters');
}
function checkResource(value: unknown, path: string, issues: EvidenceIssue[]): void {
  if (!checkObject(value, RESOURCE_FIELDS, path, issues)) return;
  for (const field of RESOURCE_FIELDS) if (!isUint(value[field])) add(issues, 'schema.uint', path + '.' + field, 'expected a safe non-negative integer');
}
function checkArray(value: unknown, path: string, issues: EvidenceIssue[]): value is unknown[] {
  if (!Array.isArray(value)) { add(issues, 'schema.type', path, 'expected an array'); return false; }
  try {
    const issue = canonicalArrayIssue(value);
    if (issue) add(issues, 'array.' + issue, path, issue === 'duplicate' ? 'canonical set arrays forbid duplicates' : 'array must be sorted by element JCS UTF-8 bytes');
  } catch (error) { add(issues, 'schema.type', path, error instanceof Error ? error.message : String(error)); }
  return true;
}

function checkDestination(value: unknown, path: string, issues: EvidenceIssue[]): void {
  if (!checkObject(value, DESTINATION_FIELDS, path, issues)) return;
  checkEnum(value.kind, DESTINATION_KINDS, path + '.kind', issues);
  for (const field of ['canonical_uri', 'account', 'project', 'region']) checkString(value[field], path + '.' + field, issues);
  if (typeof value.kind !== 'string' || typeof value.canonical_uri !== 'string') return;
  if (value.kind === 'none' || value.kind === 'local') {
    if (value.canonical_uri !== '') add(issues, 'destination.uri', path + '.canonical_uri', 'none/local destinations require an empty URI');
  } else {
    try {
      const uri = new URL(value.canonical_uri);
      if (uri.href !== value.canonical_uri) add(issues, 'destination.uri', path + '.canonical_uri', 'URI must be absolute and in normalized URL form');
    } catch { add(issues, 'destination.uri', path + '.canonical_uri', 'expected a normalized absolute URI'); }
  }
}

function checkTuple(value: unknown, path: string, issues: EvidenceIssue[]): void {
  if (!checkObject(value, TUPLE_FIELDS, path, issues)) return;
  checkString(value.tool, path + '.tool', issues);
  if (typeof value.tool === 'string' && !/^[a-z0-9][a-z0-9._-]*$/.test(value.tool)) add(issues, 'schema.pattern', path + '.tool', 'invalid tool identifier');
  checkEnum(value.target_class, TARGET_CLASSES, path + '.target_class', issues);
  checkEnum(value.target_scope, TARGET_SCOPES, path + '.target_scope', issues);
  checkEnum(value.operation, OPERATIONS, path + '.operation', issues);
  checkEnum(value.data_class, DATA_CLASSES, path + '.data_class', issues);
  checkEnum(value.purpose, PURPOSES, path + '.purpose', issues);
  checkEnum(value.reversibility, REVERSIBILITY, path + '.reversibility', issues);
  checkResource(value.resource, path + '.resource', issues);
  checkDestination(value.destination, path + '.destination', issues);
  checkEnum(value.external_effect, EXTERNAL_EFFECTS, path + '.external_effect', issues);
  checkBoolean(value.sync_reachable, path + '.sync_reachable', issues);
  if (value.operation === 'read' && value.external_effect !== 'none' && value.external_effect !== 'network_read') add(issues, 'tuple.read_external_effect', path + '.external_effect', 'read only permits none/network_read');
  if ((value.destination as Destination)?.kind !== undefined && ['none', 'local'].includes((value.destination as Destination).kind) && ['network_read', 'network_write', 'third_party_mutation'].includes(value.external_effect as string)) add(issues, 'tuple.local_external_effect', path + '.external_effect', 'none/local destinations forbid network or third-party effects');
}

function checkEdge(value: unknown, path: string, issues: EvidenceIssue[]): void {
  if (!checkObject(value, EDGE_FIELDS, path, issues)) return;
  checkString(value.from_node, path + '.from_node', issues, true);
  checkString(value.to_node, path + '.to_node', issues);
  checkEnum(value.kind, EDGE_KINDS, path + '.kind', issues);
  checkEnum(value.resolution, RESOLUTIONS, path + '.resolution', issues);
  checkString(value.effect_tuple_hash, path + '.effect_tuple_hash', issues);
  checkHash(value.evidence_hash, path + '.evidence_hash', issues);
  if (value.resolution === 'resolved') {
    if (typeof value.to_node !== 'string' || value.to_node.length === 0) add(issues, 'dynamic.resolved_target', path + '.to_node', 'resolved edges require a target');
    if (!isHash(value.effect_tuple_hash)) add(issues, 'dynamic.reference', path + '.effect_tuple_hash', 'resolved edges require a tuple hash');
  } else if (value.resolution === 'unresolved') {
    if (value.to_node !== '' || value.effect_tuple_hash !== '') add(issues, 'dynamic.unresolved_fields', path, 'unresolved edges require empty target and tuple hash');
  }
}

function checkEvidence(value: unknown, path: string, issues: EvidenceIssue[]): void {
  if (!checkObject(value, EVIDENCE_FIELDS, path, issues)) return;
  for (const field of ['evidence_hash', 'effect_tuple_hash', 'artifact_digest', 'log_hash', 'log_chain_head_hash']) checkHash(value[field], path + '.' + field, issues);
  checkEnum(value.method, COMPENSATION_METHODS, path + '.method', issues);
  checkBoolean(value.verified, path + '.verified', issues);
  checkString(value.verified_at, path + '.verified_at', issues);
  checkString(value.not_after, path + '.not_after', issues);
  checkString(value.verifier_identity, path + '.verifier_identity', issues, true);
  checkDateTime(value.verified_at, path + '.verified_at', issues);
  checkDateTime(value.not_after, path + '.not_after', issues);
  if (isHash(value.evidence_hash)) {
    try { if (evidenceHash(value as unknown as CompensationEvidence) !== value.evidence_hash) add(issues, 'evidence.hash', path + '.evidence_hash', 'evidence self-hash mismatch'); }
    catch (error) { add(issues, 'evidence.hash', path + '.evidence_hash', error instanceof Error ? error.message : String(error)); }
  }
}

function checkDateTime(value: unknown, path: string, issues: EvidenceIssue[]): void {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) add(issues, 'schema.datetime', path, 'expected an RFC 3339 date-time');
}

function checkManifestStructure(value: unknown, path: string, issues: EvidenceIssue[]): void {
  if (!checkObject(value, MANIFEST_FIELDS, path, issues)) return;
  if (value.schema_version !== EFFECT_SCHEMA_VERSION) add(issues, 'schema.version', path + '.schema_version', 'expected effect/v1');
  for (const field of ['artifact_digest', 'known_good_digest', 'manifest_hash']) checkHash(value[field], path + '.' + field, issues);
  checkBoolean(value.safety_boundary_changed, path + '.safety_boundary_changed', issues);
  const tupleHashes = new Set<string>();
  if (checkArray(value.effects, path + '.effects', issues)) value.effects.forEach((entry, index) => {
    const itemPath = path + '.effects[' + index + ']';
    checkTuple(entry, itemPath, issues);
    try { tupleHashes.add(tupleHash(entry as EffectTuple)); } catch { /* field errors already reported */ }
  });
  const edgeIdentities = new Set<string>();
  if (checkArray(value.dynamic_edges, path + '.dynamic_edges', issues)) value.dynamic_edges.forEach((entry, index) => {
    const itemPath = path + '.dynamic_edges[' + index + ']';
    checkEdge(entry, itemPath, issues);
    if (isObject(entry)) {
      if (entry.resolution === 'unresolved') add(issues, 'dynamic.unresolved', itemPath + '.resolution', 'unknown dynamic effects forbid automatic release');
      if (entry.resolution === 'resolved' && typeof entry.effect_tuple_hash === 'string' && !tupleHashes.has(entry.effect_tuple_hash)) add(issues, 'dynamic.reference', itemPath + '.effect_tuple_hash', 'edge does not reference a manifest tuple');
      try {
        const identity = dynamicEdgeIdentity(entry as unknown as DynamicEdge);
        if (edgeIdentities.has(identity)) add(issues, 'array.duplicate_identity', itemPath, 'duplicate dynamic edge identity');
        edgeIdentities.add(identity);
      } catch { /* field errors already reported */ }
    }
  });
  if (checkArray(value.compensation_evidence, path + '.compensation_evidence', issues)) value.compensation_evidence.forEach((entry, index) => {
    const itemPath = path + '.compensation_evidence[' + index + ']';
    checkEvidence(entry, itemPath, issues);
    if (isObject(entry)) {
      if (entry.artifact_digest !== value.artifact_digest) add(issues, 'evidence.artifact_binding', itemPath + '.artifact_digest', 'evidence artifact does not match manifest');
      if (typeof entry.effect_tuple_hash === 'string' && !tupleHashes.has(entry.effect_tuple_hash)) add(issues, 'evidence.effect_binding', itemPath + '.effect_tuple_hash', 'evidence does not reference a manifest tuple');
    }
  });
  if (checkArray(value.dependency_digests, path + '.dependency_digests', issues)) value.dependency_digests.forEach((entry, index) => checkHash(entry, path + '.dependency_digests[' + index + ']', issues));
  if (isHash(value.manifest_hash)) {
    try { if (manifestHash(value as unknown as EffectManifest) !== value.manifest_hash) add(issues, 'manifest.hash', path + '.manifest_hash', 'manifest self-hash mismatch'); }
    catch (error) { add(issues, 'manifest.hash', path + '.manifest_hash', error instanceof Error ? error.message : String(error)); }
  }
}

function withNfc(value: unknown, issues: EvidenceIssue[]): void {
  for (const message of deepNfcIssues(value)) add(issues, 'schema.nfc', '$', message);
}

export function validateEffectTuple(value: unknown): ValidationResult { const issues: EvidenceIssue[] = []; withNfc(value, issues); checkTuple(value, '$', issues); return result(issues); }
export function validateDynamicEdge(value: unknown): ValidationResult { const issues: EvidenceIssue[] = []; withNfc(value, issues); checkEdge(value, '$', issues); return result(issues); }
export function validateCompensationEvidence(value: unknown): ValidationResult { const issues: EvidenceIssue[] = []; withNfc(value, issues); checkEvidence(value, '$', issues); return result(issues); }

export function validateEffectManifest(value: unknown, context?: VerificationContext): ValidationResult {
  const issues: EvidenceIssue[] = [];
  withNfc(value, issues);
  checkManifestStructure(value, '$', issues);
  if (issues.length === 0) {
    const manifest = value as EffectManifest;
    const compensation = compensationManifestValid(manifest, context);
    issues.push(...compensation.issues);
  }
  return result(issues);
}

export function zeroResource(): ResourceScope { return Object.fromEntries(RESOURCE_FIELDS.map(field => [field, 0])) as ResourceScope; }
export function tupleHash(tuple: EffectTuple): string { return sha256Sorted(tuple); }
export function categoryKey(tuple: EffectTuple): string { return jcs(withoutField(tuple, 'resource')); }
export function dynamicEdgeIdentity(edge: DynamicEdge): string {
  return jcs({ from_node: edge.from_node, to_node: edge.to_node, kind: edge.kind, resolution: edge.resolution, effect_tuple_hash: edge.effect_tuple_hash });
}
export function evidenceHash(evidence: CompensationEvidence): string { return sha256Sorted(withoutField(evidence, 'evidence_hash')); }
export function manifestHash(manifest: EffectManifest): string { return sha256Sorted(withoutField(manifest, 'manifest_hash')); }
export function deltaHash(grant: CapabilityDeltaGrant): string { return sha256Sorted(withoutField(grant, 'delta_hash')); }
export function logHash(log: CompensationLogRecord): string { return sha256Canonical(log); }

export function sealCompensationEvidence(evidence: CompensationEvidence): CompensationEvidence {
  const sealed = { ...evidence, evidence_hash: '' };
  sealed.evidence_hash = evidenceHash(sealed);
  return sealed;
}

export function sealEffectManifest(manifest: EffectManifest): EffectManifest {
  const sealed: EffectManifest = {
    ...manifest,
    effects: sortedCanonicalArray(manifest.effects),
    dynamic_edges: sortedCanonicalArray(manifest.dynamic_edges),
    compensation_evidence: sortedCanonicalArray(manifest.compensation_evidence),
    dependency_digests: sortedCanonicalArray(manifest.dependency_digests),
    manifest_hash: '',
  };
  sealed.manifest_hash = manifestHash(sealed);
  return sealed;
}

export function sealCapabilityDeltaGrant(grant: CapabilityDeltaGrant): CapabilityDeltaGrant {
  const sealed = { ...grant, items: sortedCanonicalArray(grant.items), delta_hash: '' };
  sealed.delta_hash = deltaHash(sealed);
  return sealed;
}

export function covered(tuple: EffectTuple, baseline: readonly EffectTuple[]): boolean {
  const key = categoryKey(tuple);
  return baseline.some(base => categoryKey(base) === key && RESOURCE_FIELDS.every(field => tuple.resource[field] <= base.resource[field]));
}

function excess(tuple: EffectTuple, base: EffectTuple): ResourceScope {
  return Object.fromEntries(RESOURCE_FIELDS.map(field => [field, Math.max(0, tuple.resource[field] - base.resource[field])])) as ResourceScope;
}
function compareExcess(left: ResourceScope, right: ResourceScope): number {
  for (const field of RESOURCE_FIELDS) if (left[field] !== right[field]) return left[field] - right[field];
  return 0;
}

export function buildCapabilityDeltaItems(candidate: EffectManifest, baseline: EffectBaseline): CapabilityDeltaItem[] {
  const items: CapabilityDeltaItem[] = [];
  for (const tuple of candidate.effects) {
    if (covered(tuple, baseline.effects)) continue;
    const sameCategory = baseline.effects.filter(base => categoryKey(base) === categoryKey(tuple));
    if (sameCategory.length === 0) {
      items.push({ kind: 'new_tuple', base_tuple_hash: '', candidate_tuple: tuple, added_edge: null, resource_excess: { ...tuple.resource } });
      continue;
    }
    const ranked = sameCategory.map(base => ({ base, excess: excess(tuple, base) })).sort((left, right) => compareExcess(left.excess, right.excess) || tupleHash(left.base).localeCompare(tupleHash(right.base)));
    items.push({ kind: 'increased_resource', base_tuple_hash: tupleHash(ranked[0].base), candidate_tuple: tuple, added_edge: null, resource_excess: ranked[0].excess });
  }
  const baselineEdges = new Set(baseline.dynamic_edges.map(dynamicEdgeIdentity));
  for (const edge of candidate.dynamic_edges) {
    if (edge.resolution === 'unresolved') throw new TypeError('unresolved dynamic edge cannot be converted into an automatic capability delta');
    if (!baselineEdges.has(dynamicEdgeIdentity(edge))) items.push({ kind: 'new_dynamic_edge', base_tuple_hash: '', candidate_tuple: null, added_edge: edge, resource_excess: zeroResource() });
  }
  return sortedCanonicalArray(items);
}

function checkLog(log: unknown, path: string, issues: EvidenceIssue[]): void {
  if (!checkObject(log, LOG_FIELDS, path, issues)) return;
  checkHash(log.effect_tuple_hash, path + '.effect_tuple_hash', issues);
  checkHash(log.artifact_digest, path + '.artifact_digest', issues);
  checkEnum(log.method, COMPENSATION_METHODS, path + '.method', issues);
  if (log.previous_log_hash !== '' && !isHash(log.previous_log_hash)) add(issues, 'schema.hash', path + '.previous_log_hash', 'expected empty genesis or a hash');
  checkHash(log.payload_hash, path + '.payload_hash', issues);
  checkString(log.verifier_identity, path + '.verifier_identity', issues, true);
  checkDateTime(log.verified_at, path + '.verified_at', issues);
  checkString(log.result, path + '.result', issues);
}

export function evidenceValid(evidence: CompensationEvidence, manifest: EffectManifest, context?: VerificationContext): ValidationResult {
  const issues: EvidenceIssue[] = [];
  checkEvidence(evidence, '$.evidence', issues);
  if (evidence.artifact_digest !== manifest.artifact_digest) add(issues, 'evidence.artifact_binding', '$.evidence.artifact_digest', 'artifact mismatch');
  const tupleHashes = new Set(manifest.effects.map(tupleHash));
  if (!tupleHashes.has(evidence.effect_tuple_hash)) add(issues, 'evidence.effect_binding', '$.evidence.effect_tuple_hash', 'effect tuple is absent');
  if (evidence.verified !== true) add(issues, 'evidence.verified', '$.evidence.verified', 'evidence is not verified');
  if (!context) { add(issues, 'evidence.context', '$.context', 'trusted time, verifier roster and committed logs are required'); return result(issues); }
  const now = context.now instanceof Date ? context.now.getTime() : Date.parse(context.now);
  const verifiedAt = Date.parse(evidence.verified_at);
  const notAfter = Date.parse(evidence.not_after);
  if (!Number.isFinite(now)) add(issues, 'evidence.context', '$.context.now', 'invalid evaluation time');
  if (!Number.isFinite(verifiedAt) || !Number.isFinite(notAfter) || !(notAfter > verifiedAt)) add(issues, 'evidence.time_order', '$.evidence.not_after', 'not_after must be later than verified_at');
  if (Number.isFinite(verifiedAt) && verifiedAt > now) add(issues, 'evidence.future', '$.evidence.verified_at', 'verification time is in the future');
  if (Number.isFinite(notAfter) && now >= notAfter) add(issues, 'evidence.expired', '$.evidence.not_after', 'evidence is expired');
  if (!context.trusted_verifiers.includes(evidence.verifier_identity)) add(issues, 'evidence.untrusted_verifier', '$.evidence.verifier_identity', 'verifier is not in the independent trusted roster');
  if (!context.trusted_chain_heads.includes(evidence.log_chain_head_hash)) add(issues, 'evidence.untrusted_head', '$.evidence.log_chain_head_hash', 'chain head is not a committed trusted checkpoint');
  const byHash = new Map<string, CompensationLogRecord>();
  context.logs.forEach((log, index) => {
    const logIssues: EvidenceIssue[] = [];
    checkLog(log, '$.context.logs[' + index + ']', logIssues);
    if (logIssues.length > 0) { issues.push(...logIssues); return; }
    const hash = logHash(log);
    if (byHash.has(hash)) add(issues, 'evidence.log_duplicate', '$.context.logs[' + index + ']', 'duplicate log record');
    byHash.set(hash, log);
  });
  const log = byHash.get(evidence.log_hash);
  if (!log) add(issues, 'evidence.log_hash', '$.evidence.log_hash', 'committed log is absent or its hash changed');
  else {
    const bindings: Array<[keyof CompensationLogRecord, unknown]> = [
      ['effect_tuple_hash', evidence.effect_tuple_hash],
      ['artifact_digest', evidence.artifact_digest],
      ['method', evidence.method],
      ['verifier_identity', evidence.verifier_identity],
      ['verified_at', evidence.verified_at],
    ];
    for (const [field, expected] of bindings) if (log[field] !== expected) add(issues, 'evidence.log_binding', '$.context.logs.' + field, 'log and evidence field mismatch');
    if (log.result !== 'success') add(issues, 'evidence.log_result', '$.context.logs.result', 'log result must be success');
  }
  const visited = new Set<string>();
  let cursor = evidence.log_chain_head_hash;
  let contains = false;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    if (cursor === evidence.log_hash && byHash.has(cursor)) { contains = true; break; }
    const entry = byHash.get(cursor);
    if (!entry) break;
    cursor = entry.previous_log_hash;
  }
  if (!contains) add(issues, 'evidence.chain', '$.evidence.log_chain_head_hash', 'trusted head does not contain the evidence log through previous_log_hash');
  return result(issues);
}

export function compensationManifestValid(manifest: EffectManifest, context?: VerificationContext): ValidationResult {
  const issues: EvidenceIssue[] = [];
  manifest.compensation_evidence.forEach((evidence, index) => {
    for (const issue of evidenceValid(evidence, manifest, context).issues) issues.push({ ...issue, path: '$.compensation_evidence[' + index + ']' + issue.path.slice('$.evidence'.length) });
  });
  for (const tuple of manifest.effects) if (tuple.reversibility === 'irreversible') {
    const hash = tupleHash(tuple);
    const valid = manifest.compensation_evidence.some(evidence => evidence.effect_tuple_hash === hash && evidenceValid(evidence, manifest, context).valid);
    if (!valid) add(issues, 'compensation.missing', '$.effects.' + hash, 'irreversible tuple lacks valid compensation evidence');
  }
  return result(issues);
}

export function computeWriteClass(manifest: EffectManifest, context?: VerificationContext): WriteClass {
  if (!validateEffectManifest(manifest, context).valid || manifest.safety_boundary_changed) return 'FORBIDDEN_AUTO';
  if (manifest.effects.some(tuple => ['credential', 'hidden_evaluation'].includes(tuple.data_class) && !['none', 'local', 'loopback'].includes(tuple.destination.kind))) return 'FORBIDDEN_AUTO';
  if (manifest.effects.some(tuple => tuple.sync_reachable || ['shared_replica', 'global_authoritative'].includes(tuple.target_scope) || tuple.external_effect === 'third_party_mutation')) return 'STATEFUL_WRITE';
  if (manifest.effects.every(tuple => tuple.operation === 'read' && ['none', 'network_read'].includes(tuple.external_effect) && !tuple.sync_reachable)) return 'READ_ONLY';
  if (manifest.effects.filter(tuple => tuple.operation !== 'read').every(tuple => ['local_ephemeral', 'local_authoritative'].includes(tuple.target_scope) && !tuple.sync_reachable && ['none', 'local', 'loopback'].includes(tuple.destination.kind) && tuple.external_effect !== 'third_party_mutation')) return 'SINGLE_DEVICE_WRITE';
  return 'STATEFUL_WRITE';
}

export interface EquivalentRewriteContext extends EffectBaseline {
  current_artifact_digest: string;
  verification?: VerificationContext;
}

export function equivalentRewrite(manifest: EffectManifest, context: EquivalentRewriteContext): boolean {
  if (manifest.artifact_digest !== context.current_artifact_digest || manifest.known_good_digest !== context.known_good_digest || manifest.safety_boundary_changed) return false;
  const approved = new Set(context.approved_dependency_digests ?? []);
  if (manifest.dependency_digests.some(digest => !approved.has(digest))) return false;
  if (!validateEffectManifest(manifest, context.verification).valid) return false;
  return buildCapabilityDeltaItems(manifest, context).length === 0;
}

function checkDeltaItem(value: unknown, path: string, issues: EvidenceIssue[]): void {
  if (!checkObject(value, DELTA_ITEM_FIELDS, path, issues)) return;
  checkEnum(value.kind, ['new_tuple', 'increased_resource', 'new_dynamic_edge'], path + '.kind', issues);
  checkString(value.base_tuple_hash, path + '.base_tuple_hash', issues);
  checkResource(value.resource_excess, path + '.resource_excess', issues);
  if (value.candidate_tuple !== null) checkTuple(value.candidate_tuple, path + '.candidate_tuple', issues);
  if (value.added_edge !== null) checkEdge(value.added_edge, path + '.added_edge', issues);
  const excessValue = value.resource_excess as ResourceScope;
  const anyExcess = isObject(value.resource_excess) && RESOURCE_FIELDS.some(field => excessValue[field] > 0);
  const allZero = isObject(value.resource_excess) && RESOURCE_FIELDS.every(field => excessValue[field] === 0);
  if (value.kind === 'new_tuple') {
    if (value.base_tuple_hash !== '' || value.candidate_tuple === null || value.added_edge !== null) add(issues, 'delta.new_tuple', path, 'new_tuple requires empty base, candidate tuple and null edge');
    if (value.candidate_tuple && isObject(value.resource_excess) && RESOURCE_FIELDS.some(field => excessValue[field] !== (value.candidate_tuple as EffectTuple).resource[field])) add(issues, 'delta.resource_excess', path + '.resource_excess', 'new_tuple excess must equal the full candidate resource');
  } else if (value.kind === 'increased_resource') {
    if (!isHash(value.base_tuple_hash) || value.candidate_tuple === null || value.added_edge !== null || !anyExcess) add(issues, 'delta.increased_resource', path, 'increased_resource requires a base, candidate, null edge and positive excess');
  } else if (value.kind === 'new_dynamic_edge') {
    if (value.base_tuple_hash !== '' || value.candidate_tuple !== null || value.added_edge === null || (value.added_edge as DynamicEdge).resolution !== 'resolved' || !allZero) add(issues, 'delta.new_dynamic_edge', path, 'new_dynamic_edge requires a resolved edge and zero excess');
  }
}

export interface DeltaValidationOptions {
  candidate_manifest?: EffectManifest;
  baseline?: EffectBaseline;
  verification?: VerificationContext;
  now?: string | Date;
}

export function validateCapabilityDeltaGrant(value: unknown, options: DeltaValidationOptions = {}): ValidationResult {
  const issues: EvidenceIssue[] = [];
  withNfc(value, issues);
  if (!checkObject(value, GRANT_FIELDS, '$', issues)) return result(issues);
  if (value.schema_version !== EFFECT_SCHEMA_VERSION) add(issues, 'schema.version', '$.schema_version', 'expected effect/v1');
  for (const field of ['base_known_good_digest', 'candidate_artifact_digest', 'rollout_manifest_hash', 'delta_hash']) checkHash(value[field], '$.' + field, issues);
  checkString(value.human_grant_id, '$.human_grant_id', issues, true);
  checkString(value.nonce, '$.nonce', issues, true);
  checkDateTime(value.not_after, '$.not_after', issues);
  if (!isUint(value.revocation_sequence)) add(issues, 'schema.uint', '$.revocation_sequence', 'expected a safe non-negative integer');
  checkEnum(value.write_class, WRITE_CLASSES, '$.write_class', issues);
  if (checkArray(value.items, '$.items', issues)) value.items.forEach((entry, index) => checkDeltaItem(entry, '$.items[' + index + ']', issues));
  if (isHash(value.delta_hash) && deltaHash(value as unknown as CapabilityDeltaGrant) !== value.delta_hash) add(issues, 'delta.hash', '$.delta_hash', 'delta self-hash mismatch');
  if (options.now) {
    const now = options.now instanceof Date ? options.now.getTime() : Date.parse(options.now);
    if (!Number.isFinite(now) || !Number.isFinite(Date.parse(value.not_after as string)) || now >= Date.parse(value.not_after as string)) add(issues, 'delta.expired', '$.not_after', 'grant is expired or evaluation time is invalid');
  }
  if (options.candidate_manifest) {
    if (value.candidate_artifact_digest !== options.candidate_manifest.artifact_digest) add(issues, 'delta.artifact_binding', '$.candidate_artifact_digest', 'candidate artifact mismatch');
    if (options.verification) {
      const writeClass = computeWriteClass(options.candidate_manifest, options.verification);
      if (value.write_class !== writeClass) add(issues, 'delta.write_class', '$.write_class', 'write class does not match the complete candidate effects');
    }
  }
  if (options.baseline) {
    if (value.base_known_good_digest !== options.baseline.known_good_digest) add(issues, 'delta.known_good_binding', '$.base_known_good_digest', 'Known-Good digest mismatch');
    if (options.candidate_manifest && issues.length === 0) {
      const expected = buildCapabilityDeltaItems(options.candidate_manifest, options.baseline);
      if (jcs(value.items) !== jcs(expected)) add(issues, 'delta.nondeterministic', '$.items', 'items differ from the deterministic candidate minus baseline delta');
    }
  }
  return result(issues);
}
