import { chmod, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const files = ['lib/cli.js', 'lib/mcp.js']
for (const relative of files) {
  const file = path.join(root, relative)
  const text = await readFile(file, 'utf8')
  if (!text.startsWith('#!/usr/bin/env node\n')) throw new Error('BIN_SHEBANG_MISSING: ' + relative)
  await chmod(file, 0o755)
  const mode = (await stat(file)).mode & 0o777
  if ((mode & 0o111) === 0) throw new Error('BIN_NOT_EXECUTABLE: ' + relative)
}
console.log(JSON.stringify({ ok: true, files, mode: '0755' }))
