import test from 'node:test'
import assert from 'node:assert/strict'
import { prepareKnowledgeDocument } from '../src/document-parser.js'

test('concurrent office parses preserve each document and restore parser globals', async () => {
  const before = globalThis.DOMMatrix
  const results = await Promise.all(Array.from({ length: 8 }, (_, index) => prepareKnowledgeDocument({ filename: 'concurrent-' + index + '.rtf', dataBase64: Buffer.from('{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Arial}}\\f0\\fs24 Concurrent ' + index).toString('base64') })))
  assert.equal(results.length, 8)
  for (const [index, result] of results.entries()) assert.match(result.content, new RegExp('Concurrent ' + index, 'u'))
  assert.equal(globalThis.DOMMatrix, before)
})
