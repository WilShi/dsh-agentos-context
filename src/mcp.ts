import { createLocalHarnessAdapter } from './adapters/runtime.ts'
import { connectMcpStdioServer, type McpClientServerOptions } from './adapters/mcp.ts'

export async function startMcpStdioServer(options: McpClientServerOptions = {}) {
  const runtime = createLocalHarnessAdapter({ harness: 'mcp' })
  const connection = await connectMcpStdioServer(runtime.adapter, options)
  const close = async () => { await connection.server.close(); await runtime.close() }
  process.once('SIGTERM', () => { void close() })
  process.once('SIGINT', () => { void close() })
  return { ...connection, adapter: runtime.adapter, close }
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) await startMcpStdioServer({
  clientId: process.env.AGENTOS_MCP_CLIENT_ID ?? 'stdio-local',
  allowWrites: process.env.AGENTOS_MCP_READ_ONLY === '1' ? false : undefined,
})
