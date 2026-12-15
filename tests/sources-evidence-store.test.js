import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EvidenceStore } from '../src/context/evidence-store.ts';
import { SourceRegistry, openSourceDatabase } from '../src/context/sources/index.ts';

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-evidence-'));
  const db = openSourceDatabase(':memory:');
  let now = 1_000;
  const registry = new SourceRegistry({ database: db, now: () => now });
  const source = registry.register({ type: 'file', root: dir, scope: 'local:evidence' });
  const store = new EvidenceStore({ database: db, registry, now: () => now });
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, db, registry, source, store, setNow: value => { now = value; }, now: () => now };
}
const uri = 'file://synthetic/document.txt';
function revision(source, at, overrides = {}) {
  return { sourceId: source.id, scope: 'local:evidence', uri, raw: 'synthetic alpha', mimeType: 'text/plain', parsedText: 'parsed alpha', ocrText: 'ocr alpha', images: [{ name: 'pixel.png', content: Buffer.from([0, 1, 2, 3]), mimeType: 'image/png' }], metadata: { safe: 'yes' }, knownAt: at, validFrom: at - 100, validTo: at + 1_000, ...overrides };
}

test('EvidenceStore content-addresses raw/parsed/OCR/image/metadata and deduplicates immutable revisions', t => {
  const f = fixture(t);
  const first = f.store.putRevision(revision(f.source, 1_000, { metadata: { safe: 'yes', token: 'not-persisted', nested: { password: 'not-persisted' } } }));
  assert.equal(first.revision, 1);
  assert.equal(first.duplicate, false);
  assert.match(first.rawHash, /^sha256:[a-f0-9]{64}$/);
  assert.equal(first.metadata.safe, 'yes');
  assert.equal(first.metadata.token, undefined);
  assert.equal(first.metadata.nested.password, undefined);
  assert.deepEqual(new Set(first.assets.map(asset => asset.kind)), new Set(['parsed-text', 'ocr-text', 'metadata', 'image']));
  const duplicate = f.store.putRevision(revision(f.source, 1_100, { validFrom: 900, validTo: 2_000, metadata: { safe: 'yes', token: 'not-persisted', nested: { password: 'not-persisted' } } }));
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.id, first.id);
  assert.equal(f.store.query({ sourceId: f.source.id, includeTombstoned: true }).length, 1);
  assert.equal(f.db.get('SELECT count(*) AS n FROM evidence_blobs WHERE hash=?', first.rawHash).n, 1);
  const read = f.store.readRevision(first.id);
  assert.equal(read.raw.toString(), 'synthetic alpha');
  assert.equal(read.parsedText, 'parsed alpha');
  assert.equal(read.ocrText, 'ocr alpha');
  const metadata = f.store.readBlob(first.metadataHash);
  assert.equal(metadata.content.toString(), '{"nested":{},"safe":"yes"}');
  assert.throws(() => f.db.run('UPDATE evidence_revisions SET uri=? WHERE id=?', 'changed', first.id), /immutable source evidence/);
  assert.throws(() => f.db.run('DELETE FROM evidence_blobs WHERE hash=?', first.rawHash), /immutable source evidence/);
  assert.throws(() => f.db.run('UPDATE evidence_assets SET name=? WHERE revision_id=?', 'changed', first.id), /immutable source evidence/);
});

test('changed content and changed images create successors with source lineage', t => {
  const f = fixture(t);
  const first = f.store.putRevision(revision(f.source, 1_000));
  const imageChanged = f.store.putRevision(revision(f.source, 1_100, { images: [{ name: 'pixel.png', content: Buffer.from([9, 9]), mimeType: 'image/png' }] }));
  assert.equal(imageChanged.revision, 2);
  assert.notEqual(imageChanged.id, first.id);
  const contentChanged = f.store.putRevision(revision(f.source, 2_000, { raw: 'synthetic beta', parsedText: 'parsed beta', knownAt: 2_000, validFrom: 1_900, validTo: 3_000 }));
  assert.equal(contentChanged.revision, 3);
  assert.equal(f.store.readRevision(first.id).raw.toString(), 'synthetic alpha');
  assert.equal(f.store.readRevision(contentChanged.id).raw.toString(), 'synthetic beta');
  const lineage = f.store.lineage(contentChanged.id);
  assert.equal(lineage.revision.sourceId, f.source.id);
  assert.equal(lineage.revision.sourceUri ?? lineage.revision.uri, uri);
  assert.ok(lineage.relations.some(relation => relation.relation === 'immutable-successor' && relation.parentRevisionId === imageChanged.id));
  assert.ok(lineage.ancestors.some(parent => parent.id === imageChanged.id));
});

