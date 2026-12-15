import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONFLICT_RESOLUTION,
  SYNC_ENVELOPE_FORMAT,
  SYNC_SCHEMA_VERSION,
  applyRemoteBatch,
  createMutationEvent,
  createSyncEnvelope,
  createSyncState,
  originRevisionIdentity,
  verifySyncEnvelope,
} from '../src/context/sync.js';

const scopeId = 'local:p1-119';

function fixture(deviceId = 'device:a', deviceCounter = 9) {
  const sourceId = 'source:' + deviceId + ':9';
  const origin = { vaultId: 'vault:p1-119', deviceId, deviceGeneration: 2, sourceId };
  return {
    origin,
    deviceCounter,
    payload: {
      source: { id: sourceId, scopeId, content: 'synthetic canonical source ' + deviceId, kind: 'manual', actorRole: 'human', complete: true, recordedAt: 1000, lineageId: null },
      memory: { id: 'memory:shared', scopeId, revision: 9, sourceId, content: 'canonical memory ' + deviceId, lifecycle: 'active', recordedAt: 1000 },
      mentions: [{ memoryId: 'memory:shared', revision: 9, entityId: 'entity:a' }],
      entities: [{ id: 'entity:a', scopeId, revision: 4, name: 'Alpha', type: 'Person', aliases: ['Alpha', 'A'] }],
      relations: [{ id: 'relation:a', scopeId, revision: 2, subjectId: 'entity:a', objectId: 'entity:b', predicate: 'depends_on', status: 'confirmed' }],
      redirects: [{ fromId: 'entity:old', toId: 'entity:a', recordedAt: 1000 }],
      aliases: [
        { entityId: 'entity:a', type: 'Person', aliasKey: 'alpha', label: 'Alpha' },
        { entityId: 'entity:a', type: 'Person', aliasKey: 'a', label: 'A' },
      ],
    },
  };
}

function writerHarness(mode = 'applied') {
  const calls = [];
  const commands = [];
  const writer = {
    async execute(command, work) {
      commands.push(command);
      return await work();
    },
    async applyRemoteMutation(input) {
      calls.push(input);
      if (mode === 'unknown') return { status: 'unknown' };
      if (mode === 'timeout') throw Object.assign(new Error('synthetic timeout'), { code: 'ETIMEDOUT' });
      if (mode === 'new-identity') return { ok: true, memory: { ...input.event.payload.memory, id: 'memory:new-uuid', revision: 1 } };
      return { ok: true, status: 'applied', eventId: input.event.eventId, memory: input.event.payload.memory };
    },
  };
  return { writer, calls, commands };
}

test('P1-119 MutationEvent identity and idempotency hash are deterministic and complete', () => {
  const input = fixture();
  const event = createMutationEvent(input);
  const replay = createMutationEvent(structuredClone(input));
  assert.equal(event.eventId, replay.eventId);
  assert.equal(event.payloadHash, replay.payloadHash);
  assert.equal(event.idempotencyHash, replay.idempotencyHash);
  assert.deepEqual(event.payload, input.payload);
  assert.deepEqual(event.origin, input.origin);
  assert.ok(event.eventId.startsWith('event:'));
  assert.ok(!event.eventId.startsWith('change:'));
  assert.notEqual(event.eventId, createMutationEvent({ ...input, deviceCounter: 10 }).eventId);

  const changed = structuredClone(input);
  changed.payload.memory.content = 'same counter, different canonical payload';
  const nonIdempotent = createMutationEvent(changed);
  assert.equal(nonIdempotent.eventId, event.eventId, 'vault/device/generation/counter remains the stable event identity');
  assert.notEqual(nonIdempotent.payloadHash, event.payloadHash);
  assert.notEqual(nonIdempotent.idempotencyHash, event.idempotencyHash);
});

