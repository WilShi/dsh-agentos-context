import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client'
import type { ModelsResult } from './api.ts'
import type { ContextChange, ContextSource } from './context-types.ts'
import type { OperationControlAction, OperationRuntime } from './operations-state.ts'
import type { ProviderDto } from '../src/context/model-router.ts'
import type { DeviceRosterEntry } from '../src/context/e2ee.ts'
import type { EvidenceItem } from '../src/evidence/invariants.ts'

export type { DeviceRosterEntry, EvidenceItem, OperationRuntime, ProviderDto }

export class OperationsApiError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'OperationsApiError'
    this.code = code
  }
}

export interface OperationsMentalModel {
  id: string; topic: string; summary: string; evidence: string[]; evidenceCount: number;
  confidence: number; revision: string; living: boolean; kind: string; updatedAt: number;
}
export interface OperationsHealth {
  status: 'healthy' | 'degraded' | 'unavailable' | string
  storage?: string
  integrity?: { ok?: boolean; integrity?: string; foreignKeyViolations?: number }
  scopes?: number
  memories?: number
  knowledgeDocuments?: number
  vectorError?: string | null
  lastBackupAt?: number | null
  error?: string
  metrics?: Record<string, unknown> | null
}

export interface OperationsModelsResult extends ModelsResult {
  /** Model-router response; older hosts return only ModelsResult. */
  items?: Array<{ providerId: string; modelId: string; [key: string]: unknown }>
  providers?: ProviderDto[]
}

export interface OperationsEvidenceReference {
  id: string
  sourceId?: string | null
  content?: string
  quote?: string
  state?: string
  url?: string
}

export interface OperationsTask {
  id: string
  title: string
  status: 'queued' | 'running' | 'blocked' | 'completed' | 'failed' | string
  scopeId?: string
  updatedAt?: number | null
  detail?: string
  evidence?: EvidenceItem[]
}

export interface EvaluationMetrics {
  answerAccuracy?: number
  citationSupportRate?: number
  citationPrecision?: number
  citationRecall?: number
  [key: string]: unknown
}

export interface OperationsEvaluationResult {
  text: string
  model?: string
  citations?: Array<Record<string, unknown>>
  evaluation: EvaluationMetrics
  baseline: {
    text: string
    citations?: Array<Record<string, unknown>>
    evaluation: EvaluationMetrics
  }
  evidence: OperationsEvidenceReference[]
  evidenceCount: number
  evidenceTokens?: number
  evidenceTruncated?: boolean
  sameEvidence?: boolean
  tokenBudget?: number
  evidenceTokenBudget?: number
}

export type RolloutStatus =
  | 'draft' | 'comparing' | 'ready' | 'canary' | 'paused'
  | 'promoted' | 'rolledBack' | 'failed' | string

export interface ExperimentCandidate {
  id: string
  label: string
  artifactDigest?: string
  metrics: Record<string, number>
  evidence?: EvidenceItem[]
}

export interface EvolutionExperiment {
  id: string
  name: string
  revision: number
  updatedAt: number | null
  baseline: ExperimentCandidate
  candidates: ExperimentCandidate[]
  rollout: {
    status: RolloutStatus
    percentage: number | null
    candidateId: string | null
    sampleCount?: number
    reason?: string
  }
  evaluation?: {
    outcome: string
    effectSize: number | null
    confidenceIntervalLower: number | null
    confidenceIntervalUpper: number | null
    productReleaseEvidence: boolean
    arms?: unknown
    taskCount: number
  }
}

export type CandidateOperation = 'promote' | 'startRollout' | 'pauseRollout' | 'rollback'

export interface OperationsNotification {
  id: string
  title: string
  body?: string
  severity?: 'info' | 'warning' | 'critical' | string
  createdAt: number | null
  read?: boolean
  decisionId?: string
}

export interface OperationsDecision {
  id: string
  title: string
  status: 'pending' | 'approved' | 'rejected' | string
  createdAt: number | null
  decidedAt?: number | null
  reason?: string
  actor?: string
  evidence?: OperationsEvidenceReference[]
}

export interface OperationsAuditEntry extends ContextChange {
  evidence?: OperationsEvidenceReference[]
  actor?: string
}

export interface SourceRecord extends ContextSource {
  memoryIds?: string[]
}