test('bitemporal knownAt/validFrom/validTo queries preserve historical truth', t => {
  const f = fixture(t);
  const first = f.store.putRevision(revision(f.source, 1_000, { validFrom: 900, validTo: 1_500 }));
  const second = f.store.putRevision(revision(f.source, 2_000, { raw: 'synthetic beta', parsedText: 'parsed beta', validFrom: 1_500, validTo: 2_500 }));
  assert.equal(f.store.query({ sourceId: f.source.id, knownAt: 1_500 }).length, 1);
  assert.equal(f.store.query({ sourceId: f.source.id, knownAt: 1_500 })[0].id, first.id);
  assert.equal(f.store.latest({ sourceId: f.source.id, knownAt: 2_500, validAt: 1_000 }).id, first.id);
  assert.equal(f.store.latest({ sourceId: f.source.id, knownAt: 2_500, validAt: 1_600 }).id, second.id);
  assert.equal(f.store.query({ sourceId: f.source.id, knownAt: 2_500, validAt: 2_500 }).length, 0);
  assert.throws(() => f.store.putRevision(revision(f.source, 3_000, { validFrom: 4_000, validTo: 3_000 })), error => error.code === 'INVALID_TIME');
  assert.throws(() => f.store.putRevision(revision(f.source, -1)), error => error.code === 'INVALID_TIME');
});

test('deletion tombstones are idempotent, query-time aware, and never erase CAS history', t => {
  const f = fixture(t);
  const first = f.store.putRevision(revision(f.source, 1_000));
  const deleted = f.store.tombstone({ sourceId: f.source.id, scope: 'local:evidence', uri, reason: 'synthetic deletion', knownAt: 2_000 });
  const duplicate = f.store.tombstone({ sourceId: f.source.id, scope: 'local:evidence', uri, reason: 'synthetic deletion', knownAt: 2_100 });
  assert.equal(deleted.duplicate, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(f.store.query({ sourceId: f.source.id }).length, 0);
  assert.equal(f.store.query({ sourceId: f.source.id, knownAt: 1_500 }).length, 1);
  assert.equal(f.store.query({ sourceId: f.source.id, includeTombstoned: true }).length, 1);
  assert.equal(f.store.readRevision(first.id).raw.toString(), 'synthetic alpha');
  assert.equal(f.store.getRevision(first.id).tombstoned, true);
});

test('registry revoke/delete blocks collection and emits derived purge plan plus tombstones', t => {
  const f = fixture(t);
  const first = f.store.putRevision(revision(f.source, 1_000));
  f.setNow(2_000);
  const revoked = f.registry.revoke(f.source.id, 'synthetic owner revoked');
  assert.equal(revoked.source.status, 'revoked');
  assert.equal(revoked.purgePlan.status, 'pending');
  assert.equal(revoked.purgePlan.items.length, 1);
  assert.equal(revoked.purgePlan.items[0].revisionId, first.id);
  assert.ok(revoked.purgePlan.items[0].derivedHashes.includes(first.parsedHash));
  assert.ok(revoked.purgePlan.items[0].derivedHashes.includes(first.ocrHash));
  assert.equal(f.store.query({ sourceId: f.source.id }).length, 0);
  assert.throws(() => f.store.putRevision(revision(f.source, 2_100)), error => error.code === 'SOURCE_REVOKED');
  const idempotent = f.registry.revoke(f.source.id, 'again');
  assert.equal(idempotent.purgePlan.id, revoked.purgePlan.id);
  const completed = f.store.completePurgePlan(revoked.purgePlan.id, { knowledgeDeleted: 1, token: 'not-in-receipt' });
  assert.equal(completed.status, 'completed');
  assert.equal(completed.receipt.token, undefined);
  assert.ok(f.store.readBlob(first.rawHash));
  const removed = f.registry.remove(f.source.id, 'synthetic source deleted');
  assert.equal(removed.source.status, 'deleted');
  assert.equal(removed.purgePlan.id, revoked.purgePlan.id);
  assert.throws(() => f.store.putRevision(revision(f.source, 2_200)), error => error.code === 'SOURCE_DELETED');
});
