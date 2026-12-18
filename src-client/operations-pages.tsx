import { useEffect, useMemo, useRef, useState } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ContextApi } from './context-api.ts'
import { ContextGraph } from './ContextGraph.tsx'
import { ContextKnowledge } from './ContextKnowledge.tsx'
import { ContextWorkbench } from './ContextWorkbench.tsx'
import {
  errorMessage,
  isPermissionError,
  type AssistantChatResult,
  type AssistantProposal,
  type CandidateOperation,
  type DeviceRosterEntry,
  type EvolutionExperiment,
  type ExperimentCandidate,
  type OperationsAuditEntry,
  type OperationsConsoleApi,
  type OperationsDecision,
  type OperationsEvaluationResult,
  type OperationsEvidenceReference,
  type OperationsHealth,
  type OperationsModelsResult,
  type OperationsNotification,
  type OperationsTask,
  type OperationsSourceConnection,
  type ProviderDto,
} from './operations-api.ts'
import type { OperationRuntime, OperationState } from './operations-state.ts'
import type { OperationsPage } from './operations-navigation.ts'
import {
  formatMetric,
  formatOperationsTime,
  formatDuration,
  metricEntries,
  recordsFromMemories,
  useOperationsResource,
} from './operations-resource.ts'
import type { OperationsSettings } from './operations-settings.ts'
import { EmptyState, EvidenceLinks, PageHeading, ResourceGate, StatusBadge } from './operations-ui.tsx'
import { IconWarning, IconSpark, IconSend } from './icons.tsx'

interface CommonPageProps {
  contextApi: ContextApi
  operationsApi?: OperationsConsoleApi
  scopeId: string
  revision: number
  onEvidence: (evidence: OperationsEvidenceReference) => void
}

function HealthPanel({ health, reload }: { health: OperationsHealth | undefined; reload?: () => void }) {
  if (!health) return null
  return (
    <section className="ops-panel" aria-labelledby="ops-health-heading">
      <div className="ops-section-heading">
        <div><h2 id="ops-health-heading">存储健康</h2><p>来自 ops/health，不代表任务运行状态。</p></div>
        <StatusBadge value={health.status} />
      </div>
      <dl className="ops-definition-grid">
        <div><dt>存储</dt><dd>{health.storage ?? '未提供'}</dd></div>
        <div><dt>完整性</dt><dd>{health.integrity?.ok === true ? '通过' : health.integrity?.ok === false ? '未通过' : '未提供'}</dd></div>
        <div><dt>作用域</dt><dd>{health.scopes ?? '未提供'}</dd></div>
        <div><dt>知识文档</dt><dd>{health.knowledgeDocuments ?? '未提供'}</dd></div>
        <div><dt>向量错误</dt><dd>{health.vectorError ?? '无'}</dd></div>
        <div><dt>最近备份</dt><dd>{formatOperationsTime(health.lastBackupAt)}</dd></div>
      </dl>
      {health.error ? <p className="ops-inline-error" role="alert">{health.error}</p> : null}
      {reload ? <button type="button" className="ops-button ops-button-quiet" onClick={reload}>刷新健康状态</button> : null}
    </section>
  )
}

function MentalModelsPanel({ operationsApi, scopeId, revision }: { operationsApi?: CommonPageProps['operationsApi']; scopeId: string; revision: number }) {
  const models = useOperationsResource(
    'mental-models:' + scopeId + ':' + revision,
    operationsApi?.mentalModels ? signal => operationsApi.mentalModels!({ scopeId, limit: 8 }, signal) : undefined,
  )
  return (
    <section className="ops-panel">
      <div className="ops-section-heading"><div><h2>心智模型 · 活文档</h2><p>由活跃记忆综合而成的 standing 文档，随来源变化自动更新。</p></div></div>
      <ResourceGate resource={models} integration="接入心智模型后，这里会显示由记忆综合的活文档。" empty={{ title: '暂无心智模型', body: '同一主题积累两条以上活跃记忆后，会自动综合成活文档。' }}>
        {data => <div className="ops-card-list">{(data.items ?? []).map(m => (
          <article className="ops-record-card" key={m.id}>
            <div className="ops-record-top"><StatusBadge value="active" label={m.topic} /><span className="ops-muted">{m.evidenceCount} 条证据 · 置信 {Math.round(m.confidence * 100)}%</span></div>
            <p>{m.summary}</p>
            <p className="ops-mono">rev {m.revision} · 活文档</p>
          </article>
        ))}</div>}
      </ResourceGate>
    </section>
  )
}
function ContextFsPanel({ operationsApi, scopeId }: { operationsApi?: CommonPageProps['operationsApi']; scopeId: string }) {
  const [expanded, setExpanded] = useState<string | null>(null)
  const [entries, setEntries] = useState<{ name: string; uri: string; summary?: string }[]>([])
  const [busy, setBusy] = useState(false)
  if (!operationsApi?.contextFs) return null
  const root = 'context://' + encodeURIComponent(scopeId)
  const toggle = async (category: string) => {
    if (expanded === category) { setExpanded(null); return }
    setExpanded(category); setBusy(true)
    try { const r = await operationsApi.contextFs!({ scopeId, op: 'ls', uri: root + '/' + category }) as { entries?: { name: string; uri: string; summary?: string }[] }; setEntries(r?.entries ?? []) }
    catch { setEntries([]) } finally { setBusy(false) }
  }
  return (
    <section className="ops-panel">
      <div className="ops-section-heading"><div><h2>上下文文件系统</h2><p>context:// 浏览记忆/知识/来源/心智模型，先读摘要再按需加载全文。</p></div></div>
      <div className="ops-fs-tree">
        {['memories', 'knowledge', 'sources', 'mental-models'].map(c => (
          <div key={c} className="ops-fs-node">
            <button type="button" className="ops-fs-dir" aria-expanded={expanded === c} onClick={() => void toggle(c)}><span aria-hidden="true">{expanded === c ? '▾' : '▸'}</span> {c}/</button>
            {expanded === c ? (busy ? <p className="ops-muted ops-fs-loading">读取中…</p> : <ul className="ops-fs-entries">{entries.slice(0, 20).map(e => <li key={e.uri}><span className="ops-mono">{e.name}</span>{e.summary ? <span className="ops-muted"> — {e.summary}</span> : null}</li>)}{!entries.length ? <li className="ops-muted">（空）</li> : null}</ul>) : null}
          </div>
        ))}
      </div>
    </section>
  )
}
export function OverviewPage(props: CommonPageProps & {
  runtime: OperationRuntime
  onNavigate: (page: OperationsPage) => void
}) {
  const health = useOperationsResource(
    'health:' + props.revision,
    props.operationsApi?.health ? signal => props.operationsApi?.health?.(signal) as Promise<OperationsHealth> : undefined,
  )
  return (
    <div className="ops-page">
      <PageHeading title="总览" description="运行状态、存储健康与上下文图谱一览。" />
      <section className="ops-metric-grid" aria-label="真实运行指标">
        <article className="ops-metric"><span>运行状态</span><strong>{props.runtime.state ?? '未接入'}</strong><small>{props.runtime.state ? '第 ' + props.runtime.revision + ' 版' : '运行控制未接入'}</small></article>
        <article className="ops-metric"><span>记忆</span><strong>{health.data?.memories ?? '—'}</strong><small>实时汇总</small></article>
        <article className="ops-metric"><span>知识文档</span><strong>{health.data?.knowledgeDocuments ?? '—'}</strong><small>真实数据</small></article>
        <article className="ops-metric"><span>存储完整性</span><strong>{health.data?.integrity?.ok === true ? '通过' : health.data?.integrity?.ok === false ? '异常' : '—'}</strong><small>{health.data?.status ?? '等待健康检查'}</small></article>
      </section>
      <ResourceGate resource={health} integration="存储健康能力尚未接入，指标保持未知。">
        {data => <HealthPanel health={data} reload={health.reload} />}
      </ResourceGate>
      <MentalModelsPanel operationsApi={props.operationsApi} scopeId={props.scopeId} revision={props.revision} />
      <ContextFsPanel operationsApi={props.operationsApi} scopeId={props.scopeId} />
      <section className="ops-panel ops-graph-panel">
        <div className="ops-section-heading">
          <div><h2>上下文图谱</h2><p>当前作用域 {props.scopeId}</p></div>
          <button type="button" className="ops-button ops-button-quiet" onClick={() => props.onNavigate('memory')}>打开完整工作区</button>
        </div>
        <ContextGraph api={props.contextApi} scopeId={props.scopeId} mode="overview" />
      </section>
    </div>
  )
}

