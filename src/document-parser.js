/** Bounded, local-only document-to-text extraction for knowledge uploads. */
import { Buffer } from 'node:buffer'
import { Worker } from 'node:worker_threads'
import { importWithNativeReadableStream, restoreNativeReadableStream } from './web-runtime-compat.js'
import { assertSafeArchive } from './document-sandbox.ts'

export const MAX_TEXT_DOCUMENT_BYTES = 4 * 1024 * 1024
export const MAX_BINARY_DOCUMENT_BYTES = 25 * 1024 * 1024
export const DOCUMENT_PARSE_TIMEOUT_MS = 60_000

const OFFICE_FORMATS = new Map([
  ['docx', { fileType: 'docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }],
  ['xlsx', { fileType: 'xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }],
  ['pptx', { fileType: 'pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }],
  ['pdf', { fileType: 'pdf', mimeType: 'application/pdf' }],
  ['odt', { fileType: 'odt', mimeType: 'application/vnd.oasis.opendocument.text' }],
  ['ods', { fileType: 'ods', mimeType: 'application/vnd.oasis.opendocument.spreadsheet' }],
  ['odp', { fileType: 'odp', mimeType: 'application/vnd.oasis.opendocument.presentation' }],
  ['odg', { fileType: 'odg', mimeType: 'application/vnd.oasis.opendocument.graphics' }],
  ['rtf', { fileType: 'rtf', mimeType: 'application/rtf' }],
  ['epub', { fileType: 'epub', mimeType: 'application/epub+zip' }],
])

export const SUPPORTED_BINARY_DOCUMENT_EXTENSIONS = Object.freeze([...OFFICE_FORMATS.keys()])

let officeParserTail = Promise.resolve()
function withOfficeParserLock(work) {
  const run = officeParserTail.then(work, work)
  officeParserTail = run.catch(() => {})
  return run
}

import { officeParser, restoreOfficeParserEnvironment } from './document-parser-core.mjs'
export { officeParser, restoreOfficeParserEnvironment }

function workerFileUrl(name) {
  const url = new URL('./' + name, import.meta.url)
  if (process.versions.electron && url.href.includes('.asar/')) return new URL(url.href.replace('.asar/', '.asar.unpacked/'))
  return url
}

export function isolatedWorkerEnv() {
  return { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: process.env.TMPDIR ?? '', NODE_NO_WARNINGS: '1', ELECTRON_RUN_AS_NODE: '' }
}

function parseBinaryDocumentInWorker(bytes, format, signal) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerFileUrl('document-parser-worker.mjs'), {
      workerData: { bytes: Buffer.from(bytes), fileType: format.fileType, timeoutMs: DOCUMENT_PARSE_TIMEOUT_MS, parserModuleUrl: new URL('./document-parser-core.mjs', import.meta.url).href },
      type: 'module',
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 64, stackSizeMb: 4 },
      execArgv: ['--no-addons', '--experimental-loader', workerFileUrl('document-parser-worker-loader.mjs').href, '--import', workerFileUrl('document-parser-worker-bootstrap.mjs').href],
      env: isolatedWorkerEnv(),
    })
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      void worker.terminate().catch(() => {})
      if (error) reject(error); else resolve(value)
    }
    const onAbort = () => finish(fail('ABORTED', '操作已取消或解析超时'))
    const timer = setTimeout(() => finish(fail('ABORTED', '操作已取消或解析超时')), DOCUMENT_PARSE_TIMEOUT_MS)
    timer.unref()
    signal.addEventListener('abort', onAbort, { once: true })
    worker.once('message', message => {
      if (!message?.ok && process.env.AGENTOS_DESKTOP_SMOKE === '1') console.error('[worker-message] ' + JSON.stringify(message))
      if (message?.ok) finish(null, { content: normalizeExtractedText(message.content), mimeType: format.mimeType, sourceBytes: bytes.length, sourceFormat: format.fileType, warningCodes: Array.isArray(message.warningCodes) ? message.warningCodes.slice(0, 50) : [] })
      else finish(fail(message?.code ?? 'DOCUMENT_PARSE_FAILED', '文档无法解析'))
    })
    worker.once('error', error => {
      if (process.env.AGENTOS_DESKTOP_SMOKE === '1') console.error('[worker-error] ' + String(error?.stack ?? error?.message ?? error).slice(0, 1000))
      finish(fail(error?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'LIMIT_EXCEEDED' : error?.code === 'ABORTED' ? 'ABORTED' : 'DOCUMENT_PARSE_FAILED', '文档无法解析'))
    })
    worker.once('exit', code => finish(fail('DOCUMENT_PARSE_FAILED', '文档解析 Worker 未返回结果，退出码 ' + code)))
  })
}

