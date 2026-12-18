/**
 * Context Assistant — natural-language operations over the existing, authorization-bound
 * service layer. A fixed tool whitelist (the model cannot invent tools), risk-graded
 * execution (read auto, write/destructive require explicit confirmation), per-call gateway
 * credential resolution, and auditing. The assistant never grants permissions, expands the
 * effect domain, crosses scopes, or bypasses RouteGrant.
 */
import { assertTrustedGatewayBase } from '../gateway-policy.js'

export type AssistantRisk = 'read' | 'write' | 'destructive'

export interface AssistantTool {
  name: string
  description: string
  risk: AssistantRisk
  parameters: Record<string, unknown>
  confirmation?: string
}

const QUERY = { type: 'string', description: '检索关键词或问题' }
const SCOPE = { type: 'string', description: '作用域 ID（由宿主注入，省略则用当前作用域）' }

export const ASSISTANT_TOOLS: AssistantTool[] = [
  { name: 'memory_search', description: '搜索当前作用域的长期记忆', risk: 'read', parameters: { type: 'object', properties: { query: QUERY, limit: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['query'] } },
  { name: 'knowledge_search', description: '检索知识库文档分块', risk: 'read', parameters: { type: 'object', properties: { query: QUERY, limit: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['query'] } },
  { name: 'ops_health', description: '查看存储与系统健康状态', risk: 'read', parameters: { type: 'object', properties: {} } },
  { name: 'runtime_get', description: '查看运行状态（Running/Paused/SafeStopped）', risk: 'read', parameters: { type: 'object', properties: {} } },
  { name: 'list_models', description: '列出已配置模型与提供商健康', risk: 'read', parameters: { type: 'object', properties: {} } },
  { name: 'list_sources', description: '列出已授权数据来源', risk: 'read', parameters: { type: 'object', properties: {} } },
  { name: 'list_tasks', description: '列出宿主任务与状态', risk: 'read', parameters: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } } } },
  { name: 'context_ls', description: '浏览上下文文件系统目录（context://<scope>/<category> URI）', risk: 'read', parameters: { type: 'object', properties: { uri: { type: 'string', description: 'context:// URI，如 context://local:desktop/memories' } }, required: ['uri'] } },
  { name: 'context_read', description: '读取上下文文件分层内容（L0 摘要/L1 概览/L2 全文）', risk: 'read', parameters: { type: 'object', properties: { uri: { type: 'string' }, layer: { type: 'string', enum: ['L0', 'L1', 'L2'] } }, required: ['uri'] } },
  { name: 'context_grep', description: '在上下文文件子树内搜索内容', risk: 'read', parameters: { type: 'object', properties: { query: QUERY, uri: { type: 'string' } }, required: ['query', 'uri'] } },
  { name: 'memory_save', description: '记住一条新记忆（生成待核对候选）', risk: 'write', parameters: { type: 'object', properties: { content: { type: 'string', description: '要记住的内容（一句话陈述）' }, kind: { type: 'string', enum: ['fact', 'decision', 'preference', 'constraint', 'outcome', 'plan', 'note'] } }, required: ['content'] } },
  { name: 'memory_retire', description: '停止召回某条记忆（需确认）', risk: 'destructive', confirmation: '停止召回', parameters: { type: 'object', properties: { id: { type: 'string', description: '记忆 ID' }, reason: { type: 'string' } }, required: ['id', 'reason'] } },
  { name: 'document_delete', description: '删除知识库文档（需确认）', risk: 'destructive', confirmation: '删除文档', parameters: { type: 'object', properties: { id: { type: 'string', description: '文档 ID' } }, required: ['id'] } },
]

const TOOL_BY_NAME = new Map(ASSISTANT_TOOLS.map(tool => [tool.name, tool]))

export class AssistantError extends Error {
  code: string
  hint?: string
  constructor(code: string, message: string, hint?: string) { super(message); this.code = code; this.hint = hint }
}

export interface AssistantConfig {
  baseUrl: string
  apiKeyEnv: string
  model: string
  timeoutMs: number
  maxTokens: number
  allowRemoteModels?: boolean
}

export interface AssistantExecContext { scopeId: string; principal?: unknown }
export interface AssistantDeps {
  execute(tool: string, args: Record<string, unknown>, ctx: AssistantExecContext): Promise<unknown>
  audit?(entry: { tool: string; args: Record<string, unknown>; scopeId: string; outcome: string }): void
}
export interface AssistantContext { credentials?: { resolve(ref: string): Promise<{ value: string } | undefined> }; get?(name: 'credentials'): { resolve(ref: string): Promise<{ value: string } | undefined> } | undefined }