function friendlyLocationTitle(location: string | null | undefined): string | null {
  if (!location) return null
  if (/^https?:\/\//iu.test(location)) {
    try { const u = new URL(location); return u.hostname + (u.pathname !== '/' ? u.pathname.replace(/\/+$/u, '') : '') } catch { /* fall through to path */ }
  }
  const seg = location.replace(/\/+$/u, '').split('/').filter(Boolean).pop()
  return seg ?? location
}

function friendlyTaskTitle(title: string | null | undefined, id: string): string {
  const t = title ?? ''
  if (t && !/^(source|job|memory|doc|document|task):/iu.test(t)) return t
  const prefix = (t || id).split(':')[0]
  const labels: Record<string, string> = { source: '来源同步任务', job: '后台任务', memory: '记忆任务', doc: '文档任务', document: '文档任务', task: '后台任务' }
  return labels[prefix] ?? '后台任务'
}

function SourceConnectionsPage(props: CommonPageProps) {
  const connections = useOperationsResource(
    'source-connections:' + props.scopeId + ':' + props.revision,
    signal => props.operationsApi?.listSources?.(props.scopeId, signal) as Promise<OperationsSourceConnection[]>,
  )
  return (
    <div className="ops-page">
      <PageHeading title="来源" description="管理已授权的文件、网页与仓库来源，查看连接与同步状态。" />
      <ResourceGate resource={connections} integration="接入来源查询后，这里会显示已授权的文件、网页与仓库来源。" empty={{ title: '尚未配置授权来源', body: '添加文件、网页、RSS 或 GitHub 来源后，连接会显示在这里。' }}>
        {items => <div className="ops-card-list">{items.map(source => <article className="ops-record-card" key={source.id}>
          <div className="ops-record-top"><StatusBadge value={source.type} /><StatusBadge value={source.status} /><StatusBadge value={source.mode} /></div>
          <h2>{friendlyLocationTitle(source.location) ?? source.id}</h2>
          <dl className="ops-inline-metadata">
            <div><dt>位置</dt><dd className="ops-break-anywhere">{source.location ?? source.id}</dd></div>
            <div><dt>来源 ID</dt><dd className="ops-break-anywhere">{source.id}</dd></div>
            <div><dt>作用域</dt><dd>{source.scope}</dd></div>
            <div><dt>轮询</dt><dd>{formatDuration(source.pollIntervalMs)}</dd></div>
            <div><dt>更新时间</dt><dd>{formatOperationsTime(source.updatedAt ? Date.parse(source.updatedAt) : null)}</dd></div>
            <div><dt>撤权</dt><dd>{source.revokedAt ?? '未撤权'}</dd></div>
            <div><dt>删除原因</dt><dd>{source.deletionReason ?? '无'}</dd></div>
          </dl>
          <EvidenceLinks items={[{ id: source.id, sourceId: source.id, content: source.location ?? source.id, state: source.status }]} onOpen={props.onEvidence} />
        </article>)}</div>}
      </ResourceGate>
    </div>
  )
}

