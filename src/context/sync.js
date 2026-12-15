import { createHash, randomBytes } from 'node:crypto';
import { createPersistentSyncState } from './sync-state.js';
import {
  decryptSyncEnvelope as decryptE2eeSyncEnvelope,
  encryptSyncEnvelope as encryptE2eeSyncEnvelope,
  verifyDeviceRoster,
} from './e2ee.ts';

export {
  PersistentSyncState,
  SQLiteSyncState,
  SqliteSyncState,
  SyncStateError,
  createPersistentSyncState,
  createSQLiteSyncState,
  createSqliteSyncState,
} from './sync-state.js';

export const MUTATION_EVENT_FORMAT = 'MutationEvent';
export const SYNC_ENVELOPE_FORMAT = 'SyncEnvelope';
export const SYNC_SCHEMA_VERSION = 1;
export const CONFLICT_RESOLUTION = 'lexicographic-origin-revision-v1';

const PAYLOAD_KEYS = Object.freeze(['source', 'memory', 'mentions', 'entities', 'relations', 'redirects', 'aliases']);
const EVENT_KEYS = Object.freeze(['format', 'schemaVersion', 'eventId', 'origin', 'deviceCounter', 'originRevision', 'causes', 'payloadHash', 'idempotencyHash', 'payload']);
const PROJECTION_KEYS = new Set(['vector', 'vectors', 'embedding', 'embeddings', 'projection', 'projections', 'community', 'communities', 'graph', 'layout', 'uiState', 'terms', 'bm25']);
const UNKNOWN_CODES = new Set(['RESULT_UNKNOWN', 'WRITER_RESULT_UNKNOWN', 'UNKNOWN', 'TIMEOUT', 'ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'NETWORK_ERROR']);
const defaultStates = new WeakMap();

export class SyncContractError extends Error {
  constructor(code, field) {
    super(code);
    this.name = 'SyncContractError';
    this.code = code;
    if (field) this.field = field;
  }
}

function fail(code, field) { throw new SyncContractError(code, field); }
function plain(value) {
  return value !== null && typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function cloneJson(value, code = 'INVALID_INPUT', state = { seen: new Set(), nodes: 0 }, depth = 0) {
  if (++state.nodes > 10000 || depth > 40) fail(code, 'input');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(code, 'input');
    return value;
  }
  if (typeof value === 'string') {
    if (!value.isWellFormed() || value.includes('\u0000')) fail(code, 'input');
    return value;
  }
  if (typeof value !== 'object' || state.seen.has(value)) fail(code, 'input');
  state.seen.add(value);
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) fail(code, 'input');
    const result = value.map(item => cloneJson(item, code, state, depth + 1));
    state.seen.delete(value);
    return result;
  }
  if (!plain(value)) fail(code, 'input');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const result = {};
  for (const key of Reflect.ownKeys(value).sort()) {
    const descriptor = descriptors[key];
    if (typeof key !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(key) || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) fail(code, 'input');
    result[key] = cloneJson(descriptor.value, code, state, depth + 1);
  }
  state.seen.delete(value);
  return result;
}
function canonical(value) { return JSON.stringify(cloneJson(value)); }
function digest(value) { return createHash('sha256').update(canonical(value)).digest('hex'); }
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
function identifier(value, field) {
  if (typeof value !== 'string' || !value.length || value.length > 256 || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) fail('INVALID_INPUT', field);
  return value;
}
function integer(value, field, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) fail('INVALID_INPUT', field);
  return value;
}
function has(value, key) { return value !== null && typeof value === 'object' && Object.hasOwn(value, key); }
function requireRecord(value, field, code = 'INCOMPLETE_CANONICAL_PAYLOAD') {
  if (!plain(value)) fail(code, field);
  return value;
}
function requireFields(value, fields, field, code = 'INCOMPLETE_CANONICAL_PAYLOAD') {
  requireRecord(value, field, code);
  for (const key of fields) if (!has(value, key)) fail(code, field + '.' + key);
}
function rejectProjections(value, path = 'payload') {
  if (!value || typeof value !== 'object') return;
  for (const key of Object.keys(value)) {
    if (PROJECTION_KEYS.has(key)) fail('PROJECTION_NOT_FACT_SOURCE', path + '.' + key);
    rejectProjections(value[key], path + '.' + key);
  }
}
function originOf(input) {
  requireFields(input, ['vaultId', 'deviceId', 'deviceGeneration', 'sourceId'], 'origin', 'INVALID_INPUT');
  for (const key of Object.keys(input)) if (!['vaultId', 'deviceId', 'deviceGeneration', 'sourceId'].includes(key)) fail('INVALID_INPUT', 'origin.' + key);
  return {
    vaultId: identifier(input.vaultId, 'origin.vaultId'),
    deviceId: identifier(input.deviceId, 'origin.deviceId'),
    deviceGeneration: integer(input.deviceGeneration, 'origin.deviceGeneration'),
    sourceId: identifier(input.sourceId, 'origin.sourceId'),
  };
}
function eventIdentity(origin, deviceCounter) {
  return {
    vaultId: origin.vaultId,
    deviceId: origin.deviceId,
    deviceGeneration: origin.deviceGeneration,
    deviceCounter,
  };
}
function eventIdFor(origin, deviceCounter) { return 'event:' + digest(eventIdentity(origin, deviceCounter)); }
function deviceKey(origin) {
  return canonical({ vaultId: origin.vaultId, deviceId: origin.deviceId, deviceGeneration: origin.deviceGeneration });
}
function baseRevisionKey(identity) { return canonical({ scopeId: identity.scopeId, id: identity.id, revision: identity.revision }); }
function originRevisionKey(identity) { return canonical(identity); }