export interface OperationsSourceConnection {
  id: string
  type: 'file' | 'web' | 'rss' | 'github' | string
  scope: string
  mode: string
  status: string
  location?: string | null
  pollIntervalMs?: number | null
  active?: boolean
  createdAt?: string | null
  updatedAt?: string | null
  revokedAt?: string | null
  deletionReason?: string | null
}

export interface OperationsDirectoryRecommendation {
  id: string
  label: string
  path: string
  exists: boolean
  selected: boolean
  granted: boolean
  sourceId: string | null
  status: string
  access: 'read-only'
  allowCloudUpload: false
}
export interface OperationsDirectoryRecommendations {
  items: OperationsDirectoryRecommendation[]
  excludedDefaults: string[]
  access: 'read-only'
  allowCloudUpload: false
}
export interface AssistantAction { tool: string; args: Record<string, unknown>; result: unknown }
export interface AssistantProposal { id: string; tool: string; args: Record<string, unknown>; risk: 'write' | 'destructive'; confirmation?: string; description: string }
export interface AssistantChatResult { reply: string; actions: AssistantAction[]; proposals: AssistantProposal[]; model: string }

export interface OperationsConsoleApi {
  assistantChat?(input: { scopeId: string; message: string; history?: { role: string; content: string }[] }, signal?: AbortSignal): Promise<AssistantChatResult>
  assistantConfirm?(input: { scopeId: string; proposal: AssistantProposal; confirmation?: string }, signal?: AbortSignal): Promise<{ result: unknown }>
  getRuntime?(signal?: AbortSignal): Promise<OperationRuntime>
  controlRuntime?(
    input: { action: OperationControlAction; expectedRevision: number; confirmation: string },
    signal?: AbortSignal,
  ): Promise<OperationRuntime>
  health?(signal?: AbortSignal): Promise<OperationsHealth>
  mentalModels?(input: { scopeId: string; limit?: number }, signal?: AbortSignal): Promise<{ items: OperationsMentalModel[] }>
  contextFs?(input: { scopeId: string; op: 'ls' | 'read' | 'grep' | 'tree'; uri: string; layer?: string; query?: string; depth?: number }, signal?: AbortSignal): Promise<Record<string, unknown>>
  backup?(signal?: AbortSignal): Promise<Record<string, unknown>>
  models?(signal?: AbortSignal): Promise<OperationsModelsResult>
  retireProvider?(input: { id: string; reason: string }, signal?: AbortSignal): Promise<unknown>
  evaluate?(
    input: { scopeId: string; query: string; expectedAnswer: string; evidenceTokenBudget?: number },
    signal?: AbortSignal,
  ): Promise<OperationsEvaluationResult>
  listSources?(scopeId: string, signal?: AbortSignal): Promise<OperationsSourceConnection[]>
  listDirectoryRecommendations?(scopeId: string, signal?: AbortSignal): Promise<OperationsDirectoryRecommendations>
  grantDirectories?(input: { scopeId: string; directoryIds: string[] }, signal?: AbortSignal): Promise<{ items: OperationsSourceConnection[] }>
  revokeDirectory?(input: { scopeId: string; sourceId: string }, signal?: AbortSignal): Promise<unknown>
  listTasks?(scopeId: string, signal?: AbortSignal): Promise<OperationsTask[]>
  listExperiments?(scopeId: string, signal?: AbortSignal): Promise<EvolutionExperiment[]>
  candidateOperation?(
    input: {
      experimentId: string
      candidateId: string
      action: CandidateOperation
      expectedRevision: number
      reason: string
    },
    signal?: AbortSignal,
  ): Promise<EvolutionExperiment>
  listNotifications?(signal?: AbortSignal): Promise<OperationsNotification[]>
  listDecisions?(signal?: AbortSignal): Promise<OperationsDecision[]>
  decide?(
    input: { id: string; decision: 'approved' | 'rejected'; reason: string },
    signal?: AbortSignal,
  ): Promise<OperationsDecision>
  listAudit?(scopeId: string, signal?: AbortSignal): Promise<OperationsAuditEntry[]>
  listDevices?(signal?: AbortSignal): Promise<DeviceRosterEntry[]>
}

type RpcResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

const PREFIX = 'agentos-context/v1/'
const READ_TIMEOUT_MS = 15_000
const WRITE_TIMEOUT_MS = 60_000
const EVALUATION_TIMEOUT_MS = 120_000

function abortError(): DOMException {
  return new DOMException('The operation was aborted', 'AbortError')
}