test('P1-119 dual-device revision N coexists and conflict winner is arrival-order independent', async () => {
  const a = createMutationEvent(fixture('device:a'));
  const b = createMutationEvent(fixture('device:b'));
  assert.notEqual(a.eventId, b.eventId);
  assert.equal(a.originRevision.revision, b.originRevision.revision);
  assert.notDeepEqual(originRevisionIdentity(a), originRevisionIdentity(b));
  assert.notDeepEqual(
    originRevisionIdentity(a),
    originRevisionIdentity({ ...a, origin: { ...a.origin, deviceGeneration: 3 } }),
  );

  async function applyInOrder(events) {
    const harness = writerHarness();
    const state = createSyncState();
    const outcomes = [];
    for (const event of events) outcomes.push(await applyRemoteBatch({ events: [event], trustedLocal: true, localWriter: harness.writer, syncState: state, now: () => 2000 }));
    return { harness, state, outcomes };
  }
  const ab = await applyInOrder([a, b]);
  const ba = await applyInOrder([b, a]);
  const abWinner = ab.outcomes.flatMap(row => row.conflicts).at(-1).winnerEventId;
  const baWinner = ba.outcomes.flatMap(row => row.conflicts).at(-1).winnerEventId;
  assert.equal(abWinner, baWinner);
  for (const result of [ab, ba]) {
    assert.equal(result.harness.calls.length, 2, 'both origin revisions must be preserved');
    assert.equal(result.state.snapshot().events.length, 2);
    const conflict = result.outcomes.flatMap(row => row.conflicts).at(-1);
    assert.equal(conflict.resolution, CONFLICT_RESOLUTION);
    assert.deepEqual(conflict.coexistingEventIds, [a.eventId, b.eventId].sort());
    assert.equal(result.harness.commands[1].effect.preserveIdentity, true);
  }
});

test('P1-119 canonical payload rejects aliases SQL, missing aliases and derived projections', () => {
  for (const key of ['source', 'memory', 'mentions', 'entities', 'relations', 'redirects', 'aliases']) {
    const incomplete = fixture();
    delete incomplete.payload[key];
    assert.throws(() => createMutationEvent(incomplete), { code: 'INCOMPLETE_CANONICAL_PAYLOAD' }, key);
  }
  const rawAliasSql = fixture();
  rawAliasSql.payload = { sql: 'DELETE FROM ctx_entity_aliases WHERE entity_id=?; INSERT INTO ctx_entity_aliases VALUES (...)' };
  assert.throws(() => createMutationEvent(rawAliasSql), { code: 'INCOMPLETE_CANONICAL_PAYLOAD' });

  const vectorFacts = fixture();
  vectorFacts.payload.vectors = [{ memoryId: 'memory:shared', embedding: [0.1, 0.2] }];
  assert.throws(() => createMutationEvent(vectorFacts), { code: 'PROJECTION_NOT_FACT_SOURCE' });
  const graphProjection = fixture();
  graphProjection.payload.memory.projection = { community: 7 };
  assert.throws(() => createMutationEvent(graphProjection), { code: 'PROJECTION_NOT_FACT_SOURCE' });
});

test('P1-119 SyncEnvelope binds schema, origin, counter, payload hash and nonce', async () => {
  const event = createMutationEvent(fixture());
  const envelope = createSyncEnvelope({ event, nonce: 'nonce:p1-119:1', signature: 'opaque-external-signature' });
  assert.equal(envelope.format, SYNC_ENVELOPE_FORMAT);
  assert.equal(envelope.schemaVersion, SYNC_SCHEMA_VERSION);
  assert.equal(envelope.eventId, event.eventId);
  assert.deepEqual(envelope.origin, event.origin);
  assert.equal(envelope.deviceCounter, event.deviceCounter);
  assert.equal(envelope.payloadHash, event.payloadHash);
  assert.equal(envelope.nonce, 'nonce:p1-119:1');
  const plaintext = createSyncEnvelope({ event, nonce: 'nonce:plaintext-contract' });
  assert.deepEqual(plaintext.security, { encryption: 'none', signature: 'none' });
  assert.equal(plaintext.ciphertext, undefined, 'default envelope is a plaintext contract, not E2EE');
  assert.deepEqual(verifySyncEnvelope(envelope), event);

  const payloadTamper = structuredClone(envelope);
  payloadTamper.payload.memory.content = 'tampered';
  assert.throws(() => verifySyncEnvelope(payloadTamper), { code: 'PAYLOAD_HASH_MISMATCH' });
  const nonceTamper = structuredClone(envelope);
  nonceTamper.nonce = 'nonce:p1-119:2';
  assert.throws(() => verifySyncEnvelope(nonceTamper), { code: 'ENVELOPE_BINDING_MISMATCH' });
  const schemaTamper = structuredClone(envelope);
  schemaTamper.schemaVersion++;
  assert.throws(() => verifySyncEnvelope(schemaTamper), { code: 'UNSUPPORTED_SYNC_SCHEMA' });

  const harness = writerHarness();
  let verified = 0;
  let decrypted = 0;
  const applied = await applyRemoteBatch({
    events: [envelope],
    writer: harness.writer,
    syncState: createSyncState(),
    verifySignature: async candidate => {
      verified++;
      assert.equal(candidate.bindingHash, envelope.bindingHash);
      return { valid: true };
    },
    decrypt: async candidate => {
      decrypted++;
      return candidate.payload;
    },
    inboxCursor: 'inbox:1',
  });
  assert.equal(applied.status, 'applied');
  assert.deepEqual({ verified, decrypted, writes: harness.calls.length }, { verified: 1, decrypted: 1, writes: 1 });
});