function canonicalPayload(input) {
  if (!plain(input)) fail('INCOMPLETE_CANONICAL_PAYLOAD', 'payload');
  for (const key of Object.keys(input)) {
    if (PROJECTION_KEYS.has(key)) fail('PROJECTION_NOT_FACT_SOURCE', 'payload.' + key);
    if (!PAYLOAD_KEYS.includes(key)) fail('INCOMPLETE_CANONICAL_PAYLOAD', 'payload.' + key);
  }
  for (const key of PAYLOAD_KEYS) if (!has(input, key)) fail('INCOMPLETE_CANONICAL_PAYLOAD', 'payload.' + key);
  const payload = cloneJson(input, 'INCOMPLETE_CANONICAL_PAYLOAD');
  rejectProjections(payload);
  requireFields(payload.source, ['id', 'scopeId', 'content', 'kind', 'actorRole', 'complete', 'recordedAt', 'lineageId'], 'source');
  requireFields(payload.memory, ['id', 'scopeId', 'revision', 'sourceId', 'content', 'lifecycle', 'recordedAt'], 'memory');
  identifier(payload.source.id, 'source.id');
  identifier(payload.source.scopeId, 'source.scopeId');
  identifier(payload.memory.id, 'memory.id');
  identifier(payload.memory.scopeId, 'memory.scopeId');
  identifier(payload.memory.sourceId, 'memory.sourceId');
  integer(payload.memory.revision, 'memory.revision', 1);
  integer(payload.memory.recordedAt, 'memory.recordedAt');
  if (payload.memory.sourceId !== payload.source.id || payload.memory.scopeId !== payload.source.scopeId) fail('INCOMPLETE_CANONICAL_PAYLOAD', 'memory.sourceId');
  for (const key of ['mentions', 'entities', 'relations', 'redirects', 'aliases']) if (!Array.isArray(payload[key])) fail('INCOMPLETE_CANONICAL_PAYLOAD', key);
  for (const [index, mention] of payload.mentions.entries()) {
    requireFields(mention, ['memoryId', 'revision', 'entityId'], 'mentions.' + index);
    identifier(mention.memoryId, 'mentions.memoryId');
    identifier(mention.entityId, 'mentions.entityId');
    integer(mention.revision, 'mentions.revision', 1);
    if (mention.memoryId !== payload.memory.id || mention.revision !== payload.memory.revision) fail('INCOMPLETE_CANONICAL_PAYLOAD', 'mentions.' + index);
  }
  for (const [index, entity] of payload.entities.entries()) {
    requireFields(entity, ['id', 'scopeId', 'revision', 'name', 'type', 'aliases'], 'entities.' + index);
    identifier(entity.id, 'entities.id');
    identifier(entity.scopeId, 'entities.scopeId');
    integer(entity.revision, 'entities.revision', 1);
    if (!Array.isArray(entity.aliases)) fail('INCOMPLETE_CANONICAL_PAYLOAD', 'entities.' + index + '.aliases');
  }
  for (const [index, relation] of payload.relations.entries()) {
    requireFields(relation, ['id', 'scopeId', 'revision', 'subjectId', 'objectId', 'predicate', 'status'], 'relations.' + index);
    identifier(relation.id, 'relations.id');
    integer(relation.revision, 'relations.revision', 1);
  }
  for (const [index, redirect] of payload.redirects.entries()) {
    requireFields(redirect, ['fromId', 'toId', 'recordedAt'], 'redirects.' + index);
    identifier(redirect.fromId, 'redirects.fromId');
    identifier(redirect.toId, 'redirects.toId');
    integer(redirect.recordedAt, 'redirects.recordedAt');
  }
  for (const [index, alias] of payload.aliases.entries()) {
    requireFields(alias, ['entityId', 'type', 'aliasKey', 'label'], 'aliases.' + index);
    identifier(alias.entityId, 'aliases.entityId');
    if (typeof alias.aliasKey !== 'string' || !alias.aliasKey || typeof alias.label !== 'string' || !alias.label) fail('INCOMPLETE_CANONICAL_PAYLOAD', 'aliases.' + index);
  }
  return payload;
}

function normalizeCauses(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input)) fail('INVALID_INPUT', 'causes');
  return cloneJson(input).map(cause => {
    if (typeof cause === 'string') return identifier(cause, 'causes');
    if (!plain(cause)) fail('INVALID_INPUT', 'causes');
    if (cause.eventId !== undefined) return { eventId: identifier(cause.eventId, 'causes.eventId') };
    if (cause.originRevision !== undefined) return { originRevision: originRevisionIdentity(cause.originRevision) };
    if (cause.origin !== undefined && cause.deviceCounter !== undefined) {
      const origin = originOf(cause.origin);
      const deviceCounter = integer(cause.deviceCounter, 'causes.deviceCounter');
      return { eventId: eventIdFor(origin, deviceCounter) };
    }
    return { originRevision: originRevisionIdentity(cause) };
  });
}

export function originRevisionIdentity(input) {
  if (!plain(input)) fail('INVALID_INPUT', 'originRevision');
  const memory = input.payload?.memory ?? input.memory ?? input;
  const flatOrigin = input.vaultId !== undefined ? input : input.originRevision?.vaultId !== undefined ? input.originRevision : undefined;
  const originInput = input.origin ?? input.originRevision?.origin ?? (flatOrigin ? {
    vaultId: flatOrigin.vaultId,
    deviceId: flatOrigin.deviceId,
    deviceGeneration: flatOrigin.deviceGeneration,
    sourceId: flatOrigin.sourceId,
  } : undefined);
  const origin = originOf(originInput);
  requireFields(memory, ['scopeId', 'id', 'revision'], 'originRevision', 'INVALID_INPUT');
  return deepFreeze({
    scopeId: identifier(memory.scopeId, 'originRevision.scopeId'),
    id: identifier(memory.id, 'originRevision.id'),
    revision: integer(memory.revision, 'originRevision.revision', 1),
    vaultId: origin.vaultId,
    deviceId: origin.deviceId,
    deviceGeneration: origin.deviceGeneration,
    sourceId: origin.sourceId,
  });
}

export function createMutationEvent(input) {
  if (!plain(input)) fail('INVALID_INPUT', 'input');
  for (const key of Object.keys(input)) if (!['origin', 'deviceCounter', 'payload', 'causes', 'causalParents'].includes(key)) fail('INVALID_INPUT', key);
  const origin = originOf(input.origin);
  const deviceCounter = integer(input.deviceCounter, 'deviceCounter');
  const payload = canonicalPayload(input.payload);
  if (payload.source.id !== origin.sourceId) fail('INCOMPLETE_CANONICAL_PAYLOAD', 'origin.sourceId');
  const causes = normalizeCauses(input.causes ?? input.causalParents);
  const originRevision = originRevisionIdentity({ memory: payload.memory, origin });
  const payloadHash = digest(payload);
  const idempotencyHash = digest({ format: MUTATION_EVENT_FORMAT, schemaVersion: SYNC_SCHEMA_VERSION, origin, deviceCounter, causes, payloadHash });
  return deepFreeze({
    format: MUTATION_EVENT_FORMAT,
    schemaVersion: SYNC_SCHEMA_VERSION,
    eventId: eventIdFor(origin, deviceCounter),
    origin,
    deviceCounter,
    originRevision,
    causes,
    payloadHash,
    idempotencyHash,
    payload,
  });
}

function validateMutationEvent(input) {
  if (!plain(input)) fail('INVALID_MUTATION_EVENT');
  for (const key of Object.keys(input)) if (!EVENT_KEYS.includes(key)) fail('INVALID_MUTATION_EVENT', key);
  for (const key of EVENT_KEYS) if (!has(input, key)) fail('INVALID_MUTATION_EVENT', key);
  if (input.format !== MUTATION_EVENT_FORMAT || input.schemaVersion !== SYNC_SCHEMA_VERSION) fail('UNSUPPORTED_SYNC_SCHEMA', 'schemaVersion');
  const event = createMutationEvent({ origin: input.origin, deviceCounter: input.deviceCounter, causes: input.causes, payload: input.payload });
  if (input.eventId !== event.eventId) fail('EVENT_IDENTITY_MISMATCH', 'eventId');
  if (input.payloadHash !== event.payloadHash) fail('PAYLOAD_HASH_MISMATCH', 'payloadHash');
  if (input.idempotencyHash !== event.idempotencyHash) fail('IDEMPOTENCY_HASH_MISMATCH', 'idempotencyHash');
  if (canonical(input.originRevision) !== canonical(event.originRevision)) fail('ORIGIN_REVISION_MISMATCH', 'originRevision');
  return event;
}

