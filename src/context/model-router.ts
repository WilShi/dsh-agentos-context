import {
  createRpcEffectManifest,
  type RouteGrant,
  type RouteGrantAuthority,
  type RoutePolicy,
  type VerifiedPrincipal,
} from './authorization.ts'
import type { Destination, EffectManifest } from '../evidence/effect.ts'

export const PROVIDER_KINDS = ['local', 'self-hosted', 'saas', 'custom'] as const
export const PROVIDER_CAPABILITIES = ['llm', 'embedding', 'rerank', 'ocr', 'vision'] as const
export const PROVIDER_STATUSES = ['active', 'degraded', 'offline', 'retiring', 'retired'] as const

export type ProviderKind = typeof PROVIDER_KINDS[number]
export type ProviderCapability = typeof PROVIDER_CAPABILITIES[number]
export type ProviderStatus = typeof PROVIDER_STATUSES[number]

export interface ProviderModel {
  id: string
  version: string
  versionPinned: boolean
  capabilities: ProviderCapability[]
  contextWindow?: number
  modalities?: string[]
  lifecycle?: string
}

export interface ProviderHealth {
  status: 'unknown' | 'healthy' | 'degraded' | 'offline' | 'retiring' | 'retired'
  checkedAt: number | null
  latencyMs: number | null
  version: string | null
  error: string | null
}

export interface RetirementState {
  state: 'retiring' | 'retired' | 'failed'
  reason: string
  startedAt: number
  finishedAt?: number
  cleanup?: unknown
  error?: string
}

export interface ProviderDefinition {
  id: string
  kind: ProviderKind
  label: string
  capabilities: ProviderCapability[]
  models: ProviderModel[]
  destination: Destination
  status: ProviderStatus
  health: ProviderHealth
  retirement: RetirementState | null
  healthCheck?: (context: { destination: Destination, shadow: boolean }) => Promise<Partial<ProviderHealth>>
  shadow?: (input: Record<string, unknown>) => unknown | Promise<unknown>
  onRetire?: (input: { reason: string }) => unknown | Promise<unknown>
}

export type ProviderDto = Omit<ProviderDefinition, 'healthCheck' | 'shadow' | 'onRetire'>

export interface ProviderInput {
  id: string
  kind: ProviderKind
  label?: string
  capabilities: ProviderCapability[]
  destination: Destination
  models: Array<Omit<ProviderModel, 'capabilities'> & { capabilities?: ProviderCapability[] }>
  healthCheck?: ProviderDefinition['healthCheck']
  shadow?: ProviderDefinition['shadow']
  onRetire?: ProviderDefinition['onRetire']
}

export class ModelRouterError extends Error {
  readonly code: string
  readonly field?: string
  constructor(code: string, field?: string) {
    super(code)
    this.name = 'ModelRouterError'
    this.code = code
    if (field) this.field = field
  }
}

export type RoutePolicyInput = Omit<RoutePolicy, 'policy_id' | 'revocation_sequence'> & {
  policyId: string
  revocationSequence?: number
}

export interface ModelRouterOptions {
  registry?: ProviderRegistry
  authority?: RouteGrantAuthority
  now?: () => number
}

export interface RouteInput {
  providerId: string
  modelId: string
  capability: ProviderCapability
  principal: VerifiedPrincipal
  payload?: unknown
  destination?: Destination
  endpoint?: string
  manifest?: EffectManifest
  policyId?: string
  notAfter?: number
  nonce?: string
}

export interface RouteResult {
  provider: ProviderDto
  model: ProviderModel
  destination: Destination
  manifest: EffectManifest
  grant?: RouteGrant
  health: ProviderHealth
}

function fail(code: string, field?: string): never {
  throw new ModelRouterError(code, field)
}
function text(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > 512 || /[\u0000-\u001f]/u.test(value)) fail('MODEL_PROVIDER_INVALID', field)
  return value.normalize('NFC')
}
function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T
}
function publicDestination(destination: Destination): Destination {
  if (!destination || typeof destination !== 'object' || Array.isArray(destination)) fail('ROUTE_DESTINATION_FORBIDDEN', 'destination')
  return {
    kind: text(destination.kind, 'destination.kind') as Destination['kind'],
    canonical_uri: typeof destination.canonical_uri === 'string' ? destination.canonical_uri : '',
    account: typeof destination.account === 'string' ? destination.account : '',
    project: typeof destination.project === 'string' ? destination.project : '',
    region: typeof destination.region === 'string' ? destination.region : '',
  }
}
function publicProvider(provider: ProviderDefinition): ProviderDto {
  return {
    id: provider.id,
    kind: provider.kind,
    label: provider.label,
    capabilities: [...provider.capabilities],
    status: provider.status,
    health: clone(provider.health),
    destination: clone(provider.destination),
    models: provider.models.map(model => ({
      id: model.id,
      version: model.version,
      versionPinned: model.versionPinned === true,
      capabilities: [...model.capabilities],
      contextWindow: model.contextWindow,
      modalities: [...(model.modalities ?? ['text'])],
      lifecycle: model.lifecycle ?? 'stable',
    })),
    retirement: clone(provider.retirement),
  }
}

