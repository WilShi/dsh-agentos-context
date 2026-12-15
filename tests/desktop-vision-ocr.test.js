import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createLocalHost } from '../desktop/local-host.mjs'
import { inspectImage } from '../src/context/ocr-worker.ts'

const binary = process.env.AGENTOS_VISION_OCR_BIN ?? '/tmp/agentos-vision-ocr'
const imagePath = process.env.AGENTOS_OCR_IMAGE ?? '/tmp/agentos-ocr-real.png'

test('real desktop host invokes macOS Vision OCR through the registered provider', { skip: process.platform !== 'darwin' || !existsSync(binary) || !existsSync(imagePath) }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentos-vision-host-test-'))
  const previousBinary = process.env.AGENTOS_VISION_OCR_BIN
  process.env.AGENTOS_VISION_OCR_BIN = binary
  const host = await createLocalHost({ dataDir: dir })
  try {
    const provider = host.context.ocrProviders['macos-vision']
    assert.equal(await provider.available(), true)
    const bytes = await readFile(imagePath)
    const inspection = inspectImage(bytes, 'image/png')
    const result = await provider.recognize({ image: { bytes, sha256: inspection.sha256, mimeType: 'image/png', inspection }, provider: host.context.ocrDefaultProvider, attempt: 1, signal: new AbortController().signal })
    assert.match(result.text, /AGENTOS/iu)
    assert.match(result.text, /2026/u)
    assert.equal(result.model, 'VNRecognizeTextRequest')
  } finally {
    await host.close()
    if (previousBinary === undefined) delete process.env.AGENTOS_VISION_OCR_BIN
    else process.env.AGENTOS_VISION_OCR_BIN = previousBinary
    await rm(dir, { recursive: true, force: true })
  }
})
