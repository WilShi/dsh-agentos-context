import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { ImagePipeline, createImagePipeline } from '../src/context/image-pipeline.ts'
import { LocalOcrWorker, inspectImage } from '../src/context/ocr-worker.ts'
import { EvidenceStore } from '../src/context/evidence-store.ts'
import { SourceRegistry, openSourceDatabase } from '../src/context/sources/index.ts'
import { createModelRouter } from '../src/context/model-router.ts'
import { createRouteGrantAuthority, verifyRpcPrincipal } from '../src/context/authorization.ts'
import { LibKnowledgeStore } from '../src/knowledge-store.js'
import { KnowledgeProjection } from '../src/context/knowledge-projection.ts'

let crcTable
function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let value = n
      for (let bit = 0; bit < 8; bit++) value = (value & 1) ? 0xedb88320 ^ (value >>> 1) : value >>> 1
      crcTable[n] = value >>> 0
    }
  }
  let crc = 0xffffffff
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data = Buffer.alloc(0)) {
  const name = Buffer.from(type, 'ascii')
  const result = Buffer.alloc(12 + data.length)
  result.writeUInt32BE(data.length, 0)
  name.copy(result, 4)
  data.copy(result, 8)
  result.writeUInt32BE(crc32(Buffer.concat([name, data])), 8 + data.length)
  return result
}

function syntheticPng(width = 2, height = 3) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const stride = 1 + width * 3
  const pixels = Buffer.alloc(stride * height)
  for (let row = 0; row < height; row++) pixels[row * stride + 1] = row + 1
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(pixels)),
    pngChunk('IEND'),
  ])
}

function syntheticTiff(pages) {
  const descriptors = pages.map((page, index) => ({
    ...page,
    entries: [
      [256, 3, page.width], [257, 3, page.height], [258, 3, 8], [259, 3, 1],
      [273, 4, null], ...(index === 0 && page.orientation ? [[274, 3, page.orientation]] : []),
      [277, 3, 1], [278, 4, page.height], [279, 4, 1],
    ].sort((left, right) => left[0] - right[0]),
  }))
  let offset = 8
  for (const descriptor of descriptors) {
    descriptor.offset = offset
    offset += 2 + descriptor.entries.length * 12 + 4
  }
  const pixelsOffset = offset
  const bytes = Buffer.alloc(pixelsOffset + pages.length)
  bytes.write('II', 0)
  bytes.writeUInt16LE(42, 2)
  bytes.writeUInt32LE(descriptors[0].offset, 4)
  descriptors.forEach((descriptor, pageIndex) => {
    const base = descriptor.offset
    bytes.writeUInt16LE(descriptor.entries.length, base)
    descriptor.entries.forEach(([tag, type, value], entryIndex) => {
      const entry = base + 2 + entryIndex * 12
      bytes.writeUInt16LE(tag, entry)
      bytes.writeUInt16LE(type, entry + 2)
      bytes.writeUInt32LE(1, entry + 4)
      const actual = tag === 273 ? pixelsOffset + pageIndex : value
      if (type === 3) bytes.writeUInt16LE(actual, entry + 8)
      else bytes.writeUInt32LE(actual, entry + 8)
    })
    const next = base + 2 + descriptor.entries.length * 12
    bytes.writeUInt32LE(descriptors[pageIndex + 1]?.offset ?? 0, next)
  })
  return bytes
}

function jpegSegment(marker, data) {
  const result = Buffer.alloc(data.length + 4)
  result[0] = 0xff
  result[1] = marker
  result.writeUInt16BE(data.length + 2, 2)
  data.copy(result, 4)
  return result
}

function syntheticExifJpeg() {
  const exif = syntheticTiff([{ width: 4, height: 2, orientation: 6 }])
  const app1 = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), exif])
  const sof = Buffer.alloc(9)
  sof[0] = 8
  sof.writeUInt16BE(2, 1)
  sof.writeUInt16BE(4, 3)
  sof[5] = 1
  sof[6] = 1
  sof[7] = 0x11
  const sos = Buffer.from([1, 1, 0, 0, 63, 0])
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), jpegSegment(0xe1, app1), jpegSegment(0xc0, sof),
    jpegSegment(0xda, sos), Buffer.from([0, 0xff, 0xd9]),
  ])
}

