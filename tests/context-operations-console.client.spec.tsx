// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OperationsConsole, OPERATIONS_NAVIGATION } from '../src-client/operations-console.tsx'
import type { ContextApi } from '../src-client/context-api.ts'
import type { OperationsConsoleApi, ProviderDto } from '../src-client/operations-api.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const scope = { id: 'local:test', label: 'Test', count: 1, knowledgeCount: 0 }
function contextApiFixture() {
  const listeners = new Set<() => void>()
  return {
    bootstrap: vi.fn(async () => ({ displayName: 'agentOS context', scopes: [scope], defaultScope: scope.id, sessionScope: scope.id, features: { ontology: true, recall: true, capture: true }, memoryLayers: ['semantic'], legacyScopeScanLimit: 1000, warnings: [] })),
    getRevision: vi.fn(() => 0),
    subscribe: vi.fn((listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) }),
    refresh: vi.fn(() => { for (const listener of listeners) listener() }),
    dispose: vi.fn(() => listeners.clear()),
    graph: vi.fn(async () => ({ nodes: [], edges: [], stats: { nodeCount: 0, edgeCount: 0, truncated: false } })),
    memories: vi.fn(async () => []),
    versions: vi.fn(async () => []),
    entities: vi.fn(async () => []),
    changes: vi.fn(async () => []),
    documents: vi.fn(async () => []),
    documentChunks: vi.fn(async () => ({ document: null, chunks: [] })),
    searchDocuments: vi.fn(async () => []),
    schema: vi.fn(async () => ({ version: 1, memoryLayers: [], types: [], relations: [] })),
    saveMemory: vi.fn(),
    reviseMemory: vi.fn(),
    createRelation: vi.fn(),
  } as unknown as ContextApi
}
function providerFixture(): ProviderDto {
  return {
    id: 'local', kind: 'local', label: 'Local model', capabilities: ['llm'], status: 'active',
    destination: { kind: 'local', canonical_uri: '', account: '', project: '', region: '' },
    health: { status: 'healthy', checkedAt: 1, latencyMs: 2, version: '1.0.0', error: null },
    retirement: null,
    models: [{ id: 'local-v1', version: '1.0.0', versionPinned: true, capabilities: ['llm'] }],
  }
}
function operationsApiFixture() {
  let runtime = { state: 'Running' as const, revision: 1, updatedAt: 1 }
  const provider = providerFixture()
  const controlCalls: Array<{ action: string; expectedRevision: number }> = []
  const retireCalls: Array<{ id: string; reason: string }> = []
  const candidateCalls: Array<Record<string, unknown>> = []
  const directoryCalls: Array<Record<string, unknown>> = []
  const revokeCalls: Array<Record<string, unknown>> = []
  let directoryGranted = false
  let directoryStatus = 'unauthorized'
  let experiment = { id: 'exp:1', name: 'candidate:v1', revision: 2, updatedAt: 1, baseline: { id: 'kg', label: 'kg', metrics: { score: 0.7 } }, candidates: [{ id: 'candidate:v1', label: 'candidate:v1', artifactDigest: 'abc', metrics: { score: 0.8 } }], evaluation: { outcome: 'success', effectSize: 0.25, confidenceIntervalLower: 0.1, confidenceIntervalUpper: 0.4, productReleaseEvidence: true, taskCount: 8 }, rollout: { status: 'ready', percentage: 25, sampleCount: 8, candidateId: 'candidate:v1' } }
  return {
    getRuntime: vi.fn(async () => runtime),
    controlRuntime: vi.fn(async ({ action, expectedRevision }) => {
      controlCalls.push({ action, expectedRevision })
      if (expectedRevision !== runtime.revision) throw Object.assign(new Error('stale'), { code: 'VERSION_CONFLICT' })
      runtime = { state: action === 'pause' ? 'Paused' : action === 'safeStop' ? 'SafeStopped' : 'Running', revision: runtime.revision + 1, updatedAt: runtime.updatedAt + 1 }
      return runtime
    }),
    health: vi.fn(async () => ({ status: 'healthy', storage: 'sqlite', scopes: 1, memories: 1, knowledgeDocuments: 0 })),
    listSources: vi.fn(async () => [{ id: 'source:1', type: 'file', scope: 'local:test', mode: 'manual', status: 'active', location: '/tmp/authorized-source', pollIntervalMs: null, updatedAt: '2026-01-01T00:00:00.000Z' }]),
    listDirectoryRecommendations: vi.fn(async () => ({ items: [
      { id: 'documents', label: '文稿', path: '/tmp/home/Documents', exists: true, selected: directoryStatus === 'unauthorized', granted: directoryGranted, sourceId: directoryGranted ? 'source:documents' : null, status: directoryStatus, access: 'read-only', allowCloudUpload: false },
      { id: 'desktop', label: '桌面', path: '/tmp/home/Desktop', exists: true, selected: false, granted: false, sourceId: null, status: 'unauthorized', access: 'read-only', allowCloudUpload: false },
    ], excludedDefaults: ['.ssh', '.env*'], access: 'read-only', allowCloudUpload: false })),
    grantDirectories: vi.fn(async input => { directoryCalls.push(input); directoryGranted = true; directoryStatus = 'active'; return { items: [{ id: 'source:documents' }] } }),
    revokeDirectory: vi.fn(async input => { revokeCalls.push(input); directoryGranted = false; directoryStatus = 'revoked'; return { source: { status: 'revoked' } } }),
    listTasks: vi.fn(async () => [{ id: 'job:1', title: 'source:1', status: 'succeeded', scopeId: 'local:test', updatedAt: 1, detail: 'inserted=1' }]),
    listDevices: vi.fn(async () => [{ deviceId: 'device:local', deviceGeneration: 1, scope: 'local:test', status: 'active', signingPublicKey: 'sign', encryptionPublicKey: 'enc', addedAt: 1, revokedAt: null }]),
    listExperiments: vi.fn(async () => [experiment]),
    candidateOperation: vi.fn(async input => { candidateCalls.push(input); if (input.expectedRevision !== experiment.revision) throw Object.assign(new Error('stale'), { code: 'VERSION_CONFLICT' }); const status = input.action === 'pauseRollout' ? 'paused' : input.action === 'rollback' ? 'rolledBack' : input.action === 'promote' ? 'promoted' : 'canary'; experiment = { ...experiment, revision: experiment.revision + 1, rollout: { ...experiment.rollout, status } }; return experiment }),
    listDecisions: vi.fn(async () => [{ id: 'decision:1', title: 'promote candidate:v1', status: 'approved', createdAt: 1, decidedAt: 1, reason: 'verified', actor: 'tester' }]),
    models: vi.fn(async () => ({ items: [{ providerId: 'local', modelId: 'local-v1' }], providers: [provider] })),
    retireProvider: vi.fn(async input => { retireCalls.push(input); provider.status = 'retired'; provider.retirement = { state: 'retired', reason: input.reason, startedAt: 2, finishedAt: 2 }; return provider }),
    assistantChat: vi.fn(async () => ({ reply: '系统当前 Running。', actions: [{ tool: 'runtime_get', args: {}, result: { state: 'Running' } }], proposals: [{ id: 'p1', tool: 'memory_save', args: { content: '测试记忆' }, risk: 'write', description: '记住一条新记忆（生成待核对候选）' }], model: 'test-model' })),
    assistantConfirm: vi.fn(async () => ({ result: { ok: true } })),
    get controlCalls() { return controlCalls },
    get retireCalls() { return retireCalls },
    get candidateCalls() { return candidateCalls },
    get directoryCalls() { return directoryCalls },
    get revokeCalls() { return revokeCalls },
  } as unknown as OperationsConsoleApi & { controlCalls: Array<{ action: string; expectedRevision: number }>, retireCalls: Array<{ id: string; reason: string }>, directoryCalls: Array<Record<string, unknown>>, revokeCalls: Array<Record<string, unknown>> }
}

