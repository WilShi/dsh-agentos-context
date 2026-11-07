import { forwardRef, useEffect, useImperativeHandle, useRef, useState, useSyncExternalStore } from 'react'
import { Button } from './ui-primitives.tsx'
import type { ConfigCardFace } from './ConfigCard.tsx'
import css from './ConfigCard.module.css'
import { t } from './i18n.ts'

export type RetrievalProvider = 'auto' | 'local' | 'openai' | 'gateway' | 'off'
export interface MemoryRetrievalSettingsState {
  dirty: boolean
  busy: boolean
  valid: boolean
  provider: RetrievalProvider
}
export interface MemoryRetrievalSettingsHandle {
  save: () => Promise<boolean>
}

type Props = {
  scope: ConfigCardFace['scope']
  disabled?: boolean
  modelsCacheDir?: string
  onStateChange?: (state: MemoryRetrievalSettingsState) => void
}

export const MemoryRetrievalSettings = forwardRef<MemoryRetrievalSettingsHandle, Props>(function MemoryRetrievalSettings({ scope, disabled = false, modelsCacheDir, onStateChange }, ref) {
  const snapshot = useSyncExternalStore(listener => scope.subscribe(listener), () => scope.getSnapshot())
  const value = snapshot.value ?? {}
  const hasSettingsCacheDir = value.localEmbeddingCacheDir !== undefined
  const initialCacheDir = useRef('')
  const cacheDirFallbackReady = useRef(false)
  if (!cacheDirFallbackReady.current && (hasSettingsCacheDir || modelsCacheDir !== undefined)) {
    initialCacheDir.current = hasSettingsCacheDir ? String(value.localEmbeddingCacheDir) : modelsCacheDir!
    cacheDirFallbackReady.current = true
  }
  const [cacheDirSaved, setCacheDirSaved] = useState(false)
  const currentCacheDir = cacheDirSaved
    ? String(value.localEmbeddingCacheDir ?? '')
    : hasSettingsCacheDir
      ? String(value.localEmbeddingCacheDir)
      : initialCacheDir.current
  const current = {
    provider: (value.embeddingProvider ?? 'auto') as RetrievalProvider,
    baseUrl: String(value.embeddingBaseUrl ?? ''),
    localModel: String(value.localEmbeddingModel ?? 'Xenova/multilingual-e5-small'),
    cacheDir: currentCacheDir,
    allowRemote: value.allowRemoteModels === true,
    allowDownloads: value.allowModelDownloads === true,
    tokenBudget: Number(value.recallTokenBudget ?? 1600),
    itemChars: Number(value.recallItemMaxChars ?? 600),
  }
  const [provider, setProvider] = useState<RetrievalProvider>(current.provider)
  const [baseUrl, setBaseUrl] = useState(current.baseUrl)
  const [localModel, setLocalModel] = useState(current.localModel)
  const [cacheDir, setCacheDir] = useState(current.cacheDir)
  const [allowRemote, setAllowRemote] = useState(current.allowRemote)
  const [allowDownloads, setAllowDownloads] = useState(current.allowDownloads)
  const [tokenBudget, setTokenBudget] = useState(String(current.tokenBudget))
  const [itemChars, setItemChars] = useState(String(current.itemChars))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { setProvider(current.provider) }, [current.provider])
  useEffect(() => { setBaseUrl(current.baseUrl) }, [current.baseUrl])
  useEffect(() => { setLocalModel(current.localModel) }, [current.localModel])
  useEffect(() => { setCacheDir(current.cacheDir) }, [current.cacheDir])
  useEffect(() => { setAllowRemote(current.allowRemote) }, [current.allowRemote])
  useEffect(() => { setAllowDownloads(current.allowDownloads) }, [current.allowDownloads])
  useEffect(() => { setTokenBudget(String(current.tokenBudget)) }, [current.tokenBudget])
  useEffect(() => { setItemChars(String(current.itemChars)) }, [current.itemChars])
  const tokens = Number(tokenBudget), chars = Number(itemChars)
  const valid = Number.isInteger(tokens) && tokens >= 200 && tokens <= 8000 && Number.isInteger(chars) && chars >= 100 && chars <= 4000
    && (['local', 'off', 'auto'].includes(provider) || !!baseUrl.trim())
  const cacheDirChanged = cacheDir.trim() !== current.cacheDir
  const dirty = provider !== current.provider || baseUrl.trim() !== current.baseUrl || localModel.trim() !== current.localModel || cacheDirChanged
    || allowRemote !== current.allowRemote || allowDownloads !== current.allowDownloads || tokens !== current.tokenBudget || chars !== current.itemChars
  const save = async () => {
    if (busy || disabled) return false
    if (!dirty) return true
    if (!valid) return false
    setBusy(true); setError('')
    const ops: any[] = []
    if (provider !== current.provider) ops.push({ op: 'set', path: ['embeddingProvider'], value: provider })
    if (baseUrl.trim() !== current.baseUrl) ops.push(baseUrl.trim() ? { op: 'set', path: ['embeddingBaseUrl'], value: baseUrl.trim() } : { op: 'unset', path: ['embeddingBaseUrl'] })
    if (localModel.trim() !== current.localModel) ops.push({ op: 'set', path: ['localEmbeddingModel'], value: localModel.trim() })
    if (cacheDirChanged) ops.push(cacheDir.trim() ? { op: 'set', path: ['localEmbeddingCacheDir'], value: cacheDir.trim() } : { op: 'unset', path: ['localEmbeddingCacheDir'] })
    if (allowRemote !== current.allowRemote) ops.push({ op: 'set', path: ['allowRemoteModels'], value: allowRemote })
    if (allowDownloads !== current.allowDownloads) ops.push({ op: 'set', path: ['allowModelDownloads'], value: allowDownloads })
    if (tokens !== current.tokenBudget) ops.push({ op: 'set', path: ['recallTokenBudget'], value: tokens })
    if (chars !== current.itemChars) ops.push({ op: 'set', path: ['recallItemMaxChars'], value: chars })
    try {
      const accepted = await scope.mutate(ops, snapshot.revision)
      if (accepted === false) { setError(t('config.saveFailed')); return false }
      if (cacheDirChanged) setCacheDirSaved(true)
      return true
    } catch { setError(t('config.saveFailed')); return false } finally { setBusy(false) }
  }
  useImperativeHandle(ref, () => ({ save }))
  useEffect(() => {
    onStateChange?.({ dirty, busy, valid, provider })
  }, [onStateChange, dirty, busy, valid, provider])

  return <div className={css.field} data-memory-retrieval-settings>
    <div className={css.field}>
      <label className={css.label} htmlFor="oc-embedding-provider">{t('config.retrieval.provider')}</label>
      <select id="oc-embedding-provider" className={css.select} value={provider} disabled={disabled || busy} onChange={event => setProvider(event.target.value as RetrievalProvider)}>
        <option value="auto">{t('config.retrieval.auto')}</option>
        <option value="local">{t('config.retrieval.local')}</option>
        <option value="openai">OpenAI compatible</option>
        <option value="off">{t('config.retrieval.off')}</option>
      </select>
      <p className={css.hint}>{t('config.retrieval.providerHint')}</p>
    </div>
    {!['local', 'off'].includes(provider) ? <div className={css.field}>
      <label className={css.label} htmlFor="oc-embedding-base-url">{t('config.retrieval.baseUrl')}</label>
      <input id="oc-embedding-base-url" className={css.input} value={baseUrl} disabled={disabled || busy} onChange={event => setBaseUrl(event.target.value)} placeholder="https://… or http://127.0.0.1:11434" />
      <p className={css.hint}>{t('config.retrieval.baseUrlHint')}</p>
    </div> : null}
    {provider === 'local' || provider === 'auto' ? <div className={css.field}>
      <label className={css.label} htmlFor="oc-local-embedding-model">{t('config.retrieval.localModel')}</label>
      <input id="oc-local-embedding-model" className={css.input} value={localModel} disabled={disabled || busy} onChange={event => setLocalModel(event.target.value)} />
      <label className={css.label} htmlFor="oc-local-embedding-cache">{t('config.retrieval.cacheDir')}</label>
      <input id="oc-local-embedding-cache" className={css.input} value={cacheDir} disabled={disabled || busy} onChange={event => setCacheDir(event.target.value)} placeholder={t('config.retrieval.cacheDirPlaceholder')} />
      <p className={css.hint}>{t('config.retrieval.cacheDirHint')}</p>
    </div> : null}
    <div className={css.switchRow}>
      <div className={css.switchText}><label className={css.switchLabel} htmlFor="oc-allow-remote">{t('config.retrieval.allowRemote')}</label><span className={css.switchSub}>{t('config.retrieval.allowRemoteHint')}</span></div>
      <input id="oc-allow-remote" type="checkbox" className={css.switch} checked={allowRemote} disabled={disabled || busy} onChange={event => setAllowRemote(event.target.checked)} />
    </div>
    <div className={css.switchRow}>
      <div className={css.switchText}><label className={css.switchLabel} htmlFor="oc-allow-downloads">{t('config.retrieval.allowDownloads')}</label><span className={css.switchSub}>{t('config.retrieval.allowDownloadsHint')}</span></div>
      <input id="oc-allow-downloads" type="checkbox" className={css.switch} checked={allowDownloads} disabled={disabled || busy} onChange={event => setAllowDownloads(event.target.checked)} />
    </div>
    <div className={css.row}>
      <div className={css.field}><label className={css.label} htmlFor="oc-recall-tokens">{t('config.retrieval.tokenBudget')}</label><input id="oc-recall-tokens" className={css.input} type="number" min={200} max={8000} value={tokenBudget} disabled={disabled || busy} onChange={event => setTokenBudget(event.target.value)} /></div>
      <div className={css.field}><label className={css.label} htmlFor="oc-recall-chars">{t('config.retrieval.itemChars')}</label><input id="oc-recall-chars" className={css.input} type="number" min={100} max={4000} value={itemChars} disabled={disabled || busy} onChange={event => setItemChars(event.target.value)} /></div>
    </div>
    {!valid ? <p className={css.error} role="alert">{t('config.retrieval.invalid')}</p> : null}
    {error ? <p className={css.error} role="alert">{error}</p> : null}
    <div className={css.actions}><Button variant="primary" disabled={!valid || !dirty || disabled || busy} onClick={() => void save()}>{busy ? t('common.saving') : t('config.retrieval.save')}</Button></div>
  </div>
})