function envelopeBinding(input) {
  if (!plain(input) || input.format !== SYNC_ENVELOPE_FORMAT) fail('INVALID_SYNC_ENVELOPE', 'format');
  if (input.schemaVersion !== SYNC_SCHEMA_VERSION) fail('UNSUPPORTED_SYNC_SCHEMA', 'schemaVersion');
  const required = ['eventId', 'origin', 'deviceCounter', 'originRevision', 'causes', 'payloadHash', 'idempotencyHash', 'nonce', 'bindingHash'];
  for (const key of required) if (!has(input, key)) fail('INVALID_SYNC_ENVELOPE', key);
  const origin = originOf(input.origin);
  const binding = {
    format: SYNC_ENVELOPE_FORMAT,
    schemaVersion: SYNC_SCHEMA_VERSION,
    eventId: identifier(input.eventId, 'eventId'),
    origin,
    deviceCounter: integer(input.deviceCounter, 'deviceCounter'),
    originRevision: originRevisionIdentity(input.originRevision),
    causes: normalizeCauses(input.causes),
    payloadHash: identifier(input.payloadHash, 'payloadHash'),
    idempotencyHash: identifier(input.idempotencyHash, 'idempotencyHash'),
    nonce: identifier(input.nonce, 'nonce'),
  };
  if (input.bindingHash !== digest(binding)) fail('ENVELOPE_BINDING_MISMATCH', 'bindingHash');
  return binding;
}

export function createSyncEnvelope(input, options = {}) {
  const data = input?.format === MUTATION_EVENT_FORMAT ? { ...options, event: input } : input;
  if (!plain(data)) fail('INVALID_INPUT', 'input');
  const event = validateMutationEvent(data.event ?? data.mutationEvent);
  if (data.schemaVersion !== undefined && data.schemaVersion !== SYNC_SCHEMA_VERSION) fail('UNSUPPORTED_SYNC_SCHEMA', 'schemaVersion');
  const nativeE2ee = data.e2ee !== undefined || data.encryption === 'aes-256-gcm' || data.encryption === 'e2ee';
  if (nativeE2ee) {
    if (!plain(data.e2ee)) fail('E2EE_CONFIG_REQUIRED', 'e2ee');
    if (data.nonce !== undefined || data.signature !== undefined) fail('INVALID_INPUT', 'e2ee');
    return encryptE2eeSyncEnvelope({
      event,
      scopeKey: data.e2ee.scopeKey,
      device: data.e2ee.device,
      deviceGeneration: data.e2ee.deviceGeneration ?? event.origin.deviceGeneration,
      roster: data.e2ee.roster,
      rootPublicKey: data.e2ee.rootPublicKey,
      now: data.e2ee.now,
      minimumRosterEpoch: data.e2ee.minimumRosterEpoch,
      minimumRevocationCounter: data.e2ee.minimumRevocationCounter,
    });
  }
  if (data.encryption !== undefined && data.encryption !== 'none') fail('UNSUPPORTED_ENCRYPTION', 'encryption');
  const nonce = data.nonce === undefined ? randomBytes(32).toString('base64url') : identifier(data.nonce, 'nonce');
  const binding = {
    format: SYNC_ENVELOPE_FORMAT,
    schemaVersion: SYNC_SCHEMA_VERSION,
    eventId: event.eventId,
    origin: event.origin,
    deviceCounter: event.deviceCounter,
    originRevision: event.originRevision,
    causes: event.causes,
    payloadHash: event.payloadHash,
    idempotencyHash: event.idempotencyHash,
    nonce,
  };
  const signature = data.signature;
  if (signature !== undefined && typeof signature !== 'string' && !plain(signature)) fail('INVALID_INPUT', 'signature');
  return deepFreeze({
    ...binding,
    bindingHash: digest(binding),
    payload: event.payload,
    security: { encryption: 'none', signature: signature === undefined ? 'none' : 'external' },
    ...(signature === undefined ? {} : { signature }),
  });
}

function eventFromBinding(binding, payload) {
  return validateMutationEvent({
    format: MUTATION_EVENT_FORMAT,
    schemaVersion: binding.schemaVersion,
    eventId: binding.eventId,
    origin: binding.origin,
    deviceCounter: binding.deviceCounter,
    originRevision: binding.originRevision,
    causes: binding.causes,
    payloadHash: binding.payloadHash,
    idempotencyHash: binding.idempotencyHash,
    payload,
  });
}

export function verifySyncEnvelope(input) {
  const binding = envelopeBinding(input);
  if (!has(input, 'payload')) fail('DECRYPTION_REQUIRED', 'payload');
  const event = eventFromBinding(binding, input.payload);
  if (event.eventId !== binding.eventId || canonical(event.origin) !== canonical(binding.origin) || event.deviceCounter !== binding.deviceCounter || event.payloadHash !== binding.payloadHash || event.idempotencyHash !== binding.idempotencyHash) fail('ENVELOPE_BINDING_MISMATCH');
  return event;
}

function encryptedEnvelope(input) {
  return has(input, 'ciphertext') || (input.security?.encryption !== undefined && input.security?.encryption !== 'none') || input.encrypted === true;
}

function nativeE2eeEnvelope(input) {
  return input?.format === SYNC_ENVELOPE_FORMAT && input.security?.encryption === 'aes-256-gcm' && input.security?.keyWrapping === 'x25519-hkdf-sha256';
}

function decodeNativeE2ee(input, context) {
  const config = context.options.e2ee;
  if (!plain(config)) fail('E2EE_CONFIG_REQUIRED', 'e2ee');
  // Roster authentication is explicit at the sync trust boundary. Decryption
  // authenticates the device signature and every AEAD/binding field as well.
  verifyDeviceRoster(config.roster, {
    rootPublicKey: config.rootPublicKey,
    now: config.now,
    expectedVaultId: input.origin?.vaultId,
    minimumRosterEpoch: config.minimumRosterEpoch,
    minimumRevocationCounter: config.minimumRevocationCounter,
  });
  const decrypted = decryptE2eeSyncEnvelope(input, {
    device: config.device,
    deviceGeneration: config.deviceGeneration,
    roster: config.roster,
    rootPublicKey: config.rootPublicKey,
    now: config.now,
    expectedScope: config.expectedScope,
    expectedSource: config.expectedSource,
    expectedSecurityEpoch: config.expectedSecurityEpoch,
    expectedRosterEpoch: config.expectedRosterEpoch,
    minimumRosterEpoch: config.minimumRosterEpoch,
    minimumRevocationCounter: config.minimumRevocationCounter,
    // No replayGuard here: eventId/nonce reservation belongs to the atomic
    // LocalWriter/PersistentSyncState commit, never to pre-commit decryption.
  });
  const event = validateMutationEvent(decrypted.event);
  if (event.eventId !== input.eventId || event.payloadHash !== input.payloadHash || canonical(event.origin) !== canonical(input.origin) || event.origin.deviceGeneration !== input.origin.deviceGeneration) fail('ENVELOPE_BINDING_MISMATCH');
  return { event, nonce: input.nonce };
}
function verified(result) { return result === true || result?.valid === true || result?.verified === true; }