function fixture(t, scope = 'local:image') {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-image-pipeline-'))
  const db = openSourceDatabase(':memory:')
  const registry = new SourceRegistry({ database: db, now: () => 1000 })
  const source = registry.register({ type: 'file', root: dir, scope })
  const evidence = new EvidenceStore({ database: db, registry, now: () => 1000 })
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, db, registry, source, evidence, scope }
}

function localSelection(overrides = {}) {
  return { id: 'local-ocr', kind: 'local', model: 'synthetic-ocr', version: '1.0.0', endpoint: 'local://synthetic-ocr', ...overrides }
}

function localPipeline(evidence, provider, options = {}) {
  return createImagePipeline({
    evidenceStore: evidence,
    providers: { 'local-ocr': provider },
    defaultProvider: localSelection(),
    retries: 0,
    retryDelayMs: 0,
    now: () => 1000,
    ...options,
  })
}

function request(fixture, overrides = {}) {
  return {
    bytes: syntheticPng(), mimeType: 'image/png', sourceId: fixture.source.id, scope: fixture.scope,
    uri: 'file://synthetic/image.png', name: 'synthetic.png', knownAt: 1000, ...overrides,
  }
}

function providerWith(text = 'synthetic OCR text') {
  return {
    calls: [],
    async recognize(input) {
      this.calls.push(input)
      return {
        model: input.provider.model, version: input.provider.version, endpoint: input.provider.endpoint,
        blocks: [{ text, page: 1, bbox: { x: 0, y: 0, width: 1, height: 1 }, confidence: 0.99 }],
      }
    },
  }
}

async function verifiedPrincipal() {
  return verifyRpcPrincipal({ verifier: () => ({
    issuer: 'synthetic-issuer', subject: 'alice', deviceId: 'device-1', audience: 'agentos-context',
    sessionId: 'session-1', scopeIds: ['local:image'], externalScopeIds: [],
    capabilities: ['rpc:write', 'route:image/ocr'],
  }) })
}

async function remoteFixture(t, kind = 'saas') {
  const database = new DatabaseSync(':memory:')
  t.after(() => database.close())
  const authority = createRouteGrantAuthority({ database, now: () => 1000, nonce: () => 'synthetic-authority-nonce' })
  const router = createModelRouter({ authority, now: () => 1000 })
  const principal = await verifiedPrincipal()
  const destination = { kind: 'provider', canonical_uri: 'https://ocr.example.test/v1/ocr', account: 'synthetic', project: 'synthetic', region: 'test' }
  router.registerProvider({
    id: 'remote-ocr', kind, capabilities: ['ocr'], destination,
    models: [{ id: 'remote-model', version: '2026.12', versionPinned: true, capabilities: ['ocr'] }],
    healthCheck: async () => ({ status: 'healthy', version: '2026.12', latencyMs: 1 }),
  })
  await router.registerPolicy({
    policyId: 'ocr-policy', issuer: principal.issuer, subject: principal.subject, deviceId: principal.deviceId, audience: principal.audience,
    action: 'agentos-context.image.ocr', purposes: ['production'], dataClasses: ['personal_content'], destinations: [destination],
    provider: 'remote-ocr', models: ['remote-model'], retention: 'zero-retention', notAfter: 100_000,
    budgets: { callCount: 10, tokenCount: 100, costMicros: 100, networkBytes: 100_000 }, revocationSequence: 1,
  })
  const selection = {
    id: 'remote-ocr', kind, model: 'remote-model', version: '2026.12', endpoint: destination.canonical_uri,
    principal, policyId: 'ocr-policy', notAfter: 90_000,
  }
  return { database, authority, router, principal, destination, selection }
}

