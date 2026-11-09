import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { DistillError } from './gateway-distill.ts'
import { parseModelAnswer } from './context/answer-quality.js'

interface HostLlm {
  listProviders(): { id: string; name: string }[]
  listModels(provider: string): Promise<{ id: string }[]>
  stream(options: Record<string, unknown>): AsyncIterable<unknown>
}
export interface HostAnswerContext { llm?: HostLlm }
export interface HostAnswerConfig {
  answerProvider?: string
  answerModel?: string
  answerMaxTokens?: number
  answerTimeoutMs?: number
  distillModel?: string
}

const SYSTEM_PROMPT = 'Answer only from the supplied evidence. Output JSON only: {"answer":"...","citations":[{"id":"memory id","quote":"exact source excerpt"}]}. Never invent facts or citations. Preserve the source language. If evidence is insufficient, say so and use an empty citations array.'

export function createHostAnswerer(ctx: HostAnswerContext, config: HostAnswerConfig = {}) {
  const provider = () => config.answerProvider || ctx.llm?.listProviders()[0]?.id
  const requireLlm = () => {
    if (!ctx.llm) throw new DistillError('DISTILL_UNAVAILABLE', '宿主模型服务不可用')
    return ctx.llm
  }
  async function resolveChatModel() {
    if (config.answerModel || config.distillModel) return config.answerModel || config.distillModel
    const llm = requireLlm()
    const providerId = provider()
    if (!providerId) throw new DistillError('DISTILL_UNAVAILABLE', '未配置宿主模型提供方')
    const models = await llm.listModels(providerId)
    const model = models.find(item => item.id && !/embedding|rerank|web-search/i.test(item.id)) ?? models[0]
    if (!model?.id) throw new DistillError('DISTILL_UNAVAILABLE', '宿主没有可用的文本模型')
    return model.id
  }
  async function answer({ query, evidence = [] }: { query: string; evidence?: Array<Record<string, unknown>> }) {
    const model = await resolveChatModel()
    const llm = requireLlm()
    const assembler = new BlockAssembler()
    const options = {
      provider: provider(), model, system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify({ query, evidence }) }] }],
      maxTokens: config.answerMaxTokens ?? 800,
      signal: AbortSignal.timeout(config.answerTimeoutMs ?? 30000),
    }
    try {
      for await (const chunk of llm.stream(options)) assembler.push(chunk as never)
    } catch {
      throw new DistillError('DISTILL_NETWORK', '宿主答案模型流式调用失败')
    }
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') throw new DistillError(finish.failure?.code ?? 'DISTILL_UPSTREAM', finish.failure?.message ?? '宿主答案生成失败')
    if (finish.kind === 'max-tokens') throw new DistillError('DISTILL_MAX_TOKENS', '宿主答案输出被截断')
    const output = assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('\n')
    try {
      return { ...parseModelAnswer(output), model }
    } catch (error) {
      throw new DistillError('ANSWER_FORMAT_INVALID', error instanceof Error ? error.message : '模型答案格式错误')
    }
  }
  return { answer, resolveChatModel }
}
