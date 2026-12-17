import { promises as fs } from 'node:fs'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { hostTargetId, getTarget } from '../cross-platform/matrix.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const desktopRequire = createRequire(path.join(ROOT, 'desktop', 'package.json'))
const packagerModule = desktopRequire('@electron/packager')
const packager = packagerModule.packager ?? packagerModule.default ?? packagerModule
const { rebuild } = desktopRequire('@electron/rebuild')
const rootPackage = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'))

function argsOf(argv) {
  const result = { target: hostTargetId(), out: path.join(ROOT, 'artifacts', 'desktop'), smoke: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => { if (!argv[i + 1]) throw new Error('OPTION_VALUE_REQUIRED: ' + arg); return argv[++i] }
    if (arg === '--target') result.target = next()
    else if (arg === '--out') result.out = path.resolve(next())
    else if (arg === '--smoke') result.smoke = true
    else throw new Error('UNKNOWN_OPTION: ' + arg)
  }
  getTarget(result.target)
  return result
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd ?? ROOT, env: { ...process.env, ...options.env }, stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' })
    let stdout = '', stderr = ''
    child.stdout?.on('data', chunk => { stdout += chunk.toString() })
    child.stderr?.on('data', chunk => { stderr += chunk.toString() })
    let forceKillTimer
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      forceKillTimer = setTimeout(() => child.kill('SIGKILL'), 5000)
    }, options.timeoutMs ?? 300000)
    child.on('error', reject)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      clearTimeout(forceKillTimer)
      if (code !== 0) reject(Object.assign(new Error('COMMAND_FAILED[' + (code ?? signal) + ']: ' + command + ' ' + args.join(' ') + '\n' + stderr.slice(-4000) + stdout.slice(-4000)), { code: 'COMMAND_FAILED', stdout, stderr }))
      else resolve({ stdout, stderr })
    })
  })
}

async function copyTree(source, destination, filter = () => true) {
  const entries = await fs.readdir(source, { withFileTypes: true })
  await fs.mkdir(destination, { recursive: true })
  for (const entry of entries) {
    const relative = entry.name
    if (!filter(relative)) continue
    const from = path.join(source, relative), to = path.join(destination, relative)
    if (entry.isDirectory()) await copyTree(from, to, filter)
    else if (entry.isFile()) await fs.copyFile(from, to)
  }
}

async function digestFile(file) {
  return createHash('sha256').update(await fs.readFile(file)).digest('hex')
}

async function smokeApp(appPath, target, workRoot) {
  const executable = target.os === 'darwin'
    ? path.join(appPath, 'Contents', 'MacOS', 'AgentOS Context')
    : path.join(appPath, 'AgentOS Context.exe')
  const dataDir = path.join(workRoot, 'smoke-data')
  const home = path.join(workRoot, 'smoke-home')
  await fs.mkdir(dataDir, { recursive: true })
  await fs.mkdir(home, { recursive: true })
  // Synthetic recovery secret keeps the automated smoke independent of the interactive
  // OS keychain (safeStorage). The secure-store generation path is covered by unit tests
  // with an injected store; real keychain integration is verified separately on a user GUI session.
  const smokeRecoverySecret = Buffer.alloc(32, 19).toString('base64url')
  const result = await run(executable, [], { capture: true, timeoutMs: 180000, env: { AGENTOS_DESKTOP_SMOKE: '1', AGENTOS_DESKTOP_SMOKE_TIMEOUT_MS: '120000', AGENTOS_DESKTOP_DATA_DIR: dataDir, HOME: home, ELECTRON_RUN_AS_NODE: '', ELECTRON_DISABLE_SECURITY_WARNINGS: '1', AGENTOS_RECOVERY_SECRET: smokeRecoverySecret } })
  const lines = result.stdout.trim().split(/\r?\n/u).filter(Boolean)
  const parsed = JSON.parse(lines.at(-1))
  if (!parsed.ok) throw new Error('ELECTRON_SMOKE_FAILED')
  return { status: 'Passed', runtime: 'electron', probe: parsed, stdoutSha256: createHash('sha256').update(result.stdout).digest('hex') }
}

