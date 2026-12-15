import { parentPort, workerData } from 'node:worker_threads'
const input = workerData
const { officeParser, restoreOfficeParserEnvironment } = await import(input.parserModuleUrl)

globalThis.fetch = async () => { throw Object.assign(new Error('NETWORK_FORBIDDEN'), { code: 'NETWORK_FORBIDDEN' }) }
globalThis.XMLHttpRequest = class { open() { throw Object.assign(new Error('NETWORK_FORBIDDEN'), { code: 'NETWORK_FORBIDDEN' }) } }
globalThis.WebSocket = class { constructor() { throw Object.assign(new Error('NETWORK_FORBIDDEN'), { code: 'NETWORK_FORBIDDEN' }) } }

const signal = AbortSignal.timeout(input.timeoutMs)
try {
  const Parser = await officeParser()
  const ast = await Parser.parseOffice(input.bytes, {
    fileType: input.fileType,
    abortSignal: signal,
    extractAttachments: false,
    ocr: false,
    includeRawContent: false,
    ignorePageGeometry: true,
    ignoreSlideMasters: true,
    decompressionLimits: { maxUncompressedBytes: 64 * 1024 * 1024, maxZipEntries: 256, maxTableCells: 200_000 },
  })
  const rendered = await ast.to('text', { abortSignal: signal, includeFormatting: false, includeImages: 'none', includeCharts: true })
  const warningCodes = [...new Set([...(ast.warnings ?? []), ...(rendered.messages ?? [])].map(warning => typeof warning?.code === 'string' ? warning.code : '').filter(Boolean))].slice(0, 50)
  parentPort.postMessage({ ok: true, content: rendered.value, warningCodes })
} catch (error) {
  parentPort.postMessage({ ok: false, code: signal.aborted || error?.name === 'AbortError' || error?.code === 'ABORTED' ? 'ABORTED' : error?.code === 'LIMIT_EXCEEDED' ? 'LIMIT_EXCEEDED' : error?.code === 'DOCUMENT_PARSER_UNAVAILABLE' ? 'DOCUMENT_PARSER_UNAVAILABLE' : 'DOCUMENT_PARSE_FAILED', detail: String(error?.message ?? error).slice(0, 500) })
} finally {
  restoreOfficeParserEnvironment()
}
