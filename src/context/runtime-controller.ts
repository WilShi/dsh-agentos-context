export type RuntimeState = 'Running' | 'Paused' | 'SafeStopped'
export type RuntimeAction = 'pause' | 'safeStop' | 'resume'

export interface RuntimeSnapshot {
  state: RuntimeState
  revision: number
  updatedAt: number
}

export interface RuntimeComponent {
  pause(): void | Promise<void>
  resume(): void | Promise<void>
  stop?(): void | Promise<void>
}

export interface RuntimePersistenceDatabase {
  get(sql: string, ...params: unknown[]): any
}

export interface RuntimeControllerOptions {
  now?: () => number
  initialState?: RuntimeState
  database?: RuntimePersistenceDatabase
  persist?: (snapshot: RuntimeSnapshot) => void | Promise<void>
}

export class RuntimeError extends Error {
  readonly code: string
  constructor(code: string, message: string) { super(message); this.name = 'RuntimeError'; this.code = code }
}

export class RuntimeController {
  private state: RuntimeState
  private revision = 1
  private updatedAt: number
  private hasPersistedState = false
  private readonly database?: RuntimePersistenceDatabase
  private readonly persist?: RuntimeControllerOptions['persist']
  private readonly components = new Set<RuntimeComponent>()
  private readonly listeners = new Set<(snapshot: RuntimeSnapshot) => void>()
  private closed = false
  private readonly now: () => number

  constructor(options: RuntimeControllerOptions = {}) {
    this.now = options.now ?? Date.now
    this.database = options.database
    this.persist = options.persist
    this.state = options.initialState ?? 'Running'
    this.updatedAt = this.now()
    const row = this.database?.get('SELECT state,revision,updated_at FROM ctx_runtime_state WHERE singleton=1')
    if (row && ['Running', 'Paused', 'SafeStopped'].includes(row.state)) {
      this.state = row.state as RuntimeState
      this.revision = Number(row.revision)
      this.updatedAt = Number(row.updated_at)
      this.hasPersistedState = true
    }
  }

  get shouldStart(): boolean { return !this.hasPersistedState || this.state === 'Running' }
  snapshot(): RuntimeSnapshot { return { state: this.state, revision: this.revision, updatedAt: this.updatedAt } }
  subscribe(listener: (snapshot: RuntimeSnapshot) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  register(component: RuntimeComponent): () => void { this.components.add(component); return () => this.components.delete(component) }

  private async notify(): Promise<void> {
    const snapshot = this.snapshot()
    for (const listener of this.listeners) listener(snapshot)
  }

  async markRunning(): Promise<RuntimeSnapshot> {
    if (this.closed) throw new RuntimeError('RUNTIME_CLOSED', 'The runtime controller is closed.')
    if (this.state === 'Running') {
      if (!this.hasPersistedState) {
        await this.persist?.(this.snapshot())
        this.hasPersistedState = true
      }
      return this.snapshot()
    }
    const next: RuntimeSnapshot = { state: 'Running', revision: this.revision + 1, updatedAt: this.now() }
    await this.persist?.(next)
    this.hasPersistedState = true
    this.state = next.state
    this.revision = next.revision
    this.updatedAt = next.updatedAt
    await this.notify()
    return this.snapshot()
  }

  async control(input: { action: RuntimeAction, expectedRevision: number, confirmation?: string }): Promise<RuntimeSnapshot> {
    if (this.closed) throw new RuntimeError('RUNTIME_CLOSED', 'The runtime controller is closed.')
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision !== this.revision) throw new RuntimeError('REVISION_CONFLICT', 'The runtime revision changed; reload before retrying.')
    const next: RuntimeState = input.action === 'pause' ? 'Paused' : input.action === 'safeStop' ? 'SafeStopped' : 'Running'
    if (input.action === 'pause' && this.state !== 'Running') throw new RuntimeError('INVALID_STATE_TRANSITION', 'Only Running can be paused.')
    if (input.action === 'safeStop' && this.state === 'SafeStopped') throw new RuntimeError('INVALID_STATE_TRANSITION', 'The runtime is already safely stopped.')
    if (input.action === 'resume' && this.state === 'Running') throw new RuntimeError('INVALID_STATE_TRANSITION', 'The runtime is already running.')
    if (input.action === 'safeStop' && input.confirmation !== '安全停止') throw new RuntimeError('CONFIRMATION_REQUIRED', 'Safe stop requires the explicit confirmation text.')
    const completed: RuntimeComponent[] = []
    try {
      for (const component of this.components) {
        if (input.action === 'resume') await component.resume()
        else {
          await component.pause()
          if (input.action === 'safeStop') await component.stop?.()
        }
        completed.push(component)
      }
      const nextSnapshot: RuntimeSnapshot = { state: next, revision: this.revision + 1, updatedAt: this.now() }
      await this.persist?.(nextSnapshot)
      this.hasPersistedState = true
      this.state = nextSnapshot.state
      this.revision = nextSnapshot.revision
      this.updatedAt = nextSnapshot.updatedAt
    } catch (error) {
      for (const component of completed.reverse()) {
        try { if (input.action === 'resume') await component.pause(); else await component.resume() } catch { /* preserve original failure */ }
      }
      throw error
    }
    await this.notify()
    return this.snapshot()
  }

  async close(): Promise<void> {
    if (this.closed) return
    if (this.state !== 'SafeStopped') await this.control({ action: 'safeStop', expectedRevision: this.revision, confirmation: '安全停止' })
    else for (const component of this.components) await component.pause()
    this.closed = true
    this.components.clear()
    this.listeners.clear()
  }
}

export function createRuntimeController(options: RuntimeControllerOptions = {}) { return new RuntimeController(options) }
