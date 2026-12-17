import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ContextApi } from './context-api.ts'
import type { ContextBootstrap } from './context-types.ts'
import {
  errorMessage,
  isPermissionError,
  type CandidateOperation,
  type EvolutionExperiment,
  type ExperimentCandidate,
  type OperationsConsoleApi,
  type OperationsDecision,
  type OperationsEvidenceReference,
  type ProviderDto,
} from './operations-api.ts'
import {
  canTransitionOperationState,
  operationActionLabel,
  operationStateReducer,
  type OperationControlAction,
  type OperationRuntime,
  type OperationState,
} from './operations-state.ts'
import { OPERATIONS_NAVIGATION, pageFromHash, type OperationsPage } from './operations-navigation.ts'
import {
  createBrowserOperationsSettingsStore,
  DEFAULT_OPERATIONS_SETTINGS,
  normalizeOperationsSettings,
  type OperationsSettings,
  type OperationsSettingsStore,
} from './operations-settings.ts'
import { useContextRevision, useOperationsResource } from './operations-resource.ts'
import { EmptyState, OperationsDialog, ResourceGate, StatusBadge } from './operations-ui.tsx'
import {
  DecisionsPage,
  AssistantPage,
  DevicesSettingsPage,
  EvaluationPage,
  ExperimentsPage,
  KnowledgePage,
  MemoryPage,
  ModelsPage,
  OverviewPage,
  PrivacyPage,
  SourcesPage,
  TasksPage,
} from './operations-pages.tsx'
import operationsConsoleStyles from './operations-console.module.css'
import { DirectoryAuthorization } from './operations-directory-authorization.tsx'
import { NAV_ICONS, IconMenu, IconClose } from './icons.tsx'
import { LogoMark } from './logo.tsx'

export { OPERATIONS_NAVIGATION } from './operations-navigation.ts'
export type { OperationsPage } from './operations-navigation.ts'
export type { OperationsConsoleApi } from './operations-api.ts'

export interface OperationsConsoleProps {
  contextApi: ContextApi
  /** Omit or use createOperationsConsoleApi(rpc); absent methods stay unconnected. */
  operationsApi?: OperationsConsoleApi
  sessionId?: SessionId
  settingsStore?: OperationsSettingsStore
  initialPage?: OperationsPage
  onClose?: () => void
  onNavigate?: (page: OperationsPage) => void
  onOpenEvidence?: (evidence: OperationsEvidenceReference) => void
}

type DialogState =
  | { kind: 'command' }
  | { kind: 'onboarding'; step: number }
  | { kind: 'control'; action: OperationControlAction }
  | { kind: 'candidate'; experiment: EvolutionExperiment; candidate: ExperimentCandidate; action: CandidateOperation }
  | { kind: 'decision'; decision: OperationsDecision; outcome: 'approved' | 'rejected' }
  | { kind: 'provider'; provider: ProviderDto }
  | { kind: 'evidence'; evidence: OperationsEvidenceReference }

interface CommandItem {
  id: string
  label: string
  hint: string
  disabled?: boolean
  run: () => void
}

const UNKNOWN_RUNTIME: OperationRuntime = { state: null, revision: 0, updatedAt: null }
const VALID_STATES: OperationState[] = ['Running', 'Paused', 'SafeStopped']

