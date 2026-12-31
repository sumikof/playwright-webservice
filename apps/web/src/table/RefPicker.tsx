import { type ReactNode, useCallback, useState } from 'react'
import { api } from '../api'
import { useLoad } from '../useLoad'

export interface Reference { path: string; label: string }

/** 参照を、名前を覚えていなくても選べるようにする */
export function RefPicker({ projectId, label, onPick, extra = [] }: { projectId: string; label: string; onPick: (path: string) => void; extra?: readonly Reference[] }): ReactNode {
  const [open, setOpen] = useState(false)
  return (
    <span className="refpicker" onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}>
      <button type="button" aria-expanded={open} aria-label={`${label}に参照を入れる`} title="共通データや環境別の値を参照する" onClick={() => setOpen((v) => !v)}>参照…</button>
      {open && <RefList projectId={projectId} extra={extra} onPick={(p) => { onPick(p); setOpen(false) }} />}
    </span>
  )
}

function RefList({ projectId, extra, onPick }: { projectId: string; extra: readonly Reference[]; onPick: (path: string) => void }): ReactNode {
  const { data } = useLoad(useCallback((signal: AbortSignal) => api<{ items: Reference[] }>('GET', `/projects/${projectId}/references`, { signal }), [projectId]))
  const [q, setQ] = useState('')
  const words = q.toLowerCase().split(/\s+/)
  const found = [...extra, ...(data?.items ?? [])].filter((r) => words.every((w) => `${r.path} ${r.label}`.toLowerCase().includes(w)))
  return (
    <div className="popover refs" role="dialog" aria-label="参照の選択">
      <input autoFocus type="search" aria-label="参照を検索" placeholder="名前で検索" value={q} onChange={(e) => setQ(e.target.value)} />
      <ul>
        {found.slice(0, 50).map((r) => <li key={r.path}><button type="button" onClick={() => onPick(r.path)}><b>{r.label}</b> <code>{r.path}</code></button></li>)}
        {data && found.length === 0 && <li className="muted">参照できる値がありません。「共通資産」や「環境・設定」で登録できます</li>}
        {found.length > 50 && <li className="muted">ほか{(found.length - 50).toLocaleString()}件。検索で絞り込んでください</li>}
      </ul>
    </div>
  )
}
