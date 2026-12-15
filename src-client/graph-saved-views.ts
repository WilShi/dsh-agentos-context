import type { MemoryLayer } from './context-types.ts'

export interface GraphViewState {
  rootId: string
  depth: number
  pending: boolean
  known: string
  valid: string
  query: string
  nodeType: string
  edgeType: string
  origin: 'all' | 'current' | 'legacy'
  nodeScope: string
  layer: MemoryLayer | null
  dimension: '2d' | '3d'
  layoutMode: 'community' | 'structure' | 'timeline'
}

export interface SavedGraphView {
  id: string
  name: string
  state: GraphViewState
}

export type GraphViewStorage = Pick<Storage, 'getItem' | 'setItem'>

const storageKey = (scopeId: string) => 'agentos-context.graph-views-v1:' + scopeId
const text = (value: unknown) => typeof value === 'string' ? value : ''
const bool = (value: unknown) => value === true
const layers = new Set<MemoryLayer>(['working', 'episodic', 'semantic', 'procedural'])

/** Treat localStorage as untrusted input and retain UI state only. */
export function parseGraphViews(serialized: string | null): SavedGraphView[] {
  if (!serialized) return []
  try {
    const input: unknown = JSON.parse(serialized)
    if (!Array.isArray(input)) return []
    return input.flatMap((candidate): SavedGraphView[] => {
      if (!candidate || typeof candidate !== 'object') return []
      const value = candidate as Record<string, unknown>
      const raw = value.state
      if (!raw || typeof raw !== 'object') return []
      const state = raw as Record<string, unknown>
      const id = text(value.id).slice(0, 160)
      const name = text(value.name).trim().slice(0, 80)
      if (!id || !name) return []
      const origin = state.origin === 'current' || state.origin === 'legacy' ? state.origin : 'all'
      const layer = typeof state.layer === 'string' && layers.has(state.layer as MemoryLayer)
        ? state.layer as MemoryLayer
        : null
      const depth = typeof state.depth === 'number' && Number.isFinite(state.depth)
        ? Math.min(3, Math.max(1, Math.floor(state.depth)))
        : 2
      return [{
        id,
        name,
        state: {
          rootId: text(state.rootId),
          depth,
          pending: bool(state.pending),
          known: text(state.known),
          valid: text(state.valid),
          query: text(state.query),
          nodeType: text(state.nodeType) || 'all',
          edgeType: text(state.edgeType) || 'all',
          origin,
          nodeScope: text(state.nodeScope) || 'all',
          layer,
          dimension: state.dimension === '3d' ? '3d' : '2d',
          layoutMode: state.layoutMode === 'structure' || state.layoutMode === 'timeline' ? state.layoutMode : 'community',
        },
      }]
    }).slice(0, 20)
  } catch {
    return []
  }
}

export function loadGraphViews(storage: GraphViewStorage, scopeId: string): SavedGraphView[] {
  try {
    return parseGraphViews(storage.getItem(storageKey(scopeId)))
  } catch {
    return []
  }
}

export function storeGraphViews(
  storage: GraphViewStorage,
  scopeId: string,
  views: readonly SavedGraphView[],
): boolean {
  try {
    storage.setItem(storageKey(scopeId), JSON.stringify(views.slice(0, 20)))
    return true
  } catch {
    return false
  }
}

export function upsertGraphView(
  views: readonly SavedGraphView[],
  view: SavedGraphView,
): SavedGraphView[] {
  const name = view.name.trim()
  if (!name) return [...views]
  const normalized = { ...view, name: name.slice(0, 80) }
  return [normalized, ...views.filter(item => item.id !== view.id && item.name !== normalized.name)].slice(0, 20)
}
