import { useEffect, useState } from 'react'
import { errorMessage, type OperationsConsoleApi, type OperationsDirectoryRecommendations } from './operations-api.ts'
import { useOperationsResource } from './operations-resource.ts'
import { ResourceGate, StatusBadge } from './operations-ui.tsx'

export function DirectoryAuthorization({ operationsApi, scopeId, onChanged }: {
  operationsApi?: OperationsConsoleApi
  scopeId: string
  onChanged: () => void
}) {
  const listRecommendations = operationsApi?.listDirectoryRecommendations
  const resource = useOperationsResource<OperationsDirectoryRecommendations>('directory-recommendations:' + scopeId, listRecommendations ? signal => listRecommendations(scopeId, signal) : undefined)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [pendingRevoke, setPendingRevoke] = useState<string | null>(null)
  useEffect(() => {
    if (!resource.data) return
    setSelected(new Set(resource.data.items.filter(item => item.selected && item.exists && !item.granted).map(item => item.id)))
  }, [resource.data])
  const run = async (work: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true); setError(null)
    try { await work(); onChanged(); resource.reload() }
    catch (cause) { setError(cause) }
    finally { setBusy(false) }
  }
  return <ResourceGate resource={resource} integration="当前宿主未提供目录推荐与授权 API；不会自动读取任何目录。">
    {data => <div className="ops-directory-authorization">
      <p>仅读取明确授权的目录；授权后可在本机自动对账，不上传云端。敏感目录、秘密文件、临时文件和云占位默认排除。</p>
      <fieldset className="ops-directory-list" disabled={busy}>
        <legend>选择本次授权目录</legend>
        {data.items.map(item => <div className="ops-directory-option" key={item.id}>
          <input id={'directory-' + item.id} type="checkbox" checked={item.granted || selected.has(item.id)} disabled={busy || !item.exists || item.granted} onChange={() => {
            setSelected(current => {
              const next = new Set(current)
              if (next.has(item.id)) next.delete(item.id); else next.add(item.id)
              return next
            })
          }} />
          <label htmlFor={'directory-' + item.id}><strong>{item.label}</strong><small>{item.path}</small></label>
          <StatusBadge value={item.granted ? 'active' : item.status} label={item.granted ? '已授权' : item.exists ? item.status === 'revoked' ? '已撤权' : '可授权' : '目录不存在'} />
          {item.granted && item.sourceId ? pendingRevoke === item.sourceId ? <span className="ops-directory-revoke-confirm">
            <button type="button" className="ops-button ops-button-danger" disabled={busy} onClick={() => void run(async () => {
              if (!operationsApi?.revokeDirectory) throw new Error('revokeDirectory 未接入')
              await operationsApi.revokeDirectory({ scopeId, sourceId: item.sourceId as string })
              setPendingRevoke(null)
            })}>确认撤权</button>
            <button type="button" className="ops-button" disabled={busy} onClick={() => setPendingRevoke(null)}>取消</button>
          </span> : <button type="button" className="ops-button ops-button-quiet" disabled={busy} onClick={() => setPendingRevoke(item.sourceId)}>撤权</button> : null}
        </div>)}
      </fieldset>
      <div className="ops-directory-grant-actions">
        <button type="button" className="ops-button ops-button-primary" disabled={busy || selected.size === 0 || !operationsApi?.grantDirectories} onClick={() => void run(async () => {
          if (!operationsApi?.grantDirectories) throw new Error('grantDirectories 未接入')
          await operationsApi.grantDirectories({ scopeId, directoryIds: [...selected] })
        })}>{busy ? '正在更新授权…' : '授权选中目录'}</button>
        <span className="ops-muted">仅创建本地只读来源；授权后自动对账，不上传。</span>
      </div>
      <div className="ops-sensitive-defaults"><strong>默认排除</strong><div className="ops-tag-list">{data.excludedDefaults.map(item => <span className="ops-badge ops-badge-neutral" key={item}>{item}</span>)}</div></div>
      {error ? <p className="ops-inline-error" role="alert">{errorMessage(error)}</p> : null}
    </div>}
  </ResourceGate>
}