test('normal PNG stores immutable content-addressed image/OCR assets, lineage and replay', async t => {
  const f = fixture(t)
  const provider = providerWith()
  const pipeline = localPipeline(f.evidence, provider)
  const first = await pipeline.ingest(request(f))
  assert.equal(first.status, 'completed')
  assert.equal(first.replay, false)
  assert.equal(first.image.hash, first.revision.rawHash)
  assert.match(first.image.hash, /^sha256:[a-f0-9]{64}$/)
  assert.equal(first.ocr.text, 'synthetic OCR text')
  assert.equal(first.ocr.blocks[0].bbox.width, 1)
  assert.equal(first.ocr.assetHash, first.revision.ocrHash)
  assert.deepEqual(new Set(first.revision.assets.map(asset => asset.kind)), new Set(['image', 'ocr-text', 'metadata']))
  assert.equal(f.evidence.readRevision(first.revision.id).ocrText, 'synthetic OCR text')
  assert.equal(f.evidence.readBlob(first.ocr.assetHash).content.toString(), 'synthetic OCR text')
  assert.equal(first.revision.metadata.lineage.imageHash, first.image.hash)
  assert.ok(first.lineage.relations.some(relation => relation.relation === 'ocr-text-derived-from-raw'))
  assert.throws(() => f.db.run('UPDATE evidence_revisions SET uri=? WHERE id=?', 'changed', first.revision.id), /immutable source evidence/)
  assert.throws(() => f.db.run('DELETE FROM evidence_blobs WHERE hash=?', first.ocr.assetHash), /immutable source evidence/)
  const replayed = await pipeline.ingest(request(f, { knownAt: 2000 }))
  assert.equal(replayed.replay, true)
  assert.equal(replayed.duplicate, true)
  assert.equal(replayed.revision.id, first.revision.id)
  assert.equal(provider.calls.length, 1)
  const tombstone = pipeline.tombstone({ sourceId: f.source.id, scope: f.scope, uri: 'file://synthetic/image.png', reason: 'synthetic delete', knownAt: 3000 })
  assert.equal(tombstone.duplicate, false)
  assert.equal(pipeline.tombstone({ sourceId: f.source.id, scope: f.scope, uri: 'file://synthetic/image.png', reason: 'again', knownAt: 3001 }).duplicate, true)
  assert.equal(f.evidence.getRevision(first.revision.id).tombstoned, true)
  assert.equal(f.evidence.readRevision(first.revision.id).raw.equals(syntheticPng()), true)
})

test('JPEG EXIF and synthetic multipage TIFF preserve dimensions, orientation, pages and bboxes', async t => {
  const jpeg = inspectImage(syntheticExifJpeg(), 'image/jpeg')
  assert.equal(jpeg.width, 4)
  assert.equal(jpeg.height, 2)
  assert.equal(jpeg.exif.orientation, 6)
  const f = fixture(t)
  const provider = {
    async recognize(input) {
      return { blocks: [
        { text: 'page alpha', page: 1, bbox: { x: 0, y: 0, width: 2, height: 2 } },
        { text: 'page beta', page: 2, bbox: { x: 1, y: 1, width: 2, height: 3 } },
      ] }
    },
  }
  const pipeline = localPipeline(f.evidence, provider)
  const result = await pipeline.ingest(request(f, {
    bytes: syntheticTiff([{ width: 3, height: 4, orientation: 1 }, { width: 5, height: 6 }]),
    mimeType: 'image/tiff', uri: 'file://synthetic/multipage.tiff',
  }))
  assert.equal(result.image.inspection.pageCount, 2)
  assert.deepEqual(result.image.inspection.pages.map(page => [page.width, page.height]), [[3, 4], [5, 6]])
  assert.equal(result.ocr.text, 'page alpha\n\npage beta')
  assert.deepEqual(result.ocr.blocks.map(block => block.page), [1, 2])
  assert.equal(result.revision.metadata.ocr.blocks[1].bbox.height, 3)
})