export class ProviderRegistry {
  private readonly providers = new Map<string, ProviderDefinition>()

  register(input: ProviderInput): ProviderDto {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('MODEL_PROVIDER_INVALID')
    const id = text(input.id, 'provider.id')
    if (this.providers.has(id)) fail('MODEL_PROVIDER_EXISTS', 'provider.id')
    const kind = text(input.kind, 'provider.kind') as ProviderKind
    if (!PROVIDER_KINDS.includes(kind)) fail('MODEL_PROVIDER_INVALID', 'provider.kind')
    const capabilities = [...new Set(input.capabilities ?? [])]
    if (!capabilities.length || capabilities.some(capability => !PROVIDER_CAPABILITIES.includes(capability))) fail('MODEL_PROVIDER_INVALID', 'capabilities')
    const models = input.models.map((model): ProviderModel => {
      const capabilitiesForModel = [...new Set(model.capabilities ?? capabilities)]
      if (!model.id || !model.version || !capabilitiesForModel.length || capabilitiesForModel.some(capability => !capabilities.includes(capability))) fail('MODEL_PROVIDER_INVALID', 'models')
      return {
        id: text(model.id, 'model.id'), version: text(model.version, 'model.version'),
        versionPinned: model.versionPinned === true,
        capabilities: capabilitiesForModel,
        contextWindow: model.contextWindow,
        modalities: model.modalities,
        lifecycle: model.lifecycle,
      }
    })
    if (!models.length) fail('MODEL_PROVIDER_INVALID', 'models')
    const provider: ProviderDefinition = {
      id, kind,
      label: text(input.label ?? id, 'provider.label'),
      capabilities,
      models,
      destination: publicDestination(input.destination),
      status: 'active',
      health: { status: 'unknown', checkedAt: null, latencyMs: null, version: null, error: null },
      retirement: null,
      healthCheck: input.healthCheck,
      shadow: input.shadow,
      onRetire: input.onRetire,
    }
    this.providers.set(id, provider)
    return publicProvider(provider)
  }

  get(id: string): ProviderDefinition {
    const provider = this.providers.get(text(id, 'provider.id'))
    if (!provider) fail('MODEL_PROVIDER_NOT_FOUND', 'provider.id')
    return provider
  }

  list(): ProviderDto[] { return [...this.providers.values()].map(publicProvider) }

  async healthCheck(id: string, options: { now?: number, shadow?: boolean } = {}): Promise<ProviderHealth> {
    const provider = this.get(id)
    const started = Date.now()
    if (provider.status === 'retiring' || provider.status === 'retired') {
      provider.health = { status: provider.status, checkedAt: options.now ?? started, latencyMs: null, version: null, error: 'PROVIDER_RETIRED' }
      return clone(provider.health)
    }
    try {
      const result: Partial<ProviderHealth> = typeof provider.healthCheck === 'function'
        ? await provider.healthCheck({ destination: clone(provider.destination), shadow: options.shadow === true })
        : { status: 'healthy', version: provider.models[0]?.version ?? null }
      const status = ['healthy', 'degraded', 'offline'].includes(result?.status ?? '') ? result.status as ProviderHealth['status'] : 'degraded'
      provider.health = {
        status,
        checkedAt: options.now ?? Date.now(),
        latencyMs: Number.isSafeInteger(result?.latencyMs) ? result.latencyMs as number : Date.now() - started,
        version: result?.version ?? provider.models[0]?.version ?? null,
        error: result?.error ?? null,
      }
    } catch (error) {
      provider.health = { status: 'offline', checkedAt: options.now ?? Date.now(), latencyMs: Date.now() - started, version: null, error: (error as { code?: string })?.code ?? 'HEALTH_CHECK_FAILED' }
    }
    return clone(provider.health)
  }

  async shadow(id: string, input: Record<string, unknown> = {}): Promise<unknown> {
    const provider = this.get(id)
    if (provider.status !== 'active') fail('MODEL_PROVIDER_RETIRED', 'provider.id')
    if (typeof provider.shadow !== 'function') return { status: 'not-configured', providerId: id }
    return provider.shadow(input)
  }