function CommandPalette({ commands, close }: { commands: CommandItem[]; close: () => void }) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const filtered = commands.filter(command => (command.label + ' ' + command.hint).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  const selected = filtered[Math.min(active, Math.max(0, filtered.length - 1))]
  const run = (command: CommandItem | undefined) => {
    if (!command || command.disabled) return
    close()
    command.run()
  }
  return (
    <OperationsDialog title="命令面板" description="跳转页面或请求运行控制；不会增加一级导航项。" onClose={close} wide>
      <div className="ops-command-search">
        <label htmlFor="ops-command-input" className="ops-sr-only">搜索命令</label>
        <input
          id="ops-command-input"
          autoFocus
          role="combobox"
          aria-expanded="true"
          aria-controls="ops-command-list"
          aria-activedescendant={selected ? 'command-' + selected.id : undefined}
          placeholder="搜索页面或操作…"
          value={query}
          onChange={event => { setQuery(event.currentTarget.value); setActive(0) }}
          onKeyDown={event => {
            if (event.key === 'ArrowDown') { event.preventDefault(); setActive(value => Math.min(Math.max(0, filtered.length - 1), value + 1)) }
            else if (event.key === 'ArrowUp') { event.preventDefault(); setActive(value => Math.max(0, value - 1)) }
            else if (event.key === 'Home') { event.preventDefault(); setActive(0) }
            else if (event.key === 'End') { event.preventDefault(); setActive(Math.max(0, filtered.length - 1)) }
            else if (event.key === 'Enter') { event.preventDefault(); run(selected) }
          }}
        />
      </div>
      {filtered.length ? <ul className="ops-command-list" id="ops-command-list" role="listbox" aria-label="可用命令">
        {filtered.map((command, index) => <li key={command.id}><button
          id={'command-' + command.id}
          type="button"
          role="option"
          aria-selected={command.id === selected?.id}
          disabled={command.disabled}
          className={command.id === selected?.id ? 'ops-command ops-selected' : 'ops-command'}
          onMouseEnter={() => setActive(index)}
          onClick={() => run(command)}
        ><span>{command.label}</span><small>{command.hint}</small></button></li>)}
      </ul> : <EmptyState title="没有匹配命令" body="尝试输入页面名称、暂停、恢复或安全停止。" />}
      <p className="ops-keyboard-hint"><kbd>↑</kbd><kbd>↓</kbd> 选择 · <kbd>Enter</kbd> 执行 · <kbd>Esc</kbd> 关闭</p>
    </OperationsDialog>
  )
}

const ONBOARDING_STEPS = [
  { title: '先看真实状态', body: 'Running、Paused、SafeStopped 只来自运行控制适配器。存储 healthy 只说明数据库健康，不代表运行状态。' },
  { title: '再核对证据', body: '来源、评测、候选和审计记录保留 ID 与证据入口。没有 RPC 的页面会明确显示未接入，而不是填充演示数据。' },
  { title: '最后执行写操作', body: '暂停、安全停止、恢复、候选灰度、回滚和决定都需要确认。界面只在服务端成功后更新。' },
  { title: '授权本地目录', body: '推荐目录只是本次确认的预选项；默认只读、手动采集、敏感内容排除，不隐含云上传。' },
]

