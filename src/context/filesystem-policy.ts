import fs from 'node:fs'
import path from 'node:path'
import { assertSqliteLocation } from './storage-policy.ts'
import { ContextError } from './errors.js'

class FilesystemPolicyError extends ContextError {
  constructor(code: string, message: string) {
    super('INVALID_INPUT')
    this.name = 'FilesystemPolicyError'
    this.message = message
    Object.defineProperty(this, 'code', { value: code, enumerable: true, configurable: true })
  }
}
function fail(code: string, message: string): never { throw new FilesystemPolicyError(code, message) }
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu
export function assertSafeFilename(filename: string): string {
  if (typeof filename !== 'string' || !filename.trim() || filename === '.' || filename === '..') fail('FILENAME_INVALID', 'Filename is empty or reserved')
  const normalized = filename.normalize('NFKC')
  if (RESERVED.test(normalized)) fail('FILENAME_RESERVED', 'Filename is reserved by the target filesystem')
  if (/[\\/\0\u0001-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(normalized) || /[. ]$/u.test(normalized)) fail('FILENAME_CONTROL', 'Filename contains a forbidden control or trailing character')
  if (Buffer.byteLength(normalized, 'utf8') > 255) fail('FILENAME_TOO_LONG', 'Filename exceeds the filesystem component limit')
  return normalized
}
export function assertSafeRelativePath(root: string, relative: string, options: { targetOs?: string } = {}) {
  if (!path.isAbsolute(root)) fail('PATH_ESCAPE_FORBIDDEN', 'An absolute authorized root is required')
  if (typeof relative !== 'string' || path.isAbsolute(relative)) fail('PATH_ESCAPE_FORBIDDEN', 'Relative paths must stay inside the authorized root')
  const segments = relative.split('/')
  if (segments.some(segment => segment === '..')) fail('PATH_ESCAPE_FORBIDDEN', 'Parent traversal is not allowed')
  const normalized = segments.map(assertSafeFilename).join('/')
  const target = path.resolve(root, normalized)
  if (target !== root && !target.startsWith(root + path.sep)) fail('PATH_ESCAPE_FORBIDDEN', 'Path escapes the authorized root')
  const length = inspectPathLength(target)
  if (options.targetOs === 'win32' && !length.windowsCompatible) fail('LONG_PATH_UNSUPPORTED', 'The path exceeds the Windows compatibility limit')
  assertSqliteLocation(target, { kind: 'sqlite' })
  let realRoot: string
  try { realRoot = fs.realpathSync(root); if (!fs.statSync(realRoot).isDirectory()) fail('PATH_ESCAPE_FORBIDDEN', 'Authorized root must be a directory') } catch (error) { if (error instanceof FilesystemPolicyError) throw error; fail('PATH_ESCAPE_FORBIDDEN', 'Authorized root must exist and be a directory') }
  const actualTarget = realPathWithMissing(target)
  if (actualTarget !== realRoot && !actualTarget.startsWith(realRoot + path.sep)) fail('PATH_ESCAPE_FORBIDDEN', 'Resolved path escapes the authorized root')
  return { path: target, normalized, length }
}
function realPathWithMissing(target: string): string {
  const missing: string[] = []
  let current = target
  while (!fs.existsSync(current)) {
    missing.unshift(path.basename(current))
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return path.join(fs.realpathSync(current), ...missing)
}
export function inspectPathLength(value: string) {
  const characters = [...value].length
  return { characters, utf8Bytes: Buffer.byteLength(value, 'utf8'), windowsCompatible: characters <= 260 }
}
export function classifyPathCollision(left: string, right: string, options: { caseSensitive?: boolean, unicodeInsensitive?: boolean } = {}) {
  if (left === right) return 'same-path'
  // Each dimension fails closed independently: aliases merge only with explicit proof.
  const caseSensitive = options.caseSensitive ?? true
  const unicodeInsensitive = options.unicodeInsensitive === true
  if (caseSensitive && !unicodeInsensitive) return 'distinct'
  const leftNfc = left.normalize('NFC'), rightNfc = right.normalize('NFC')
  if (unicodeInsensitive && (leftNfc === rightNfc || leftNfc.normalize('NFD') === rightNfc.normalize('NFD'))) return 'unicode-alias'
  if (!caseSensitive) {
    // Case folding must not smuggle in Unicode normalization: compare raw strings.
    if (left.toLocaleLowerCase() === right.toLocaleLowerCase()) return 'case-alias'
    if (unicodeInsensitive && left.normalize('NFD').toLocaleLowerCase() === right.normalize('NFD').toLocaleLowerCase()) return 'case-alias'
  }
  return 'distinct'
}
export function assertWritableDirectory(directory: string) {
  const target = path.resolve(directory)
  let current = target
  for (;;) {
    if (fs.existsSync(current)) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  try { fs.accessSync(current, fs.constants.W_OK) } catch { fail('DIRECTORY_NOT_WRITABLE', 'The data directory is not writable') }
  return current
}