  async retire(id: string, input: { reason?: string, now?: number } = {}): Promise<ProviderDto> {
    const provider = this.get(id)
    if (provider.status === 'retired') return publicProvider(provider)
    provider.status = 'retiring'
    const startedAt = input.now ?? Date.now()
    provider.retirement = { state: 'retiring', reason: input.reason ?? 'user-requested', startedAt, cleanup: null }
    try {
      const cleanup = typeof provider.onRetire === 'function' ? await provider.onRetire({ reason: provider.retirement.reason }) : null
      provider.status = 'retired'
      provider.retirement = { ...provider.retirement, state: 'retired', finishedAt: input.now ?? Date.now(), cleanup: cleanup ?? null }
    } catch (error) {
      provider.retirement = { ...provider.retirement, state: 'failed', error: (error as { code?: string })?.code ?? 'RETIRE_FAILED' }
      throw error
    }
    return publicProvider(provider)
  }
}

export class ModelRouter {
  readonly registry: ProviderRegistry
  readonly authority?: RouteGrantAuthority
  readonly policies = new Map<string, RoutePolicy>()
  readonly now: () => number

  constructor(options: ModelRouterOptions = {}) {
    this.registry = options.registry ?? new ProviderRegistry()
    this.authority = options.authority
    this.now = options.now ?? Date.now
  }

  registerProvider(input: ProviderInput): ProviderDto { return this.registry.register(input) }
  listProviders(): ProviderDto[] { return this.registry.list() }
  async healthCheck(id: string): Promise<ProviderHealth> { return this.registry.healthCheck(id, { now: this.now() }) }
  async shadow(id: string, input: Record<string, unknown> = {}): Promise<unknown> { return this.registry.shadow(id, input) }

  async registerPolicy(input: RoutePolicyInput): Promise<RoutePolicy> {
    const policy: RoutePolicy = {
      ...input,
      policy_id: text(input.policyId, 'policyId'),
      provider: text(input.provider, 'provider'),
      revocation_sequence: input.revocationSequence ?? 1,
    }
    const registered = this.authority
      ? this.authority.renewPolicy
        ? await this.authority.renewPolicy({ ...policy } as Record<string, unknown>)
        : await this.authority.registerPolicy({ ...policy } as Record<string, unknown>)
      : policy
    this.policies.set(registered.policy_id, registered)
    return registered
  }

  async route(input: RouteInput): Promise<RouteResult> {
    const provider = this.registry.get(input.providerId)
    if (provider.status !== 'active') fail('MODEL_PROVIDER_RETIRED', 'provider.id')
    const capability = text(input.capability, 'capability') as ProviderCapability
    if (!provider.capabilities.includes(capability)) fail('MODEL_CAPABILITY_FORBIDDEN', 'capability')
    const model = provider.models.find(candidate => candidate.id === input.modelId)
    if (!model || !model.capabilities.includes(capability)) fail('MODEL_NOT_FOUND', 'modelId')
    if (!model.versionPinned) fail('MODEL_VERSION_UNPINNED', 'modelId')
    const health = await this.registry.healthCheck(provider.id, { now: this.now() })
    if (health.status === 'offline') fail('MODEL_PROVIDER_OFFLINE', 'provider.id')
    const destination = publicDestination(input.destination ?? provider.destination)
    const payload = input.payload ?? {}
    const endpoint = input.endpoint ?? 'answer/judge'
    const manifest = input.manifest ?? createRpcEffectManifest({ principal: input.principal, endpoint, payload, destination })
    if (['local', 'loopback', 'none'].includes(destination.kind)) return { provider: publicProvider(provider), model: clone(model), destination, manifest, health }
    if (!this.authority) fail('ROUTE_GRANT_REQUIRED', 'routeGrant')
    const policy = this.policies.get(input.policyId ?? '')
    if (!policy) fail('ROUTE_POLICY_REQUIRED', 'policyId')
    const grant = await this.authority.issueGrant({
      policyId: policy.policy_id, principal: input.principal, payload, manifest, destination,
      provider: provider.id, model: model.id, notAfter: input.notAfter, nonce: input.nonce,
    })
    return { provider: publicProvider(provider), model: clone(model), destination, manifest, grant, health }
  }

  listModels(): Array<ProviderModel & { providerId: string, providerKind: ProviderKind, providerStatus: ProviderStatus, health: ProviderHealth, destination: Destination }> {
    return this.listProviders().flatMap(provider => provider.models.map(model => ({
      providerId: provider.id, providerKind: provider.kind, providerStatus: provider.status,
      health: provider.health, destination: provider.destination, modelId: model.id, ...model,
    })))
  }

  async retireProvider(id: string, input: { reason?: string } = {}): Promise<ProviderDto> {
    return this.registry.retire(id, { ...input, now: this.now() })
  }
}

export function createModelRouter(options: ModelRouterOptions = {}): ModelRouter { return new ModelRouter(options) }
export function createProviderRegistry(): ProviderRegistry { return new ProviderRegistry() }
