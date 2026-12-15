import { createLocalHarnessAdapter } from './adapters/runtime.ts'
import { runContextCli } from './adapters/cli.ts'

export async function runCliMain(argv = process.argv.slice(2)) {
  const runtime = createLocalHarnessAdapter({ harness: 'cli' })
  try {
    const result = await runContextCli({ adapter: runtime.adapter, argv, write: line => process.stdout.write(line + '\n') })
    if (!result.ok) process.exitCode = 1
    return result
  } finally { await runtime.close() }
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) await runCliMain()