test('empty, oversized, malformed, MIME-confused, pixel-bomb and bad IFD inputs fail before OCR', async t => {
  const f = fixture(t)
  const provider = providerWith()
  const cases = [
    [{ bytes: new Uint8Array() }, {}, 'EMPTY_IMAGE'],
    [{ bytes: syntheticPng() }, { maxBytes: 16 }, 'IMAGE_TOO_LARGE'],
    [{ bytes: Buffer.from('<html>not an image</html>') }, {}, 'IMAGE_FORMAT_UNSUPPORTED'],
    [{ bytes: syntheticPng(), mimeType: 'image/jpeg' }, {}, 'IMAGE_MIME_MISMATCH'],
    [{ bytes: syntheticPng(3, 3) }, { maxPixels: 4 }, 'IMAGE_DIMENSIONS_EXCEEDED'],
    [{ bytes: Buffer.from(syntheticTiff([{ width: 1, height: 1 }])).fill(0xff, 4, 8), mimeType: 'image/tiff' }, {}, 'IMAGE_INVALID'],
  ]
  const corrupt = syntheticPng()
  corrupt[20] ^= 0xff
  cases.push([{ bytes: corrupt }, {}, 'IMAGE_INVALID'])
  for (const [input, options, code] of cases) {
    const pipeline = localPipeline(f.evidence, provider, options)
    await assert.rejects(pipeline.ingest(request(f, { ...input, uri: 'file://synthetic/' + code })), { code })
  }
  await assert.rejects(localPipeline(f.evidence, provider).ingest(request(f, { bytes: 'not-bytes' })), { code: 'INVALID_IMAGE_BYTES' })
  assert.equal(provider.calls.length, 0)
  assert.equal(f.evidence.query({ sourceId: f.source.id, includeTombstoned: true }).length, 0)
})

test('local OCR unavailable is explicit and stores only the image without fabricated text', async t => {
  const f = fixture(t)
  const pipeline = localPipeline(f.evidence, new LocalOcrWorker())
  const result = await pipeline.ingest(request(f))
  assert.equal(result.status, 'degraded')
  assert.equal(result.error.code, 'OCR_UNAVAILABLE')
  assert.equal(result.ocr, null)
  assert.equal(result.revision.ocrHash, null)
  assert.equal(f.evidence.readRevision(result.revision.id).ocrText, null)
  assert.ok(result.revision.assets.some(asset => asset.kind === 'image'))
  assert.equal(result.revision.assets.some(asset => asset.kind === 'ocr-text'), false)
})

test('retry succeeds, while permanent failure, timeout and invalid provider output degrade honestly', async t => {
  const f = fixture(t)
  let attempts = 0
  const flaky = { async recognize(input) {
    attempts++
    if (attempts < 3) throw Object.assign(new Error('synthetic unavailable'), { code: 'OCR_PROVIDER_UNAVAILABLE', retryable: true })
    return { text: 'recovered', blocks: [] }
  } }
  const recovered = await localPipeline(f.evidence, flaky, { retries: 2 }).ingest(request(f, { uri: 'file://synthetic/retry.png' }))
  assert.equal(recovered.ocr.text, 'recovered')
  assert.equal(attempts, 3)
  const failed = await localPipeline(f.evidence, { async recognize() { throw new Error('synthetic hard failure') } }).ingest(request(f, { uri: 'file://synthetic/failure.png' }))
  assert.equal(failed.status, 'degraded')
  assert.equal(failed.error.code, 'OCR_PROVIDER_FAILED')
  const timedOut = await localPipeline(f.evidence, { recognize: () => new Promise(() => {}) }, { timeoutMs: 5, retries: 1 }).ingest(request(f, { uri: 'file://synthetic/timeout.png' }))
  assert.equal(timedOut.status, 'degraded')
  assert.equal(timedOut.error.code, 'OCR_TIMEOUT')
  assert.equal(timedOut.error.attempts, 2)
  const invalid = await localPipeline(f.evidence, { async recognize() {
    return { text: 'forged bbox', blocks: [{ text: 'forged bbox', page: 2, bbox: { x: 0, y: 0, width: 1, height: 1 } }] }
  } }).ingest(request(f, { uri: 'file://synthetic/invalid-provider.png' }))
  assert.equal(invalid.status, 'degraded')
  assert.equal(invalid.error.code, 'OCR_PROVIDER_INVALID')
  assert.equal(invalid.revision.ocrHash, null)
})