export function OperationsConsole({
  contextApi,
  operationsApi,
  sessionId,
  settingsStore,
  initialPage,
  onClose,
  onNavigate,
  onOpenEvidence,
}: OperationsConsoleProps) {
  const store = useMemo(() => settingsStore ?? createBrowserOperationsSettingsStore(), [settingsStore])
  const contextRevision = useContextRevision(contextApi)
  const [refreshRevision, setRefreshRevision] = useState(0)
  const revision = contextRevision + refreshRevision
  const [page, setPage] = useState<OperationsPage>(() => initialPage ?? (typeof window === 'undefined' ? null : pageFromHash(window.location.hash)) ?? 'overview')
  const [scopeId, setScopeId] = useState('')
  const [mobileNavigation, setMobileNavigation] = useState(false)
  const [runtimeMenuOpen, setRuntimeMenuOpen] = useState(false)
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [runtime, dispatchRuntime] = useReducer(operationStateReducer, UNKNOWN_RUNTIME)
  const [reason, setReason] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [mutationBusy, setMutationBusy] = useState(false)
  const [mutationError, setMutationError] = useState<unknown>(null)
  const [notice, setNotice] = useState({ id: 0, text: '' })
  const noticeId = useRef(0)
  const announce = useCallback((text: string) => setNotice({ id: ++noticeId.current, text }), [])
  const settings = useOperationsResource('operations-settings', signal => {
    void signal
    return store.load()
  })
  const currentSettings = settings.data ?? DEFAULT_OPERATIONS_SETTINGS
  const bootstrap = useOperationsResource<ContextBootstrap>(
    'bootstrap:' + String(sessionId ?? '') + ':' + contextRevision,
    signal => contextApi.bootstrap(sessionId ? String(sessionId) : undefined, signal),
  )
  const runtimeResource = useOperationsResource<OperationRuntime>(
    'runtime:' + revision,
    operationsApi?.getRuntime ? signal => operationsApi.getRuntime?.(signal) as Promise<OperationRuntime> : undefined,
  )

  useEffect(() => {
    if (runtimeResource.data) dispatchRuntime({ type: 'synchronize', snapshot: runtimeResource.data })
  }, [runtimeResource.data])
  useEffect(() => {
    if (!runtimeMenuOpen) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null
      if (target && !target.closest('.ops-runtime-summary')) setRuntimeMenuOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') setRuntimeMenuOpen(false) }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('pointerdown', onPointerDown); document.removeEventListener('keydown', onKeyDown) }
  }, [runtimeMenuOpen])
  useEffect(() => {
    const scopes = bootstrap.data?.scopes ?? []
    if (!scopes.length) { setScopeId(''); return }
    if (!scopes.some(scope => scope.id === scopeId)) {
      setScopeId(bootstrap.data?.sessionScope ?? bootstrap.data?.defaultScope ?? scopes[0]?.id ?? '')
    }
  }, [bootstrap.data, scopeId])
  useEffect(() => {
    if (!currentSettings.refreshIntervalMs) return
    const timer = window.setInterval(() => setRefreshRevision(value => value + 1), currentSettings.refreshIntervalMs)
    return () => window.clearInterval(timer)
  }, [currentSettings.refreshIntervalMs])
  useEffect(() => {
    const hash = () => {
      if (initialPage) return
      const target = pageFromHash(window.location.hash)
      if (target) setPage(target)
    }
    window.addEventListener('hashchange', hash)
    return () => window.removeEventListener('hashchange', hash)
  }, [initialPage])

  const showDialog = useCallback((next: DialogState) => {
    setReason(''); setConfirmation(''); setMutationError(null); setDialog(next)
  }, [])
  const closeDialog = useCallback(() => {
    if (!mutationBusy) { setDialog(null); setMutationError(null) }
  }, [mutationBusy])
  const requestControl = useCallback((action: OperationControlAction) => {
    if (!operationsApi?.controlRuntime || !runtime.state || !canTransitionOperationState(runtime.state, action)) return
    showDialog({ kind: 'control', action })
  }, [operationsApi, runtime.state, showDialog])
  const navigate = useCallback((target: OperationsPage) => {
    setPage(target); setMobileNavigation(false); setDialog(null)
    if (typeof window !== 'undefined') window.history.replaceState(null, '', '#operations/' + target)
    onNavigate?.(target)
  }, [onNavigate])
  const openEvidence = useCallback((evidence: OperationsEvidenceReference) => {
    if (onOpenEvidence) onOpenEvidence(evidence)
    else showDialog({ kind: 'evidence', evidence })
  }, [onOpenEvidence, showDialog])

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const editing = typeof target?.matches === 'function' && target.matches('input, textarea, select, [contenteditable="true"]')
      if ((event.metaKey || event.ctrlKey) && event.key.toLocaleLowerCase() === 'k') {
        event.preventDefault()
        if (!mutationBusy) showDialog({ kind: 'command' })
      } else if (event.key === '/' && !editing && !dialog) {
        event.preventDefault(); showDialog({ kind: 'command' })
      } else if (event.key === 'Escape' && !dialog) setMobileNavigation(false)
    }
    document.addEventListener('keydown', keydown)
    return () => document.removeEventListener('keydown', keydown)
  }, [dialog, mutationBusy, showDialog])

  const saveSettings = useCallback(async (next: OperationsSettings) => {
    const normalized = normalizeOperationsSettings(next)
    await store.save(normalized)
    settings.setData(normalized)
    announce('设置已保存')
  }, [store, settings, announce])

  const commands: CommandItem[] = [
    ...OPERATIONS_NAVIGATION.map(item => ({ id: 'page-' + item.id, label: item.label, hint: item.description, run: () => navigate(item.id) })),
    { id: 'onboarding', label: '打开 Onboarding', hint: '查看真实状态、证据与写操作流程', run: () => showDialog({ kind: 'onboarding', step: 0 }) },
    { id: 'pause', label: '全局暂停', hint: runtime.state === 'Running' ? '确认后调用运行控制适配器' : '仅 Running 可暂停', disabled: !operationsApi?.controlRuntime || runtime.state !== 'Running', run: () => requestControl('pause') },
    { id: 'resume', label: '恢复运行', hint: runtime.state && runtime.state !== 'Running' ? '确认后恢复' : '仅 Paused / SafeStopped 可恢复', disabled: !operationsApi?.controlRuntime || !runtime.state || runtime.state === 'Running', run: () => requestControl('resume') },
    { id: 'safe-stop', label: '安全停止', hint: runtime.state === 'SafeStopped' ? '已安全停止' : '需要输入确认文字', disabled: !operationsApi?.controlRuntime || !runtime.state || runtime.state === 'SafeStopped', run: () => requestControl('safeStop') },
  ]

  const performMutation = async (label: string, work: () => Promise<void>) => {
    if (mutationBusy) return
    setMutationBusy(true); setMutationError(null)
    try { await work(); setDialog(null); setRefreshRevision(value => value + 1); announce(label + '已完成') }
    catch (cause) { setMutationError(cause) }
    finally { setMutationBusy(false) }
  }

  const confirmControl = () => {
    if (dialog?.kind !== 'control' || !operationsApi?.controlRuntime || !runtime.state) return
    const controlRuntime = operationsApi.controlRuntime
    const action = dialog.action
    if (!canTransitionOperationState(runtime.state, action)) { setMutationError(new Error('运行状态已变化，请关闭对话框并重新确认')); return }
    if (action === 'safeStop' && confirmation !== '安全停止') return
    void performMutation(operationActionLabel(action), async () => {
      const next = await controlRuntime({ action, expectedRevision: runtime.revision, confirmation: action === 'safeStop' ? confirmation : operationActionLabel(action) })
      if (!next || next.state === null || !VALID_STATES.includes(next.state) || !Number.isSafeInteger(next.revision)) {
        throw new Error('运行控制适配器返回了无效快照，界面未更新')
      }
      dispatchRuntime({ type: 'synchronize', snapshot: next })
      contextApi.refresh()
    })
  }

  const confirmCandidate = () => {
    if (dialog?.kind !== 'candidate' || !operationsApi?.candidateOperation || !reason.trim()) return
    const candidateOperation = operationsApi.candidateOperation
    const { experiment, candidate, action } = dialog
    void performMutation('候选操作', async () => {
      await candidateOperation({ experimentId: experiment.id, candidateId: candidate.id, action, expectedRevision: experiment.revision, reason: reason.trim() })
      contextApi.refresh()
    })
  }

  const confirmDecision = () => {
    if (dialog?.kind !== 'decision' || !operationsApi?.decide || !reason.trim()) return
    const decide = operationsApi.decide
    const { decision, outcome } = dialog
    void performMutation(outcome === 'approved' ? '批准' : '拒绝', async () => {
      await decide({ id: decision.id, decision: outcome, reason: reason.trim() })
      contextApi.refresh()
    })
  }

  const confirmProvider = () => {
    if (dialog?.kind !== 'provider' || !operationsApi?.retireProvider || !reason.trim()) return
    const retireProvider = operationsApi.retireProvider
    const id = dialog.provider.id
    void performMutation('提供商退役', async () => {
      await retireProvider({ id, reason: reason.trim() })
      contextApi.refresh()
    })
  }

  const finishOnboarding = () => {
    void performMutation('引导', async () => {
      await saveSettings({ ...currentSettings, onboardingCompleted: true })
    })
  }

  const pageProps = { contextApi, operationsApi, scopeId, revision: revision + refreshRevision, onEvidence: openEvidence }
  const renderPage = () => {
    if (!scopeId) return null
    switch (page) {
      case 'overview': return <OverviewPage {...pageProps} runtime={runtime} onNavigate={navigate} />
      case 'assistant': return <AssistantPage operationsApi={operationsApi} scopeId={scopeId} />
      case 'sources': return <SourcesPage {...pageProps} />
      case 'knowledge': return <KnowledgePage contextApi={contextApi} scopeId={scopeId} />
      case 'memory': return <MemoryPage contextApi={contextApi} sessionId={sessionId} scopeId={scopeId} onNavigate={navigate} />
      case 'tasks': return <TasksPage {...pageProps} />
      case 'experiments': return <ExperimentsPage {...pageProps} runtimeState={runtime.state} onCandidate={(experiment, candidate, action) => showDialog({ kind: 'candidate', experiment, candidate, action })} />
      case 'evaluation': return <EvaluationPage {...pageProps} runtimeState={runtime.state} />
      case 'decisions': return <DecisionsPage {...pageProps} onDecision={(decision, outcome) => showDialog({ kind: 'decision', decision, outcome })} />
      case 'privacy': return <PrivacyPage {...pageProps} />
      case 'models': return <ModelsPage {...pageProps} onRetire={provider => showDialog({ kind: 'provider', provider })} />
      case 'settings': return <DevicesSettingsPage {...pageProps} settings={currentSettings} onSave={saveSettings} onOnboarding={() => showDialog({ kind: 'onboarding', step: 0 })} />
    }
  }

  const mutationErrorView = mutationError ? <div className={isPermissionError(mutationError) ? 'ops-state ops-permission' : 'ops-state ops-error'} role="alert"><h3>{isPermissionError(mutationError) ? '没有操作权限' : '操作未完成'}</h3><p>{errorMessage(mutationError)}</p></div> : null

  return (
    <div className="operations-console" data-css-module={Object.keys(operationsConsoleStyles).length > 0 ? 'loaded' : 'empty'} data-density={currentSettings.density} data-motion={currentSettings.reducedMotion}>
      <a className="ops-skip-link" href="#operations-main">跳到主要内容</a>
      {mobileNavigation ? <button type="button" className="ops-navigation-backdrop" aria-label="关闭导航" onClick={() => setMobileNavigation(false)} /> : null}
      <aside className={mobileNavigation ? 'ops-sidebar ops-sidebar-open' : 'ops-sidebar'} aria-label="控制台侧栏">
        <div className="ops-brand"><span className="ops-brand-mark"><LogoMark size={26} /></span><div><strong>Context</strong><small>个人上下文 · 受控自进化</small></div></div>
        <nav className="ops-primary-navigation" aria-label="一级导航">
          {OPERATIONS_NAVIGATION.map(item => <a
            key={item.id}
            href={'#operations/' + item.id}
            className={page === item.id ? 'ops-nav-link ops-nav-active' : 'ops-nav-link'}
            aria-current={page === item.id ? 'page' : undefined}
            onClick={event => { event.preventDefault(); navigate(item.id) }}
          ><span className="ops-nav-symbol" aria-hidden="true">{(() => { const NavIcon = NAV_ICONS[item.id]; return NavIcon ? <NavIcon /> : item.short })()}</span><span>{item.label}</span></a>)}
        </nav>
        <div className="ops-sidebar-footer"><button type="button" className="ops-onboarding-button" onClick={() => showDialog({ kind: 'onboarding', step: 0 })}>Onboarding<span>全局引导</span></button></div>
      </aside>
      <div className="ops-workspace">
        <header className="ops-topbar">
          <button type="button" className="ops-icon-button ops-mobile-menu" aria-label="打开一级导航" aria-expanded={mobileNavigation} onClick={() => setMobileNavigation(value => !value)}><IconMenu /></button>
          <div className="ops-runtime-summary">
            <button type="button" className="ops-runtime-trigger" aria-haspopup="menu" aria-expanded={runtimeMenuOpen} onClick={() => setRuntimeMenuOpen(value => !value)}>
              <StatusBadge value={runtime.state ?? 'unconnected'} label={runtime.state ?? '运行状态未接入'} />
              <span className="ops-runtime-note">{runtime.updatedAt ? '更新于 ' + new Date(runtime.updatedAt).toLocaleTimeString('zh-CN') : '服务端状态优先'}</span>
            </button>
            {runtimeMenuOpen ? <div className="ops-runtime-menu" role="menu" aria-label="运行控制">
              <div className="ops-runtime-menu-state"><strong>{runtime.state ?? '控制未接入'}</strong><span>{runtime.state ? 'revision ' + runtime.revision : '需要 getRuntime 与 controlRuntime'}</span></div>
              <button type="button" role="menuitem" className="ops-button" disabled={mutationBusy || !operationsApi?.controlRuntime || runtime.state !== 'Running'} onClick={() => { setRuntimeMenuOpen(false); requestControl('pause') }}>全局暂停</button>
              <button type="button" role="menuitem" className="ops-button" disabled={mutationBusy || !operationsApi?.controlRuntime || !runtime.state || runtime.state === 'Running'} onClick={() => { setRuntimeMenuOpen(false); requestControl('resume') }}>恢复运行</button>
              <button type="button" role="menuitem" className="ops-button ops-button-danger" disabled={mutationBusy || !operationsApi?.controlRuntime || !runtime.state || runtime.state === 'SafeStopped'} onClick={() => { setRuntimeMenuOpen(false); requestControl('safeStop') }}>安全停止</button>
            </div> : null}
          </div>
          <div className="ops-global-actions">
            <label className="ops-scope-selector"><span className="ops-sr-only">当前作用域</span><select aria-label="当前作用域" value={scopeId} disabled={!bootstrap.data?.scopes.length} onChange={event => setScopeId(event.currentTarget.value)}>{(bootstrap.data?.scopes ?? []).map(scope => <option value={scope.id} key={scope.id}>{scope.label} · {scope.count}</option>)}</select></label>
            <button type="button" className="ops-command-trigger" onClick={() => showDialog({ kind: 'command' })}><span>命令</span><kbd>⌘ K</kbd></button>
            {onClose ? <button type="button" className="ops-icon-button" aria-label="关闭控制台" onClick={onClose}><IconClose /></button> : null}
          </div>
        </header>
        <main id="operations-main" className="ops-main" tabIndex={-1}>
          <ResourceGate resource={bootstrap} integration="ContextApi.bootstrap 未接入，无法确定真实作用域。">
            {boot => boot.scopes.length === 0 || !scopeId
              ? <EmptyState title="没有可访问的作用域" body="bootstrap 返回了空作用域列表；可能没有任何权限，控制台不会选择虚构作用域。" />
              : renderPage()}
          </ResourceGate>
        </main>
      </div>
      <div className="ops-live-region" aria-live="polite" aria-atomic="true"><span key={notice.id}>{notice.text}</span></div>
      {settings.phase === 'error' ? <div className="ops-toast ops-toast-error" role="alert">本地设置读取失败：{errorMessage(settings.error)} <button type="button" onClick={settings.reload}>重试</button></div> : null}
      {dialog?.kind === 'command' ? <CommandPalette commands={commands} close={closeDialog} /> : null}
      {dialog?.kind === 'onboarding' ? <OperationsDialog title={'Onboarding · ' + ONBOARDING_STEPS[dialog.step]?.title} description={'步骤 ' + (dialog.step + 1) + ' / ' + ONBOARDING_STEPS.length} onClose={closeDialog}>
        {dialog.step === ONBOARDING_STEPS.length - 1 ? <DirectoryAuthorization operationsApi={operationsApi} scopeId={scopeId} onChanged={() => { setRefreshRevision(value => value + 1); announce('目录授权已更新') }} /> : <div className="ops-onboarding-content"><span className="ops-onboarding-index" aria-hidden="true">0{dialog.step + 1}</span><p>{ONBOARDING_STEPS[dialog.step]?.body}</p></div>}
        {mutationErrorView}
        <footer className="ops-dialog-actions"><button type="button" className="ops-button" disabled={mutationBusy || dialog.step === 0} onClick={() => setDialog({ kind: 'onboarding', step: Math.max(0, dialog.step - 1) })}>上一步</button>{dialog.step < ONBOARDING_STEPS.length - 1 ? <button type="button" className="ops-button ops-button-primary" onClick={() => setDialog({ kind: 'onboarding', step: dialog.step + 1 })}>下一步</button> : <button type="button" className="ops-button ops-button-primary" disabled={mutationBusy} onClick={finishOnboarding}>完成引导</button>}</footer>
      </OperationsDialog> : null}
      {dialog?.kind === 'control' ? <OperationsDialog title={operationActionLabel(dialog.action) + '确认'} description="此操作请求服务端改变全局运行状态；失败时保持原状态。" onClose={closeDialog}>
        <div className="ops-confirmation-summary"><StatusBadge value={runtime.state ?? 'unknown'} /><span>→</span><strong>{dialog.action === 'pause' ? 'Paused' : dialog.action === 'safeStop' ? 'SafeStopped' : 'Running'}</strong></div>
        <p>{dialog.action === 'safeStop' ? '安全停止应阻止新的后台工作并保留恢复入口。实际保证由宿主控制适配器提供。' : dialog.action === 'pause' ? '暂停后不再发起新的评测、灰度或提升操作；读取与回滚仍保留。' : '恢复前请确认作用域、候选和审计状态。恢复请求同样需要服务端确认。'}</p>
        {dialog.action === 'safeStop' ? <div className="ops-field"><label htmlFor="ops-control-confirmation">输入“安全停止”以确认</label><input id="ops-control-confirmation" autoFocus value={confirmation} onChange={event => setConfirmation(event.currentTarget.value)} autoComplete="off" /></div> : null}
        {mutationErrorView}
        <footer className="ops-dialog-actions"><button type="button" className="ops-button" disabled={mutationBusy} onClick={closeDialog}>取消</button><button type="button" className={dialog.action === 'safeStop' ? 'ops-button ops-button-danger' : 'ops-button ops-button-primary'} disabled={mutationBusy || (dialog.action === 'safeStop' && confirmation !== '安全停止')} onClick={confirmControl}>{mutationBusy ? '等待服务端…' : '确认' + operationActionLabel(dialog.action)}</button></footer>
      </OperationsDialog> : null}
      {dialog?.kind === 'candidate' ? <OperationsDialog title="候选操作确认" description={dialog.experiment.name + ' · ' + dialog.candidate.label} onClose={closeDialog}>
        <p>操作：<strong>{dialog.action}</strong>。将携带 revision {dialog.experiment.revision} 进行并发校验，不在客户端预改灰度状态。</p>
        <div className="ops-field"><label htmlFor="ops-candidate-reason">操作理由（必填）</label><textarea id="ops-candidate-reason" autoFocus value={reason} onChange={event => setReason(event.currentTarget.value)} /></div>
        {mutationErrorView}
        <footer className="ops-dialog-actions"><button type="button" className="ops-button" disabled={mutationBusy} onClick={closeDialog}>取消</button><button type="button" className={dialog.action === 'rollback' ? 'ops-button ops-button-danger' : 'ops-button ops-button-primary'} disabled={mutationBusy || !reason.trim()} onClick={confirmCandidate}>{mutationBusy ? '提交中…' : '确认候选操作'}</button></footer>
      </OperationsDialog> : null}
      {dialog?.kind === 'decision' ? <OperationsDialog title={dialog.outcome === 'approved' ? '批准决定' : '拒绝决定'} description={dialog.decision.title} onClose={closeDialog}>
        <div className="ops-field"><label htmlFor="ops-decision-reason">决定理由（必填）</label><textarea id="ops-decision-reason" autoFocus value={reason} onChange={event => setReason(event.currentTarget.value)} /></div>
        {mutationErrorView}
        <footer className="ops-dialog-actions"><button type="button" className="ops-button" disabled={mutationBusy} onClick={closeDialog}>取消</button><button type="button" className="ops-button ops-button-primary" disabled={mutationBusy || !reason.trim()} onClick={confirmDecision}>{mutationBusy ? '提交中…' : '提交决定'}</button></footer>
      </OperationsDialog> : null}
      {dialog?.kind === 'provider' ? <OperationsDialog title="退役模型提供商" description={dialog.provider.label + ' · ' + dialog.provider.id} onClose={closeDialog}>
        <p>调用 models/retire。退役清理由宿主执行，控制台不会假定它已经完成。</p>
        <div className="ops-field"><label htmlFor="ops-provider-reason">退役理由（必填）</label><textarea id="ops-provider-reason" autoFocus value={reason} onChange={event => setReason(event.currentTarget.value)} /></div>
        {mutationErrorView}
        <footer className="ops-dialog-actions"><button type="button" className="ops-button" disabled={mutationBusy} onClick={closeDialog}>取消</button><button type="button" className="ops-button ops-button-danger" disabled={mutationBusy || !reason.trim()} onClick={confirmProvider}>{mutationBusy ? '提交中…' : '确认退役'}</button></footer>
      </OperationsDialog> : null}
      {dialog?.kind === 'evidence' ? <OperationsDialog title={'证据 ' + dialog.evidence.id} description="内容来自当前 RPC 快照；外部链接由宿主提供。" onClose={closeDialog} wide>
        <dl className="ops-definition-grid"><div><dt>证据 ID</dt><dd>{dialog.evidence.id}</dd></div><div><dt>来源 ID</dt><dd>{dialog.evidence.sourceId ?? '未提供'}</dd></div><div><dt>状态</dt><dd>{dialog.evidence.state ?? '未提供'}</dd></div></dl>
        <blockquote className="ops-evidence-content">{dialog.evidence.quote ?? dialog.evidence.content ?? '服务端未提供正文，仅保留证据标识。'}</blockquote>
        <footer className="ops-dialog-actions"><a className="ops-button" href="#operations/privacy" onClick={event => { event.preventDefault(); navigate('privacy') }}>前往隐私与审计</a>{dialog.evidence.url?.startsWith('https://') ? <a className="ops-button" href={dialog.evidence.url} target="_blank" rel="noreferrer">打开宿主证据链接</a> : null}</footer>
      </OperationsDialog> : null}
    </div>
  )
}

export default OperationsConsole