async function decodeItem(input, context) {
  if (input?.format === MUTATION_EVENT_FORMAT) {
    if (context.options.trustedLocal !== true) fail('UNAUTHENTICATED_REMOTE_EVENT', 'events');
    return { event: validateMutationEvent(input), nonce: undefined };
  }
  if (nativeE2eeEnvelope(input)) return decodeNativeE2ee(input, context);
  const binding = envelopeBinding(input);
  const encrypted = encryptedEnvelope(input);
  // A bare event is never remote-authenticated. Even a plaintext envelope must
  // pass binding validation and the explicitly supplied transport adapters.
  if (!encrypted) verifySyncEnvelope(input);
  if (typeof context.options.verifySignature !== 'function') fail('SIGNATURE_VERIFIER_REQUIRED', 'signature');
  let verification;
  try { verification = await context.options.verifySignature(input, { eventId: binding.eventId, nonce: binding.nonce, bindingHash: input.bindingHash }); }
  catch { fail('SIGNATURE_VERIFICATION_FAILED', 'signature'); }
  if (!verified(verification)) fail('INVALID_SIGNATURE', 'signature');
  if (typeof context.options.decrypt !== 'function') fail('DECRYPTOR_REQUIRED', encrypted ? 'ciphertext' : 'payload');
  let decrypted;
  try { decrypted = await context.options.decrypt(input, { eventId: binding.eventId, nonce: binding.nonce }); }
  catch { fail('DECRYPTION_FAILED', encrypted ? 'ciphertext' : 'payload'); }
  if (typeof decrypted === 'string') {
    try { decrypted = JSON.parse(decrypted); } catch { fail('DECRYPTION_FAILED', 'payload'); }
  }
  if (decrypted?.format === SYNC_ENVELOPE_FORMAT) fail('INVALID_SYNC_ENVELOPE', 'decrypted');
  if (decrypted?.format === MUTATION_EVENT_FORMAT) {
    const event = validateMutationEvent(decrypted);
    if (event.eventId !== binding.eventId || event.payloadHash !== binding.payloadHash || event.idempotencyHash !== binding.idempotencyHash || canonical(event.origin) !== canonical(binding.origin) || event.deviceCounter !== binding.deviceCounter) fail('ENVELOPE_BINDING_MISMATCH');
    return { event, nonce: binding.nonce };
  }
  const payload = decrypted?.payload ?? (decrypted && PAYLOAD_KEYS.every(key => has(decrypted, key)) ? decrypted : input.payload);
  if (payload === undefined) fail('DECRYPTION_REQUIRED', 'payload');
  const event = eventFromBinding(binding, payload);
  if (event.eventId !== binding.eventId || event.payloadHash !== binding.payloadHash || event.idempotencyHash !== binding.idempotencyHash) fail('ENVELOPE_BINDING_MISMATCH');
  return { event, nonce: binding.nonce };
}

export function createSyncState(initial = {}) {
  if (initial?.database ?? initial?.db) return createPersistentSyncState(initial);
  const events = new Map();
  const counters = new Map();
  const revisions = new Map();
  const originRevisions = new Map();
  const nonces = new Map();
  const auditLog = [];
  const reconciliations = [];
  let inboxCursor = initial.inboxCursor ?? initial.cursor ?? null;
  return Object.freeze({
    getEvent(eventId) { return events.get(eventId); },
    getCounter(key, counter) { return counters.get(counter === undefined ? key : key + ':' + counter); },
    getOriginRevision(key) { return originRevisions.get(key); },
    listRevisionConflicts(key) { return [...(revisions.get(key)?.values() ?? [])]; },
    getNonce(nonce) { return nonces.get(nonce); },
    recordEvent(record) {
      const previous = events.get(record.eventId);
      if (previous) {
        if (previous.idempotencyHash !== record.idempotencyHash) fail('IDEMPOTENCY_CONFLICT', 'eventId');
        return previous;
      }
      events.set(record.eventId, record);
      counters.set(record.deviceKey, record);
      counters.set(record.deviceKey + ':' + record.deviceCounter, record);
      originRevisions.set(record.originRevisionKey, record);
      if (!revisions.has(record.baseRevisionKey)) revisions.set(record.baseRevisionKey, new Map());
      revisions.get(record.baseRevisionKey).set(record.originRevisionKey, record);
      if (record.nonce !== undefined) nonces.set(record.nonce, record);
      return record;
    },
    appendAudit(entry) { auditLog.push(cloneJson(entry)); return entry; },
    addReconciliation(entry) {
      if (!reconciliations.some(row => row.reconciliationId === entry.reconciliationId)) reconciliations.push(cloneJson(entry));
      return entry;
    },
    getInboxCursor() { return inboxCursor; },
    setInboxCursor(cursor) { inboxCursor = cloneJson(cursor); return inboxCursor; },
    getCursor() { return inboxCursor; },
    setCursor(cursor) { inboxCursor = cloneJson(cursor); return inboxCursor; },
    snapshot() {
      return cloneJson({
        events: [...events.values()], auditLog, reconciliations, inboxCursor,
        conflicts: [...revisions.values()].flatMap(rows => [...rows.values()]),
      });
    },
  });
}

