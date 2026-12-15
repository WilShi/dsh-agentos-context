import type { SharedContextAdapter } from './shared-context.ts'

const COMMANDS = new Set(['memory_save', 'memory_search', 'memory_revise', 'memory_retire', 'knowledge_search', 'context_prepare', 'runtime_state', 'health', 'capabilities', 'resources_list', 'resource_read'])
export async function runContextCli(options: { adapter: SharedContextAdapter, argv?: string[], input?: string, write?: (line: string) => void }) {
  const argv = options.argv ?? []
  const command = argv[0] ?? ''
  const write = options.write
  try {
    if (!COMMANDS.has(command)) throw Object.assign(new Error('Usage: agentos-context <memory_save|memory_search|memory_revise|memory_retire|knowledge_search|context_prepare|runtime_state|health|capabilities|resources_list|resource_read> [json]'), { code: 'CLI_USAGE' })
    let input: any = {}
    const raw = argv.slice(1).join(' ').trim() || options.input?.trim() || '{}'
    try { input = JSON.parse(raw) } catch { throw Object.assign(new Error('CLI arguments must be one JSON object'), { code: 'CLI_INVALID_JSON' }) }
    if (!input || Array.isArray(input) || typeof input !== 'object') throw Object.assign(new Error('CLI arguments must be a JSON object'), { code: 'CLI_INVALID_INPUT' })
    const value = await (options.adapter as any)[command](input)
    const output = { ok: true, command, value }
    if (write) write(JSON.stringify(output))
    return output
  } catch (error: any) {
    const output = { ok: false, command, error: { code: typeof error?.code === 'string' ? error.code : 'CLI_FAILED', message: String(error?.message ?? 'CLI operation failed').slice(0, 300) } }
    if (write) write(JSON.stringify(output))
    return output
  }
}
