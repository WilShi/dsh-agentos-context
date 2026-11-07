import { useEffect, useRef, useState } from 'react'
import { Button } from './ui-primitives.tsx'
import type { ContextApi } from './context-api.ts'
import styles from './Context.module.css'
import { t } from './i18n.ts'

type Preview = Awaited<ReturnType<ContextApi['importMemory']>>
type Metrics = Awaited<ReturnType<ContextApi['metrics']>>

export function MemoryPortabilityPanel({ api, scopeId }: { api: ContextApi; scopeId: string }) {
  const fileRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [strategy, setStrategy] = useState<'skip' | 'reinforce' | 'revise'>('skip')
  const [importText, setImportText] = useState('')
  const [filename, setFilename] = useState('')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [metrics, setMetrics] = useState<Metrics>(null)
  const loadMetrics = async () => { try { setMetrics(await api.metrics()) } catch { setMetrics(null) } }
  useEffect(() => { setPreview(null); setImportText(''); setFilename(''); void loadMetrics() }, [api, scopeId])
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
    if (!file) return
    if (file.size > 8 * 1024 * 1024) { setError(t('portability.tooLarge')); return }
    setFilename(file.name); setImportText(await file.text()); setPreview(null); setError('')
  }
  const dryRun = () => run(async () => {
    if (!importText.trim()) throw new Error(t('portability.chooseFile'))
    setPreview(await api.importMemory({ scopeId, content: importText, strategy, dryRun: true }))
  })
  const importNow = () => run(async () => {
    if (!importText.trim()) throw new Error(t('portability.chooseFile'))
    const result = await api.importMemory({ scopeId, content: importText, strategy, dryRun: false })
    setPreview(result); setNotice(t('portability.imported', result.counts ?? { save: 0, reinforce: 0, revise: 0, skip: 0, error: 0 }))
    await loadMetrics()
  })
  const counts = preview?.counts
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
      <label>{t('portability.strategy')}</label>
      <select value={strategy} disabled={busy} onChange={event => setStrategy(event.target.value as typeof strategy)}>
        <option value="skip">{t('portability.skip')}</option>
        <option value="reinforce">{t('portability.reinforce')}</option>
        <option value="revise">{t('portability.revise')}</option>
      </select>
    </div>
    <div className={styles.actions}>
      <Button disabled={busy || !importText} onClick={() => void dryRun()}>{t('portability.preview')}</Button>
      <Button variant="primary" disabled={busy || !importText || !preview?.dryRun} onClick={() => void importNow()}>{t('portability.import')}</Button>
    </div>
    {preview ? <div className={styles.notice} role="status">
      {preview.dryRun ? <p>{t('portability.previewSummary', { total: preview.total, errors: preview.errors.length })}</p> : null}
      {counts ? <p>{t('portability.counts', counts)}</p> : null}
      {preview.actions?.length ? <ul>{preview.actions.slice(0, 8).map(action => <li key={action.index}><code>{action.action}</code> {action.content}</li>)}</ul> : null}
    </div> : null}
    {notice ? <p className={styles.success} role="status">{notice}</p> : null}
    {error ? <p className={styles.errorText} role="alert">{error}</p> : null}
    <h3 className={styles.sectionTitle}>{t('metrics.title')}</h3>
    {metrics ? <div className={styles.meta} data-memory-metrics>
      <p>{t('metrics.searches', { count: metrics.searches.count, zero: Math.round(metrics.searches.zeroHitRate * 100), p95: Math.round(metrics.searches.latencyMs.p95 * 10) / 10 })}</p>
      <p>{t('metrics.injections', { count: metrics.injections.count, tokens: Math.round(metrics.injections.averageTokens) })}</p>
      <p>{t('metrics.channels', { channels: Object.entries(metrics.channels).map(([name, count]) => name + ':' + count).join(' · ') || '—' })}</p>
      <Button size="sm" onClick={() => void loadMetrics()}>{t('common.refresh')}</Button>
    </div> : <p className={styles.muted}>{t('metrics.empty')}</p>}
  </section>
}