test('model version or endpoint changes create new generations and immutable successor revisions', async t => {
  const f = fixture(t)
  const provider = providerWith('same text')
  const pipeline = localPipeline(f.evidence, provider)
  const first = await pipeline.ingest(request(f))
  const second = await pipeline.ingest(request(f, { provider: localSelection({ version: '2.0.0' }) }))
  const third = await pipeline.ingest(request(f, { provider: localSelection({ version: '2.0.0', endpoint: 'local://synthetic-ocr-v2' }) }))
  assert.equal(second.revision.revision, 2)
  assert.equal(third.revision.revision, 3)
  assert.notEqual(first.ocr.generationHash, second.ocr.generationHash)
  assert.notEqual(second.ocr.generationHash, third.ocr.generationHash)
  assert.equal(first.ocr.assetHash, second.ocr.assetHash)
  assert.notEqual(first.revision.metadataHash, second.revision.metadataHash)
  assert.ok(f.evidence.lineage(third.revision.id).relations.some(relation => relation.relation === 'immutable-successor' && relation.parentRevisionId === second.revision.id))
  assert.equal(provider.calls.length, 3)
})

test('SaaS OCR uses ModelRouter and a consumed RouteGrant bound to the image hash', async t => {
  const f = fixture(t)
  const remote = await remoteFixture(t)
  const provider = providerWith('authorized OCR')
  const pipeline = createImagePipeline({
    evidenceStore: f.evidence, providers: { 'remote-ocr': provider }, modelRouter: remote.router,
    defaultProvider: remote.selection, retries: 0, now: () => 1000,
  })
  const result = await pipeline.ingest(request(f))
  assert.equal(result.ocr.text, 'authorized OCR')
  assert.equal(provider.calls.length, 1)
  assert.equal(provider.calls[0].routeGrant.schema_version, 'route-grant/v1')
  assert.equal(provider.calls[0].routeGrant.provider, 'remote-ocr')
  assert.equal(provider.calls[0].routeGrant.model, 'remote-model')
  assert.equal(remote.authority.listAudit().some(event => event.kind === 'RouteGrantConsumed'), true)
  assert.equal(remote.authority.listOutbox().length, 1)
})

test('SaaS without RouteGrant authorization fails closed before provider or evidence writes', async t => {
  const f = fixture(t)
  const remote = await remoteFixture(t)
  const provider = providerWith()
  const selection = { ...remote.selection, policyId: 'missing-policy' }
  const pipeline = createImagePipeline({
    evidenceStore: f.evidence, providers: { 'remote-ocr': provider }, modelRouter: remote.router,
    defaultProvider: selection, retries: 0, now: () => 1000,
  })
  await assert.rejects(pipeline.ingest(request(f)), { code: 'ROUTE_POLICY_REQUIRED' })
  const noRouter = createImagePipeline({ evidenceStore: f.evidence, providers: { 'remote-ocr': provider }, defaultProvider: selection, retries: 0 })
  await assert.rejects(noRouter.ingest(request(f)), { code: 'MODEL_ROUTER_REQUIRED' })
  assert.equal(provider.calls.length, 0)
  assert.equal(f.evidence.query({ sourceId: f.source.id, includeTombstoned: true }).length, 0)
})

test('consumed SaaS grant replay is rejected without a second provider call', async t => {
  const f = fixture(t)
  const remote = await remoteFixture(t)
  const provider = providerWith()
  let cached
  const replayingRouter = {
    authority: remote.authority,
    registry: remote.router.registry,
    async route(input) {
      if (!cached) cached = await remote.router.route(input)
      return cached
    },
  }
  const pipeline = createImagePipeline({
    evidenceStore: f.evidence, providers: { 'remote-ocr': provider }, modelRouter: replayingRouter,
    defaultProvider: remote.selection, retries: 0, now: () => 1000,
  })
  await pipeline.ingest(request(f))
  await assert.rejects(pipeline.ingest(request(f, { force: true })), { code: 'ROUTE_GRANT_REPLAY' })
  assert.equal(provider.calls.length, 1)
  assert.equal(f.evidence.query({ sourceId: f.source.id, includeTombstoned: true }).length, 1)
})