function MemorySourcesPage(props: CommonPageProps) {
  const memories = useOperationsResource(
    'sources:' + props.scopeId + ':' + props.revision,
    signal => props.contextApi.memories(props.scopeId, { limit: 200 }, signal),
  )
  return (
    <div className="ops-page">
      <PageHeading title="来源" description="查看记忆携带的来源记录与可追溯证据。" />
      <ResourceGate resource={memories} integration="ContextApi.memories 不可用。" empty={{ title: '当前作用域没有来源', body: '尚无记忆携带来源记录。保存或导入真实内容后，来源会出现在这里。' }}>
        {items => {
          const sources = recordsFromMemories(items)
          if (!sources.length) return <EmptyState title="没有可追溯来源" body="记忆存在，但服务端没有返回 ContextSource；不会合成来源。" />
          return <div className="ops-card-list">{sources.map(source => <article className="ops-record-card" key={source.id}>
            <div className="ops-record-top"><StatusBadge value={source.kind} /><span>{formatOperationsTime(source.recordedAt)}</span></div>
            <h2>{source.content || '来源正文为空'}</h2>
            <dl className="ops-inline-metadata"><div><dt>来源 ID</dt><dd>{source.id}</dd></div><div><dt>角色</dt><dd>{source.actorRole}</dd></div><div><dt>完整性</dt><dd>{source.complete ? '完整' : '不完整'}</dd></div><div><dt>谱系</dt><dd>{source.lineageId}</dd></div><div><dt>引用记忆</dt><dd>{source.memoryIds?.length ?? 0}</dd></div></dl>
            <EvidenceLinks items={[{ id: source.id, sourceId: source.id, content: source.content, state: source.complete ? 'complete' : 'incomplete' }]} onOpen={props.onEvidence} />
          </article>)}</div>
        }}
      </ResourceGate>
    </div>
  )
}

export function SourcesPage(props: CommonPageProps) {
  return props.operationsApi?.listSources ? <SourceConnectionsPage {...props} /> : <MemorySourcesPage {...props} />
}

export function KnowledgePage({ contextApi, scopeId }: Pick<CommonPageProps, 'contextApi' | 'scopeId'>) {
  return (
    <div className="ops-page ops-embedded-page">
      <PageHeading title="知识" description="上传文档建立知识库，语义检索并管理分块与索引。" />
      <ContextKnowledge api={contextApi} scopeId={scopeId} />
    </div>
  )
}

export function MemoryPage({ contextApi, sessionId, scopeId, onNavigate }: {
  contextApi: ContextApi
  sessionId?: SessionId
  scopeId: string
  onNavigate: (page: OperationsPage) => void
}) {
  return (
    <div className="ops-page ops-embedded-page">
      <PageHeading title="记忆" description="查看与管理跨会话记忆、知识、关系图谱与待核对记录。" />
      <ContextWorkbench api={contextApi} sessionId={sessionId} scopeId={scopeId} embedded onClose={() => onNavigate('overview')} />
    </div>
  )
}

function evidenceItemsToReferences(task: OperationsTask): OperationsEvidenceReference[] {
  return (task.evidence ?? []).map(item => ({
    id: item.evidence_id,
    content: item.reason,
    state: item.status,
    url: item.evidence_links[0],
  }))
}

export function TasksPage(props: CommonPageProps) {
  const tasks = useOperationsResource(
    'tasks:' + props.scopeId + ':' + props.revision,
    props.operationsApi?.listTasks
      ? signal => props.operationsApi?.listTasks?.(props.scopeId, signal) as Promise<OperationsTask[]>
      : undefined,
  )
  return (
    <div className="ops-page">
      <PageHeading title="任务" description="查看后台任务的运行状态与产出证据。" />
      <ResourceGate
        resource={tasks}
        integration="接入任务查询后，这里会显示后台任务的运行状态与产出证据。"
        empty={{ title: '暂无任务', body: '当前作用域还没有任务。' }}
      >
        {items => <div className="ops-card-list">{items.map(task => (
          <article className="ops-record-card" key={task.id}>
            <div className="ops-record-top"><StatusBadge value={task.status} /><time>{formatOperationsTime(task.updatedAt)}</time></div>
            <h2>{friendlyTaskTitle(task.title, task.id)}</h2>
            <p>{task.detail ?? '暂无更多详情。'}</p>
            <p className="ops-mono">任务 {task.id}{task.scopeId ? ' · ' + task.scopeId : ''}</p>
            <EvidenceLinks items={evidenceItemsToReferences(task)} onOpen={props.onEvidence} />
          </article>
        ))}</div>}
      </ResourceGate>
    </div>
  )
}

function candidateMetrics(baseline: ExperimentCandidate, candidate: ExperimentCandidate) {
  const keys = [...new Set([...Object.keys(baseline.metrics), ...Object.keys(candidate.metrics)])].sort()
  return keys.map(key => ({
    key,
    baseline: baseline.metrics[key],
    candidate: candidate.metrics[key],
    delta: typeof baseline.metrics[key] === 'number' && typeof candidate.metrics[key] === 'number'
      ? (candidate.metrics[key] as number) - (baseline.metrics[key] as number)
      : undefined,
  }))
}

const CANDIDATE_ACTION_LABELS: Record<CandidateOperation, string> = {
  promote: '提升为生产候选',
  startRollout: '开始灰度',
  pauseRollout: '暂停灰度',
  rollback: '回滚',
}

