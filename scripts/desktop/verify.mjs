import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { binaryArchitectures } from '../cross-platform/artifact.mjs'
import { getTarget } from '../cross-platform/matrix.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const desktopRequire = createRequire(path.join(ROOT, 'desktop', 'package.json'))
const { statFile } = desktopRequire('@electron/asar')

function argsOf(argv) {
  const result = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--target') result.target = argv[++i]
    else if (argv[i] === '--evidence') result.evidence = path.resolve(argv[++i])
    else throw new Error('UNKNOWN_OPTION: ' + argv[i])
  }
  if (!result.target) throw new Error('TARGET_REQUIRED')
  result.evidence ??= path.join(ROOT, 'artifacts', 'desktop', result.target, 'evidence.json')
  return result
}

async function assertBinary(file, target, output) {
  const bytes = await fs.readFile(file)
  const architectures = binaryArchitectures(bytes)
  if (!architectures.includes(target.arch)) throw new Error('NATIVE_ARCH_MISMATCH: ' + file + ' -> ' + architectures.join(','))
  output.push({ path: file, architectures, sha256: createHash('sha256').update(bytes).digest('hex') })
}

export async function verifyDesktop({ target: targetId, evidence: evidencePath }) {
  const target = getTarget(targetId)
  const evidence = JSON.parse(await fs.readFile(evidencePath, 'utf8'))
  if (evidence.target !== targetId || evidence.applicationBundle !== true) throw new Error('DESKTOP_EVIDENCE_INVALID')
  if (!evidence.artifact?.path || !evidence.artifact?.sha256) throw new Error('DESKTOP_ARTIFACT_MISSING')
  const artifactBytes = await fs.readFile(evidence.artifact.path)
  const artifactSha256 = createHash('sha256').update(artifactBytes).digest('hex')
  if (artifactSha256 !== evidence.artifact.sha256) throw new Error('DESKTOP_ARTIFACT_HASH_MISMATCH')
  const appPath = evidence.appPath
  const resources = target.os === 'darwin' ? path.join(appPath, 'Contents', 'Resources') : path.join(appPath, 'resources')
  const executable = target.os === 'darwin' ? path.join(appPath, 'Contents', 'MacOS', 'AgentOS Context') : path.join(appPath, 'AgentOS Context.exe')
  const binaries = []
  await assertBinary(executable, target, binaries)
  const asar = path.join(resources, 'app.asar')
  if ((await fs.stat(asar)).size <= 0) throw new Error('DESKTOP_ASAR_EMPTY')
  if (statFile(asar, 'package.json').size <= 0 || statFile(asar, 'desktop/main.mjs').size <= 0) throw new Error('DESKTOP_ENTRY_MISSING')
  const nativeRoot = path.join(resources, 'app.asar.unpacked', 'node_modules')
  await assertBinary(path.join(nativeRoot, 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'), target, binaries)
  if (target.os === 'darwin') await assertBinary(path.join(resources, 'app.asar.unpacked', 'desktop', 'native', 'vision-ocr'), target, binaries)
  const vector = target.dependencies['sqlite-vec']
  if (vector.supported) {
    const suffix = target.os === 'win32' ? 'dll' : target.os === 'darwin' ? 'dylib' : 'so'
    await assertBinary(path.join(nativeRoot, vector.packageName, 'vec0.' + suffix), target, binaries)
  }
  return {
    status: 'Passed', validationType: 'desktop-structure', distributionEligible: false,
    nativeExecution: evidence.nativeExecution?.status ?? 'Pending', electronExecution: evidence.electronExecution?.status ?? 'Pending',
    target: targetId, artifactSha256, binaries,
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const result = await verifyDesktop(argsOf(process.argv.slice(2)))
  console.log(JSON.stringify(result, null, 2))
}
