// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ContextWorkbench } from '../src-client/ContextWorkbench.tsx'
import { ContextKnowledge } from '../src-client/ContextKnowledge.tsx'
import type { ContextApi } from '../src-client/context-api.ts'
import type { ContextGraph, ContextMemory } from '../src-client/context-types.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const source = (id: string, content: string): ContextMemory['source'] => ({
  id, scopeId: 'p', content, kind: 'manual', actorRole: 'human', complete: true,
  recordedAt: 1, lineageId: 'lineage-' + id,
})
const revision = (number: number, content: string): ContextMemory => ({
  id: 'm1', revision: number, scopeId: 'p', content, kind: 'fact', layer: 'semantic',
  importance: 0.8, expiresAt: null, promotedFrom: null, lifecycle: 'active',
  epistemic: 'supported', sourceId: 's' + number, source: source('s' + number, 'evidence v' + number),
  recordedAt: number, validFrom: null, validTo: null, metadata: { revisionUnderTest: number },
})
const current = revision(2, 'current original')
const previous = revision(1, 'previous original')
const graphFixture: ContextGraph = {
  nodes: [
    { id: 'memory:m1', nativeId: 'm1', type: 'memory', label: 'Alpha memory', scopeId: 'p', layer: 'semantic' },
    { id: 'entity:b', type: 'entity', label: 'Beta entity', scopeId: 'p' },
    { id: 'memory:c', nativeId: 'c', type: 'memory', label: 'Gamma memory', scopeId: 'p', layer: 'semantic' },
  ],
  edges: [
    { id: 'ab', source: 'memory:m1', target: 'entity:b', type: 'mentions', quote: 'outgoing evidence' },
    { id: 'ca', source: 'memory:c', target: 'memory:m1', type: 'references', quote: 'backlink evidence quote' },
  ],
  stats: { nodeCount: 3, edgeCount: 2, truncated: false },
}
const documentFixture = { id: 'd1', scopeId: 'p', filename: 'runbook.md', mimeType: 'text/markdown', uploadedAt: 1, chunks: 2, metadata: { owner: 'operations' } }
const chunks = [
  { id: 'c1', scopeId: 'p', documentId: 'd1', content: 'first original chunk', chunkIndex: 0, metadata: { page: 1 } },
  { id: 'c2', scopeId: 'p', documentId: 'd1', content: 'second original chunk', chunkIndex: 1, metadata: { page: 2 } },
]

function apiFixture() {
  const listeners = new Set<() => void>()
  const api = {
    bootstrap: vi.fn(async () => ({
      displayName: 'agentOS context', scopes: [{ id: 'p', label: 'Project', count: 1, knowledgeCount: 1 }],
      defaultScope: 'p', sessionScope: 'p', features: { ontology: true, recall: true, capture: true },
      memoryLayers: ['working', 'episodic', 'semantic', 'procedural'], legacyScopeScanLimit: 1000, warnings: [],
    })),
    memories: vi.fn(async () => [current]),
    memory: vi.fn(async () => current),
    versions: vi.fn(async () => [current, previous]),
    entities: vi.fn(async () => []),
    graph: vi.fn(async (_scope: string, options?: { rootId?: string }) => {
      if (!options?.rootId) return graphFixture
      return { ...graphFixture, nodes: graphFixture.nodes.filter(node => node.id === options.rootId || node.id === 'entity:b'), edges: graphFixture.edges.filter(edge => edge.id === 'ab') }
    }),
    schema: vi.fn(async () => ({ version: 1, memoryLayers: [], types: [], relations: [] })),
    changes: vi.fn(async () => []),
    documents: vi.fn(async () => [documentFixture]),
    documentChunks: vi.fn(async () => ({ document: documentFixture, chunks })),
    searchDocuments: vi.fn(async () => []),
    reviseMemory: vi.fn(),
    saveMemory: vi.fn(),
    createRelation: vi.fn(),
    subscribe: (listener: () => void) => (listeners.add(listener), () => listeners.delete(listener)),
    getRevision: () => 0,
    refresh: () => { for (const listener of listeners) listener() },
    dispose: () => listeners.clear(),
  }
  return api as unknown as ContextApi
}