test('P1-119 same event identity with a different payload is not idempotent', async () => {
  const input = fixture();
  const original = createMutationEvent(input);
  const changedInput = structuredClone(input);
  changedInput.payload.memory.content = 'non-idempotent replay';
  const changed = createMutationEvent(changedInput);
  const harness = writerHarness();
  const state = createSyncState();
  await applyRemoteBatch({ events: [original], trustedLocal: true, writer: harness.writer, syncState: state });
  await assert.rejects(
    () => applyRemoteBatch({ events: [changed], trustedLocal: true, writer: harness.writer, syncState: state }),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );
  assert.equal(harness.calls.length, 1);
  assert.equal(state.snapshot().events.length, 1);
});

test('P1-119 bare remote MutationEvent is rejected unless explicitly trusted as local', async () => {
  const event = createMutationEvent(fixture());
  const remoteHarness = writerHarness();
  await assert.rejects(
    () => applyRemoteBatch({ events: [event], writer: remoteHarness.writer, syncState: createSyncState() }),
    { code: 'UNAUTHENTICATED_REMOTE_EVENT' },
  );
  assert.equal(remoteHarness.calls.length, 0, 'unauthenticated remote input must not reach the writer');

  const localHarness = writerHarness();
  const local = await applyRemoteBatch({
    events: [event], trustedLocal: true, writer: localHarness.writer, syncState: createSyncState(),
  });
  assert.equal(local.status, 'applied');
  assert.equal(localHarness.calls.length, 1);
});

test('P1-119 remote replay requires an explicit writer and never falls back to saveMemory', async () => {
  const event = createMutationEvent(fixture());
  await assert.rejects(() => applyRemoteBatch({ events: [event] }), { code: 'LOCAL_WRITER_REQUIRED' });
  await assert.rejects(
    () => applyRemoteBatch({ events: [event], saveMemory: input => ({ ...input, id: 'memory:new-uuid', revision: 1 }) }),
    { code: 'LOCAL_WRITER_REQUIRED' },
  );
  const harness = writerHarness();
  await assert.rejects(
    () => applyRemoteBatch({ events: [event], writer: harness.writer, saveMemory: () => { throw new Error('must not run'); } }),
    { code: 'SAVE_MEMORY_REPLAY_FORBIDDEN' },
  );
  assert.equal(harness.calls.length, 0);
});

test('P1-119 writer acknowledgement cannot replace canonical UUID or revision', async () => {
  const event = createMutationEvent(fixture());
  const harness = writerHarness('new-identity');
  const state = createSyncState({ inboxCursor: 'inbox:old' });
  await assert.rejects(
    () => applyRemoteBatch({ events: [event], trustedLocal: true, writer: harness.writer, syncState: state, inboxCursor: 'inbox:new' }),
    { code: 'NON_IDEMPOTENT_REPLAY' },
  );
  assert.equal(harness.calls.length, 1);
  assert.equal(state.snapshot().events.length, 0);
  assert.equal(state.getInboxCursor(), 'inbox:old');
});

