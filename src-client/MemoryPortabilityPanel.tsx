import { useEffect, useId, useRef, useState } from 'react'
import { Button } from './ui-primitives.tsx'
import type { ContextApi } from './context-api.ts'
import styles from './Context.module.css'
import { t } from './i18n.ts'

type Preview = Awaited<ReturnType<ContextApi['importMemory']>>
type Metrics = Awaited<ReturnType<ContextApi['metrics']>>
type Strategy = 'skip' | 'reinforce' | 'revise'
type PreviewBinding = { fileHash: string; strategy: Strategy; scopeId: string }
type PreviewState = { result: Preview; binding: PreviewBinding }
type MetricsState = {
  phase: 'loading' | 'error' | 'empty' | 'ready'
  data: Metrics
  error: string
}

/** Bind a preview to exact bytes. SHA-256 is used where Web Crypto exists. */
async function hashImportContent(content: string): Promise<string> {
  const bytes = new TextEncoder().encode(content)
  if (globalThis.crypto?.subtle) {
    try {
      const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
      return 'sha256-' + [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('')
    } catch {
      // Some embedded DOM shims expose subtle but do not implement digest.
    }
  }
  let hash = 0x811c9dc5
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193)
  return 'fnv1a-' + (hash >>> 0).toString(16).padStart(8, '0') + '-' + bytes.length
}