function stateFor(writer, options) {
  if (options.syncState ?? options.state) return options.syncState ?? options.state;
  if (!defaultStates.has(writer)) defaultStates.set(writer, createSyncState());
  return defaultStates.get(writer);
}
async function getCursor(state) { return await (state.getInboxCursor?.() ?? state.getCursor?.()) ?? null; }
async function setCursor(state, cursor) {
  if (state.setInboxCursor) await state.setInboxCursor(cursor);
  else if (state.setCursor) await state.setCursor(cursor);
  else fail('SYNC_STATE_REQUIRED', 'setInboxCursor');
}
function replayMethod(writer, options) {
  if (typeof options.applyRemoteMutation === 'function') return options.applyRemoteMutation;
  if (typeof options.replayMutation === 'function') return options.replayMutation;
  if (typeof writer === 'function') return writer;
  for (const name of ['applyRemoteMutation', 'applyCanonicalMutation', 'replayMutation', 'applyRemoteEvent']) {
    if (typeof writer?.[name] === 'function') return writer[name].bind(writer);
  }
  return undefined;
}
function unknownOutcome(result) {
  if (result === undefined || result === null || result?.status === 'unknown' || result?.outcome === 'unknown' || result?.ok === null || result?.committed === null) return true;
  if (result?.ok === false || result?.status === 'rejected') return false;
  if (typeof result !== 'object') return true;
  const acknowledged = result.ok === true || result.committed === true || result.eventId !== undefined || result.memory !== undefined || result.record !== undefined || (has(result, 'id') && has(result, 'revision')) || ['applied', 'committed', 'conflict', 'merged', 'duplicate'].includes(result.status) || ['applied', 'committed', 'merged', 'duplicate'].includes(result.outcome);
  return !acknowledged;
}
function unknownError(error) { return UNKNOWN_CODES.has(error?.code) || error?.unknown === true || error?.resultUnknown === true; }
function checkWriterAcknowledgement(result, event) {
  if (result?.ok === false || result?.status === 'rejected') fail(result.code ?? 'WRITER_REJECTED', 'writer');
  const revision = result.originRevision ?? result.memory?.originRevision ?? result.record?.originRevision;
  if (revision !== undefined && canonical(originRevisionIdentity(revision)) !== canonical(event.originRevision)) fail('NON_IDEMPOTENT_REPLAY', 'originRevision');
  const memory = result.memory ?? result.record ?? (has(result, 'id') || has(result, 'revision') ? result : undefined);
  if (memory) {
    if (has(memory, 'id') && memory.id !== event.payload.memory.id) fail('NON_IDEMPOTENT_REPLAY', 'memory.id');
    if (has(memory, 'revision') && memory.revision !== event.payload.memory.revision) fail('NON_IDEMPOTENT_REPLAY', 'memory.revision');
    if (has(memory, 'sourceId') && memory.sourceId !== event.payload.memory.sourceId) fail('NON_IDEMPOTENT_REPLAY', 'memory.sourceId');
  }
  if (result.eventId !== undefined && result.eventId !== event.eventId) fail('NON_IDEMPOTENT_REPLAY', 'eventId');
}
async function invokeWriter(context, event, conflict, audit) {
  const input = { event, mutation: event, originRevision: event.originRevision, conflict, audit, replay: true, preserveIdentity: true };
  const command = {
    type: 'sync.applyRemoteMutation',
    effect: { write: true, syncReplay: true, preserveIdentity: true },
    eventId: event.eventId,
    originRevision: event.originRevision,
    conflict,
    audit,
  };
  if (typeof context.writer?.execute === 'function') return await context.writer.execute(command, () => context.replay(input));
  return await context.replay(input);
}

function conflictFor(event, existing) {
  if (!existing.length) return null;
  const candidates = [...existing, {
    event,
    eventId: event.eventId,
    originRevision: event.originRevision,
    originRevisionKey: originRevisionKey(event.originRevision),
  }];
  candidates.sort((left, right) => {
    const byOrigin = canonical(left.originRevision).localeCompare(canonical(right.originRevision));
    return byOrigin || left.eventId.localeCompare(right.eventId);
  });
  const previousWinners = existing.filter(row => row.status === 'applied' || row.status === 'conflict');
  const previousWinner = previousWinners.slice().sort((left, right) => canonical(left.originRevision).localeCompare(canonical(right.originRevision)) || left.eventId.localeCompare(right.eventId))[0];
  const winner = candidates[0];
  return deepFreeze({
    type: 'ORIGIN_REVISION_CONFLICT',
    resolution: CONFLICT_RESOLUTION,
    baseRevision: { scopeId: event.originRevision.scopeId, id: event.originRevision.id, revision: event.originRevision.revision },
    winnerEventId: winner.eventId,
    winnerOriginRevision: winner.originRevision,
    coexistingEventIds: candidates.map(row => row.eventId).sort(),
    loserEventIds: candidates.slice(1).map(row => row.eventId).sort(),
    supersedesEventIds: previousWinner && previousWinner.eventId !== winner.eventId ? [previousWinner.eventId] : [],
  });
}

async function causeKnown(cause, state, satisfiedEvents, satisfiedRevisions) {
  if (typeof cause === 'string') return satisfiedEvents.has(cause) || Boolean(await state.getEvent?.(cause));
  if (cause.eventId) return satisfiedEvents.has(cause.eventId) || Boolean(await state.getEvent?.(cause.eventId));
  const identity = cause.originRevision ?? cause;
  const key = originRevisionKey(identity);
  return satisfiedRevisions.has(key) || Boolean(await state.getOriginRevision?.(key));
}
async function causesKnown(event, state, satisfiedEvents, satisfiedRevisions) {
  for (const cause of event.causes) if (!await causeKnown(cause, state, satisfiedEvents, satisfiedRevisions)) return false;
  return true;
}
async function orderEntries(entries, state, duplicateEntries) {
  const satisfiedEvents = new Set(duplicateEntries.map(row => row.event.eventId));
  const satisfiedRevisions = new Set(duplicateEntries.map(row => originRevisionKey(row.event.originRevision)));
  const pending = [...entries];
  const ordered = [];
  const deferred = [];
  while (pending.length) {
    let found = false;
    pending.sort((left, right) => left.event.eventId.localeCompare(right.event.eventId));
    for (let index = 0; index < pending.length; index++) {
      const entry = pending[index];
      if (await causesKnown(entry.event, state, satisfiedEvents, satisfiedRevisions)) {
        pending.splice(index, 1);
        ordered.push(entry);
        satisfiedEvents.add(entry.event.eventId);
        satisfiedRevisions.add(originRevisionKey(entry.event.originRevision));
        found = true;
        break;
      }
    }
    if (!found) {
      deferred.push(...pending);
      break;
    }
  }
  return { ordered, deferred };
}

async function appendAudit(context, action, event, detail = {}) {
  const entry = {
    action,
    at: context.now(),
    eventId: event?.eventId,
    originRevision: event?.originRevision,
    ...detail,
  };
  context.auditEntries.push(entry);
  if (typeof context.options.audit === 'function') await context.options.audit(entry);
  else if (typeof context.options.audit?.append === 'function') await context.options.audit.append(entry);
  if (typeof context.state.appendAudit === 'function') await context.state.appendAudit(entry);
  return entry;
}
async function reconcileUnknown(context, event, reason) {
  const reconciliationId = 'reconcile:' + digest({ eventId: event.eventId, idempotencyHash: event.idempotencyHash });
  const entry = { reconciliationId, eventId: event.eventId, idempotencyHash: event.idempotencyHash, reason, status: 'pending', retryable: false };
  if (typeof context.options.reconcile === 'function') await context.options.reconcile(entry);
  else if (typeof context.options.reconciliation?.enqueue === 'function') await context.options.reconciliation.enqueue(entry);
  if (typeof context.state.addReconciliation === 'function') await context.state.addReconciliation(entry);
  await appendAudit(context, 'sync.remote.reconcile_required', event, { reconciliationId, reason, retryable: false });
  return { eventId: event.eventId, status: 'reconcile_required', code: 'WRITER_RESULT_UNKNOWN', reconciliationId, retryable: false };
}