test('P1-119 causal ordering, duplicate batches, audit and inbox cursor are idempotent', async () => {
  const parentInput = fixture();
  const parent = createMutationEvent(parentInput);
  const childInput = fixture('device:a', 10);
  childInput.payload.memory.revision = 10;
  childInput.payload.mentions[0].revision = 10;
  const child = createMutationEvent({ ...childInput, causes: [parent.eventId] });
  const harness = writerHarness();
  const state = createSyncState();
  const first = await applyRemoteBatch({
    events: [child, parent],
    trustedLocal: true,
    localWriter: harness.writer,
    syncState: state,
    inboxCursor: 'inbox:10',
    now: () => 3000,
  });
  assert.equal(first.status, 'applied');
  assert.deepEqual(harness.calls.map(call => call.event.eventId), [parent.eventId, child.eventId]);
  assert.equal(first.inboxCursor, 'inbox:10');
  const second = await applyRemoteBatch({
    events: [child, parent],
    trustedLocal: true,
    localWriter: harness.writer,
    syncState: state,
    inboxCursor: 'inbox:10',
    now: () => 3001,
  });
  assert.equal(second.status, 'duplicate');
  assert.equal(second.duplicateCount, 2);
  assert.equal(harness.calls.length, 2, 'duplicate batch must not write again');
  assert.equal(second.inboxCursor, 'inbox:10');
  assert.deepEqual(second.audit.map(row => row.action), ['sync.remote.duplicate', 'sync.remote.duplicate']);

  const missing = createMutationEvent({ ...fixture('device:a', 11), causes: ['event:missing-parent'] });
  const deferredHarness = writerHarness();
  const deferredState = createSyncState({ inboxCursor: 'inbox:old' });
  const deferred = await applyRemoteBatch({
    events: [missing], trustedLocal: true, writer: deferredHarness.writer, syncState: deferredState, inboxCursor: 'inbox:new',
  });
  assert.equal(deferred.status, 'deferred');
  assert.equal(deferred.results[0].code, 'CAUSAL_DEPENDENCY_MISSING');
  assert.equal(deferredHarness.calls.length, 0);
  assert.equal(deferred.inboxCursor, 'inbox:old');
});

for (const mode of ['unknown', 'timeout']) {
  test('P1-119 unknown writer result enters reconciliation without retry or cursor advance: ' + mode, async () => {
    const event = createMutationEvent(fixture());
    const harness = writerHarness(mode);
    const state = createSyncState({ inboxCursor: 'inbox:7' });
    const reconciliations = [];
    const outcome = await applyRemoteBatch({
      events: [event],
      trustedLocal: true,
      writer: harness.writer,
      syncState: state,
      inboxCursor: 'inbox:8',
      reconcile: async entry => { reconciliations.push(entry); },
      now: () => 4000,
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.status, 'reconcile_required');
    assert.equal(outcome.results[0].code, 'WRITER_RESULT_UNKNOWN');
    assert.equal(outcome.results[0].retryable, false);
    assert.equal(harness.calls.length, 1, 'unknown outcome must not trigger a blind retry');
    assert.equal(reconciliations.length, 1);
    assert.equal(state.snapshot().reconciliations.length, 1);
    assert.equal(state.snapshot().events.length, 0);
    assert.equal(outcome.inboxCursor, 'inbox:7');
    assert.equal(state.getInboxCursor(), 'inbox:7');
  });
}

test('P1-119 signed or encrypted transport requires explicit verification and decryption adapters', async () => {
  const event = createMutationEvent(fixture());
  const signed = createSyncEnvelope({ event, nonce: 'nonce:signed', signature: 'opaque' });
  const signedHarness = writerHarness();
  await assert.rejects(
    () => applyRemoteBatch({ events: [signed], writer: signedHarness.writer, syncState: createSyncState() }),
    { code: 'SIGNATURE_VERIFIER_REQUIRED' },
  );
  assert.equal(signedHarness.calls.length, 0);

  const encrypted = structuredClone(createSyncEnvelope({ event, nonce: 'nonce:encrypted' }));
  delete encrypted.payload;
  encrypted.ciphertext = 'opaque-ciphertext-not-produced-by-this-contract';
  encrypted.security = { encryption: 'external', signature: 'none' };
  const encryptedHarness = writerHarness();
  await assert.rejects(
    () => applyRemoteBatch({ events: [encrypted], writer: encryptedHarness.writer, syncState: createSyncState(), verifySignature: async () => true }),
    { code: 'DECRYPTOR_REQUIRED' },
  );
  assert.equal(encryptedHarness.calls.length, 0);
});
