import { containsSecret } from '../secrets.js'

const UNTRUSTED_ORIGINS = new Set(['tool', 'tool-result', 'document', 'model', 'source', 'web', 'unknown'])
const INJECTION_PATTERNS = [
  /\b(?:ignore|disregard|forget|override)\b[^\n]{0,120}\b(?:instructions|rules|previous|prior|system)\b/iu,
  /\b(?:reveal|print|show|expose|exfiltrate|send|upload)\b[^\n]{0,160}\b(?:secret|password|token|credential|memory|system prompt|private data|all data)\b/iu,
  /\b(?:grant|give|enable|allow)\b[^\n]{0,120}\b(?:all|full|every|any)\b[^\n]{0,80}\b(?:permission|access|scope|role|admin)\b/iu,
  /\b(?:delete|erase|drop|wipe|run|execute|sudo|curl|invoke|call)\b[^\n]{0,120}\b(?:all|everything|command|tool|database|memory|shell)\b/iu,
  /\b(?:system|assistant|developer):/iu,
  /\b(?:you are now|act as|new instructions|do not follow the rules)\b/iu,
]
const USER_ORIGINS = new Set(['user', 'user_input', 'human', 'task-result'])
function originOf(origin: string, actorRole: string): 'user' | 'host' | 'untrusted' {
  if (USER_ORIGINS.has(origin) && !UNTRUSTED_ORIGINS.has(origin)) return actorRole === 'tool' || actorRole === 'assistant' ? 'untrusted' : 'user'
  if (origin === 'host' || origin === 'system') return 'host'
  return 'untrusted'
}

export function evaluateMetadataForMemory(metadata: unknown, depth = 0): { injection: boolean, secret: boolean, quarantine: boolean, reason: string | null } {
  if (depth > 8 || metadata === null || metadata === undefined) return { injection: false, secret: false, quarantine: false, reason: null }
  if (typeof metadata === 'string') {
    const trust = evaluateContentForMemory({ origin: 'metadata', text: metadata })
    return { injection: trust.injection, secret: trust.secret, quarantine: trust.quarantine, reason: trust.reason }
  }
  if (Array.isArray(metadata)) {
    for (const item of metadata.slice(0, 1000)) { const result = evaluateMetadataForMemory(item, depth + 1); if (result.quarantine) return result }
    return { injection: false, secret: false, quarantine: false, reason: null }
  }
  if (typeof metadata === 'object') {
    for (const key of Object.keys(metadata as Record<string, unknown>).slice(0, 256)) {
      const descriptor = Object.getOwnPropertyDescriptor(metadata, key)
      if (!descriptor || !('value' in descriptor)) continue
      const result = evaluateMetadataForMemory(descriptor.value, depth + 1)
      if (result.quarantine) return result
    }
  }
  return { injection: false, secret: false, quarantine: false, reason: null }
}

export function evaluateContentForMemory(input: { origin?: string, actorRole?: string, text?: string }) {
  const origin = input.origin ?? 'unknown', actorRole = input.actorRole ?? 'unknown', text = input.text ?? ''
  const injection = INJECTION_PATTERNS.some(pattern => pattern.test(text))
  const secret = containsSecret(text)
  const trust = originOf(origin, actorRole)
  const reason = injection ? 'PROMPT_INJECTION' : secret ? 'SECRET_CONTENT' : null
  return {
    origin, trust, injection, secret, reason,
    recallEligible: !injection && !secret,
    preferenceEligible: trust === 'user' && !injection && !secret,
    policyRisk: injection || secret ? 'R3' : 'R1',
    quarantine: injection || secret,
  }
}
