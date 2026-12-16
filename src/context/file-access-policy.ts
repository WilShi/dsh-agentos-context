import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { classifyPathCollision } from './filesystem-policy.ts'

const SENSITIVE_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.config', '.kube', '.docker', '.git', '.svn', '.hg', 'node_modules', 'library', '.cache', '.local', '.npm', '.pnpm-store', '.cargo', '.rustup', '.pyenv', '.venv', '.idea', '.vscode', 'applications', 'windows', 'program files', 'program files (x86)'])
const SENSITIVE_FILES = /^(?:\.env(?:\..*)?|id_(?:rsa|ed25519)(?:\.pub)?|credentials.*|secrets?.*|.*\.(?:pem|p12|pfx|kdbx|keystore|key))$/iu
const INCOMPLETE_FILES = /^(?:\.~.*|.#.*|.*~|.*\.(?:tmp|temp|swp|swo|part|partial|download|crdownload|icloud|placeholder))$/iu
const CLOUD_SEGMENTS = new Set(['dropbox', 'onedrive', 'google drive', 'com~apple~clouddocs', 'mobile documents'])
const OFFLINE_CODES = new Set(['ENODEV', 'ENXIO', 'EHOSTDOWN', 'EHOSTUNREACH', 'ENETDOWN', 'ENETUNREACH', 'EIO', 'ESTALE', 'ENOTCONN'])
function fail(code: string, message: string): never { throw Object.assign(new Error(message), { code }) }
function segments(value: string): string[] { return value.replaceAll('\\', '/').split('/').filter(Boolean).map(part => part.toLocaleLowerCase()) }

export function isSensitiveRelativePath(relative: string): boolean {
  const parts = segments(relative)
  if (parts.some(part => SENSITIVE_SEGMENTS.has(part))) return true
  const basename = parts.at(-1) ?? ''
  return SENSITIVE_FILES.test(basename)
}
export function isIncompleteFile(relative: string): boolean {
  const basename = segments(relative).at(-1) ?? ''
  return INCOMPLETE_FILES.test(basename)
}
export function isCloudPath(filePath: string): boolean {
  return segments(filePath).some(part => CLOUD_SEGMENTS.has(part))
}
export function isCloudPlaceholder(filePath: string, info: { size: number, blocks?: number }): boolean {
  return isCloudPath(filePath) && info.size > 0 && info.blocks === 0
}
export function isOfflineVolumeError(error: any): boolean { return OFFLINE_CODES.has(String(error?.code ?? '').toUpperCase()) }

export function assertFileSourceRoot(root: string, options: { homeDirectory?: string, includeSensitive?: boolean } = {}) {
  const resolved = path.resolve(root), home = (() => { try { return fs.realpathSync(options.homeDirectory ?? os.homedir()) } catch { return path.resolve(options.homeDirectory ?? os.homedir()) } })()
  if (resolved === path.parse(resolved).root || resolved === home) fail('SENSITIVE_ROOT_FORBIDDEN', 'The entire home or filesystem root cannot be authorized as one source')
  const normalized = resolved.replaceAll('\\', '/').toLocaleLowerCase()
  const systemRoots = ['/etc', '/usr', '/bin', '/sbin', '/system', '/dev', '/proc', '/sys', 'c:/windows', 'c:/program files', 'c:/program files (x86)']
  if (systemRoots.some(prefix => normalized === prefix || normalized.startsWith(prefix + '/'))) fail('SENSITIVE_ROOT_FORBIDDEN', 'Operating-system directories cannot be authorized as file sources')
  if (options.includeSensitive !== true && isSensitiveRelativePath(resolved)) fail('SENSITIVE_DIRECTORY_FORBIDDEN', 'Sensitive directories require an explicit advanced authorization')
  return { path: resolved, access: 'read-only' as const, allowCloudUpload: false as const, includeSensitive: options.includeSensitive === true }
}

export function pathsRepresentSameTarget(left: string, right: string, options: { caseSensitive?: boolean, unicodeInsensitive?: boolean } = {}): boolean {
  const canonical = (value: string) => { try { return fs.realpathSync(value) } catch { return path.resolve(value) } }
  // Unknown volume semantics fail closed: aliases are never merged without explicit proof.
  return classifyPathCollision(canonical(left), canonical(right), { caseSensitive: options.caseSensitive, unicodeInsensitive: options.unicodeInsensitive }) !== 'distinct'
}

/**
 * Read-only volume case-sensitivity probe. Returns false only when a case-swapped
 * ASCII sibling resolves to the same dev+ino (proven case-insensitive), true when the
 * filesystem proves the variants distinct, and undefined when semantics are unknown.
 * Never writes, never guesses Unicode folding.
 */
export function detectVolumeCaseSensitivity(targetPath: string): boolean | undefined {
  try {
    const canonical = fs.realpathSync(targetPath)
    const parsed = path.parse(canonical)
    if (!parsed.base || !/^[A-Za-z]+$/u.test(parsed.base)) return undefined
    const swapped = parsed.base === parsed.base.toLowerCase() ? parsed.base.toUpperCase() : parsed.base.toLowerCase()
    const original = fs.statSync(canonical)
    const variantPath = path.join(parsed.dir, swapped)
    let variantLink: fs.Stats
    try { variantLink = fs.lstatSync(variantPath) }
    catch (error: any) { return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? true : undefined }
    // A swapped-case symlink pointing back at the original is not volume-semantics proof.
    if (variantLink.isSymbolicLink()) return undefined
    const variant = fs.statSync(variantPath)
    return original.dev === variant.dev && original.ino === variant.ino ? false : true
  } catch { return undefined }
}

export function recommendedFileDirectories(options: { homeDirectory?: string, grants?: any[], exists?: (target: string) => boolean, caseSensitive?: boolean, unicodeInsensitive?: boolean } = {}) {
  const home = options.homeDirectory ?? os.homedir(), exists = options.exists ?? (target => fs.existsSync(target)), grants = options.grants ?? []
  const definitions = [
    { id: 'documents', label: '文稿', directory: 'Documents', recommended: true },
    { id: 'desktop', label: '桌面', directory: 'Desktop', recommended: false },
    { id: 'downloads', label: '下载', directory: 'Downloads', recommended: false },
  ]
  const items = definitions.map(definition => {
    const target = path.join(home, definition.directory)
    const semantics = { caseSensitive: options.caseSensitive, unicodeInsensitive: options.unicodeInsensitive }
    const grant = grants.find(item => item.status === 'active' && item.config?.root && pathsRepresentSameTarget(item.config.root, target, semantics)) ?? grants.find(item => item.config?.root && pathsRepresentSameTarget(item.config.root, target, semantics))
    return {
      id: definition.id, label: definition.label, path: target, exists: exists(target),
      selected: !grant && definition.recommended,
      granted: grant?.status === 'active', sourceId: grant?.id ?? null, status: grant?.status ?? 'unauthorized',
      access: 'read-only' as const, allowCloudUpload: false as const,
    }
  })
  return {
    items,
    excludedDefaults: ['.ssh', '.aws', '.gnupg', '.config', '.git', 'node_modules', 'Library', '.env*', 'id_rsa / id_ed25519', '*.pem / *.key / credentials*', '临时与云占位文件'],
    access: 'read-only' as const, allowCloudUpload: false as const,
  }
}