function persistentCauseKnown(cause, state, satisfiedEvents, satisfiedRevisions) {
  if (typeof cause === 'string') return satisfiedEvents.has(cause) || Boolean(state.getEvent(cause));
  if (cause.eventId) return satisfiedEvents.has(cause.eventId) || Boolean(state.getEvent(cause.eventId));
  const key = originRevisionKey(cause.originRevision ?? cause);
  return satisfiedRevisions.has(key) || Boolean(state.getOriginRevision(key));
}

function orderPersistentEntries(entries, state, duplicateEntries) {
  const satisfiedEvents = new Set(duplicateEntries.map(row => row.event.eventId));
  const satisfiedRevisions = new Set(duplicateEntries.map(row => originRevisionKey(row.event.originRevision)));
  const pending = [...entries];
  const ordered = [];
  const deferred = [];
  while (pending.length) {
    let found = false;
    pending.sort((left, right) => left.event.eventId.localeCompare(right.event.eventId));
    for (let index = 0; index < pending.length; index++) {
      const entry = pending[index];
      if (entry.event.causes.every(cause => persistentCauseKnown(cause, state, satisfiedEvents, satisfiedRevisions))) {
        pending.splice(index, 1);
        ordered.push(entry);
        satisfiedEvents.add(entry.event.eventId);
        satisfiedRevisions.add(originRevisionKey(entry.event.originRevision));
        found = true;
        break;
      }
    }
    if (!found) {
      deferred.push(...pending);
      break;
    }
  }
  return { ordered, deferred };
}

function appendPersistentAudit(context, action, event, detail = {}) {
  const entry = {
    action,
    at: context.now(),
    eventId: event?.eventId,
    originRevision: event?.originRevision,
    ...detail,
  };
  context.auditEntries.push(entry);
  context.state.appendAudit(entry);
  return entry;
}

function reconcilePersistentUnknown(context, event, reason, conflict = null) {
  const reconciliationId = 'reconcile:' + digest({ eventId: event.eventId, idempotencyHash: event.idempotencyHash });
  const candidate = {
    reconciliationId,
    eventId: event.eventId,
    idempotencyHash: event.idempotencyHash,
    reason,
    status: 'pending',
    retryable: false,
    event,
    originRevision: event.originRevision,
    causes: event.causes,
    payload: event.payload,
    conflict,
  };
  const entry = context.state.addReconciliation(candidate);
  context.reconciliationEntries.push(entry);
  appendPersistentAudit(context, 'sync.remote.reconcile_required', event, { reconciliationId, reason, retryable: false });
  return { eventId: event.eventId, status: 'reconcile_required', code: 'WRITER_RESULT_UNKNOWN', reconciliationId, retryable: false };
}

async function publishPersistentCallbacks(context) {
  for (const entry of context.reconciliationEntries) {
    if (typeof context.options.reconcile === 'function') await context.options.reconcile(entry);
    else if (typeof context.options.reconciliation?.enqueue === 'function') await context.options.reconciliation.enqueue(entry);
  }
  for (const entry of context.auditEntries) {
    if (typeof context.options.audit === 'function') await context.options.audit(entry);
    else if (typeof context.options.audit?.append === 'function') await context.options.audit.append(entry);
  }
}

function runPersistentWriter(context, command, work) {
  if (context.writer.database && context.writer.database !== context.state.database) fail('SYNC_STATE_DATABASE_MISMATCH', 'syncState');
  // LocalWriter.start admits this synchronous handler only when the writer's
  // constructor explicitly allows sync.applyRemoteBatch (as ContextStore does).
  // The closed command registry, lease acquisition, epoch fencing, command
  // audit, outbox and commit generation remain writer-owned.
  if (typeof context.writer.start === 'function') {
    return context.writer.start({ command, handler: work, syncOnly: false, async: false });
  }
  // Contract-test and embedder writers expose the equivalent transaction
  // callback through execute(command, work).
  if (typeof context.writer.execute === 'function') return context.writer.execute(command, work);
  fail('PERSISTENT_SYNC_WRITER_REQUIRED', 'localWriter');
}