let root: Root | null = null
beforeEach(() => { window.localStorage.clear() })
afterEach(async () => {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  if (root) await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ''
  window.localStorage.clear()
})
async function renderConsole(operationsApi?: OperationsConsoleApi) {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => { root?.render(<OperationsConsole contextApi={contextApiFixture()} operationsApi={operationsApi} />) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); await Promise.resolve() })
  return host
}
function button(host: ParentNode, label: string) {
  const found = [...host.querySelectorAll('button')].find(item => item.textContent === label)
  if (!found) throw new Error('missing button: ' + label)
  return found as HTMLButtonElement
}
function click(element: Element) { return act(async () => { (element as HTMLElement).click() }) }
function setValue(element: Element, value: string) {
  const input = element as HTMLInputElement | HTMLSelectElement
  const prototype = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
}

describe('operations console', () => {
  it('renders all 12 navigation entries and honest unconnected states', async () => {
    const host = await renderConsole()
    expect(OPERATIONS_NAVIGATION).toHaveLength(12)
    expect(host.querySelectorAll('.ops-nav-link')).toHaveLength(12)
    expect(host.textContent).toContain('运行状态未接入')
    await click(host.querySelector('.ops-runtime-trigger')!)
    expect(host.textContent).toContain('需要 getRuntime 与 controlRuntime')
    await click(host.querySelector('.ops-runtime-trigger')!)
    for (const item of OPERATIONS_NAVIGATION) {
      await click(host.querySelector('a[href="#operations/' + item.id + '"]')!)
      expect(host.textContent).toContain(item.label)
    }
    expect(host.textContent).not.toContain('EXP-241')
  })

  it('performs pause, safe stop and resume only after confirmed server revisions', async () => {
    const api = operationsApiFixture()
    const host = await renderConsole(api)
    const openRuntimeMenu = () => click(host.querySelector('.ops-runtime-trigger')!)
    await openRuntimeMenu()
    await click(button(host, '全局暂停'))
    await click(button(host, '确认全局暂停'))
    expect(host.textContent).toContain('Paused')
    await openRuntimeMenu()
    await click(button(host, '安全停止'))
    await act(async () => { setValue(host.querySelector('#ops-control-confirmation')!, '安全停止') })
    await click(button(host, '确认安全停止'))
    expect(host.textContent).toContain('SafeStopped')
    await openRuntimeMenu()
    await click(button(host, '恢复运行'))
    await click(button(host, '确认恢复运行'))
    expect(host.textContent).toContain('Running')
    expect(api.controlCalls.map(call => call.expectedRevision)).toEqual([1, 2, 3])
  })

  it('opens command palette and completes onboarding without adding navigation items', async () => {
    const host = await renderConsole(operationsApiFixture())
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true })) })
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('命令面板')
    await act(async () => { setValue(host.querySelector('#ops-command-input')!, '模型') })
    await click(host.querySelector('#command-page-models')!)
    expect(host.textContent).toContain('模型网关')
    await click(host.querySelector('.ops-onboarding-button')!)
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('Onboarding')
    await click(button(host, '下一步'))
    await click(button(host, '下一步'))
    await click(button(host, '下一步'))
    await click(button(host, '完成引导'))
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(host.querySelectorAll('.ops-nav-link')).toHaveLength(12)
  })

  it('assistant page sends a message, renders the reply and confirms a write proposal', async () => {
    const api = operationsApiFixture()
    const host = await renderConsole(api)
    await click(host.querySelector('a[href="#operations/assistant"]')!)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(host.querySelector('.ops-assistant-panel')).toBeTruthy()
    const input = host.querySelector('.ops-assistant-input input') as HTMLInputElement
    setValue(input, '系统状态如何？')
    await click(button(host, '发送'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(api.assistantChat).toHaveBeenCalled()
    expect(host.textContent).toContain('系统当前 Running')
    expect(host.querySelector('.ops-assistant-proposal')).toBeTruthy()
    await click(button(host, '确认执行'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(api.assistantConfirm).toHaveBeenCalled()
    expect(host.textContent).toContain('已执行')
  })

  it('assistant destructive proposal requires the confirmation word', async () => {
    const api = operationsApiFixture()
    ;(api.assistantChat as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ reply: '建议删除该文档。', actions: [], proposals: [{ id: 'p2', tool: 'document_delete', args: { id: 'doc:1' }, risk: 'destructive', confirmation: '删除文档', description: '删除知识库文档（需确认）' }], model: 'test-model' })
    const host = await renderConsole(api)
    await click(host.querySelector('a[href="#operations/assistant"]')!)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    setValue(host.querySelector('.ops-assistant-input input') as HTMLInputElement, '删除文档1')
    await click(button(host, '发送'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    const confirmBtn = button(host, '确认执行')
    expect(confirmBtn.disabled).toBe(true)
    setValue(host.querySelector('#ops-assistant-confirm') as HTMLInputElement, '删除文档')
    expect(button(host, '确认执行').disabled).toBe(false)
    await click(button(host, '确认执行'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(api.assistantConfirm).toHaveBeenCalledWith(expect.objectContaining({ confirmation: '删除文档' }))
  })

  it('grants and revokes only explicitly confirmed recommended directories', async () => {
    const api = operationsApiFixture()
    const host = await renderConsole(api)
    await click(host.querySelector('.ops-onboarding-button')!)
    await click(button(host, '下一步')); await click(button(host, '下一步')); await click(button(host, '下一步'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); await Promise.resolve() })
    expect((host.querySelector('#directory-documents') as HTMLInputElement).checked).toBe(true)
    expect((host.querySelector('#directory-desktop') as HTMLInputElement).checked).toBe(false)
    await click(button(host, '授权选中目录'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); await Promise.resolve() })
    expect(api.directoryCalls).toEqual([{ scopeId: 'local:test', directoryIds: ['documents'] }])
    expect(host.textContent).toContain('已授权')
    await click(button(host, '撤权'))
    await click(button(host, '确认撤权'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); await Promise.resolve() })
    expect(api.revokeCalls).toEqual([{ scopeId: 'local:test', sourceId: 'source:documents' }])
    expect(host.textContent).toContain('已撤权')
  })

  it('shows real source connections, scheduled tasks and device roster entries', async () => {
    const api = operationsApiFixture()
    const host = await renderConsole(api)
    await click(host.querySelector('a[href="#operations/sources"]')!)
    expect(host.textContent).toContain('/tmp/authorized-source')
    expect(host.textContent).toContain('真实 SourceRegistry')
    await click(host.querySelector('a[href="#operations/tasks"]')!)
    expect(host.textContent).toContain('source:1')
    expect(host.textContent).toContain('inserted=1')
    await click(host.querySelector('a[href="#operations/settings"]')!)
    expect(host.textContent).toContain('device:local')
  })

  it('shows real experiment and decision DTOs without enabling unsafe writes', async () => {
    const api = operationsApiFixture()
    const host = await renderConsole(api)
    await click(host.querySelector('a[href="#operations/experiments"]')!)
    expect(host.textContent).toContain('candidate:v1')
    expect(host.textContent).toContain('ready')
    expect(host.textContent).toContain('Effect size')
    expect(host.textContent).toContain('25%')
    expect(host.textContent).toContain('success')
    await click(host.querySelector('a[href="#operations/decisions"]')!)
    expect(host.textContent).toContain('promote candidate:v1')
    expect(host.textContent).toContain('verified')
  })

  it('executes a candidate operation and refreshes the returned experiment state', async () => {
    const api = operationsApiFixture()
    const host = await renderConsole(api)
    await click(host.querySelector('a[href="#operations/experiments"]')!)
    await click(button(host, '开始灰度'))
    await act(async () => { setValue(host.querySelector('#ops-candidate-reason')!, 'start canary') })
    await click(button(host, '确认候选操作'))
    expect(api.candidateCalls).toHaveLength(1)
    expect(api.candidateCalls[0]).toMatchObject({ experimentId: 'exp:1', candidateId: 'candidate:v1', action: 'startRollout', expectedRevision: 2, reason: 'start canary' })
    expect(host.textContent).toContain('canary')
  })

  it('shows real model DTOs and calls models/retire after confirmation', async () => {
    const api = operationsApiFixture()
    const host = await renderConsole(api)
    await click(host.querySelector('a[href="#operations/models"]')!)
    expect(host.textContent).toContain('Local model')
    expect(host.textContent).toContain('local-v1')
    await click(button(host, '退役提供商'))
    await act(async () => { setValue(host.querySelector('#ops-provider-reason')!, 'retire for test') })
    await click(button(host, '确认退役'))
    expect(api.retireCalls).toEqual([{ id: 'local', reason: 'retire for test' }])
  })
})