export async function buildDesktop(options) {
  const rootPackagePath = path.join(ROOT, 'package.json')
  const rootPackageDigest = createHash('sha256').update(await fs.readFile(rootPackagePath)).digest('hex')
  async function assertRootPackage(stage) {
    const digest = createHash('sha256').update(await fs.readFile(rootPackagePath)).digest('hex')
    if (digest !== rootPackageDigest) throw new Error('ROOT_PACKAGE_MUTATED: ' + stage)
  }
  const target = getTarget(options.target)
  const crossBuild = target.id !== hostTargetId()
  const outputRoot = path.join(options.out, target.id)
  const stageApp = path.join(outputRoot, 'app')
  const dist = path.join(outputRoot, 'dist')
  await fs.rm(outputRoot, { recursive: true, force: true })
  await fs.mkdir(stageApp, { recursive: true })
  await assertRootPackage('before-build')
  await run('npm', ['run', 'build'], { cwd: ROOT })
  await assertRootPackage('after-build')
  await run('npm', ['exec', '--', 'tsdown', '--config', 'tsdown.standalone.config.ts'], { cwd: ROOT })
  await assertRootPackage('after-renderer')
  await copyTree(path.join(ROOT, 'lib'), path.join(stageApp, 'lib'), name => !name.endsWith('.map'))
  await copyTree(path.join(ROOT, 'desktop'), path.join(stageApp, 'desktop'), name => !['package.json', 'package-lock.json', 'node_modules'].includes(name))
  if (target.os === 'darwin') {
    const nativeDir = path.join(stageApp, 'desktop', 'native')
    await fs.mkdir(nativeDir, { recursive: true })
    await run('clang', ['-fobjc-arc', '-arch', target.arch === 'x64' ? 'x86_64' : 'arm64', '-framework', 'Foundation', '-framework', 'Vision', '-framework', 'AppKit', path.join(ROOT, 'desktop', 'native', 'vision-ocr.m'), '-o', path.join(nativeDir, 'vision-ocr')], { cwd: ROOT, timeoutMs: 120000 })
  }
  const dependencies = { ...rootPackage.dependencies, ...rootPackage.peerDependencies, '@deepseek-ai/dsh-llm': rootPackage.devDependencies['@deepseek-ai/dsh-llm'], officeparser: rootPackage.devDependencies.officeparser }
  await fs.writeFile(path.join(stageApp, 'package.json'), JSON.stringify({ name: 'agentos-context-desktop', version: rootPackage.version, private: true, type: 'module', main: 'desktop/main.mjs', productName: 'AgentOS Context', dependencies }, null, 2))
  await assertRootPackage('after-stage-package')
  const installArgs = ['install', '--omit=dev', '--no-audit', '--no-fund', '--prefer-offline']
  if (crossBuild) installArgs.push('--platform=' + target.os, '--arch=' + target.arch, '--os=' + target.os, '--cpu=' + target.arch)
  await run('npm', installArgs, { cwd: stageApp, timeoutMs: 1200000 })
  await assertRootPackage('after-production-install')
  try {
    await rebuild({ buildPath: stageApp, electronVersion: target.electron.version, arch: target.arch, platform: target.os, onlyModules: ['better-sqlite3'], force: true })
  } catch (error) {
    const reason = 'ELECTRON_REBUILD_FAILED: ' + String(error?.message ?? error).slice(0, 1600)
    await fs.writeFile(path.join(outputRoot, 'evidence.json'), JSON.stringify({ schema: 'agentos-desktop-evidence/v1', target: target.id, status: 'Blocked', applicationBundle: false, reason, nativeExecution: { status: 'Pending' }, electronExecution: { status: 'Pending' }, vendor: { status: 'Pending' } }, null, 2))
    throw error
  }
  await assertRootPackage('after-electron-rebuild')
  const [packagePath] = await packager({
    dir: stageApp, out: dist, platform: target.os, arch: target.arch, electronVersion: target.electron.version,
    asar: {
      unpackDir: path.join('node_modules', 'sqlite-vec-*'),
      unpack: '**/{vision-ocr,*.node,*.dylib,*.so,*.dll,document-parser-worker*.mjs}',
    },
    overwrite: true, prune: false, appBundleId: 'com.wilshi.agentos-context', appCategoryType: 'public.app-category.productivity',
    icon: path.join(ROOT, target.os === 'darwin' ? 'assets/logo/context.icns' : 'assets/logo/context.ico'),
  })
  const appPath = target.os === 'darwin' && !packagePath.endsWith('.app') ? path.join(packagePath, 'AgentOS Context.app') : packagePath
  await assertRootPackage('after-packager')
  const artifactPath = path.join(outputRoot, 'AgentOS Context-' + target.id + '.zip')
  if (target.os === 'darwin') await run('ditto', ['-c', '-k', '--keepParent', appPath, artifactPath], { cwd: ROOT })
  else await run('zip', ['-qr', artifactPath, path.basename(appPath)], { cwd: path.dirname(appPath) })
  const smoke = options.smoke && !crossBuild
    ? await smokeApp(appPath, target, outputRoot)
    : { status: 'Pending', reason: crossBuild ? 'Cross-build host cannot execute the target Electron application; native runner required' : 'smoke probe not requested' }
  const evidence = {
    schema: 'agentos-desktop-evidence/v1', target: target.id, status: crossBuild ? 'CrossBuiltUnsigned' : 'BuiltUnsigned', applicationBundle: true, installer: false,
    runtime: 'electron', electronVersion: target.electron.version, electronAbi: target.electron.abi,
    appPath, artifact: { path: artifactPath, sha256: await digestFile(artifactPath), bytes: (await fs.stat(artifactPath)).size },
    nativeExecution: smoke, electronExecution: smoke, vendor: { status: 'Pending', reason: 'unsigned development build; signing and notarization require vendor credentials' },
    provenance: { root: ROOT, host: hostTargetId(), execution: crossBuild ? 'cross-build' : 'native', targetDependenciesInstalledIn: stageApp, copiedFromAnotherTarget: false },
    limitations: ['Unsigned development application; not a DistributionRelease.'].concat(crossBuild ? ['Cross-built only; native target execution and lifecycle remain Pending.'] : []),
  }
  await fs.writeFile(path.join(outputRoot, 'evidence.json'), JSON.stringify(evidence, null, 2))
  return evidence
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const options = argsOf(process.argv.slice(2))
  const evidence = await buildDesktop(options)
  console.log(JSON.stringify(evidence, null, 2))
}