export function ExperimentsPage(props: CommonPageProps & {
  runtimeState: OperationState | null
  onCandidate: (experiment: EvolutionExperiment, candidate: ExperimentCandidate, action: CandidateOperation) => void
}) {
  const experiments = useOperationsResource(
    'experiments:' + props.scopeId + ':' + props.revision,
    props.operationsApi?.listExperiments
      ? signal => props.operationsApi?.listExperiments?.(props.scopeId, signal) as Promise<EvolutionExperiment[]>
      : undefined,
  )
  const [experimentId, setExperimentId] = useState('')
  const [candidateId, setCandidateId] = useState('')
  const items = experiments.data ?? []
  const experiment = items.find(item => item.id === experimentId) ?? items[0]
  const candidate = experiment?.candidates.find(item => item.id === candidateId) ?? experiment?.candidates[0]
  useEffect(() => {
    if (experiment && experiment.id !== experimentId) setExperimentId(experiment.id)
  }, [experiment, experimentId])
  useEffect(() => {
    if (candidate && candidate.id !== candidateId) setCandidateId(candidate.id)
  }, [candidate, candidateId])
  return (
    <div className="ops-page">
      <PageHeading title="进化实验" description="查看候选改进的指标、灰度进度与回滚状态。" />
      {!props.operationsApi?.candidateOperation && props.operationsApi?.listExperiments ? (
        <aside className="ops-integration-note">候选写操作未接入：当前为只读比较。</aside>
      ) : null}
      <ResourceGate
        resource={experiments}
        integration="接入实验查询后，这里会显示候选改进的指标、灰度进度与回滚状态。"
        empty={{ title: '暂无进化实验', body: '当前作用域还没有进化实验。' }}
      >
        {() => experiment ? (
          <div className="ops-experiment-layout">
            <div className="ops-experiment-list" aria-label="实验列表">
              {items.map(item => (
                <button type="button" key={item.id} className={item.id === experiment.id ? 'ops-experiment-item ops-selected' : 'ops-experiment-item'} onClick={() => { setExperimentId(item.id); setCandidateId('') }}>
                  <span>{item.name}</span><StatusBadge value={item.rollout.status} />
                </button>
              ))}
            </div>
            <section className="ops-panel ops-experiment-detail">
              <div className="ops-section-heading">
                <div><h2>{experiment.name}</h2><p>{experiment.id} · revision {experiment.revision} · {formatOperationsTime(experiment.updatedAt)}</p></div>
                <StatusBadge value={experiment.rollout.status} />
              </div>
              <dl className="ops-definition-grid">
                <div><dt>灰度候选</dt><dd>{experiment.rollout.candidateId ?? '未选择'}</dd></div>
                <div><dt>灰度比例</dt><dd>{experiment.rollout.percentage === null ? '未提供' : experiment.rollout.percentage + '%'}</dd></div>
                <div><dt>基线</dt><dd>{experiment.baseline.label}</dd></div>
                <div><dt>样本数</dt><dd>{experiment.rollout.sampleCount ?? experiment.evaluation?.taskCount ?? '未提供'}</dd></div>
                <div><dt>评测结果</dt><dd>{experiment.evaluation?.outcome ?? '未提供'}</dd></div>
                <div><dt>Effect size</dt><dd>{experiment.evaluation?.effectSize === null || experiment.evaluation?.effectSize === undefined ? '未提供' : formatMetric(experiment.evaluation.effectSize)}</dd></div>
                <div><dt>置信区间</dt><dd>{experiment.evaluation ? '[' + formatMetric(experiment.evaluation.confidenceIntervalLower) + ', ' + formatMetric(experiment.evaluation.confidenceIntervalUpper) + ']' : '未提供'}</dd></div>
                <div><dt>回滚状态</dt><dd>{experiment.rollout.status === 'rolledBack' ? '已回滚' : experiment.rollout.reason ?? '未回滚'}</dd></div>
              </dl>
              <div className="ops-candidate-tabs" role="tablist" aria-label="候选比较">
                {experiment.candidates.map(item => <button type="button" role="tab" aria-selected={item.id === candidate?.id} key={item.id} onClick={() => setCandidateId(item.id)}>{item.label}</button>)}
              </div>
              {candidate ? (
                <>
                  <div className="ops-table-wrap">
                    <table className="ops-table">
                      <caption>{experiment.baseline.label} 与 {candidate.label} 的真实指标比较</caption>
                      <thead><tr><th scope="col">指标</th><th scope="col">基线</th><th scope="col">候选</th><th scope="col">差值</th></tr></thead>
                      <tbody>{candidateMetrics(experiment.baseline, candidate).map(row => <tr key={row.key}><th scope="row">{row.key}</th><td>{formatMetric(row.baseline)}</td><td>{formatMetric(row.candidate)}</td><td>{row.delta === undefined ? '未提供' : (row.delta > 0 ? '+' : '') + formatMetric(row.delta)}</td></tr>)}</tbody>
                    </table>
                  </div>
                  <p className="ops-mono">候选 artifact: {candidate.artifactDigest ?? '未提供'}</p>
                  <EvidenceLinks items={(candidate.evidence ?? []).map(item => ({ id: item.evidence_id, content: item.reason, state: item.status, url: item.evidence_links[0] }))} onOpen={props.onEvidence} />
                  <div className="ops-action-row">
                    {(['promote', 'startRollout', 'pauseRollout', 'rollback'] as CandidateOperation[]).map(action => {
                      const requiresRunning = action !== 'rollback'
                      const disabled = !props.operationsApi?.candidateOperation || (requiresRunning && props.runtimeState !== 'Running')
                      return <button type="button" key={action} className={action === 'rollback' ? 'ops-button ops-button-danger' : 'ops-button'} disabled={disabled} title={!props.operationsApi?.candidateOperation ? 'candidateOperation 未接入' : disabled ? '仅 Running 状态可执行；回滚始终保留' : CANDIDATE_ACTION_LABELS[action]} onClick={() => props.onCandidate(experiment, candidate, action)}>{CANDIDATE_ACTION_LABELS[action]}</button>
                    })}
                  </div>
                </>
              ) : <EmptyState title="没有候选" body="实验存在，但服务端未返回可比较的候选。" />}
            </section>
          </div>
        ) : <EmptyState title="没有实验详情" body="服务端没有返回实验详情。" />}
      </ResourceGate>
    </div>
  )
}

function EvaluationResultView({ result, onEvidence }: { result: OperationsEvaluationResult; onEvidence: CommonPageProps['onEvidence'] }) {
  const keys = [...new Set([...Object.keys(result.evaluation), ...Object.keys(result.baseline.evaluation)])].sort()
  return (
    <section className="ops-panel" aria-label="评测结果">
      <div className="ops-section-heading"><div><h2>同证据候选比较</h2><p>{result.model ?? '模型未提供'} · {result.evidenceCount} 条证据 · {result.evidenceTokens ?? 0} tokens</p></div><StatusBadge value={result.sameEvidence ? 'sameEvidence' : 'unknown'} label={result.sameEvidence ? '同一证据' : '证据一致性未确认'} /></div>
      <div className="ops-table-wrap"><table className="ops-table"><thead><tr><th scope="col">指标</th><th scope="col">候选</th><th scope="col">基线</th></tr></thead><tbody>{keys.map(key => <tr key={key}><th scope="row">{key}</th><td>{formatMetric(result.evaluation[key])}</td><td>{formatMetric(result.baseline.evaluation[key])}</td></tr>)}</tbody></table></div>
      <div className="ops-answer-comparison"><article><h3>候选回答</h3><p>{result.text}</p></article><article><h3>基线回答</h3><p>{result.baseline.text}</p></article></div>
      <p>{result.evidenceTruncated ? '证据已按预算截断。' : '证据未标记为截断。'} 证据预算：{result.evidenceTokenBudget ?? 0}。</p>
      <EvidenceLinks items={result.evidence} onOpen={onEvidence} />
    </section>
  )
}

