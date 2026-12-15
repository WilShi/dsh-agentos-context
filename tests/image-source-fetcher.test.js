import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EvidenceStore } from '../src/context/evidence-store.ts'
import { ImageAwareSourceFetcher } from '../src/context/image-source-fetcher.ts'
import { ImagePipeline } from '../src/context/image-pipeline.ts'
import { KnowledgeProjection } from '../src/context/knowledge-projection.ts'
import { SourceRegistry, openSourceDatabase } from '../src/context/sources/index.ts'
import { LibKnowledgeStore } from '../src/knowledge-store.js'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

function fixture(t, options = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agentos-image-source-'))
  const db = openSourceDatabase(':memory:')
  const registry = new SourceRegistry({ database: db, now: () => 1000 })
  const source = registry.register({ type: 'file', root: dir, scope: 'local:image' })
  const evidence = new EvidenceStore({ database: db, registry, now: () => 1000 })
  const imagePipeline = new ImagePipeline({ evidenceStore: evidence, ...options })
  const knowledge = new LibKnowledgeStore({ dbPath: path.join(dir, 'dsh-knowledge.db'), forceBuiltin: true, provider: null })
  const projection = new KnowledgeProjection({ evidenceStore: evidence, knowledgeStore: knowledge })
  t.after(async () => { await projection.close(); await knowledge.close(); db.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, db, registry, source, evidence, imagePipeline, knowledge, projection }
}

function fetcherWithImage() {
  return {
    async fetch(sourceId) {
      return {
        sourceId, scope: 'local:image', sourceType: 'file', fetchedAtMs: 1000,
        items: [
          { uri: 'file:///note.md', name: 'note.md', raw: Buffer.from('text evidence'), mimeType: 'text/plain', parsedText: 'text evidence', metadata: {} },
          { uri: 'file:///image.png', name: 'image.png', raw: PNG, mimeType: 'image/png', metadata: {} },
          { uri: 'file:///removed.png', deleted: true },
        ],
        unchanged: 0, notModified: false,
      }
    },
  }
}

test('image-aware source ingestion preserves image evidence without inventing OCR text', async t => {
  const f = fixture(t)
  const fetcher = new ImageAwareSourceFetcher({ fetcher: fetcherWithImage(), imagePipeline: f.imagePipeline })
  const result = await fetcher.fetch(f.source.id)
  assert.equal(result.items.filter(item => !item.deleted).length, 1)
  assert.equal(result.images.length, 1)
  assert.equal(result.images[0].status, 'degraded')
  f.evidence.ingest(result)
  const revisions = f.evidence.query({ sourceId: f.source.id, includeTombstoned: true })
  assert.equal(revisions.some(row => row.mimeType === 'image/png'), true)
  const imageRevision = revisions.find(row => row.mimeType === 'image/png')
  assert.equal(f.evidence.readRevision(imageRevision.id).ocrText, null)
  assert.equal(imageRevision.metadata.ocr.status, 'unavailable')
})

test('OCR text flows from the source fetcher through EvidenceStore to knowledge projection', async t => {
  const f = fixture(t, {
    defaultProvider: { id: 'synthetic-ocr', kind: 'local', model: 'synthetic-ocr', version: '1', endpoint: 'local://synthetic-ocr' },
    providers: {
      'synthetic-ocr': {
        async recognize() {
          return { text: 'synthetic image text', blocks: [{ text: 'synthetic image text', page: 1, bbox: { x: 0, y: 0, width: 1, height: 1 } }] }
        },
      },
    },
  })
  const fetcher = new ImageAwareSourceFetcher({ fetcher: fetcherWithImage(), imagePipeline: f.imagePipeline })
  const result = await fetcher.fetch(f.source.id)
  f.evidence.ingest(result)
  const imageRevision = f.evidence.query({ sourceId: f.source.id, includeTombstoned: true }).find(row => row.mimeType === 'image/png')
  assert.equal(f.evidence.readRevision(imageRevision.id).ocrText, 'synthetic image text')
  const projected = await f.projection.runOnce()
  assert.equal(projected.uploaded, 2)
  const hits = await f.knowledge.searchKnowledge({ scopeId: 'local:image', userId: 'local:image', query: 'synthetic image text', searchMode: 'keyword' })
  assert.equal(hits.chunks.length > 0, true)
})
