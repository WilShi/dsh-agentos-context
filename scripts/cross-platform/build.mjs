#!/usr/bin/env node
import { promises as fs } from 'node:fs';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyTree, exists, fileSha256, pending, run, commandEvidence, writeJson } from './common.mjs';
import { TARGET_IDS, dependencyMatrix, getTarget, hostTargetId, targetDirectory } from './matrix.mjs';
import { collectReproducibility, createReleaseManifestInput } from './reproducible.mjs';
import { validatePayload, validateArchive, writeDeterministicZip } from './artifact.mjs';
import { planVendorSteps, runVendorSteps } from './vendor.mjs';
import { createLocalRelease, writeReleaseDecision, loadEvidenceDirectory } from './release.mjs';
import { runLifecycleSuite } from './lifecycle.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const RELEASE_KINDS = new Set(['LocalRelease', 'DevelopmentRelease', 'DistributionRelease']);

function argsOf(argv) {
  const result = { target: hostTargetId(), out: path.join(ROOT, 'artifacts', 'cross-platform'), releaseKind: 'LocalRelease', deviceGeneration: 1, build: true };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => { if (!argv[index + 1]) throw new Error('OPTION_VALUE_REQUIRED: ' + arg); return argv[++index]; };
    if (arg === '--target') result.target = next();
    else if (arg === '--out') result.out = path.resolve(next());
    else if (arg === '--release-kind') result.releaseKind = next();
    else if (arg === '--device-id') result.deviceId = next();
    else if (arg === '--device-generation') result.deviceGeneration = Number(next());
    else if (arg === '--skip-build') result.build = false;
    else if (arg === '--source-date-epoch') result.sourceDateEpoch = next();
    else if (arg === '--allow-cross-build') result.allowCrossBuild = true;
    else if (arg === '--dependency-root') result.dependencyRoot = path.resolve(next());
    else throw new Error('UNKNOWN_OPTION: ' + arg);
  }
  if (result.target !== 'all') getTarget(result.target);
  if (!RELEASE_KINDS.has(result.releaseKind)) throw new Error('INVALID_RELEASE_KIND');
  return result;
}

const SMOKE_SOURCE = [
"import { createRequire } from 'node:module';",
"import { readFileSync } from 'node:fs';",
"const require = createRequire(import.meta.url);",
"const payload = JSON.parse(readFileSync(new URL('./payload.json', import.meta.url), 'utf8'));",
"if (process.platform !== payload.os || process.arch !== payload.arch) throw new Error('NATIVE_TARGET_MISMATCH');",
"if (process.versions.modules !== payload.nodeAbi) throw new Error('NODE_ABI_MISMATCH:' + process.versions.modules + '!=' + payload.nodeAbi);",
"if (process.versions.electron) throw new Error('ELECTRON_REQUIRES_SEPARATE_ELECTRON_SMOKE');",
"let local = null;",
"try { local = JSON.parse(readFileSync(new URL('./local-release.json', import.meta.url), 'utf8')); } catch {}",
"if (local) {",
"  if (local.sync.enabled || local.sync.allowed) throw new Error('LOCAL_SYNC_FORBIDDEN');",
"  if (process.env.AGENTOS_DEVICE_ID !== local.device_id || process.env.AGENTOS_DEVICE_GENERATION !== String(local.device_generation)) throw new Error('LOCAL_DEVICE_BINDING_MISMATCH');",
"}",
"const Database = require('better-sqlite3');",
"const db = new Database(':memory:');",
"const row = db.prepare('select 1 as ok').get();",
"if (row.ok !== 1) throw new Error('SQLITE_PROBE_FAILED');",
"let vector = 'not-included';",
"if (payload.dependencies['sqlite-vec'].supported) {",
"  const sqliteVec = require('sqlite-vec');",
"  sqliteVec.load(db);",
"  vector = db.prepare('select vec_version() as version').get().version;",
"}",
"db.close();",
"console.log(JSON.stringify({ ok: true, target: payload.target, runtime: 'node', nodeAbi: process.versions.modules, sqlite: row.ok, sqliteVec: vector, localBound: Boolean(local) }));",
].join('\n') + '\n';

