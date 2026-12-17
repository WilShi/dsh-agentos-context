import { useCallback, useEffect, useRef, useState } from 'react'
import type { ContextApi } from './context-api.ts'
import type { ContextMemory } from './context-types.ts'
import type { SourceRecord } from './operations-api.ts'

export type ResourcePhase = 'loading' | 'ready' | 'error' | 'unconnected'

export interface OperationsResource<T> {
  phase: ResourcePhase
  data: T | undefined
  error: unknown
  reload: () => void
  setData: (value: T) => void
}

/** Abortable, keyed resource read. Undefined loaders are an explicit integration state. */
export function useOperationsResource<T>(
  key: string,
  loader: ((signal: AbortSignal) => Promise<T>) | undefined,
  enabled = true,
): OperationsResource<T> {
  const loaderRef = useRef(loader)
  loaderRef.current = loader
  const [generation, setGeneration] = useState(0)
  const [state, setState] = useState<{ key: string; phase: ResourcePhase; data?: T; error?: unknown }>({
    key: '', phase: loader && enabled ? 'loading' : 'unconnected',
  })
  const reload = useCallback(() => setGeneration(value => value + 1), [])
  useEffect(() => {
    if (!enabled || !loaderRef.current) {
      setState({ key, phase: 'unconnected' })
      return
    }
    const controller = new AbortController()
    setState({ key, phase: 'loading' })
    loaderRef.current(controller.signal).then(
      data => {
        if (!controller.signal.aborted) setState({ key, phase: 'ready', data })
      },
      error => {
        if (!controller.signal.aborted) setState({ key, phase: 'error', error })
      },
    )
    return () => controller.abort(new DOMException('Superseded', 'AbortError'))
  }, [key, generation, enabled])
  return {
    phase: state.key === key ? state.phase : (loader && enabled ? 'loading' : 'unconnected'),
    data: state.key === key ? state.data : undefined,
    error: state.key === key ? state.error : undefined,
    reload,
    setData: (data: T) => setState({ key, phase: 'ready', data }),
  }
}

export function useContextRevision(api: ContextApi): number {
  const [revision, setRevision] = useState(() => api.getRevision())
  useEffect(() => api.subscribe(() => setRevision(api.getRevision())), [api])
  return revision
}

export function recordsFromMemories(memories: ContextMemory[]): SourceRecord[] {
  const records = new Map<string, SourceRecord & { memoryIds: string[] }>()
  for (const memory of memories) {
    const source = memory.source
    if (!source) continue
    const current = records.get(source.id)
    if (current) current.memoryIds.push(memory.id)
    else records.set(source.id, { ...source, memoryIds: [memory.id] })
  }
  return [...records.values()].sort((left, right) =>
    (right.recordedAt ?? 0) - (left.recordedAt ?? 0) || left.id.localeCompare(right.id))
}

export function formatOperationsTime(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '时间未提供'
  const diff = Date.now() - value
  if (diff >= 0) {
    if (diff < 60_000) return '刚刚'
    if (diff < 3_600_000) return Math.floor(diff / 60_000) + ' 分钟前'
    if (diff < 86_400_000) return Math.floor(diff / 3_600_000) + ' 小时前'
    if (diff < 7 * 86_400_000) return Math.floor(diff / 86_400_000) + ' 天前'
  }
  return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(value))
}

export function formatOperationsTimeAbsolute(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '时间未提供'
  return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(value))
}

export function formatDuration(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '手动'
  if (ms < 60_000) return Math.round(ms / 1000) + ' 秒'
  if (ms < 3_600_000) return Math.round(ms / 60_000) + ' 分钟'
  if (ms < 86_400_000) return Math.round(ms / 3_600_000) + ' 小时'
  return Math.round(ms / 86_400_000) + ' 天'
}

export function formatMetric(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未提供'
  if (Number.isInteger(value)) return String(value)
  return value.toFixed(3).replace(/0+$/u, '').replace(/\.$/u, '')
}

export function metricEntries(metrics: Record<string, unknown>): Array<[string, number]> {
  return Object.entries(metrics).filter((entry): entry is [string, number] =>
    typeof entry[1] === 'number' && Number.isFinite(entry[1]))
}
