import { BlockAssembler } from '@deepseek-ai/dsh-llm'
import { DistillError } from './gateway-distill.ts'
import { parseModelAnswer } from './context/answer-quality.js'
import { planQuery } from './context/query-planner.js'
import { routeEventFields } from './context/rpc-authorization-adapter.ts'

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
const INFERENTIAL_SYSTEM_PROMPT = 'Answer using the supplied evidence. For open-inferential questions, make a bounded reasonable inference instead of refusing merely because the answer is not stated verbatim. Use cautious wording such as likely, possibly or a reasonable option, and cite the supporting evidence. Do not invent specific facts or overstate certainty. Output JSON only: {"answer":"...","citations":[{"id":"memory id","quote":"exact source excerpt"}]}. If there is no relevant evidence, say so and use an empty citations array.'
const MULTI_HOP_SYSTEM_PROMPT = 'Answer only from the supplied evidence. Cover every requested part, combine only stated facts, and do not add unrequested offerings or extra claims. Output JSON only: {"answer":"...","citations":[{"id":"memory id","quote":"exact source excerpt"}]}. If evidence is insufficient, say so and use an empty citations array.'
const JUDGE_SYSTEM_PROMPT = 'You are an independent evidence judge. Output JSON only: {"correct":boolean,"supported":boolean,"citationSupported":boolean,"unsupportedClaims":["..."],"explanation":"short reason"}. correct means the answer satisfies expectedAnswer semantically, not necessarily verbatim; dates may be calculated. supported means every factual claim is supported by the supplied evidence, including abstentions when evidence is insufficient. citationSupported means the citations support the answer. Do not reward fluent but unsupported additions.'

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
  async function answer({ query, evidence = [], routeEventId }: { query: string; evidence?: Array<Record<string, unknown>>; routeEventId?: string }) {
    const model = await resolveChatModel()
    const llm = requireLlm()
    const assembler = new BlockAssembler()
    const options = {
      ...routeEventFields(routeEventId),
      provider: provider(), model, system: planQuery(query, { now: Date.now() }).labels.includes('open-inferential') ? INFERENTIAL_SYSTEM_PROMPT : planQuery(query, { now: Date.now() }).multiHop ? MULTI_HOP_SYSTEM_PROMPT : SYSTEM_PROMPT,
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
  async function judge({ question, expectedAnswer, answer: candidateAnswer, evidence = [], citations = [], routeEventId }: { question: string; expectedAnswer: string; answer: string; evidence?: Array<Record<string, unknown>>; citations?: Array<Record<string, unknown>>; routeEventId?: string }) {
    const model = await resolveChatModel()
    const llm = requireLlm()
    const assembler = new BlockAssembler()
    const options = {
      ...routeEventFields(routeEventId),
      provider: provider(), model, system: JUDGE_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify({ question, expectedAnswer, answer: candidateAnswer, citations, evidence }) }] }],
      maxTokens: Math.min(600, config.answerMaxTokens ?? 800),
      signal: AbortSignal.timeout(config.answerTimeoutMs ?? 30000),
    }
    try {
      for await (const chunk of llm.stream(options)) assembler.push(chunk as never)
    } catch {
      throw new DistillError('DISTILL_NETWORK', '宿主裁判模型流式调用失败')
    }
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') throw new DistillError(finish.failure?.code ?? 'DISTILL_UPSTREAM', finish.failure?.message ?? '宿主答案裁判失败')
    if (finish.kind === 'max-tokens') throw new DistillError('DISTILL_MAX_TOKENS', '宿主裁判输出被截断')
    const output = assembler.blocks().filter(block => block.type === 'text').map(block => block.text).join('\n').trim().replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '')
    try {
      const parsed = JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1))
      if (typeof parsed.correct !== 'boolean' || typeof parsed.supported !== 'boolean' || typeof parsed.citationSupported !== 'boolean' || !Array.isArray(parsed.unsupportedClaims)) throw new Error('invalid judge schema')
      return { correct: parsed.correct, supported: parsed.supported, citationSupported: parsed.citationSupported, unsupportedClaims: parsed.unsupportedClaims.filter((value: unknown) => typeof value === 'string').slice(0, 20), explanation: typeof parsed.explanation === 'string' ? parsed.explanation.slice(0, 1000) : '', model }
    } catch (error) {
      throw new DistillError('JUDGE_FORMAT_INVALID', error instanceof Error ? error.message : '裁判答案格式错误')
    }
  }
  return { answer, judge, resolveChatModel }
}
