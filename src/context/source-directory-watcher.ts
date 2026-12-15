import { watch } from 'node:fs'

export class SourceDirectoryWatcher {
  registry: any
  scheduler: any
  watchImpl: any
  debounceMs: number
  onError: (error: any) => void
  watchers = new Map<string, any>()
  timers = new Map<string, NodeJS.Timeout>()
  started = false
  constructor(options: any = {}) {
    if (!options.registry || !options.scheduler) throw new Error('registry and scheduler are required')
    this.registry = options.registry
    this.scheduler = options.scheduler
    this.watchImpl = options.watchImpl ?? watch
    this.debounceMs = options.debounceMs ?? 250
    this.onError = options.onError ?? (() => {})
    this.watchers = new Map()
    this.timers = new Map()
    this.started = false
  }
  start(options: { reconcile?: boolean } = {}) {
    if (this.started) return
    this.started = true
    const reconcile = options.reconcile !== false
    for (const source of this.registry.list()) {
      if (source.status === 'active' && source.type === 'file') this.watchSource(source.id, { reconcile })
    }
  }
  watchSource(sourceId: string, { reconcile = true }: { reconcile?: boolean } = {}) {
    if (!this.started || this.watchers.has(sourceId)) return
    let source
    try { source = this.registry.assertActive(sourceId) } catch { return }
    if (source.type !== 'file') return
    this.scheduler.setFrequency(sourceId, source.pollIntervalMs ?? 300_000, true)
    try {
      const watcher = this.watchImpl(source.config.root, { recursive: true }, () => this.markDirty(sourceId))
      watcher.on('error', (error: any) => { this.onError(error); this.unwatch(sourceId) })
      this.watchers.set(sourceId, watcher)
    } catch (error) {
      this.onError(Object.assign(new Error('Native directory watch is unavailable; periodic reconciliation remains active'), { code: 'WATCH_UNAVAILABLE', cause: error }))
    }
    if (reconcile) this.markDirty(sourceId)
  }
  markDirty(sourceId: string) {
    if (!this.started) return
    clearTimeout(this.timers.get(sourceId))
    this.timers.set(sourceId, setTimeout(() => {
      this.timers.delete(sourceId)
      try {
        const source = this.registry.assertActive(sourceId)
        const job = this.scheduler.schedule(sourceId, { runAt: 0, intervalMs: source.pollIntervalMs ?? 300_000, dedupe: true })
        if (!job.duplicate) void this.scheduler.runJob(job.id).catch(this.onError)
      } catch (error) { this.onError(error) }
    }, this.debounceMs))
    this.timers.get(sourceId)?.unref?.()
  }
  unwatch(sourceId: string) {
    clearTimeout(this.timers.get(sourceId)); this.timers.delete(sourceId)
    const watcher = this.watchers.get(sourceId)
    this.watchers.delete(sourceId)
    try { watcher?.close() } catch {}
  }
  stop() {
    this.started = false
    for (const sourceId of this.watchers.keys()) this.unwatch(sourceId)
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }
  async close() { this.stop() }
}
