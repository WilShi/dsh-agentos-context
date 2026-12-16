import { randomUUID } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { DirectoryGrantBroker } from './directory-grants.mjs'
import { fileURLToPath } from 'node:url'
import { apply, createMacOsVisionOcrProvider, RECOVERY_SECRET_CREDENTIAL_KEY, detectVolumeCaseSensitivity } from '../lib/index.js'

export async function createLocalHost({ dataDir, scopeId = 'local:desktop', directoryPicker, homeDirectory, config = {}, credentials, llm, recoverySecretStore } = {}) {
  if (!dataDir) throw new Error('DESKTOP_DATA_DIR_REQUIRED')
  const routes = []
  const directory = path.dirname(fileURLToPath(import.meta.url))
const IN_PROCESS_OWNER_CONTEXT = Object.freeze({ transportKind: 'in-process', peer: Object.freeze({ principal: Object.freeze({ kind: 'owner' }) }) })
  const visionBinary = process.env.AGENTOS_VISION_OCR_BIN ?? path.join(directory, 'native', process.platform === 'win32' ? 'vision-ocr.exe' : 'vision-ocr')
  const ocrProviders = { 'macos-vision': createMacOsVisionOcrProvider({ binaryPath: visionBinary }) }
  const ocrDefaultProvider = { id: 'macos-vision', kind: 'local', model: 'VNRecognizeTextRequest', version: 'system', endpoint: 'local:vision' }
  const recommendedHome = homeDirectory ?? process.env.AGENTOS_RECOMMENDED_HOME ?? os.homedir()
  const grantBroker = new DirectoryGrantBroker({ homeDirectory: recommendedHome, caseSensitive: detectVolumeCaseSensitivity(recommendedHome), picker: directoryPicker })
  const hostCredentials = credentials ?? { resolve: async () => undefined, describe: async () => ({ configured: false }) }
  const scopedCredentials = recoverySecretStore ? {
    ...hostCredentials,
    async modifyRecord(key, updater) {
      if (key !== RECOVERY_SECRET_CREDENTIAL_KEY) throw Object.assign(new Error('Unsupported credential key'), { code: 'CREDENTIAL_KEY_FORBIDDEN' })
      const currentSecret = await recoverySecretStore.read()
      const current = currentSecret === undefined ? undefined : { kind: 'grant', payload: { version: 1, secret: currentSecret } }
      const next = await updater(current)
      if (next === undefined) return current
      if (next?.kind !== 'grant' || next.payload?.version !== 1 || typeof next.payload.secret !== 'string') throw Object.assign(new Error('Invalid recovery credential'), { code: 'RECOVERY_SECRET_STORE_INVALID' })
      await recoverySecretStore.write(next.payload.secret)
      return next
    },
  } : hostCredentials
  const effects = []
  const tools = []
  const commands = []
  const skills = []
  const plugins = []
  const presentations = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    credentials: scopedCredentials,
    tools: { register(value) { tools.push(value); return () => {} } },
    agents: {}, agentDefaultModel: {}, systemPrompt: {}, llm: llm ?? {},
    sessions: { get() { return undefined } },
    commands: { register(value) { commands.push(value); return () => {} } },
    skills: { register(value) { skills.push(value); return () => {} } },
    connection: { fetch: { register(value) { routes.push(value); return () => {} } } },
    settings: { configure(options, owner) { presentations.push({ options, owner }); return () => {} } },
    plugin(value) { plugins.push(value); return () => {} },
    inject(_deps, fn) { fn(ctx); return () => {} },
    on() { return () => {} },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose },
    get(key) { if (key === 'commands') return this.commands; if (key === 'skill') return { register: value => { skills.push(value); return () => {} } }; return this[key] },
  }
  ctx.directoryGrantValidator = ({ ticketId, scopeId }) => grantBroker.consume({ ticketId, scopeId })
  ctx.ocrProviders = ocrProviders
  ctx.ocrDefaultProvider = ocrDefaultProvider
  // Align the plugin source registry's home with the broker's for the duration of apply only,
  // then restore the prior env so multiple hosts in one process cannot leak home roots.
  const previousRecommendedHome = process.env.AGENTOS_RECOMMENDED_HOME
  process.env.AGENTOS_RECOMMENDED_HOME = recommendedHome
  try {
    await apply(ctx, {
      contextDbPath: path.join(dataDir, 'context.db'),
      scopeId,
      capturePrompts: false,
      enableInsights: false,
      enableKnowledge: true,
      autoSummarize: false,
      captureToolResults: false,
      sourceAutoStart: false,
      recallEnabled: true,
      ontologyEnabled: true,
      ...config,
    })
  } finally {
    if (previousRecommendedHome === undefined) delete process.env.AGENTOS_RECOMMENDED_HOME
    else process.env.AGENTOS_RECOMMENDED_HOME = previousRecommendedHome
  }
  let closed = false
  async function rpc(method, payload = {}) {
    if (closed) throw new Error('DESKTOP_HOST_CLOSED')
    if (typeof method !== 'string' || !/^[a-z0-9/_-]+$/iu.test(method)) throw new Error('INVALID_RPC_METHOD')
    const fullMethod = method.startsWith('agentos-context/v1/') ? method : 'agentos-context/v1/' + method
    const route = routes.find(candidate => candidate.path === '/api/' + fullMethod)
    if (!route) throw new Error('RPC_ROUTE_NOT_FOUND')
    const request = new Request('http://127.0.0.1' + route.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: fullMethod, payload }),
    })
    const response = await route.fetch(request, IN_PROCESS_OWNER_CONTEXT)
    const envelope = await response.json()
    if (!envelope || envelope.type !== 'server-response' || !envelope.result) throw new Error('INVALID_RPC_RESPONSE')
    return envelope.result
  }
  async function close() {
    if (closed) return
    closed = true
    for (const dispose of effects.reverse()) if (typeof dispose === 'function') await dispose()
  }
  return { rpc, close, routes, pickDirectories: input => grantBroker.pick(input), context: { tools, commands, skills, plugins, presentations, ocrProviders, ocrDefaultProvider } }
}