test('self-hosted and custom synthetic providers remain replaceable through ModelRouter', async t => {
  const f = fixture(t)
  const principal = await verifiedPrincipal()
  const router = createModelRouter({ now: () => 1000 })
  for (const [id, kind, port] of [['self-hosted-ocr', 'self-hosted', 631], ['custom-ocr', 'custom', 632]]) {
    router.registerProvider({
      id, kind, capabilities: ['ocr'], destination: { kind: 'loopback', canonical_uri: 'http://127.0.0.1:' + port + '/ocr', account: '', project: '', region: '' },
      models: [{ id: 'model', version: '1', versionPinned: true, capabilities: ['ocr'] }],
    })
  }
  for (const [id, kind, port] of [['self-hosted-ocr', 'self-hosted', 631], ['custom-ocr', 'custom', 632]]) {
    const pipeline = createImagePipeline({
      evidenceStore: f.evidence, providers: { [id]: providerWith(kind) }, modelRouter: router, now: () => 1000,
      defaultProvider: { id, kind, model: 'model', version: '1', endpoint: 'http://127.0.0.1:' + port + '/ocr', principal }, retries: 0,
    })
    const result = await pipeline.ingest(request(f, { uri: 'file://synthetic/' + id + '.png' }))
    assert.equal(result.ocr.text, kind)
  }
})

test('OCR text reaches LibKnowledgeStore through projection; revocation purges index and tombstones CAS history', async t => {
  const f = fixture(t)
  const knowledge = new LibKnowledgeStore({ dbPath: ':memory:', forceBuiltin: true, provider: null })
  const projection = new KnowledgeProjection({ evidenceStore: f.evidence, knowledgeStore: knowledge, now: () => 1000 })
  t.after(async () => { await projection.close(); await knowledge.close() })
  const pipeline = localPipeline(f.evidence, providerWith('searchable synthetic OCR'))
  const result = await pipeline.ingest(request(f))
  assert.equal((await projection.runOnce()).uploaded, 1)
  const listed = await knowledge.listDocuments({ scopeId: f.scope, userId: f.scope, limit: 10 })
  assert.equal(listed.documents.length, 1)
  assert.equal(listed.documents[0].metadata.sourceRevisionId, result.revision.id)
  assert.equal(listed.documents[0].semanticIndexed, false)
  assert.equal(listed.documents[0].semanticPending, true)
  const found = await knowledge.searchKnowledge({ scopeId: f.scope, userId: f.scope, query: 'searchable', searchMode: 'keyword', threshold: -1 })
  assert.equal(found.chunks.length, 1)
  assert.match(found.chunks[0].content, /synthetic OCR/)
  f.registry.revoke(f.source.id, 'synthetic source authorization revoked')
  const plan = pipeline.getPurgePlan(f.evidence.getSourcePurgePlan(f.source.id).id)
  assert.ok(plan.items[0].derivedHashes.includes(result.image.hash))
  assert.ok(plan.items[0].derivedHashes.includes(result.ocr.assetHash))
  const completed = await projection.completePurgePlan(plan.id, { syntheticReceipt: true })
  assert.equal(completed.status, 'completed')
  assert.equal(f.evidence.getRevision(result.revision.id, { includeRevoked: true }).tombstoned, true)
  assert.ok(f.evidence.readBlob(result.image.hash))
  assert.ok(f.evidence.readBlob(result.ocr.assetHash))
  const after = await knowledge.searchKnowledge({ scopeId: f.scope, userId: f.scope, query: 'searchable', searchMode: 'keyword', threshold: -1 })
  assert.equal(after.chunks.length, 0)
  await assert.rejects(pipeline.ingest(request(f, { force: true })), { code: 'SOURCE_REVOKED' })
})
