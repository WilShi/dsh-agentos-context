import { copyFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
await mkdir(path.join(root, 'lib'), { recursive: true })
const files = ['document-parser-core.mjs', 'web-runtime-compat.js', 'document-parser-worker.mjs', 'document-parser-worker-loader.mjs', 'document-parser-worker-bootstrap.mjs']
for (const name of files) await copyFile(path.join(root, 'src', name), path.join(root, 'lib', name))
console.log(JSON.stringify({ ok: true, files }))
