export interface OperationsSettings {
  density: 'comfortable' | 'compact'
  reducedMotion: 'system' | 'reduce' | 'allow'
  refreshIntervalMs: 0 | 15000 | 30000 | 60000
  onboardingCompleted: boolean
}

export const DEFAULT_OPERATIONS_SETTINGS: Readonly<OperationsSettings> = Object.freeze({
  density: 'comfortable',
  reducedMotion: 'system',
  refreshIntervalMs: 30000,
  onboardingCompleted: false,
})

export interface OperationsSettingsStore {
  load(): Promise<OperationsSettings>
  save(settings: OperationsSettings): Promise<void>
}

export const OPERATIONS_SETTINGS_KEY = 'agentos.operations-console.settings.v1'

export function normalizeOperationsSettings(value: unknown): OperationsSettings {
  const input = typeof value === 'object' && value !== null ? value as Partial<OperationsSettings> : {}
  return {
    density: input.density === 'compact' ? 'compact' : 'comfortable',
    reducedMotion: input.reducedMotion === 'reduce' || input.reducedMotion === 'allow' ? input.reducedMotion : 'system',
    refreshIntervalMs: input.refreshIntervalMs === 0 || input.refreshIntervalMs === 15000 || input.refreshIntervalMs === 60000
      ? input.refreshIntervalMs
      : 30000,
    onboardingCompleted: input.onboardingCompleted === true,
  }
}

export function createBrowserOperationsSettingsStore(
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
): OperationsSettingsStore {
  const resolve = () => {
    if (storage) return storage
    if (typeof window === 'undefined' || !window.localStorage) {
      throw new Error('当前环境没有可用的设置存储')
    }
    return window.localStorage
  }
  return {
    async load() {
      const raw = resolve().getItem(OPERATIONS_SETTINGS_KEY)
      if (raw === null) return { ...DEFAULT_OPERATIONS_SETTINGS }
      try {
        return normalizeOperationsSettings(JSON.parse(raw))
      } catch {
        return { ...DEFAULT_OPERATIONS_SETTINGS }
      }
    },
    async save(settings) {
      resolve().setItem(OPERATIONS_SETTINGS_KEY, JSON.stringify(normalizeOperationsSettings(settings)))
    },
  }
}
