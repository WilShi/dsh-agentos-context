import { randomUUID } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { DirectoryGrantBroker } from './directory-grants.mjs'
import { fileURLToPath } from 'node:url'
import { apply, createMacOsVisionOcrProvider } from '../lib/index.js'

export async function createLocalHost({ dataDir, scopeId = 'local:desktop', directoryPicker, homeDirectory, config = {}, credentials, llm } = {}) {
  if (!dataDir) throw new Error('DESKTOP_DATA_DIR_REQUIRED')
  const routes = []
  const directory = path.dirname(fileURLToPath(import.meta.url))
  const visionBinary = process.env.AGENTOS_VISION_OCR_BIN ?? path.join(directory, 'native', process.platform === 'win32' ? 'vision-ocr.exe' : 'vision-ocr')
  const ocrProviders = { 'macos-vision': createMacOsVisionOcrProvider({ binaryPath: visionBinary }) }
  const ocrDefaultProvider = { id: 'macos-vision', kind: 'local', model: 'VNRecognizeTextRequest', version: 'system', endpoint: 'local:vision' }
  const grantBroker = new DirectoryGrantBroker({ homeDirectory: homeDirectory ?? process.env.AGENTOS_RECOMMENDED_HOME ?? os.homedir(), picker: directoryPicker })
  const effects = []
  const tools = []
  const commands = []
  const skills = []
  const plugins = []
  const presentations = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    credentials: credentials ?? { resolve: async () => undefined, describe: async () => ({ configured: false }) },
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
    const response = await route.fetch(request)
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