async function stagePortablePayload({ root, target, payloadRoot, reproducibility, localRelease, dependencyRoot }) {
  const definition = getTarget(target);
  await fs.mkdir(payloadRoot, { recursive: true });
  if (!await exists(path.join(root, 'lib', 'index.js'))) throw new Error('BUILT_LIB_MISSING: run npm run build');
  await copyTree(path.join(root, 'lib'), path.join(payloadRoot, 'lib'), { filter: name => !name.endsWith('.map') });
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  await writeJson(path.join(payloadRoot, 'package.json'), {
    name: pkg.name, version: pkg.version, private: true, type: 'module', main: 'lib/index.js',
    description: 'Portable native host probe; not an Electron application or installer.',
  });
  await writeJson(path.join(payloadRoot, 'payload.json'), {
    schema: 'agentos-portable-payload/v1', target, os: definition.os, arch: definition.arch,
    nodeVersion: reproducibility.environment.nodeToolchain.version, nodeAbi: definition.nodeAbi,
    electronVersion: definition.electron.version, electronAbi: definition.electron.abi,
    runtime: 'portable-node-host-probe', applicationBundle: false, installer: false,
    sourceSha256: reproducibility.source.digest, lockSha256: reproducibility.lockDigest,
    environmentSha256: reproducibility.environmentDigest,
    dependencies: dependencyMatrix(target),
  });
  if (localRelease) await writeJson(path.join(payloadRoot, 'local-release.json'), localRelease);
  await fs.writeFile(path.join(payloadRoot, 'smoke.mjs'), SMOKE_SOURCE, { mode: 0o644 });

  const modules = dependencyRoot ?? path.join(root, 'node_modules');
  const outputModules = path.join(payloadRoot, 'node_modules');
  const betterSqlite = path.join(modules, 'better-sqlite3');
  for (const required of ['package.json', 'lib/index.js', 'build/Release/better_sqlite3.node']) {
    if (!await exists(path.join(betterSqlite, required))) throw new Error('NATIVE_DEPENDENCY_MISSING: better-sqlite3/' + required);
  }
  await copyTree(betterSqlite, path.join(outputModules, 'better-sqlite3'), {
    filter: name => name === 'package.json' || name.startsWith('lib/') || name === 'build/Release/better_sqlite3.node',
  });
  for (const helper of ['bindings', 'file-uri-to-path']) {
    if (!await exists(path.join(modules, helper))) throw new Error('NATIVE_LOADER_MISSING: ' + helper);
    await copyTree(path.join(modules, helper), path.join(outputModules, helper), { filter: name => !name.startsWith('test/') });
  }
  const vector = definition.dependencies['sqlite-vec'];
  if (vector.supported) {
    if (!vector.packageName || !await exists(path.join(modules, vector.packageName))) throw new Error('TARGET_OPTIONAL_PACKAGE_MISSING: ' + vector.packageName + '; install in this target directory, never copy another target');
    await copyTree(path.join(modules, 'sqlite-vec'), path.join(outputModules, 'sqlite-vec'));
    await copyTree(path.join(modules, vector.packageName), path.join(outputModules, vector.packageName));
  }
}

async function pendingTarget({ out, target, releaseKind }) {
  const directory = targetDirectory(out, target);
  await fs.rm(directory, { recursive: true, force: true });
  await fs.mkdir(directory, { recursive: true });
  const reason = 'native execution requires a real ' + target + ' host/runner; current host is ' + hostTargetId() + '; no artifact was built or copied';
  const evidence = {
    ...pending(target, 'build', reason), releaseKind,
    nativeExecution: pending(target, 'native-execution', reason),
    electronExecution: pending(target, 'electron-execution', 'no native Electron runner and no application shell'),
    validation: { ok: false, status: 'Pending', reason },
    vendor: pending(target, 'vendor', reason),
    lifecycle: {
      install: pending(target, 'install', reason), upgrade: pending(target, 'upgrade', reason), recovery: pending(target, 'recovery', reason),
    },
    preSignPayload: null, finalArtifactReverified: false,
  };
  await writeJson(path.join(directory, 'evidence.json'), evidence);
  return evidence;
}