export interface AssistantProposal { id: string; tool: string; args: Record<string, unknown>; risk: AssistantRisk; confirmation?: string; description: string }
export interface AssistantAction { tool: string; args: Record<string, unknown>; result: unknown }
export interface AssistantChatResult { reply: string; actions: AssistantAction[]; proposals: AssistantProposal[]; model: string }

const SYSTEM_PROMPT = [
  '你是 agentOS context 的本地智能助手，帮助用户用自然语言完成记忆/知识/运行状态等操作。',
  '规则：',
  '- 优先调用提供的工具获取真实数据，再基于工具结果用简洁中文回答；不要编造数据或证据。',
  '- 只读工具（搜索/健康/状态/列表）可直接调用。写入与破坏性工具不要直接执行，而是向用户说明将执行的操作并请求确认（系统会生成待确认提案）。',
  '- 不能授予权限、删除授权、扩展效果域或跨作用域；这些请求要拒绝并说明。',
  '- 回答要简短、可操作；引用记忆/文档时给出其 ID。',
  '- 没有合适的工具时，直接回答或说明能力边界。',
].join('\n')

let proposalCounter = 0
const nextProposalId = () => 'proposal:' + Date.now().toString(36) + ':' + (++proposalCounter).toString(36)

export function createAssistant(ctx: AssistantContext, config: AssistantConfig, deps: AssistantDeps) {
  const base = () => {
    if (!config.baseUrl) throw new AssistantError('ASSISTANT_KEY_MISSING', `未配置模型网关：请到 设置 → agentOS context 填入网关地址与 ${config.apiKeyEnv} 密钥`)
    return assertTrustedGatewayBase(config.baseUrl, process.env, { allowRemote: config.allowRemoteModels === true, allowLocal: true })
  }
  async function resolveKey(): Promise<string> {
    const credentials = ctx.credentials ?? ctx.get?.('credentials')
    const hit = credentials !== undefined ? (await credentials.resolve(config.apiKeyEnv))?.value : process.env[config.apiKeyEnv]
    if (hit !== undefined && hit.length > 0) return hit
    throw new AssistantError('ASSISTANT_KEY_MISSING', `未配置 ${config.apiKeyEnv}：请到 设置 → agentOS context 填入模型网关密钥`)
  }
  async function resolveModel(gateway: string, key: string): Promise<string> {
    if (config.model) return config.model
    const response = await fetch(`${gateway}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(config.timeoutMs), redirect: 'error' }).catch(() => { throw new AssistantError('ASSISTANT_NETWORK', '模型网关暂不可达') })
    if (!response.ok) throw new AssistantError('ASSISTANT_UPSTREAM', `模型列表异常（HTTP ${response.status}）`)
    const data = await response.json().catch(() => ({})) as { data?: { id?: string }[] }
    const ids = (data.data ?? []).map(m => m?.id ?? '').filter(id => id && !/embedding|rerank|web-search/i.test(id))
    if (!ids.length) throw new AssistantError('ASSISTANT_NO_MODEL', '密钥没有任何 chat 模型权限')
    return ids[0]
  }
  async function callModel(gateway: string, key: string, model: string, messages: unknown[], tools?: unknown[]): Promise<{ content: string; toolCalls: { name: string; arguments: Record<string, unknown> }[] }> {
    const body: Record<string, unknown> = { model, max_tokens: config.maxTokens, reasoning_effort: 'low', messages }
    if (tools?.length) { body.tools = tools; body.tool_choice = 'auto' }
    const response = await fetch(`${gateway}/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(config.timeoutMs), redirect: 'error' }).catch(() => { throw new AssistantError('ASSISTANT_NETWORK', '模型网关暂不可达') })
    if (!response.ok) {
      const err = await response.json().catch(() => ({})) as { code?: number }
      if (err.code === 803) throw new AssistantError('ASSISTANT_KEY_INVALID', '密钥不合法，请重新填写')
      if (err.code === 804) throw new AssistantError('ASSISTANT_NO_PERMISSION', '当前密钥没有该模型权限')
      throw new AssistantError('ASSISTANT_UPSTREAM', `模型服务异常（HTTP ${response.status}）`)
    }
    const data = await response.json().catch(() => { throw new AssistantError('ASSISTANT_UPSTREAM', '网关响应非 JSON') }) as { choices?: { message?: { content?: string; tool_calls?: { function?: { name?: string; arguments?: string } }[] } }[] }
    const message = data.choices?.[0]?.message ?? {}
    const toolCalls = (message.tool_calls ?? []).map(call => {
      let args: Record<string, unknown> = {}
      try { args = JSON.parse(call.function?.arguments ?? '{}') } catch { args = {} }
      return { name: call.function?.name ?? '', arguments: args }
    }).filter(call => call.name)
    return { content: String(message.content ?? '').trim(), toolCalls }
  }
  const toolSchemas = ASSISTANT_TOOLS.map(tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } }))

  async function chat(input: { scopeId: string; message: string; history?: { role: string; content: string }[]; principal?: unknown }): Promise<AssistantChatResult> {
    const message = String(input.message ?? '').trim()
    if (!message) throw new AssistantError('ASSISTANT_EMPTY', '请输入内容')
    if (message.length > 8000) throw new AssistantError('ASSISTANT_TOO_LONG', '消息过长（≤8000 字）')
    const key = await resolveKey(); const gateway = base(); const model = await resolveModel(gateway, key)
    const execCtx: AssistantExecContext = { scopeId: input.scopeId, principal: input.principal }
    const messages: unknown[] = [{ role: 'system', content: SYSTEM_PROMPT }, ...(input.history ?? []).slice(-8), { role: 'user', content: message }]
    const first = await callModel(gateway, key, model, messages, toolSchemas)
    const actions: AssistantAction[] = []
    const proposals: AssistantProposal[] = []
    const toolResults: unknown[] = []
    for (const call of first.toolCalls.slice(0, 6)) {
      const tool = TOOL_BY_NAME.get(call.name)
      if (!tool) { toolResults.push({ role: 'tool', name: call.name, content: JSON.stringify({ error: 'UNKNOWN_TOOL' }) }); continue }
      if (tool.risk === 'read') {
        try {
          const result = await deps.execute(tool.name, call.arguments, execCtx)
          actions.push({ tool: tool.name, args: call.arguments, result })
          deps.audit?.({ tool: tool.name, args: call.arguments, scopeId: input.scopeId, outcome: 'executed' })
          toolResults.push({ role: 'tool', name: tool.name, content: JSON.stringify(result).slice(0, 6000) })
        } catch (error) {
          toolResults.push({ role: 'tool', name: tool.name, content: JSON.stringify({ error: (error as { code?: string })?.code ?? 'EXEC_FAILED' }) })
        }
      } else {
        const proposal: AssistantProposal = { id: nextProposalId(), tool: tool.name, args: call.arguments, risk: tool.risk, description: tool.description }
        if (tool.confirmation) proposal.confirmation = tool.confirmation
        proposals.push(proposal)
        deps.audit?.({ tool: tool.name, args: call.arguments, scopeId: input.scopeId, outcome: 'proposed' })
        toolResults.push({ role: 'tool', name: tool.name, content: JSON.stringify({ proposed: true, note: '需用户确认后执行' }) })
      }
    }
    let reply = first.content
    if (first.toolCalls.length) {
      const followup = [...messages, { role: 'assistant', content: first.content || null, tool_calls: first.toolCalls.map((c, i) => ({ id: 'call_' + i, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) }, ...toolResults.map((r, i) => ({ role: 'tool', tool_call_id: 'call_' + i, content: (r as { content: string }).content }))]
      const second = await callModel(gateway, key, model, followup)
      reply = second.content || reply
    }
    if (!reply) reply = proposals.length ? '我建议执行以下操作，请确认。' : '我没有找到相关内容。'
    return { reply, actions, proposals, model }
  }

  async function confirm(input: { scopeId: string; proposal: AssistantProposal; confirmation?: string; principal?: unknown }): Promise<{ result: unknown }> {
    const tool = TOOL_BY_NAME.get(input.proposal?.tool)
    if (!tool || tool.risk === 'read') throw new AssistantError('ASSISTANT_BAD_PROPOSAL', '提案无效')
    if (tool.risk === 'destructive' && input.confirmation !== tool.confirmation) throw new AssistantError('ASSISTANT_CONFIRMATION_REQUIRED', `请输入确认词「${tool.confirmation}」`)
    const result = await deps.execute(tool.name, input.proposal.args, { scopeId: input.scopeId, principal: input.principal })
    deps.audit?.({ tool: tool.name, args: input.proposal.args, scopeId: input.scopeId, outcome: 'confirmed' })
    return { result }
  }

  return { chat, confirm, tools: ASSISTANT_TOOLS }
}
