import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const canonicalize = value => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])]));
  return value;
};
export const canonicalJson = value => JSON.stringify(canonicalize(value), null, 2) + '\n';
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const fileSha256 = async file => sha256(await fs.readFile(file));
export async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, canonicalJson(value), { mode: 0o644 });
}
export async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}
export async function exists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}
export function assertInside(root, candidate) {
  const a = path.resolve(root), b = path.resolve(candidate);
  if (b !== a && !b.startsWith(a + path.sep)) throw new Error('PATH_ESCAPES_ROOT: ' + candidate);
  return b;
}
export async function listFiles(root, relative = '') {
  const directory = path.join(root, relative);
  const result = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const rel = relative ? relative + '/' + entry.name : entry.name;
    if (entry.isSymbolicLink()) throw new Error('SYMLINK_NOT_ALLOWED: ' + rel);
    if (entry.isDirectory()) result.push(...await listFiles(root, rel));
    else if (entry.isFile()) result.push(rel);
    else throw new Error('SPECIAL_FILE_NOT_ALLOWED: ' + rel);
  }
  return result.sort((a, b) => Buffer.from(a).compare(Buffer.from(b)));
}
export async function hashDirectory(root) {
  const hash = createHash('sha256');
  const files = [];
  for (const rel of await listFiles(root)) {
    const bytes = await fs.readFile(path.join(root, rel));
    const digest = sha256(bytes);
    hash.update(Buffer.from(rel, 'utf8')).update(Buffer.from([0])).update(bytes).update(Buffer.from([0]));
    files.push({ path: rel, bytes: bytes.length, sha256: digest });
  }
  return { algorithm: 'sha256', digest: hash.digest('hex'), files };
}
export async function copyFileDeterministic(source, destination) {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const bytes = await fs.readFile(source);
  await fs.writeFile(destination, bytes, { mode: ((await fs.stat(source)).mode & 0o111) ? 0o755 : 0o644 });
}
export async function copyTree(source, destination, { filter } = {}) {
  const files = await listFiles(source);
  for (const rel of files) if (!filter || filter(rel)) await copyFileDeterministic(path.join(source, rel), path.join(destination, rel));
}
export async function run(command, args, { cwd, env = process.env, allowFailure = false, timeoutMs = 120000 } = {}) {
  const startedAt = new Date().toISOString();
  const result = await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    let stdout = '', stderr = '', timer;
    if (timeoutMs > 0) timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('COMMAND_TIMEOUT: ' + command)); }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => { if (timer) clearTimeout(timer); reject(error); });
    child.on('close', (code, signal) => { if (timer) clearTimeout(timer); resolve({ command, args, code, signal, stdout, stderr, startedAt, finishedAt: new Date().toISOString() }); });
  }).catch(error => ({ command, args, code: null, signal: null, stdout: '', stderr: String(error?.message ?? error), startedAt, finishedAt: new Date().toISOString(), spawnError: true }));
  if (!allowFailure && result.code !== 0) {
    const error = new Error('COMMAND_FAILED[' + result.code + ']: ' + command + ' ' + args.join(' ') + '\n' + result.stderr + result.stdout);
    error.result = result;
    throw error;
  }
  return result;
}
export const pending = (target, stage, reason) => ({
  schema: 'agentos-cross-platform-evidence/v1', target, stage, status: 'Pending', reason,
  artifact: null, execution: 'not-run', generatedAt: new Date().toISOString(),
});
export const commandEvidence = result => ({
  command: result.command, args: result.args, exitCode: result.code, signal: result.signal,
  startedAt: result.startedAt, finishedAt: result.finishedAt,
  stdoutSha256: sha256(result.stdout), stderrSha256: sha256(result.stderr),
});
export const temporaryName = prefix => prefix + '-' + process.pid + '-' + randomUUID();
