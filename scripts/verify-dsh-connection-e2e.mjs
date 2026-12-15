import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'

const appPath = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar'
if (process.platform !== 'darwin' || !existsSync(appPath)) {
  console.log(JSON.stringify({ ok: true, skipped: 'DSH desktop installation unavailable', nativeExecution: 'Pending' }))
} else {
  const require = createRequire(import.meta.url)
  const electron = require('../desktop/node_modules/electron')
  const worker = new URL('./dsh-connection-e2e-worker.mjs', import.meta.url).pathname
  const child = spawn(electron, ['--experimental-strip-types', worker], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const timer = setTimeout(() => child.kill('SIGTERM'), 120000)
  child.on('close', code => {
    clearTimeout(timer)
    if (code !== 0) {
      process.stderr.write(stderr)
      process.stderr.write(stdout)
      process.exitCode = code ?? 1
      return
    }
    const line = stdout.trim().split('\n').filter(Boolean).at(-1)
    if (!line) { process.stderr.write(stderr); process.exitCode = 1; return }
    console.log(line)
  })
}