export function EvaluationPage(props: CommonPageProps & { runtimeState: OperationState | null }) {
  const [query, setQuery] = useState('')
  const [expectedAnswer, setExpectedAnswer] = useState('')
  const [budget, setBudget] = useState('0')
  const [result, setResult] = useState<OperationsEvaluationResult | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  if (!props.operationsApi?.evaluate) {
    return <div className="ops-page"><PageHeading title="评测" description="模型回答与证据基线比较。" /><EmptyState title="评测能力尚未接入" body="接入后可在同一批证据上比较模型回答与基线。不会在浏览器内模拟模型。" /></div>
  }
  const submit = async () => {
    if (!query.trim() || !expectedAnswer.trim() || busy) return
    setBusy(true); setError(null)
    const current = new AbortController(); controller.current = current
    try {
      const value = await props.operationsApi?.evaluate?.({
        scopeId: props.scopeId,
        query: query.trim(),
        expectedAnswer: expectedAnswer.trim(),
        evidenceTokenBudget: Math.max(0, Math.min(20000, Number(budget) || 0)),
      }, current.signal)
      if (!current.signal.aborted && value) setResult(value)
    } catch (cause) {
      if (!current.signal.aborted) setError(cause)
    } finally {
      if (!current.signal.aborted) setBusy(false)
    }
  }
  const stopped = props.runtimeState === 'Paused' || props.runtimeState === 'SafeStopped'
  return (
    <div className="ops-page">
      <PageHeading title="评测" description="在同一批证据上比较模型回答与确定性基线的准确性。" />
      <section className="ops-panel ops-form-panel">
        <div className="ops-field"><label htmlFor="ops-eval-query">评测问题</label><textarea id="ops-eval-query" value={query} onChange={event => setQuery(event.currentTarget.value)} placeholder="输入要基于当前作用域证据回答的问题" /></div>
        <div className="ops-field"><label htmlFor="ops-eval-expected">期望答案</label><textarea id="ops-eval-expected" value={expectedAnswer} onChange={event => setExpectedAnswer(event.currentTarget.value)} placeholder="用于答案准确性评估，不会作为检索证据注入" /></div>
        <div className="ops-field"><label htmlFor="ops-eval-budget">证据 token 预算（0 表示不额外打包）</label><input id="ops-eval-budget" type="number" min="0" max="20000" step="256" value={budget} onChange={event => setBudget(event.currentTarget.value)} /></div>
        {stopped ? <p className="ops-inline-warning">运行状态为 {props.runtimeState}，恢复 Running 后才能发起新评测。</p> : null}
        {error ? <div className={isPermissionError(error) ? 'ops-state ops-permission' : 'ops-state ops-error'} role="alert"><h2>{isPermissionError(error) ? '没有评测权限' : '评测失败'}</h2><p>{errorMessage(error)}</p></div> : null}
        <button type="button" className="ops-button ops-button-primary" disabled={busy || stopped || !query.trim() || !expectedAnswer.trim()} onClick={() => void submit()}>{busy ? '评测中…' : '运行真实评测'}</button>
      </section>
      {result ? <EvaluationResultView result={result} onEvidence={props.onEvidence} /> : <EmptyState title="尚未运行评测" body="提交问题与期望答案后，这里会显示模型候选、基线与证据。空结果不会用样例填充。" />}
    </div>
  )
}

export function DecisionsPage(props: CommonPageProps & {
  onDecision: (decision: OperationsDecision, outcome: 'approved' | 'rejected') => void
}) {
  const notifications = useOperationsResource(
    'notifications:' + props.revision,
    props.operationsApi?.listNotifications
      ? signal => props.operationsApi?.listNotifications?.(signal) as Promise<OperationsNotification[]>
      : undefined,
  )
  const decisions = useOperationsResource(
    'decisions:' + props.revision,
    props.operationsApi?.listDecisions
      ? signal => props.operationsApi?.listDecisions?.(signal) as Promise<OperationsDecision[]>
      : undefined,
  )
  return (
    <div className="ops-page">
      <PageHeading title="通知与决定" description="处理待决操作并查看历史决定记录。" />
      <section className="ops-panel"><div className="ops-section-heading"><h2>通知</h2>{notifications.data ? <StatusBadge value="count" label={String(notifications.data.length) + ' 条'} /> : null}</div>
        <ResourceGate resource={notifications} integration="接入通知能力后，这里会显示系统通知。" empty={{ title: '暂无通知', body: '当前没有通知。' }}>
          {items => <div className="ops-card-list">{items.map(item => <article className="ops-record-row" key={item.id}><div><StatusBadge value={item.severity ?? 'info'} /><h3>{item.title}</h3><p>{item.body ?? '无正文'}</p><time>{formatOperationsTime(item.createdAt)}</time></div>{item.decisionId ? <span className="ops-mono">决定 {item.decisionId}</span> : null}</article>)}</div>}
        </ResourceGate>
      </section>
      <section className="ops-panel"><div className="ops-section-heading"><h2>决定与历史</h2>{decisions.data ? <StatusBadge value="count" label={String(decisions.data.filter(item => item.status === 'pending').length) + ' 待决定'} /> : null}</div>
        <ResourceGate resource={decisions} integration="接入决定收件箱后，这里会显示待决操作与历史决定。" empty={{ title: '暂无决定记录', body: '当前没有待决或历史决定。' }}>
          {items => <div className="ops-card-list">{items.map(item => <article className="ops-record-card" key={item.id}><div className="ops-record-top"><StatusBadge value={item.status} /><time>{formatOperationsTime(item.decidedAt ?? item.createdAt)}</time></div><h3>{item.title}</h3><p>{item.reason ?? (item.status === 'pending' ? '等待决定' : '未提供决定理由')}</p><p className="ops-mono">{item.id}{item.actor ? ' · ' + item.actor : ''}</p><EvidenceLinks items={item.evidence} onOpen={props.onEvidence} />{item.status === 'pending' ? <div className="ops-action-row"><button type="button" className="ops-button" disabled={!props.operationsApi?.decide} onClick={() => props.onDecision(item, 'approved')}>批准</button><button type="button" className="ops-button ops-button-danger" disabled={!props.operationsApi?.decide} onClick={() => props.onDecision(item, 'rejected')}>拒绝</button></div> : null}</article>)}</div>}
        </ResourceGate>
      </section>
    </div>
  )
}

