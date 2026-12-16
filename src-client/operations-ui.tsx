import { useId, type ReactNode } from 'react'
import { IconInbox } from './icons.tsx'
import type { OperationsResource } from './operations-resource.ts'
import { errorMessage, isPermissionError, type OperationsEvidenceReference } from './operations-api.ts'
import { useFocusTrap } from './use-focus-trap.ts'

export function PageHeading({
  eyebrow, title, description, actions,
}: {
  eyebrow?: string
  title: string
  description: string
  actions?: ReactNode
}) {
  return (
    <header className="ops-page-heading">
      <div>
        {eyebrow ? <span className="ops-eyebrow">{eyebrow}</span> : null}
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {actions ? <div className="ops-page-actions">{actions}</div> : null}
    </header>
  )
}

export function EmptyState({
  title, body, action, icon,
}: {
  title: string
  body: string
  action?: ReactNode
  icon?: ReactNode
}) {
  return (
    <div className="ops-empty" data-state="empty">
      <span className="ops-empty-mark" aria-hidden="true">{icon ?? <IconInbox size={20} />}</span>
      <h2>{title}</h2>
      <p>{body}</p>
      {action}
    </div>
  )
}

export function ResourceGate<T>({
  resource,
  integration,
  empty,
  children,
}: {
  resource: OperationsResource<T>
  integration: string
  empty?: { title: string; body: string }
  children: (data: T) => ReactNode
}) {
  if (resource.phase === 'unconnected') {
    return <EmptyState title="此能力尚未接入" body={integration} />
  }
  if (resource.phase === 'loading') {
    return <div className="ops-loading" role="status"><span className="ops-spinner" aria-hidden="true" />正在读取真实数据…</div>
  }
  if (resource.phase === 'error') {
    const denied = isPermissionError(resource.error)
    return (
      <div className={denied ? 'ops-state ops-permission' : 'ops-state ops-error'} role="alert" data-state={denied ? 'permission' : 'error'}>
        <h2>{denied ? '没有访问权限' : '读取失败'}</h2>
        <p>{errorMessage(resource.error)}</p>
        <button type="button" className="ops-button" onClick={resource.reload}>重试</button>
      </div>
    )
  }
  if (resource.data === undefined) {
    return <EmptyState title="没有可用数据" body="服务端未返回数据，未使用演示数据替代。" />
  }
  if (empty && Array.isArray(resource.data) && resource.data.length === 0) {
    return <EmptyState title={empty.title} body={empty.body} />
  }
  return <>{children(resource.data)}</>
}

export function StatusBadge({ value, label }: { value: string; label?: string }) {
  const tone = /(?:Running|healthy|active|completed|approved|promoted|Pass)/iu.test(value) ? 'success'
    : /(?:SafeStopped|failed|critical|rejected|offline|refuted|Fail)/iu.test(value) ? 'danger'
      : /(?:Paused|degraded|warning|pending|candidate|canary|blocked|retiring)/iu.test(value) ? 'warning'
        : 'neutral'
  return <span className={'ops-status ops-status-' + tone} data-status={value}><span className="ops-status-dot" aria-hidden="true" />{label ?? value}</span>
}

function evidenceHref(evidence: OperationsEvidenceReference): string {
  if (!evidence.url) return '#operations/evidence/' + encodeURIComponent(evidence.id)
  try {
    const url = new URL(evidence.url, window.location.origin)
    if (url.protocol === 'https:' || url.protocol === 'http:') return evidence.url
  } catch {
    // A malformed server-provided URL falls back to the internal evidence view.
  }
  if (evidence.url.startsWith('#')) return evidence.url
  return '#operations/evidence/' + encodeURIComponent(evidence.id)
}

export function EvidenceLinks({
  items,
  onOpen,
  label = '证据与审计',
}: {
  items: OperationsEvidenceReference[] | undefined
  onOpen: (evidence: OperationsEvidenceReference) => void
  label?: string
}) {
  if (!items?.length) return <span className="ops-muted">未提供证据链接</span>
  return (
    <div className="ops-evidence-links" aria-label={label}>
      {items.map(item => (
        <a
          key={item.id}
          href={evidenceHref(item)}
          onClick={event => {
            event.preventDefault()
            onOpen(item)
          }}
        >
          查看证据 {item.id}
        </a>
      ))}
    </div>
  )
}

export function OperationsDialog({
  title,
  description,
  children,
  onClose,
  wide = false,
}: {
  title: string
  description?: string
  children: ReactNode
  onClose: () => void
  wide?: boolean
}) {
  const titleId = useId()
  const descriptionId = useId()
  const panel = useFocusTrap<HTMLDivElement>(true, onClose)
  return (
    <div className="ops-dialog-backdrop">
      <div
        ref={panel}
        className={'ops-dialog' + (wide ? ' ops-dialog-wide' : '')}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        tabIndex={-1}
      >
        <header className="ops-dialog-header">
          <div>
            <h2 id={titleId}>{title}</h2>
            {description ? <p id={descriptionId}>{description}</p> : null}
          </div>
          <button type="button" className="ops-icon-button" aria-label={'关闭' + title} onClick={onClose}>×</button>
        </header>
        <div className="ops-dialog-body">{children}</div>
      </div>
    </div>
  )
}
