import { createServer } from 'node:http'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createContextStore } from '../src/context/store.js'
import { createContextService } from '../src/context/service.js'
import { createBackendBridge } from '../src/context/backend-bridge.js'
import { createFileConnector } from '../src/connectors/file-connector.js'
import { createHttpConnector } from '../src/connectors/http-connector.js'

const root = await mkdtemp(path.join(tmpdir(), 'agentos-connectors-'))
await writeFile(path.join(root, 'preference.md'), 'User prefers concise answers')
const store = createContextStore({ dbPath: ':memory:' })
const service = createContextService({ store, legacy: { list: async () => [], get: async () => [], search: async () => [], dispose: async () => {} }, config: {}, defaultScope: () => 'local:connector' })
const backend = createBackendBridge({ service, legacy: { list: async () => [], get: async () => [], search: async () => [], dispose: async () => {} }, config: {}, defaultScope: () => 'local:connector' })
const server = createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
  response.end('用户偏好简洁回答')
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
try {
  const files = createFileConnector({ root })
  await files.capture({ path: 'preference.md', backend, scopeId: 'local:connector' })
  const address = server.address()
  const http = createHttpConnector({ allowedHosts: ['127.0.0.1'] })
  const captured = await http.capture({ url: 'http://127.0.0.1:' + address.port + '/memory.txt?token=secret', backend, scopeId: 'local:connector' })
  const english = await service.search({ scopeId: 'local:connector', query: 'concise answers', limit: 3 })
  const chinese = await service.search({ scopeId: 'local:connector', query: '简洁回答', limit: 3 })
  const sources = store.listMemories({ scopeId: 'local:connector', lifecycle: 'active', limit: 10 })
  const httpSource = sources.find(row => row.metadata?.sourceType === 'http')
  const report = {
    filesCaptured: 1,
    httpCaptured: captured?.id ? 1 : 0,
    httpUrlSecretRemoved: !String(httpSource?.metadata?.url ?? '').includes('token='),
    englishHits: english.length,
    chineseHits: chinese.length,
  }
  console.log(JSON.stringify(report, null, 2))
  if (!report.httpCaptured || !report.httpUrlSecretRemoved || !report.englishHits || !report.chineseHits) process.exitCode = 1
} finally {
  await new Promise(resolve => server.close(resolve))
  await service.close()
}