export function PrivacyPage(props: CommonPageProps) {
  const health = useOperationsResource('privacy-health:' + props.revision, props.operationsApi?.health ? signal => props.operationsApi?.health?.(signal) as Promise<OperationsHealth> : undefined)
  const audit = useOperationsResource(
    'audit:' + props.scopeId + ':' + props.revision,
    props.operationsApi?.listAudit
      ? signal => props.operationsApi?.listAudit?.(props.scopeId, signal) as Promise<OperationsAuditEntry[]>
      : async signal => (await props.contextApi.changes(props.scopeId, signal)) as OperationsAuditEntry[],
  )
  const [backupBusy, setBackupBusy] = useState(false)
  const [backupError, setBackupError] = useState<unknown>(null)
  const [backupResult, setBackupResult] = useState<Record<string, unknown> | null>(null)
  const backup = async () => {
    if (!props.operationsApi?.backup || backupBusy) return
    setBackupBusy(true); setBackupError(null)
    try { setBackupResult(await props.operationsApi.backup()) } catch (cause) { setBackupError(cause) } finally { setBackupBusy(false) }
  }
  return (
    <div className="ops-page">
      <PageHeading title="隐私与审计" description="查看存储健康、变更记录与备份。" />
      <ResourceGate resource={health} integration="ops/health 未接入。">{data => <HealthPanel health={data} reload={health.reload} />}</ResourceGate>
      <section className="ops-panel"><div className="ops-section-heading"><div><h2>备份</h2><p>ops/backup 在服务端创建真实备份；浏览器不伪造下载文件。</p></div><button type="button" className="ops-button" disabled={!props.operationsApi?.backup || backupBusy} onClick={() => void backup()}>{backupBusy ? '正在备份…' : '创建备份'}</button></div>
        {!props.operationsApi?.backup ? <p className="ops-muted">备份能力尚未接入。</p> : null}
        {backupError ? <div className="ops-state ops-error" role="alert"><p>{errorMessage(backupError)}</p></div> : null}
        {backupResult ? <dl className="ops-definition-grid"><div><dt>备份 ID</dt><dd>{String(backupResult.backupId ?? '未提供')}</dd></div><div><dt>已提交</dt><dd>{String(backupResult.committed ?? '未提供')}</dd></div><div><dt>创建时间</dt><dd>{formatOperationsTime(typeof backupResult.createdAt === 'number' ? backupResult.createdAt : null)}</dd></div><div><dt>服务端路径</dt><dd className="ops-break-anywhere">{String(backupResult.path ?? '未提供')}</dd></div></dl> : null}
      </section>
      <section className="ops-panel"><div className="ops-section-heading"><div><h2>审计记录</h2><p>操作与变更历史</p></div></div>
        <ResourceGate resource={audit} integration="审计 API 未接入。" empty={{ title: '暂无审计记录', body: '当前作用域没有服务端变更记录。' }}>
          {items => <div className="ops-card-list">{items.map(item => <article className="ops-record-row" key={item.id}><div><StatusBadge value={item.action} /><p className="ops-mono">{item.targetId} · revision {item.revision ?? '未提供'}</p><p>{item.reason ?? '未提供原因'}</p><time>{formatOperationsTime(item.at)}</time></div><EvidenceLinks items={item.evidence ?? [{ id: item.targetId, content: item.reason, state: item.action }]} onOpen={props.onEvidence} /></article>)}</div>}
        </ResourceGate>
      </section>
    </div>
  )
}

function providerEvidence(provider: ProviderDto): OperationsEvidenceReference[] {
  return [{ id: provider.id, content: provider.health.error ?? provider.label, state: provider.health.status }]
}

export function ModelsPage(props: CommonPageProps & {
  onRetire: (provider: ProviderDto) => void
}) {
  const models = useOperationsResource('models:' + props.revision, props.operationsApi?.models ? signal => props.operationsApi?.models?.(signal) as Promise<OperationsModelsResult> : undefined)
  return (
    <div className="ops-page">
      <PageHeading title="模型" description="查看已配置的模型提供方、模型与健康状态。" />
      <ResourceGate resource={models} integration="接入模型服务后，这里会显示提供方、模型与健康状态。" empty={{ title: '没有模型', body: '模型服务已响应，但没有可用模型。' }}>
        {data => {
          const providers = data.providers ?? []
          const names = data.models ?? []
          if (!providers.length && !names.length && !(data.items?.length)) {
            return <EmptyState title="没有可用模型" body={data.keyConfigured === false ? '模型密钥尚未配置。请在凭据设置中完成配置；控制台不会收集或显示密钥。' : '提供商与模型列表均为空。'} />
          }
          return <>
            {data.error ? <div className={isPermissionError({ code: data.error }) ? 'ops-state ops-permission' : 'ops-state ops-error'} role="alert"><h2>模型服务返回错误</h2><p>{data.hint ?? data.error}</p>{data.applyUrl?.startsWith('https://') ? <a href={data.applyUrl} target="_blank" rel="noreferrer">打开模型权限申请</a> : null}</div> : null}
            <dl className="ops-definition-grid ops-model-summary"><div><dt>密钥已配置</dt><dd>{data.keyConfigured === undefined ? '未知' : data.keyConfigured ? '是' : '否'}</dd></div><div><dt>配置模型</dt><dd>{data.configured ?? '未固定'}</dd></div><div><dt>自动模型</dt><dd>{data.auto ?? '未提供'}</dd></div><div><dt>Embedding Base URL</dt><dd>{data.embeddingBaseUrl ?? '未提供'}</dd></div></dl>
            {names.length ? <section className="ops-panel"><h2>网关模型</h2><div className="ops-tag-list">{names.map(name => <span className="ops-badge" key={name}>{name}</span>)}</div></section> : null}
            <div className="ops-card-list">{providers.map(provider => <article className="ops-record-card" key={provider.id}><div className="ops-record-top"><StatusBadge value={provider.status} /><StatusBadge value={provider.kind} /></div><h2>{provider.label}</h2><p className="ops-mono">{provider.id}</p><dl className="ops-definition-grid"><div><dt>健康</dt><dd>{provider.health.status}</dd></div><div><dt>延迟</dt><dd>{provider.health.latencyMs === null ? '未提供' : provider.health.latencyMs + ' ms'}</dd></div><div><dt>检查时间</dt><dd>{formatOperationsTime(provider.health.checkedAt)}</dd></div><div><dt>退役状态</dt><dd>{provider.retirement?.state ?? '未退役'}</dd></div></dl><div className="ops-tag-list">{provider.models.map(model => <span className="ops-badge" key={provider.id + ':' + model.id}>{model.id} · {model.version}{model.versionPinned ? ' · pinned' : ''}</span>)}</div>{provider.health.error ? <p className="ops-inline-error">{provider.health.error}</p> : null}<EvidenceLinks items={providerEvidence(provider)} onOpen={props.onEvidence} /><div className="ops-action-row"><button type="button" className="ops-button ops-button-danger" disabled={!props.operationsApi?.retireProvider || provider.status === 'retired' || provider.status === 'retiring'} title={!props.operationsApi?.retireProvider ? 'models/retire 未接入' : '退役提供商'} onClick={() => props.onRetire(provider)}>退役提供商</button></div></article>)}</div>
          </>
        }}
      </ResourceGate>
    </div>
  )
}