async function applyPersistentDecodedBatch(context, decoded) {
  const state = context.state;
  for (const method of ['appendAudit', 'addReconciliation', 'stageEvent', 'setInboxCursor', 'getReconciliationForEvent', 'recordReplay']) {
    if (typeof state[method] !== 'function') fail('SYNC_STATE_REQUIRED', method);
  }
  const requestedCursor = context.options.inboxCursor ?? context.options.cursor ?? context.options.batchCursor;
  if (requestedCursor !== undefined) cloneJson(requestedCursor);
  const scopes = new Set(decoded.map(row => row.event.originRevision.scopeId));
  const command = {
    type: 'sync.applyRemoteBatch',
    scopeId: scopes.size === 1 ? [...scopes][0] : undefined,
    effect: { write: true, syncReplay: true, preserveIdentity: true, persistentState: true },
    payload: {
      events: decoded.map(row => row.event),
      nonces: decoded.map(row => row.nonce ?? null),
      ...(requestedCursor === undefined ? {} : { inboxCursor: requestedCursor }),
    },
  };

  let outcome;
  try {
    outcome = await runPersistentWriter(context, command, () => {
    try {
    const unique = new Map();
    const duplicates = [];
    const reconciled = [];
    const reconciledIds = new Set();
    const originSeen = new Map();
    for (const row of decoded) {
      const event = row.event;
      // This reservation rolls back with domain writes, audit and cursor if any
      // later step fails. Exact committed replays remain idempotent duplicates.
      state.recordReplay({ eventId: event.eventId, nonce: row.nonce, idempotencyHash: event.idempotencyHash });
      const previous = state.getEvent(event.eventId);
      if (previous && previous.idempotencyHash !== event.idempotencyHash) fail('IDEMPOTENCY_CONFLICT', 'eventId');
      const counterPrevious = state.getCounter(deviceKey(event.origin), event.deviceCounter);
      if (counterPrevious && counterPrevious.eventId !== event.eventId) fail('IDEMPOTENCY_CONFLICT', 'deviceCounter');
      const revisionKey = originRevisionKey(event.originRevision);
      const existingOrigin = state.getOriginRevision(revisionKey);
      if (existingOrigin && existingOrigin.eventId !== event.eventId) fail('ORIGIN_REVISION_CONFLICT', 'originRevision');
      if (originSeen.has(revisionKey) && originSeen.get(revisionKey) !== event.eventId) fail('ORIGIN_REVISION_CONFLICT', 'originRevision');
      originSeen.set(revisionKey, event.eventId);
      if (row.nonce !== undefined) {
        const noncePrevious = state.getNonce(row.nonce);
        if (noncePrevious && noncePrevious.eventId !== event.eventId) fail('NONCE_REUSE', 'nonce');
      }
      const within = unique.get(event.eventId);
      if (within) {
        if (within.event.idempotencyHash !== event.idempotencyHash) fail('IDEMPOTENCY_CONFLICT', 'eventId');
        duplicates.push(row);
      } else if (previous) duplicates.push(row);
      else {
        const pending = state.getReconciliationForEvent(event.eventId);
        if (pending) {
          if (!reconciledIds.has(event.eventId)) {
            reconciledIds.add(event.eventId);
            reconciled.push({ row, pending });
          }
        } else {
          unique.set(event.eventId, row);
          state.stageEvent(event, 'received');
        }
      }
    }

    const { ordered, deferred } = orderPersistentEntries([...unique.values()], state, duplicates);
    const results = [];
    const applied = [];
    const duplicateIds = [];
    const conflicts = [];
    const reconciliationRequired = [];
    const deferredIds = [];
    for (const { row, pending } of reconciled) {
      reconciliationRequired.push(row.event.eventId);
      context.reconciliationEntries.push(pending);
      results.push({ eventId: row.event.eventId, status: 'reconcile_required', code: 'WRITER_RESULT_UNKNOWN', reconciliationId: pending.reconciliationId, retryable: false });
      appendPersistentAudit(context, 'sync.remote.reconcile_required', row.event, { reconciliationId: pending.reconciliationId, reason: 'RECONCILIATION_PENDING', retryable: false });
    }
    for (const row of duplicates) {
      duplicateIds.push(row.event.eventId);
      results.push({ eventId: row.event.eventId, status: 'duplicate', idempotent: true });
      appendPersistentAudit(context, 'sync.remote.duplicate', row.event);
    }
    for (const row of deferred) {
      deferredIds.push(row.event.eventId);
      state.stageEvent(row.event, 'deferred');
      results.push({ eventId: row.event.eventId, status: 'deferred', code: 'CAUSAL_DEPENDENCY_MISSING', retryable: false });
      appendPersistentAudit(context, 'sync.remote.causal_deferred', row.event, { causes: row.event.causes });
    }

    let stop = reconciled.length > 0;
    for (const row of ordered) {
      const event = row.event;
      if (stop) {
        deferredIds.push(event.eventId);
        state.stageEvent(event, 'deferred');
        results.push({ eventId: event.eventId, status: 'deferred', code: 'BATCH_OUTCOME_UNKNOWN', retryable: false });
        appendPersistentAudit(context, 'sync.remote.causal_deferred', event, { reason: 'BATCH_OUTCOME_UNKNOWN' });
        continue;
      }
      const identity = event.originRevision;
      const originKey = originRevisionKey(identity);
      const existing = state.listRevisionConflicts(baseRevisionKey(identity)).filter(record => record.eventId !== event.eventId);
      const conflict = conflictFor(event, existing);
      const writerAudit = { action: conflict ? 'sync.remote.conflict' : 'sync.remote.apply', eventId: event.eventId, originRevision: identity, conflict };
      const input = { event, mutation: event, originRevision: identity, conflict, audit: writerAudit, replay: true, preserveIdentity: true };
      let writerResult;
      try { writerResult = context.replay(input); }
      catch (error) {
        if (unknownError(error)) {
          const result = reconcilePersistentUnknown(context, event, error.code ?? 'RESULT_UNKNOWN', conflict);
          results.push(result);
          reconciliationRequired.push(event.eventId);
          stop = true;
          continue;
        }
        appendPersistentAudit(context, 'sync.remote.rejected', event, { code: error?.code ?? 'WRITER_FAILURE' });
        throw error;
      }
      // A promise cannot participate in LocalWriter's synchronous SQLite
      // commit. Refuse it rather than risking a post-commit domain mutation.
      if (writerResult && typeof writerResult.then === 'function') fail('ASYNC_REMOTE_REPLAY_FORBIDDEN', 'localWriter');
      if (unknownOutcome(writerResult)) {
        const result = reconcilePersistentUnknown(context, event, 'RESULT_UNKNOWN', conflict);
        results.push(result);
        reconciliationRequired.push(event.eventId);
        stop = true;
        continue;
      }
      try { checkWriterAcknowledgement(writerResult, event); }
      catch (error) {
        appendPersistentAudit(context, 'sync.remote.rejected', event, { code: error.code });
        throw error;
      }
      const record = {
        eventId: event.eventId,
        idempotencyHash: event.idempotencyHash,
        payloadHash: event.payloadHash,
        deviceKey: deviceKey(event.origin),
        deviceCounter: event.deviceCounter,
        originRevision: identity,
        originRevisionKey: originKey,
        baseRevisionKey: baseRevisionKey(identity),
        ...(row.nonce === undefined ? {} : { nonce: row.nonce }),
        event,
        status: conflict ? 'conflict' : 'applied',
        conflict,
      };
      state.recordEvent(record);
      applied.push(event.eventId);
      if (conflict) conflicts.push(conflict);
      results.push({ eventId: event.eventId, status: conflict ? 'conflict' : writerResult.status === 'duplicate' ? 'duplicate' : 'applied', conflict, originRevision: identity });
      appendPersistentAudit(context, conflict ? 'sync.remote.conflict' : 'sync.remote.applied', event, { conflict });
    }

    const blocked = reconciliationRequired.length > 0 || deferredIds.length > 0;
    let inboxCursor = state.getInboxCursor();
    if (!blocked && requestedCursor !== undefined) {
      state.setInboxCursor(cloneJson(requestedCursor));
      inboxCursor = cloneJson(requestedCursor);
    }
    const status = reconciliationRequired.length ? 'reconcile_required' : deferredIds.length ? 'deferred' : conflicts.length ? 'applied_with_conflicts' : applied.length ? 'applied' : 'duplicate';
    return {
      ok: !blocked,
      status,
      results,
      applied,
      duplicates: [...new Set(duplicateIds)],
      conflicts,
      deferred: deferredIds,
      reconciliationRequired,
      appliedCount: applied.length,
      duplicateCount: new Set(duplicateIds).size,
      inboxCursor,
      cursor: inboxCursor,
      audit: context.auditEntries,
    };
    } catch (error) {
      if (error instanceof SyncContractError || error?.name === 'SyncStateError') context.contractFailure = error;
      throw error;
    }
    });
  } catch (error) {
    throw context.contractFailure ?? error;
  }
  await publishPersistentCallbacks(context);
  return outcome;
}

