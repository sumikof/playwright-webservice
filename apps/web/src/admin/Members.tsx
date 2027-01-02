import { PROJECT_ROLES, type ProjectRole, ROLE_NAMES } from '@pws/shared'
import { type ReactNode, useCallback, useDeferredValue, useEffect, useState } from 'react'
import { api } from '../api'
import { ErrorNote } from '../form'
import { useLoad } from '../useLoad'
import { GroupMappings } from './GroupMappings'

interface Member { userId: string; displayName: string; loginName: string | null; role: ProjectRole; viaGroup: boolean; disabled: boolean }
interface Candidate { id: string; displayName: string; loginName: string | null }

const RoleSelect = ({ value, onChange, label, disabled }: { value: ProjectRole; onChange: (r: ProjectRole) => void; label: string; disabled?: boolean }): ReactNode => (
  <select aria-label={label} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as ProjectRole)}>
    {PROJECT_ROLES.map((r) => <option key={r} value={r}>{ROLE_NAMES[r]}</option>)}
  </select>
)

export function Members({ projectId, onChanged }: { projectId: string; onChanged: () => void }): ReactNode {
  const base = `/projects/${projectId}`
  const { data, error, reload } = useLoad(useCallback((signal: AbortSignal) => api<{ items: Member[] }>('GET', `${base}/members`, { signal }), [base]))
  const [failure, setFailure] = useState<unknown>()
  const [q, setQ] = useState('')
  const [role, setRole] = useState<ProjectRole>('designer')
  const deferred = useDeferredValue(q.trim())
  const [found, setFound] = useState<Candidate[]>([])
  useEffect(() => {
    if (deferred === '') return
    const abort = new AbortController()
    api<{ items: Candidate[] }>('GET', `${base}/member-candidates?q=${encodeURIComponent(deferred)}`, { signal: abort.signal })
      .then((r) => setFound(r.items), (err: unknown) => { if (!abort.signal.aborted) setFailure(err) })
    return () => abort.abort()
  }, [base, deferred, data])
  const run = async (work: Promise<void>): Promise<void> => {
    setFailure(undefined)
    try {
      await work
      onChanged()
    } catch (err) {
      setFailure(err)
    }
    reload()
  }
  return (
    <section aria-label="所属と役割">
      <h2>所属と役割</h2>
      <ErrorNote error={failure ?? error} />
      <div className="line">
        <input aria-label="追加する利用者を検索" placeholder="名前・利用者名で検索して追加" value={q} onChange={(e) => setQ(e.target.value)} />
        <RoleSelect label="追加する役割" value={role} onChange={setRole} />
      </div>
      {deferred !== '' && (
        <ul className="found">
          {found.map((u) => (
            <li key={u.id}>
              <span>{u.displayName} <small className="muted">{u.loginName}</small></span>
              <button onClick={() => void run(api('PUT', `${base}/members/${u.id}`, { body: { role } }))}>{ROLE_NAMES[role]}として追加</button>
            </li>
          ))}
          {found.length === 0 && <li className="muted">追加できる利用者が見つかりません</li>}
        </ul>
      )}
      <table className="list">
        <thead><tr><th>名前</th><th>利用者名</th><th>役割</th><th><span className="sr-only">操作</span></th></tr></thead>
        <tbody>
          {data?.items.map((m) => (
            <tr key={`${m.userId}${m.viaGroup}`}>
              <td>{m.displayName}{m.disabled && <small className="muted">（無効）</small>}</td><td>{m.loginName}</td>
              <td>
                {m.viaGroup ? `${ROLE_NAMES[m.role]}（グループ連携）` : (
                  <RoleSelect label={`${m.displayName}の役割`} value={m.role} disabled={m.disabled} onChange={(r) => void run(api('PUT', `${base}/members/${m.userId}`, { body: { role: r } }))} />
                )}
              </td>
              <td>{!m.viaGroup && <button onClick={() => confirm(`${m.displayName} の所属を外しますか？`) && void run(api('DELETE', `${base}/members/${m.userId}`))}>外す</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <GroupMappings projectId={projectId} onChanged={() => { reload(); onChanged() }} />
    </section>
  )
}