function useOnline() {
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' ? null : navigator.onLine)
  useEffect(() => {
    const update = () => setOnline(navigator.onLine)
    window.addEventListener('online', update); window.addEventListener('offline', update)
    return () => { window.removeEventListener('online', update); window.removeEventListener('offline', update) }
  }, [])
  return online
}

export function DevicesSettingsPage(props: CommonPageProps & {
  settings: OperationsSettings
  onSave: (settings: OperationsSettings) => Promise<void>
  onOnboarding: () => void
}) {
  const devices = useOperationsResource('devices:' + props.revision, props.operationsApi?.listDevices ? signal => props.operationsApi?.listDevices?.(signal) as Promise<DeviceRosterEntry[]> : undefined)
  const [draft, setDraft] = useState(props.settings)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [saved, setSaved] = useState(false)
  const online = useOnline()
  useEffect(() => setDraft(props.settings), [props.settings])
  const save = async () => {
    setBusy(true); setError(null); setSaved(false)
    try { await props.onSave(draft); setSaved(true) } catch (cause) { setError(cause) } finally { setBusy(false) }
  }
  return (
    <div className="ops-page">
      <PageHeading title="设备与设置" description="管理已注册设备与控制台显示偏好。" />
      <section className="ops-panel"><div className="ops-section-heading"><div><h2>当前浏览器</h2><p>这是浏览器实时连接信息，不是服务端注册设备。</p></div><StatusBadge value={online === false ? 'offline' : 'active'} label={online === null ? '未知' : online ? '在线' : '离线'} /></div></section>
      <section className="ops-panel"><h2>已注册设备</h2><ResourceGate resource={devices} integration="接入设备查询后，这里会显示已注册设备。不会把当前浏览器冒充为已注册设备。" empty={{ title: '没有已注册设备', body: '设备适配器已接入，返回的 roster 为空。' }}>
        {items => <div className="ops-card-list">{items.map(device => <article className="ops-record-row" key={device.deviceId}><div><StatusBadge value={device.status} /><h3>{device.deviceId}</h3><p>{device.scope} · generation {device.deviceGeneration} · roster epoch {device.rosterEpoch}</p><p>撤销计数 {device.revocationCounter} · 有效期 {formatOperationsTime(device.notAfter)}</p></div></article>)}</div>}
      </ResourceGate></section>
      <section className="ops-panel ops-form-panel"><div className="ops-section-heading"><div><h2>控制台偏好</h2><p>仅保存 UI 偏好，不改变宿主运行状态、模型或隐私配置。</p></div></div>
        <div className="ops-field"><label htmlFor="ops-density">信息密度</label><select id="ops-density" value={draft.density} onChange={event => { setDraft({ ...draft, density: event.currentTarget.value as OperationsSettings['density'] }); setSaved(false) }}><option value="comfortable">舒适</option><option value="compact">紧凑</option></select></div>
        <div className="ops-field"><label htmlFor="ops-motion">动画偏好</label><select id="ops-motion" value={draft.reducedMotion} onChange={event => { setDraft({ ...draft, reducedMotion: event.currentTarget.value as OperationsSettings['reducedMotion'] }); setSaved(false) }}><option value="system">跟随系统</option><option value="reduce">减少动画</option><option value="allow">允许动画</option></select></div>
        <div className="ops-field"><label htmlFor="ops-refresh">健康状态自动刷新</label><select id="ops-refresh" value={draft.refreshIntervalMs} onChange={event => { setDraft({ ...draft, refreshIntervalMs: Number(event.currentTarget.value) as OperationsSettings['refreshIntervalMs'] }); setSaved(false) }}><option value="0">关闭</option><option value="15000">每 15 秒</option><option value="30000">每 30 秒</option><option value="60000">每 60 秒</option></select></div>
        {error ? <div className="ops-state ops-error" role="alert"><h2>设置保存失败</h2><p>{errorMessage(error)}</p></div> : null}
        <div className="ops-action-row"><button type="button" className="ops-button ops-button-primary" disabled={busy} onClick={() => void save()}>{busy ? '保存中…' : '保存设置'}</button><button type="button" className="ops-button" onClick={props.onOnboarding}>重新打开引导</button>{saved ? <span role="status">设置已保存</span> : null}</div>
      </section>
    </div>
  )
}

