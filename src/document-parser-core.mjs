import { importWithNativeReadableStream, restoreNativeReadableStream } from './web-runtime-compat.js'

let officeParserPromise
const OFFICE_PARSER_MISSING_MESSAGE = '未安装 officeparser，二进制文档解析不可用；纯文本（≤ 4 MB）仍可上传。安装：pnpm add officeparser'

function isMissingOfficeParser(error) {
  return error?.code === 'ERR_MODULE_NOT_FOUND'
    || error?.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
    || error?.code === 'MODULE_NOT_FOUND'
}

function parserUnavailableError(cause) {
  return Object.assign(fail('DOCUMENT_PARSER_UNAVAILABLE', OFFICE_PARSER_MISSING_MESSAGE), { cause })
}

let domShimRestore = null
function ensureOfficeParserEnvironment() {
  if (domShimRestore !== null) return
  const addedShims = []
  // PDF.js evaluates DOMMatrix during module initialization. The Electron host
  // runs without DOM globals, so provide only the affine operations needed for
  // text extraction. Never replace a native implementation when one exists,
  // and always remove the shim again after parsing (HOST-REVIEW L5).
  if (typeof globalThis.DOMMatrix === 'undefined') {
    globalThis.DOMMatrix = class DOMMatrix {
      constructor(init) {
        if (Array.isArray(init) && init.length >= 6) [this.a, this.b, this.c, this.d, this.e, this.f] = init
        else if (init && typeof init === 'object') ({ a: this.a, b: this.b, c: this.c, d: this.d, e: this.e, f: this.f } = init)
        else { this.a = this.d = 1; this.b = this.c = this.e = this.f = 0 }
      }
      get m11() { return this.a }
      get m12() { return this.b }
      get m21() { return this.c }
      get m22() { return this.d }
      get m41() { return this.e }
      get m42() { return this.f }
      multiply(other) {
        return new globalThis.DOMMatrix([
          this.a * other.a + this.c * other.b,
          this.b * other.a + this.d * other.b,
          this.a * other.c + this.c * other.d,
          this.b * other.c + this.d * other.d,
          this.a * other.e + this.c * other.f + this.e,
          this.b * other.e + this.d * other.f + this.f,
        ])
      }
      inverse() {
        const determinant = this.a * this.d - this.b * this.c
        if (determinant === 0) return new globalThis.DOMMatrix()
        return new globalThis.DOMMatrix([
          this.d / determinant, -this.b / determinant,
          -this.c / determinant, this.a / determinant,
          (this.c * this.f - this.d * this.e) / determinant,
          (this.b * this.e - this.a * this.f) / determinant,
        ])
      }
      transformPoint(point) {
        const x = point?.x ?? 0, y = point?.y ?? 0
        return { x: x * this.a + y * this.c + this.e, y: x * this.b + y * this.d + this.f }
      }
    }
    addedShims.push('DOMMatrix')
  }
  if (typeof globalThis.ImageData === 'undefined') {
    globalThis.ImageData = class ImageData {
      constructor(data, width, height) { this.data = data; this.width = width; this.height = height }
    }
    addedShims.push('ImageData')
  }
  domShimRestore = () => {
    for (const key of addedShims) delete globalThis[key]
    domShimRestore = null
  }
}
/** Remove the parser-only globals again (safe no-op when nothing was installed). */
export function restoreOfficeParserEnvironment() { if (domShimRestore !== null) domShimRestore() }

export async function officeParser() {
  ensureOfficeParserEnvironment()
  // The slim entry keeps OCR/Tesseract and remote CDN loaders out of the
  // shipped host bundle. Knowledge uploads intentionally parse local text
  // only, so this is both the least-privileged and install-safe variant.
  //
  // The module is optional at install time: a missing package must surface as
  // an actionable "text still works" error, never as a raw module-not-found
  // that turns the whole upload into a 500.
  officeParserPromise ??= importWithNativeReadableStream(() => import('officeparser/slim'))
    .then((module) => module.OfficeParser)
    .catch((error) => {
      // Never cache a failed load: the operator can install the optional peer
      // and retry the upload without restarting the host.
      officeParserPromise = undefined
      throw isMissingOfficeParser(error) ? parserUnavailableError(error) : error
    })
  const Parser = await officeParserPromise
  restoreNativeReadableStream()
  return Parser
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