function fail(code, message) {
  return Object.assign(new Error(message), { code })
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw fail('ABORTED', '操作已取消')
}

function extensionOf(filename) {
  const match = /\.([^.\\/]+)$/u.exec(filename)
  return match?.[1]?.toLowerCase() ?? ''
}

function decodeBase64(value) {
  if (typeof value !== 'string' || value.length === 0) throw fail('INVALID_INPUT', '文档内容无效')
  const maxEncodedLength = Math.ceil(MAX_BINARY_DOCUMENT_BYTES / 3) * 4
  if (value.length > maxEncodedLength || value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    throw fail('LIMIT_EXCEEDED', '文档内容无效或超过 25 MB 限制')
  }
  const bytes = Buffer.from(value, 'base64')
  // The regex above already rejects non-canonical alphabet/padding; a full
  // toString('base64') round-trip used to duplicate up to 33 MB per upload.
  if (bytes.length === 0 || bytes.length > MAX_BINARY_DOCUMENT_BYTES) {
    throw fail('LIMIT_EXCEEDED', '文档内容无效或超过 25 MB 限制')
  }
  return bytes
}

function normalizeExtractedText(value) {
  const text = String(value ?? '').replace(/\r\n?/gu, '\n').replace(/\0/gu, '').trim()
  if (!text) throw fail('DOCUMENT_PARSE_FAILED', '文档中没有可提取的文字')
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_DOCUMENT_BYTES) {
    throw fail('LIMIT_EXCEEDED', '文档解析后的文字超过 4 MB 限制')
  }
  return text
}

function combinedSignal(signal) {
  const timeout = AbortSignal.timeout(DOCUMENT_PARSE_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

/**
 * Convert a client upload into the plain text consumed by the existing
 * OpenContext knowledge store. Binary bytes and parser internals are never
 * persisted; only bounded extracted text and non-sensitive source metadata remain.
 */
export async function prepareKnowledgeDocument(input, options = {}) {
  const filename = typeof input?.filename === 'string' ? input.filename.trim() : ''
  const mimeType = typeof input?.mimeType === 'string' ? input.mimeType.trim() : 'application/octet-stream'
  if (!filename || filename.length > 512 || /[\0-\x1f]/u.test(filename)) throw fail('INVALID_INPUT', '文档名称无效')

  if (typeof input.content === 'string' && input.dataBase64 === undefined) {
    const content = normalizeExtractedText(input.content)
    return { content, mimeType: mimeType || 'text/plain', sourceBytes: Buffer.byteLength(content, 'utf8'), sourceFormat: 'text', warningCodes: [] }
  }

  if (typeof input.dataBase64 !== 'string' || input.content !== undefined) throw fail('INVALID_INPUT', '文档内容无效')
  const extension = extensionOf(filename)
  const format = OFFICE_FORMATS.get(extension)
  if (!format) throw fail('DOCUMENT_FORMAT_UNSUPPORTED', '不支持该文档格式')
  const bytes = decodeBase64(input.dataBase64)
  const signal = combinedSignal(options.signal)
  throwIfAborted(signal)

  return withOfficeParserLock(async () => {
  try {
    if (['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'odg', 'epub'].includes(extension)) assertSafeArchive(bytes)
    const rendered = await parseBinaryDocumentInWorker(bytes, format, signal)
    restoreNativeReadableStream()
    return rendered
  } catch (error) {
    restoreNativeReadableStream()
    if (signal.aborted || error?.name === 'AbortError' || error?.code === 'ABORTED') throw fail('ABORTED', '操作已取消或解析超时')
    // The optional parser being absent is its own actionable outcome, not a
    // corrupt-document failure; keep the message that tells the user what to do.
    if (error?.code === 'DOCUMENT_PARSER_UNAVAILABLE') throw error
    if (error?.code === 'ARCHIVE_STRUCTURE_INVALID') throw fail('DOCUMENT_PARSE_FAILED', '文档无法解析，可能已损坏、加密或格式与扩展名不一致')
    if (error?.code === 'LIMIT_EXCEEDED' || error?.code === 'DOCUMENT_PARSE_FAILED' || error?.code?.startsWith('ARCHIVE_')) throw error
    throw fail('DOCUMENT_PARSE_FAILED', '文档无法解析，可能已损坏、加密或格式与扩展名不一致')
  } finally {
    restoreOfficeParserEnvironment()
  }
  })
}