import { constants } from 'node:fs'
import { open, realpath, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const outside = () => Object.assign(new Error('Path is outside connector root'), { code: 'PATH_OUTSIDE_ROOT' });
const limit = () => Object.assign(new Error('File exceeds connector limits'), { code: 'CONNECTOR_LIMIT' });

export function createFileConnector({ root }) {
  const rootPath = path.resolve(root);
  async function inside(value) {
    const candidate = path.resolve(rootPath, value);
    if (candidate !== rootPath && !candidate.startsWith(rootPath + path.sep)) throw outside();
    const canonicalRoot = await realpath(rootPath);
    const canonical = await realpath(candidate);
    if (canonical !== canonicalRoot && !canonical.startsWith(canonicalRoot + path.sep)) throw outside();
    return canonical;
  }
  async function readText(relativePath, options = {}) {
    const target = await inside(relativePath);
    const maxBytes = Number.isSafeInteger(options.maxBytes) ? options.maxBytes : 1_000_000;
    // O_NOFOLLOW guards the final component where supported; the post-read identity and
    // realpath checks below also cover platforms where the flag is unavailable.
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxBytes) throw limit();
      const buffer = Buffer.alloc(Math.min(maxBytes + 1, info.size + 1));
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (chunk.bytesRead === 0) break;
        bytesRead += chunk.bytesRead;
      }
      if (bytesRead > maxBytes) throw limit();
      // Verify AFTER read: the fd retains the dev/ino captured at open. If an ancestor was
      // swapped to an outside symlink and then back, the path resolves in-root again but the
      // fd's identity differs from the freshly resolved in-root file, so the escape is rejected.
      const current = await stat(target);
      if (info.dev !== current.dev || info.ino !== current.ino || (await realpath(target)) !== target) throw outside();
      return buffer.toString('utf8', 0, bytesRead);
    } finally { await handle.close(); }
  }
  return {
    root: rootPath,
    readText,
    async list(options = {}) {
      const directory = await inside(options.directory ?? '.');
      const entries = await readdir(directory, { withFileTypes: true });
      // Post-enumeration containment check: the directory must still resolve in-root.
      const canonicalRoot = await realpath(rootPath);
      const resolved = await realpath(directory);
      if (resolved !== directory || (resolved !== canonicalRoot && !resolved.startsWith(canonicalRoot + path.sep))) throw outside();
      return entries.slice(0, options.limit ?? 100).map(entry => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file' }));
    },
    async capture({ path: relativePath, backend, scopeId, ...options }) {
      const content = await readText(relativePath, options);
      return backend.captureSource({ scopeId, content, sourceType: 'file', metadata: { path: relativePath } });
    },
  };
}