export async function buildTarget(options) {
  const { target, out, releaseKind } = options;
  const host = hostTargetId();
  if (target !== host && !options.allowCrossBuild) return pendingTarget(options);
  if (target !== host && releaseKind !== 'DevelopmentRelease') throw new Error('CROSS_BUILD_DEVELOPMENT_ONLY');
  const directory = targetDirectory(out, target);
  await fs.rm(directory, { recursive: true, force: true });
  const payloadRoot = path.join(directory, 'payload');
  const artifactDirectory = path.join(directory, 'artifacts');
  await fs.mkdir(directory, { recursive: true });
  let localRelease = null;
  try {
    const vendorPlan = planVendorSteps(target, releaseKind);
    if (releaseKind === 'DistributionRelease' && vendorPlan.required) throw new Error('DISTRIBUTION_APP_BUNDLE_REQUIRED: this repository currently builds a portable Node host probe, not a signed Electron .app/PE application; integrate the application builder before requesting distribution');
    if (releaseKind === 'LocalRelease') {
      if (!options.deviceId) throw new Error('LOCAL_DEVICE_ID_REQUIRED: pass --device-id or use DevelopmentRelease');
      localRelease = createLocalRelease({ device_id: options.deviceId, device_generation: options.deviceGeneration, target, host });
    }
    const reproducibility = await collectReproducibility({ root: ROOT, target, sourceDateEpoch: options.sourceDateEpoch });
    let buildEvidence = { status: 'Skipped', reason: '--skip-build; existing lib is trusted only for synthetic development verification' };
    if (options.build) {
      const result = await run('npm', ['run', 'build'], { cwd: ROOT, timeoutMs: 600000 });
      buildEvidence = { status: 'Passed', ...commandEvidence(result) };
    }
    const hostVerify = await run(process.execPath, ['scripts/verify-built-host.mjs'], { cwd: ROOT, timeoutMs: 300000 });
    await stagePortablePayload({ root: ROOT, target, payloadRoot, reproducibility, localRelease, dependencyRoot: options.dependencyRoot });
    const preValidation = await validatePayload(payloadRoot, target);
    const preSignPayload = { algorithm: 'sha256', sha256: preValidation.payloadSha256 };
    await writeJson(path.join(directory, 'pre-sign-payload.json'), {
      schema: 'agentos-pre-sign-payload/v1', target, ...preSignPayload,
      files: preValidation.files, sourceSha256: reproducibility.source.digest,
    });
    const crossBuild = target !== host;
    const vendor = crossBuild
      ? pending(target, 'vendor', 'Cross-build host cannot execute target vendor signing or notarization')
      : await runVendorSteps({ target, payloadRoot, workDirectory: path.join(directory, 'vendor'), releaseKind, applicationBundle: false });
    const artifactName = 'agentos-context-' + target + '.zip';
    const artifactPath = path.join(artifactDirectory, artifactName);
    const artifact = await writeDeterministicZip(payloadRoot, artifactPath);
    const validation = await validateArchive(artifactPath, target);
    const lifecycle = crossBuild
      ? {
          install: pending(target, 'install', 'Cross-build host cannot execute the target package'),
          upgrade: pending(target, 'upgrade', 'Cross-build host cannot execute the target package'),
          recovery: pending(target, 'recovery', 'Cross-build host cannot execute the target package'),
        }
      : await runLifecycleSuite({ archive: artifactPath, target, workRoot: path.join(directory, 'lifecycle'), binding: localRelease });
    const finalSha256 = await fileSha256(artifactPath);
    const finalValidation = await validateArchive(artifactPath, target);
    const finalArtifactReverified = finalSha256 === artifact.sha256 && finalValidation.payloadSha256 === validation.payloadSha256;
    if (!finalArtifactReverified) throw new Error('FINAL_ARTIFACT_REVERIFICATION_FAILED');
    const nativeExecution = crossBuild
      ? {
          ...pending(target, 'native-execution', 'Cross-build host cannot execute target binaries; native runner is still required'),
          electron: pending(target, 'electron-execution', 'Cross-build host cannot execute target Electron binaries'),
        }
      : {
          ...lifecycle.install.smoke,
          electron: { status: 'Pending', reason: 'Node native addon probe passed; no Electron shell exists in this repository, so Electron ABI execution is not claimed' },
        };
    const evidence = {
      schema: 'agentos-cross-platform-evidence/v1', target, releaseKind, status: crossBuild ? 'Pending' : 'Passed',
      generatedAt: new Date().toISOString(), execution: crossBuild ? 'cross-build' : 'native', host,
      build: buildEvidence, hostVerification: { status: 'Passed', ...commandEvidence(hostVerify) },
      reproducibility, preSignPayload,
      artifact: { path: path.relative(directory, artifactPath), sha256: finalSha256, bytes: artifact.bytes },
      validation, vendor, nativeExecution, lifecycle, localRelease, finalArtifactReverified,
      provenance: { stagedFrom: options.dependencyRoot ? ['lib', 'package.json', 'target-node_modules'] : ['lib', 'package.json', 'node_modules'], copiedFromAnotherTarget: false, outputDirectory: target },
      limitations: ['Portable Node host probe, not an Electron application or OS installer.', 'Electron ABI is pinned in metadata but Electron runtime execution remains Pending.'].concat(crossBuild ? ['Cross-build only; native target execution and lifecycle remain Pending.'] : []),
    };
    await writeJson(path.join(directory, 'evidence.json'), evidence);
    const manifest = await createReleaseManifestInput({
      root: ROOT, target, releaseKind, artifact: { ...artifact, path: artifactPath, sha256: finalSha256 },
      payloadHash: preSignPayload.sha256, reproducibility, vendor, validation, localRelease,
    });
    await writeJson(path.join(directory, 'release-manifest-input.json'), manifest);
    return evidence;
  } catch (error) {
    const evidence = {
      schema: 'agentos-cross-platform-evidence/v1', target, releaseKind, status: 'Blocked',
      generatedAt: new Date().toISOString(), execution: 'native-attempted', host,
      reason: error.code ? error.code + ': ' + error.message : error.message,
      artifact: null, preSignPayload: null, finalArtifactReverified: false,
      validation: { ok: false }, nativeExecution: { status: 'Blocked' },
      vendor: { status: 'Blocked', reason: error.code ?? error.message.split('\n')[0] },
      lifecycle: { install: { status: 'Blocked' }, upgrade: { status: 'Blocked' }, recovery: { status: 'Blocked' } },
      localRelease,
    };
    await writeJson(path.join(directory, 'evidence.json'), evidence);
    throw Object.assign(error, { evidence });
  }
}

async function main() {
  const options = argsOf(process.argv.slice(2));
  const targets = options.target === 'all' ? TARGET_IDS : [options.target];
  const results = [];
  let failed = false;
  for (const target of targets) {
    try { results.push(await buildTarget({ ...options, target })); }
    catch (error) { results.push(error.evidence ?? { target, status: 'Blocked', reason: error.message }); failed = true; }
  }
  const release = await writeReleaseDecision(options.out, await loadEvidenceDirectory(options.out));
  const summary = {
    outputRoot: options.out, releaseDecision: { kind: release.kind, status: release.status, distributable: release.distributable },
    targets: results.map(result => ({ target: result.target, status: result.status, reason: result.reason, artifact: result.artifact ?? null })),
  };
  console.log(JSON.stringify(summary, null, 2));
  if (failed) process.exitCode = 1;
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main();