/**
 * Adapter for endpoints that exist in CONTEXT_RPC_ENDPOINTS today. Optional
 * console capabilities are intentionally absent until the host exposes them.
 */
export interface OperationsConsoleOptions {
  backup?: (signal?: AbortSignal) => Promise<Record<string, unknown>>
  directoryPicker?: (input: { scopeId: string; directoryIds: string[] }, signal?: AbortSignal) => Promise<{ ticketId: string; expiresAt: number }>
}
export function createOperationsConsoleApi(rpc: ClientConnectionRpc, options: OperationsConsoleOptions = {}): OperationsConsoleApi {
  const active = new Set<AbortController>()
  async function call<T>(
    method: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = READ_TIMEOUT_MS,
  ): Promise<T> {
    if (signal?.aborted) throw abortError()
    const controller = new AbortController()
    active.add(controller)
    const abort = () => controller.abort(abortError())
    signal?.addEventListener('abort', abort, { once: true })
    const timeout = setTimeout(() => controller.abort(new DOMException('RPC timeout', 'TimeoutError')), timeoutMs)
    try {
      const result = await rpc.call('/api', PREFIX + method, payload, controller.signal) as RpcResult
      if (controller.signal.aborted) throw controller.signal.reason ?? abortError()
      if (!result.ok) throw new OperationsApiError(result.error.code, result.error.message)
      return result.value as T
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', abort)
      active.delete(controller)
    }
  }
  return {
    getRuntime: signal => call<OperationRuntime>('runtime/get', {}, signal),
    listSources: (scopeId, signal) => call<OperationsSourceConnection[]>('sources/list', { scopeId }, signal),
    listDirectoryRecommendations: (scopeId, signal) => call<OperationsDirectoryRecommendations>('sources/recommendations', { scopeId }, signal),
    grantDirectories: options.directoryPicker ? async (input, signal) => {
      const ticket = await options.directoryPicker!(input, signal)
      if (!ticket || typeof ticket.ticketId !== 'string') throw new OperationsApiError('NATIVE_GRANT_REQUIRED', '需要系统目录选择器授权')
      return call<{ items: OperationsSourceConnection[] }>('sources/grant-directory', { scopeId: input.scopeId, grantTicket: ticket.ticketId }, signal, WRITE_TIMEOUT_MS)
    } : undefined,
    revokeDirectory: (input, signal) => call<unknown>('sources/revoke-directory', input, signal, WRITE_TIMEOUT_MS),
    listTasks: (scopeId, signal) => call<OperationsTask[]>('tasks/list', { scopeId }, signal),
    listDevices: signal => call<DeviceRosterEntry[]>('devices/list', {}, signal),
    listExperiments: (scopeId, signal) => call<EvolutionExperiment[]>('experiments/list', { scopeId }, signal),
    listDecisions: signal => call<OperationsDecision[]>('decisions/list', {}, signal),
    candidateOperation: (input, signal) => call<EvolutionExperiment>('experiments/candidate', input, signal, WRITE_TIMEOUT_MS),
    controlRuntime: (input, signal) => call<OperationRuntime>('runtime/control', input, signal, WRITE_TIMEOUT_MS),
    health: signal => call<OperationsHealth>('ops/health', {}, signal),
    mentalModels: (input, signal) => call<{ items: OperationsMentalModel[] }>('mental-models/list', input, signal),
    contextFs: (input, signal) => call<Record<string, unknown>>('context/fs', input, signal),
    backup: options.backup ?? (signal => call<Record<string, unknown>>('ops/backup', {}, signal, WRITE_TIMEOUT_MS)),
    models: signal => call<OperationsModelsResult>('models', {}, signal),
    retireProvider: (input, signal) => call('models/retire', input, signal, WRITE_TIMEOUT_MS),
    evaluate: (input, signal) => call<OperationsEvaluationResult>('answer/evaluate', input, signal, EVALUATION_TIMEOUT_MS),
    assistantChat: (input, signal) => call<AssistantChatResult>('assistant/chat', input, signal, EVALUATION_TIMEOUT_MS),
    assistantConfirm: (input, signal) => call<{ result: unknown }>('assistant/confirm', input, signal, WRITE_TIMEOUT_MS),
  }
}

export function isPermissionError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : ''
  return /(?:NO_PERMISSION|FORBIDDEN|UNAUTHORIZED|UNAUTHENTICATED|ACCESS_DENIED)/u.test(code)
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}