export async function applyRemoteBatch(options = {}) {
  const writer = options?.localWriter ?? options?.writer;
  if (!writer || (typeof writer !== 'object' && typeof writer !== 'function')) fail('LOCAL_WRITER_REQUIRED', 'localWriter');
  const replay = replayMethod(writer, options);
  if (typeof replay !== 'function') fail('LOCAL_WRITER_REQUIRED', 'applyRemoteMutation');
  if (options.saveMemory !== undefined || options.store?.saveMemory !== undefined) fail('SAVE_MEMORY_REPLAY_FORBIDDEN', 'saveMemory');
  if (!Array.isArray(options.events) || options.events.length === 0) fail('INVALID_INPUT', 'events');
  const state = stateFor(writer, options);
  for (const method of ['getEvent', 'getOriginRevision', 'listRevisionConflicts', 'recordEvent']) if (typeof state?.[method] !== 'function') fail('SYNC_STATE_REQUIRED', method);
  const context = { options, writer, replay, state, now: options.now ?? Date.now, auditEntries: [], reconciliationEntries: [] };

  // All authentication, decryption and canonical validation happens before the first write.
  const decoded = [];
  for (const item of options.events) decoded.push(await decodeItem(item, context));
  if (state.persistent === true) return await applyPersistentDecodedBatch(context, decoded);
  const unique = new Map();
  const duplicates = [];
  const originSeen = new Map();
  for (const row of decoded) {
    const event = row.event;
    const previous = await state.getEvent(event.eventId);
    if (previous && previous.idempotencyHash !== event.idempotencyHash) fail('IDEMPOTENCY_CONFLICT', 'eventId');
    const counterPrevious = await state.getCounter?.(deviceKey(event.origin), event.deviceCounter);
    if (counterPrevious && counterPrevious.eventId !== event.eventId) fail('IDEMPOTENCY_CONFLICT', 'deviceCounter');
    const revisionKey = originRevisionKey(event.originRevision);
    const existingOrigin = await state.getOriginRevision(revisionKey);
    if (existingOrigin && existingOrigin.eventId !== event.eventId) fail('ORIGIN_REVISION_CONFLICT', 'originRevision');
    if (originSeen.has(revisionKey) && originSeen.get(revisionKey) !== event.eventId) fail('ORIGIN_REVISION_CONFLICT', 'originRevision');
    originSeen.set(revisionKey, event.eventId);
    if (row.nonce !== undefined) {
      const noncePrevious = await state.getNonce?.(row.nonce);
      if (noncePrevious && noncePrevious.eventId !== event.eventId) fail('NONCE_REUSE', 'nonce');
    }
    const within = unique.get(event.eventId);
    if (within) {
      if (within.event.idempotencyHash !== event.idempotencyHash) fail('IDEMPOTENCY_CONFLICT', 'eventId');
      duplicates.push(row);
    } else if (previous) duplicates.push(row);
    else unique.set(event.eventId, row);
  }
  const { ordered, deferred } = await orderEntries([...unique.values()], state, duplicates);
  const results = [];
  const applied = [];
  const duplicateIds = [];
  const conflicts = [];
  const reconciliationRequired = [];
  const deferredIds = [];
  let stop = false;

  for (const row of duplicates) {
    duplicateIds.push(row.event.eventId);
    results.push({ eventId: row.event.eventId, status: 'duplicate', idempotent: true });
    await appendAudit(context, 'sync.remote.duplicate', row.event);
  }
  for (const row of deferred) {
    deferredIds.push(row.event.eventId);
    results.push({ eventId: row.event.eventId, status: 'deferred', code: 'CAUSAL_DEPENDENCY_MISSING', retryable: false });
    await appendAudit(context, 'sync.remote.causal_deferred', row.event, { causes: row.event.causes });
  }

  for (const row of ordered) {
    const event = row.event;
    if (stop) {
      deferredIds.push(event.eventId);
      results.push({ eventId: event.eventId, status: 'deferred', code: 'BATCH_OUTCOME_UNKNOWN', retryable: false });
      await appendAudit(context, 'sync.remote.causal_deferred', event, { reason: 'BATCH_OUTCOME_UNKNOWN' });
      continue;
    }
    const identity = event.originRevision;
    const originKey = originRevisionKey(identity);
    const existing = (await state.listRevisionConflicts(baseRevisionKey(identity))).filter(record => record.eventId !== event.eventId);
    const conflict = conflictFor(event, existing);
    const writerAudit = { action: conflict ? 'sync.remote.conflict' : 'sync.remote.apply', eventId: event.eventId, originRevision: identity, conflict };
    let outcome;
    try { outcome = await invokeWriter(context, event, conflict, writerAudit); }
    catch (error) {
      if (unknownError(error)) {
        const result = await reconcileUnknown(context, event, error.code ?? 'RESULT_UNKNOWN');
        results.push(result);
        reconciliationRequired.push(event.eventId);
        stop = true;
        continue;
      }
      await appendAudit(context, 'sync.remote.rejected', event, { code: error?.code ?? 'WRITER_FAILURE' });
      throw error;
    }
    if (unknownOutcome(outcome)) {
      const result = await reconcileUnknown(context, event, 'RESULT_UNKNOWN');
      results.push(result);
      reconciliationRequired.push(event.eventId);
      stop = true;
      continue;
    }
    try { checkWriterAcknowledgement(outcome, event); }
    catch (error) {
      await appendAudit(context, 'sync.remote.rejected', event, { code: error.code });
      throw error;
    }
    const record = {
      eventId: event.eventId,
      idempotencyHash: event.idempotencyHash,
      payloadHash: event.payloadHash,
      deviceKey: deviceKey(event.origin),
      deviceCounter: event.deviceCounter,
      originRevision: identity,
      originRevisionKey: originKey,
      baseRevisionKey: baseRevisionKey(identity),
      ...(row.nonce === undefined ? {} : { nonce: row.nonce }),
      event,
      status: conflict ? 'conflict' : 'applied',
      conflict,
    };
    await state.recordEvent(record);
    applied.push(event.eventId);
    if (conflict) conflicts.push(conflict);
    results.push({ eventId: event.eventId, status: conflict ? 'conflict' : outcome.status === 'duplicate' ? 'duplicate' : 'applied', conflict, originRevision: identity });
    await appendAudit(context, conflict ? 'sync.remote.conflict' : 'sync.remote.applied', event, { conflict });
  }

  const blocked = reconciliationRequired.length > 0 || deferredIds.length > 0;
  const requestedCursor = options.inboxCursor ?? options.cursor ?? options.batchCursor;
  let inboxCursor = await getCursor(state);
  if (!blocked && requestedCursor !== undefined) {
    await setCursor(state, cloneJson(requestedCursor));
    inboxCursor = cloneJson(requestedCursor);
  }
  const status = reconciliationRequired.length ? 'reconcile_required' : deferredIds.length ? 'deferred' : conflicts.length ? 'applied_with_conflicts' : applied.length ? 'applied' : 'duplicate';
  return {
    ok: !blocked,
    status,
    results,
    applied,
    duplicates: [...new Set(duplicateIds)],
    conflicts,
    deferred: deferredIds,
    reconciliationRequired,
    appliedCount: applied.length,
    duplicateCount: new Set(duplicateIds).size,
    inboxCursor,
    cursor: inboxCursor,
    audit: context.auditEntries,
  };
}
