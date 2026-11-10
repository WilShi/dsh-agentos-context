import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { DistillError, parseDistilledEnvelope, SYSTEM_PROMPT } from './gateway-distill.ts'
import type { DistillConfig, DistilledEnvelope } from './gateway-distill.ts'

interface HostLlm {
  listProviders(): { id: string; name: string }[]
  listModels(provider: string): Promise<{ id: string }[]>
  stream(options: Record<string, unknown>): AsyncIterable<unknown>
}
export interface HostDistillContext { llm?: HostLlm }
export interface HostDistillConfig extends DistillConfig { distillProvider?: string; answerProvider?: string; answerModel?: string }

function unavailable(message: string): never {
  throw new DistillError('DISTILL_UNAVAILABLE', message)
}

export function createHostDistiller(ctx: HostDistillContext, config: HostDistillConfig) {
  const provider = () => config.answerProvider || (['auto', 'host', 'gateway'].includes(config.distillProvider ?? '') ? undefined : config.distillProvider) || ctx.llm?.listProviders()[0]?.id
  const requireLlm = () => {
    if (!ctx.llm) unavailable('宿主模型服务不可用，已回退到本地规则')
    return ctx.llm
  }
  async function resolveChatModel(): Promise<string> {
    const selected = config.distillModel || config.answerModel
    if (selected) return selected
    const llm = requireLlm()
    const providerId = provider()
    if (!providerId) unavailable('未配置宿主模型提供方')
    const models = await llm.listModels(providerId)
    const model = models.find(item => item.id && !/embedding|rerank|web-search/i.test(item.id)) ?? models[0]
    if (!model?.id) unavailable('宿主没有可用的文本模型')
    return model.id
  }
  async function listChatModels(): Promise<string[]> {
    const llm = requireLlm()
    const providerId = provider()
    if (!providerId) return []
    return (await llm.listModels(providerId)).map(item => item.id).filter(id => id && !/embedding|rerank|web-search/i.test(id))
  }
  async function generateText(model: string, sourceText: string, systemPrompt = SYSTEM_PROMPT): Promise<string> {
    const llm = requireLlm()
    const assembler = new BlockAssembler()
    const options = {
      provider: provider(), model, system: systemPrompt,
      messages: [{ role: 'user', content: [{ type: 'text', text: sourceText }] }],
      maxTokens: config.distillMaxTokens,
      signal: AbortSignal.timeout(config.distillTimeoutMs),
    }
    try {
      for await (const chunk of llm.stream(options)) assembler.push(chunk as never)
    } catch (error) {
      throw new DistillError('DISTILL_NETWORK', '宿主模型流式调用失败')
    }
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') {
      throw new DistillError(finish.failure?.code ?? 'DISTILL_UPSTREAM', finish.failure?.message ?? '宿主模型提炼失败')
    }
    if (finish.kind === 'max-tokens') throw new DistillError('DISTILL_MAX_TOKENS', '宿主模型输出被截断')
    return assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('\n')
  }
  async function distillEnvelope(text: string, options: { systemPrompt?: string; maxMemories?: number } = {}): Promise<DistilledEnvelope | null> {
    const sourceText = text.slice(0, 2000)
    const model = await resolveChatModel()
    return parseDistilledEnvelope(await generateText(model, sourceText, options.systemPrompt), sourceText, options)
  }
  async function distillStructured(text: string) {
    const envelope = await distillEnvelope(text)
    return envelope === null ? null : envelope.memories
  }
  async function distill(text: string) {
    const rows = await distillStructured(text)
    return rows === null ? null : rows.map(row => row.content)
  }
  return { distill, distillStructured, distillEnvelope, resolveChatModel, listChatModels }
}