export function MemoryPortabilityPanel({ api, scopeId }: { api: ContextApi; scopeId: string }) {
  const fileRef = useRef<HTMLInputElement>(null)
  const hashPromiseRef = useRef<Promise<string> | null>(null)
  const fileReadEpoch = useRef(0)
  const previewEpoch = useRef(0)
  const metricsEpoch = useRef(0)
  const strategyId = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [strategy, setStrategy] = useState<Strategy>('skip')
  const [importText, setImportText] = useState('')
  const [inputHash, setInputHash] = useState('')
  const [filename, setFilename] = useState('')
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [metricsState, setMetricsState] = useState<MetricsState>({ phase: 'loading', data: null, error: '' })

  const invalidatePreview = () => {
    previewEpoch.current++
    setPreview(null)
  }

  const loadMetrics = async () => {
    const epoch = ++metricsEpoch.current
    setMetricsState(current => ({ ...current, phase: 'loading', error: '' }))
    try {
      const data = await api.metrics()
      if (epoch === metricsEpoch.current)
        setMetricsState({ phase: data ? 'ready' : 'empty', data, error: '' })
    } catch (e) {
      if (epoch === metricsEpoch.current)
        setMetricsState({ phase: 'error', data: null, error: e instanceof Error ? e.message : String(e) })
    }
  }

  useEffect(() => {
    fileReadEpoch.current++
    invalidatePreview()
    setImportText('')
    setInputHash('')
    setFilename('')
    setError('')
    setNotice('')
    if (fileRef.current) fileRef.current.value = ''
    void loadMetrics()
    return () => {
      fileReadEpoch.current++
      previewEpoch.current++
      metricsEpoch.current++
    }
  }, [api, scopeId])

  const run = async (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true); setError(''); setNotice('')
    try { await action() } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
  }

  const exportNow = () => run(async () => {
    const result = await api.exportMemory(scopeId, true)
    const blob = new Blob([result.content], { type: 'application/x-ndjson;charset=utf-8' })
    const url = URL.createObjectURL(blob), anchor = document.createElement('a')
    anchor.href = url; anchor.download = result.filename; anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    setNotice(t('portability.exported', { count: result.count }))
  })

  const readFile = async (file: File | undefined) => {
    const epoch = ++fileReadEpoch.current
    invalidatePreview()
    setImportText('')
    setInputHash('')
    setFilename(file?.name ?? '')
    setError('')
    setNotice('')
    if (!file) return
    if (file.size > 8 * 1024 * 1024) { setError(t('portability.tooLarge')); return }
    try {
      const text = await file.text()
      setImportText(text)
      const hashPromise = hashImportContent(text)
      hashPromiseRef.current = hashPromise
      const fileHash = await hashPromise
      if (epoch !== fileReadEpoch.current) return
      setImportText(text)
      setInputHash(fileHash)
      setPreview(null)
      setError('')
    } catch (e) {
      if (epoch === fileReadEpoch.current) setError(e instanceof Error ? e.message : String(e))
    }
  }

  const dryRun = () => run(async () => {
    if (!importText.trim()) throw new Error(t('portability.chooseFile'))
    const fileHash = inputHash || await (hashPromiseRef.current ?? hashImportContent(importText))
    if (fileHash !== inputHash) setInputHash(fileHash)
    const binding: PreviewBinding = { fileHash, strategy, scopeId }
    const epoch = ++previewEpoch.current
    setPreview(null)
    const result = await api.importMemory({ scopeId: binding.scopeId, strategy: binding.strategy, content: importText, dryRun: true })
    if (epoch === previewEpoch.current) setPreview({ result, binding })
  })

  const previewMatches = preview?.result.dryRun === true
    && preview.binding.fileHash === inputHash
    && preview.binding.strategy === strategy
    && preview.binding.scopeId === scopeId

  const importNow = () => {
    if (!preview || !previewMatches) {
      setError(t('portability.previewStale'))
      return
    }
    const { binding } = preview
    const epoch = previewEpoch.current
    void run(async () => {
      const result = await api.importMemory({ scopeId: binding.scopeId, strategy: binding.strategy, content: importText, dryRun: false })
      if (epoch !== previewEpoch.current) return
      setPreview({ result, binding })
      setNotice(t('portability.imported', result.counts ?? { save: 0, reinforce: 0, revise: 0, skip: 0, error: 0 }))
      await loadMetrics()
    })
  }

  const previewResult = preview?.result
  const counts = previewResult?.counts
  return <section className={styles.panel} data-memory-portability-panel>
    <h3 className={styles.sectionTitle}>{t('portability.title')}</h3>
    <p className={styles.hint}>{t('portability.hint')}</p>
    <div className={styles.actions}>
      <Button disabled={busy} onClick={() => void exportNow()}>{t('portability.export')}</Button>
      <Button disabled={busy} onClick={() => fileRef.current?.click()}>{t('portability.choose')}</Button>
      <input ref={fileRef} hidden type="file" accept=".jsonl,.json,.md,.markdown,.txt" onChange={event => void readFile(event.target.files?.[0])} />
      {filename ? <span className={styles.meta}>{filename}</span> : null}
    </div>
    <div className={styles.form}>
      <label htmlFor={strategyId}>{t('portability.strategy')}</label>
      <select id={strategyId} value={strategy} disabled={busy} onChange={event => {
        setStrategy(event.target.value as Strategy)
        invalidatePreview()
      }}>
        <option value="skip">{t('portability.skip')}</option>
        <option value="reinforce">{t('portability.reinforce')}</option>
        <option value="revise">{t('portability.revise')}</option>
      </select>
    </div>
    <div className={styles.actions}>
      <Button disabled={busy || !importText || !inputHash} onClick={() => void dryRun()}>{t('portability.preview')}</Button>
      <Button variant="primary" disabled={busy || !previewMatches} onClick={importNow}>{t('portability.import')}</Button>
    </div>
    {previewResult ? <div className={styles.notice} role="status">
      {previewResult.dryRun ? <p>{t('portability.previewSummary', { total: previewResult.total, errors: previewResult.errors.length })}</p> : null}
      {counts ? <p>{t('portability.counts', counts)}</p> : null}
      {previewResult.actions?.length ? <>
        <ul>{previewResult.actions.slice(0, 8).map(action => <li key={action.index}><code>{action.action}</code> {action.content}</li>)}</ul>
        {previewResult.actions.length > 8 ? <p className={styles.hint}>{t('portability.previewTruncated', { shown: 8, total: previewResult.actions.length })}</p> : null}
      </> : null}
    </div> : null}
    {notice ? <p className={styles.success} role="status">{notice}</p> : null}
    {error ? <p className={styles.errorText} role="alert">{error}</p> : null}
    <h3 className={styles.sectionTitle}>{t('metrics.title')}</h3>
    <p className={styles.hint}>{t('metrics.aggregate')}</p>
    {metricsState.phase === 'loading' ? <p className={styles.loading}>{t('metrics.loading')}</p> : null}
    {metricsState.phase === 'error' ? <div className={styles.errorText} role="alert">
      <p>{t('metrics.error', { error: metricsState.error })}</p>
      <Button size="sm" onClick={() => void loadMetrics()}>{t('common.retry')}</Button>
    </div> : null}
    {metricsState.phase === 'empty' ? <>
      <p className={styles.muted}>{t('metrics.empty')}</p>
      <Button size="sm" onClick={() => void loadMetrics()}>{t('common.refresh')}</Button>
    </> : null}
    {metricsState.phase === 'ready' && metricsState.data ? <div className={styles.meta} data-memory-metrics>
      <p>{t('metrics.searches', { count: metricsState.data.searches.count, zero: Math.round(metricsState.data.searches.zeroHitRate * 100), p95: Math.round(metricsState.data.searches.latencyMs.p95 * 10) / 10 })}</p>
      <p>{t('metrics.injections', { count: metricsState.data.injections.count, tokens: Math.round(metricsState.data.injections.averageTokens) })}</p>
      <p>{t('metrics.channels', { channels: Object.entries(metricsState.data.channels).map(([name, count]) => name + ':' + count).join(' · ') || '—' })}</p>
      <Button size="sm" onClick={() => void loadMetrics()}>{t('common.refresh')}</Button>
    </div> : null}
  </section>
}