export function AssistantPage({ operationsApi, scopeId }: { operationsApi?: OperationsConsoleApi; scopeId: string }) {
  const [messages, setMessages] = useState<{ role: 'user' | 'assistant'; content: string; result?: AssistantChatResult }[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [pending, setPending] = useState<AssistantProposal | null>(null)
  const [confirmWord, setConfirmWord] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => { listRef.current?.scrollTo({ top: listRef.current.scrollHeight }) }, [messages, busy])
  const send = async (text: string) => {
    const message = text.trim()
    if (!message || busy || !operationsApi?.assistantChat) return
    setBusy(true); setError(null); setNotice(null)
    const history = messages.slice(-8).map(m => ({ role: m.role, content: m.content }))
    setMessages(current => [...current, { role: 'user', content: message }])
    setInput('')
    try {
      const result = await operationsApi.assistantChat({ scopeId, message, history })
      setMessages(current => [...current, { role: 'assistant', content: result.reply, result }])
      if (result.proposals.length) setPending(result.proposals[0])
    } catch (cause) { setError(cause) }
    finally { setBusy(false) }
  }
  const confirm = async (reject = false) => {
    if (!pending || !operationsApi?.assistantConfirm) return
    if (reject) { setPending(null); setConfirmWord(''); setNotice('已拒绝该操作。'); return }
    setBusy(true); setError(null)
    try {
      await operationsApi.assistantConfirm({ scopeId, proposal: pending, confirmation: pending.risk === 'destructive' ? confirmWord : undefined })
      setNotice('已执行：' + pending.description)
      setMessages(current => [...current, { role: 'assistant', content: '已执行操作：' + pending.description }])
      setPending(null); setConfirmWord('')
    } catch (cause) { setError(cause) } finally { setBusy(false) }
  }
  return (
    <div className="ops-page">
      <PageHeading title="智能助手" description="用一句话完成记忆、知识与状态操作；写入与删除会先请你确认。" />
      {!operationsApi?.assistantChat ? <div className="ops-state ops-permission" role="alert"><h2>助手未接入</h2><p>接入助手能力后，可用自然语言操作记忆、知识与状态。</p></div> : null}
      <section className="ops-panel ops-assistant-panel">
        <div className="ops-assistant-list" ref={listRef} aria-label="助手对话" aria-live="polite">
          {messages.length === 0 && !busy ? (
            <div className="ops-assistant-empty">
              <div className="ops-assistant-empty-icon" aria-hidden="true">✦</div>
              <h2>想做点什么？</h2>
              <p>直接用一句话告诉我，例如「系统状态如何？」「帮我找关于项目 Aurora 的记忆」「记住我喜欢简洁回答」。只读操作即时完成，写入与删除会先请你确认。</p>
            </div>
          ) : null}
          {messages.map((m, i) => (
            <article key={i} className={m.role === 'user' ? 'ops-assistant-msg ops-assistant-user' : 'ops-assistant-msg ops-assistant-bot'}>
              <div className="ops-assistant-avatar" aria-hidden="true">{m.role === 'user' ? '你' : '✦'}</div>
              <div className="ops-assistant-msg-body">
                <div className="ops-assistant-meta">
                  <span className="ops-assistant-name">{m.role === 'user' ? '你' : '智能助手'}</span>
                  {m.result?.model ? <span className="ops-assistant-model">{m.result.model}</span> : null}
                </div>
                <p>{m.content}</p>
                {m.result?.actions?.length ? <div className="ops-assistant-tools">{m.result.actions.map((a, j) => <span className="ops-assistant-tool" key={j}>{a.tool}</span>)}</div> : null}
              </div>
            </article>
          ))}
          {busy ? (
            <div className="ops-assistant-typing" role="status" aria-label="助手思考中">
              <div className="ops-assistant-avatar" aria-hidden="true">✦</div>
              <div className="ops-assistant-typing-bubble"><span className="ops-assistant-dot" /><span className="ops-assistant-dot" /><span className="ops-assistant-dot" /></div>
            </div>
          ) : null}
        </div>
        {notice ? <p role="status" className="ops-assistant-notice">✓ {notice}</p> : null}
        {pending ? (
          <div className="ops-assistant-proposal" role="alertdialog" aria-label="待确认操作">
            <h2><span aria-hidden="true" style={{ color: pending.risk === 'destructive' ? 'var(--ops-warning)' : 'var(--ops-accent)', display: 'inline-flex' }}>{pending.risk === 'destructive' ? <IconWarning /> : <IconSpark />}</span> 待确认 · {pending.description}</h2>
            <details className="ops-assistant-args"><summary>参数 · {pending.tool}</summary><p className="ops-mono">{JSON.stringify(pending.args, null, 2)}</p></details>
            {pending.risk === 'destructive' ? <div className="ops-field"><label htmlFor="ops-assistant-confirm">输入确认词「{pending.confirmation}」以继续</label><input id="ops-assistant-confirm" value={confirmWord} onChange={e => setConfirmWord(e.currentTarget.value)} /></div> : null}
            <div className="ops-action-row">
              <button type="button" className="ops-button ops-button-primary" disabled={busy || (pending.risk === 'destructive' && confirmWord !== pending.confirmation)} onClick={() => void confirm(false)}>确认执行</button>
              <button type="button" className="ops-button" disabled={busy} onClick={() => void confirm(true)}>拒绝</button>
            </div>
          </div>
        ) : null}
        <div className="ops-assistant-composer">
          {error ? <div className="ops-inline-error" role="alert">{errorMessage(error)}</div> : null}
          <form className="ops-assistant-input" onSubmit={e => { e.preventDefault(); void send(input) }}>
            <input aria-label="助手输入" placeholder="输入请求，回车发送…" value={input} onChange={e => setInput(e.currentTarget.value)} disabled={busy} />
            <button type="submit" className="ops-button ops-button-primary" aria-label="发送" disabled={busy || !input.trim()}><IconSend /><span className="ops-sr-only">发送</span></button>
          </form>
          <div className="ops-tag-list ops-assistant-suggestions">
            {['系统状态如何？', '搜索我的记忆', '列出已授权来源'].map(s => <button type="button" key={s} className="ops-badge ops-assistant-suggestion" disabled={busy} onClick={() => void send(s)}>{s}</button>)}
          </div>
        </div>
      </section>
    </div>
  )
}