let root: Root | null = null
beforeEach(() => { window.localStorage.clear(); window.localStorage.setItem('agentos-context.graph-dimension-v2', '2d') })
afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ''
  window.localStorage.clear()
})
async function render(node: React.ReactNode) {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => { root?.render(node); await Promise.resolve(); await Promise.resolve() })
  return host
}
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); await Promise.resolve() }) }
function button(host: ParentNode, label: string) {
  const found = [...host.querySelectorAll('button')].find(item => item.textContent === label)
  if (!found) throw new Error('missing button: ' + label)
  return found as HTMLButtonElement
}
function setValue(element: Element, value: string) {
  const input = element as HTMLInputElement | HTMLSelectElement
  const prototype = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
}

describe('knowledge workbench source and graph exploration', () => {
  it('selects memory revisions without replacing the current edit target', async () => {
    const api = apiFixture()
    const host = await render(<ContextWorkbench api={api} onClose={() => {}} />)
    const opener = [...host.querySelectorAll('button')].find(item => item.textContent?.includes('current original'))!
    await act(async () => { opener.click() })
    await flush()
    const preview = () => host.querySelector('[data-memory-preview]')!
    expect(preview().getAttribute('data-revision')).toBe('2')
    expect(preview().textContent).toContain('current original')
    expect(host.querySelector('[data-source-evidence]')?.textContent).toContain('evidence v2')
    const metadata = host.querySelector('.metadataDisclosure, [class*="metadataDisclosure"]') as HTMLDetailsElement
    expect(metadata.open).toBe(false)
    await act(async () => { metadata.querySelector('summary')!.click() })
    expect(metadata.textContent).toContain('revisionUnderTest')
    const select = host.querySelector('select[aria-label="选择预览修订"]')!
    await act(async () => { setValue(select, '1') })
    expect(preview().getAttribute('data-revision')).toBe('1')
    expect(preview().textContent).toContain('previous original')
    expect(preview().textContent).not.toContain('current original')
    expect(host.textContent).toContain('编辑与审核仍以当前修订为准')
    await act(async () => { setValue(select, '2') })
    expect(preview().textContent).toContain('current original')
    expect(api.reviseMemory).not.toHaveBeenCalled()
  })

  it('shows directed links, opens edge evidence and switches local/global RPC projections', async () => {
    const api = apiFixture()
    const host = await render(<ContextWorkbench api={api} onClose={() => {}} />)
    await act(async () => { button(host, '图谱').click() })
    await flush()
    const alpha = () => host.querySelector('[data-node-id="memory:m1"]') as SVGGElement
    alpha().focus()
    await act(async () => { alpha().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    await flush()
    expect(host.querySelector('[data-graph-links="outgoing"]')?.textContent).toContain('Beta entity')
    expect(host.querySelector('[data-graph-links="backlinks"]')?.textContent).toContain('Gamma memory')
    const graphRevision = host.querySelector('[aria-label="图谱详情"] select[aria-label="选择预览修订"]')!
    await act(async () => { setValue(graphRevision, '1') })
    expect(host.querySelector('[aria-label="图谱详情"] [data-memory-preview]')?.textContent).toContain('previous original')
    await act(async () => { setValue(graphRevision, '2') })
    expect(host.querySelector('[aria-label="图谱详情"] [data-memory-preview]')?.textContent).toContain('current original')
    await act(async () => { (host.querySelector('[data-edge-evidence="ca"]') as HTMLButtonElement).click() })
    await flush()
    expect(host.querySelector('[aria-label="图谱详情"]')?.textContent).toContain('backlink evidence quote')
    await act(async () => { alpha().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    await flush()
    await act(async () => { button(host, '当前节点局部图').click() })
    await flush()
    expect(api.graph).toHaveBeenLastCalledWith('p', expect.objectContaining({ rootId: 'memory:m1', depth: 2 }), expect.anything())
    expect(host.querySelector('[data-graph-scope="local"]')).not.toBeNull()
    await act(async () => { button(host, '全局图').click() })
    await flush()
    expect(api.graph).toHaveBeenLastCalledWith('p', expect.not.objectContaining({ rootId: expect.anything() }), expect.anything())
    expect(host.querySelector('[data-graph-scope="global"]')).not.toBeNull()
  })

  it('saves and reapplies filter and time UI state without writing graph facts', async () => {
    const api = apiFixture()
    const host = await render(<ContextWorkbench api={api} onClose={() => {}} />)
    await act(async () => { button(host, '图谱').click() })
    await flush()
    const filter = host.querySelector('input[aria-label="筛选图谱节点"]')!
    const known = host.querySelector('input[type="datetime-local"]') as HTMLInputElement
    await act(async () => { setValue(known, '2026-01-02T03:04') })
    await flush()
    await act(async () => { setValue(filter, 'Alpha') })
    const summary = [...host.querySelectorAll('summary')].find(item => item.textContent?.includes('已保存视图'))!
    await act(async () => { (summary as HTMLElement).click() })
    await act(async () => { setValue(host.querySelector('input[aria-label="视图名称"]')!, 'Release review') })
    await act(async () => { button(host, '保存当前视图').click() })
    expect(window.localStorage.getItem('agentos-context.graph-views-v1:agentos-context:all-scopes')).toContain('Release review')
    await act(async () => { setValue(filter, '') })
    await act(async () => { setValue(known, '') })
    await flush()
    expect((filter as HTMLInputElement).value).toBe('')
    expect(known.value).toBe('')
    const saved = host.querySelector('select[aria-label="已保存视图"]') as HTMLSelectElement
    const id = saved.options[1]!.value
    await act(async () => { setValue(saved, id) })
    await flush()
    expect((filter as HTMLInputElement).value).toBe('Alpha')
    expect(known.value).toBe('2026-01-02T03:04')
    expect(api.graph).toHaveBeenLastCalledWith('p', expect.objectContaining({ knownAt: Date.parse('2026-01-02T03:04') }), expect.anything())
    expect(host.textContent).toContain('已应用视图“Release review”')
    expect(api.saveMemory).not.toHaveBeenCalled()
    expect(api.createRelation).not.toHaveBeenCalled()
  })

  it('contains and restores keyboard focus at mobile width with overflow-safe responsive CSS', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    const api = apiFixture()
    const host = await render(<ContextWorkbench api={api} onClose={() => {}} />)
    const opener = [...host.querySelectorAll('button')].find(item => item.textContent?.includes('current original')) as HTMLButtonElement
    opener.focus()
    await act(async () => {
      opener.click()
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    })
    const dialog = host.querySelector('[aria-modal="true"][aria-label="记忆详情"]') as HTMLElement
    expect(dialog.contains(document.activeElement)).toBe(true)
    const focusable = () => [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled),select:not(:disabled),summary')]
    const first = focusable()[0]!
    const last = focusable().at(-1)!
    last.focus()
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })) })
    expect(document.activeElement).toBe(first)
    first.focus()
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true })) })
    expect(document.activeElement).toBe(last)
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(host.querySelector('[aria-label="记忆详情"]')).toBeNull()
    expect(document.activeElement).toBe(opener)
    const css = readFileSync('src-client/Context.module.css', 'utf8')
    expect(css).toContain('.graph svg { min-width: 0 !important;')
    expect(css).toContain('min-height: 44px !important')
    expect(css).toContain('@media (max-height: 620px)')
  })

  it('surfaces real graph permission failures without presenting empty data', async () => {
    const api = apiFixture()
    api.graph = vi.fn(async () => { throw new Error('FORBIDDEN: graph read denied by scope policy') })
    const host = await render(<ContextWorkbench api={api} onClose={() => {}} />)
    await act(async () => { button(host, '图谱').click() })
    await flush()
    const alert = host.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('FORBIDDEN: graph read denied by scope policy')
    expect(host.querySelector('[data-node-id]')).toBeNull()
    expect(button(alert!, '重试')).toBeDefined()
  })

  it('selects original knowledge chunks and folds document/chunk metadata', async () => {
    const api = apiFixture()
    const host = await render(<ContextKnowledge api={api} scopeId="p" />)
    await act(async () => { button(host, '查看分块').click() })
    await flush()
    const original = () => document.querySelector('[data-document-original]')!
    expect(original().getAttribute('data-document-original')).toBe('c1')
    expect(original().textContent).toBe('first original chunk')
    const select = document.querySelector('select[aria-label="原文分段"]')!
    await act(async () => { setValue(select, 'c2') })
    expect(original().getAttribute('data-document-original')).toBe('c2')
    expect(original().textContent).toBe('second original chunk')
    expect(document.querySelector('[data-source-evidence]')?.textContent).toContain('runbook.md')
    const metadata = document.querySelector('[role="dialog"] [class*="metadataDisclosure"]') as HTMLDetailsElement
    expect(metadata.open).toBe(false)
    await act(async () => { metadata.querySelector('summary')!.click() })
    expect(metadata.textContent).toContain('operations')
    expect(metadata.textContent).toContain('"page": 2')
  })
})
