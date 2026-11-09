import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

export function createFileConnector({ root }) {
  const rootPath = path.resolve(root);
  const inside = value => {
    const candidate = path.resolve(rootPath, value);
    if (candidate !== rootPath && !candidate.startsWith(rootPath + path.sep)) throw Object.assign(new Error('Path is outside connector root'), { code: 'PATH_OUTSIDE_ROOT' });
    return candidate;
  };
  async function readText(relativePath, options = {}) {
    const target = inside(relativePath);
    const info = await stat(target);
    const maxBytes = options.maxBytes ?? 1_000_000;
    if (!info.isFile() || info.size > maxBytes) throw Object.assign(new Error('File exceeds connector limits'), { code: 'CONNECTOR_LIMIT' });
    return readFile(target, 'utf8');
  }
  return {
    root: rootPath,
    readText,
    async list(options = {}) {
      const directory = inside(options.directory ?? '.');
      const entries = await readdir(directory, { withFileTypes: true });
      return entries.slice(0, options.limit ?? 100).map(entry => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file' }));
    },
    async capture({ path: relativePath, backend, scopeId, ...options }) {
      const content = await readText(relativePath, options);
      return backend.captureSource({ scopeId, content, sourceType: 'file', metadata: { path: relativePath } });
    },
  };
}
