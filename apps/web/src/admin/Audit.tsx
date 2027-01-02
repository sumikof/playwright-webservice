import { AUDIT_ACTIONS, AUDIT_CHANNELS, auditActionName } from '@pws/shared'
import { Fragment, type ReactNode, useCallback, useState } from 'react'
import { api, download } from '../api'
import { ErrorNote } from '../form'
import { useLoad } from '../useLoad'

interface Entry {
  id: string; at: string; action: string; outcome: string; channel: string; actor: string | null; loginName: string | null; token: string | null
  targetType: string | null; targetId: string | null; target: string | null; project: string | null; requestId: string | null; detail: unknown
}
interface Page { items: Entry[]; nextCursor: string | null }
const TARGETS: Record<string, string> = {
  user: '利用者', spec: '仕様', environment: '環境', plan: '計画', suite: 'スイート', project: 'プロジェクト', shared_data: '共通データ', api_token: 'APIトークン', system: '対象システム', calendar: 'カレンダー', operation: '操作',
  artifact: '証跡', attempt: '試行', batch: '実行', step_execution: '工程', group: 'グループ', secret: '秘密', import: '取込',
}
const SYSTEM = /^(system|auth|user|identity|project|member|group_mapping|audit)\./
const time = (s: string): string => new Date(s).toLocaleString('ja-JP')
const daysAgo = (n: number): string => { const d = new Date(Date.now() - n * 86_400_000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }

/** 誰が、いつ、何をしたか。projectId がなければ、システム全体の操作 */
export function Audit({ projectId }: { projectId?: string }): ReactNode {
  const base = projectId ? `/projects/${projectId}/audit` : '/audit'
  const [filter, setFilter] = useState({ from: daysAgo(30), to: '', actorId: '', action: '', outcome: '' })
  const query = new URLSearchParams(Object.entries({
    ...filter, from: filter.from && new Date(`${filter.from}T00:00:00`).toISOString(), to: filter.to && new Date(new Date(`${filter.to}T00:00:00`).getTime() + 86_400_000).toISOString(),
  }).filter(([, v]) => v !== '')).toString()
  const { data: first, error, reload } = useLoad(useCallback((signal: AbortSignal) => api<Page>('GET', `${base}?${query}`, { signal }), [base, query]))
  const { data: actors } = useLoad(useCallback((signal: AbortSignal) => api<{ items: { id: string; name: string }[] }>('GET', `${base}/actors`, { signal }), [base]))
  const [more, setMore] = useState<{ of: Page; items: Entry[]; nextCursor: string | null }>()
  const [failure, setFailure] = useState<unknown>()
  const [open, setOpen] = useState<string>()
  const [busy, setBusy] = useState(false)
  const rest = more && more.of === first ? more : undefined
  const items = [...(first?.items ?? []), ...(rest?.items ?? [])]
  const cursor = rest ? rest.nextCursor : first?.nextCursor
  const run = async (work: () => Promise<unknown>): Promise<void> => { setBusy(true); setFailure(undefined); await work().catch(setFailure); setBusy(false) }
  const set = (v: Partial<typeof filter>): void => setFilter({ ...filter, ...v })
  return (
    <main className="page audit">
      <h1>{projectId ? '監査ログ' : 'システム全体の監査ログ'}</h1>
      {!projectId && <p className="muted">ログイン、利用者、プロジェクト、所属の操作です。プロジェクトの中の操作は、各プロジェクトの管理者が「環境・設定」から見ます。</p>}
      <div className="line wrap">
        <label>開始日 <input type="date" value={filter.from} onChange={(e) => set({ from: e.target.value })} /></label>
        <label>終了日 <input type="date" value={filter.to} onChange={(e) => set({ to: e.target.value })} /></label>
        <label>操作した人 <select aria-label="操作した人" value={filter.actorId} onChange={(e) => set({ actorId: e.target.value })}><option value="">全員</option>{actors?.items.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
        <label>操作 <select aria-label="操作の種類" value={filter.action} onChange={(e) => set({ action: e.target.value })}><option value="">すべて</option>{Object.entries(AUDIT_ACTIONS).filter(([k]) => projectId || SYSTEM.test(k)).map(([k, n]) => <option key={k} value={k}>{n}</option>)}</select></label>
        <label>結果 <select aria-label="操作の結果" value={filter.outcome} onChange={(e) => set({ outcome: e.target.value })}><option value="">すべて</option><option value="success">成功</option><option value="failure">失敗</option></select></label>
        <button onClick={reload}>最新にする</button><button disabled={busy} onClick={() => void run(() => download(`${base}/export?${query}`))}>CSVで保存</button>
      </div>
      <ErrorNote error={failure ?? error} />
      <table className="list">
        <thead><tr><th>日時</th><th>操作した人</th><th>経路</th><th>操作</th><th>対象</th>{!projectId && <th>プロジェクト</th>}<th>結果</th><th><span className="sr-only">操作</span></th></tr></thead>
        <tbody>
          {items.map((e) => <Fragment key={e.id}>
            <tr>
              <td className="nowrap">{time(e.at)}</td><td>{e.actor ?? (e.channel === 'worker' ? '（自動）' : '（不明）')}{e.loginName && <small className="muted">　{e.loginName}</small>}</td>
              <td>{AUDIT_CHANNELS[e.channel as keyof typeof AUDIT_CHANNELS] ?? e.channel}{e.token && <small className="muted">　{e.token}</small>}</td><td>{auditActionName(e.action)}</td>
              <td>{e.targetType && <small className="muted">{TARGETS[e.targetType] ?? e.targetType}　</small>}{e.target ?? (e.targetId && e.targetId.length > 36 ? `${e.targetId.slice(0, 36)}…` : e.targetId)}</td>
              {!projectId && <td>{e.project}</td>}<td className={e.outcome === 'success' ? undefined : 'bad'}>{e.outcome === 'success' ? '成功' : '失敗'}</td>
              <td className="actions"><button aria-expanded={open === e.id} onClick={() => setOpen(open === e.id ? undefined : e.id)}>詳細</button></td>
            </tr>
            {open === e.id && <tr><td colSpan={projectId ? 7 : 8} className="detail"><dl><dt>操作の種類</dt><dd><code>{e.action}</code></dd>{e.targetId && <><dt>対象のID</dt><dd><code>{e.targetId}</code></dd></>}{e.requestId && <><dt>問い合わせ番号</dt><dd><code>{e.requestId}</code></dd></>}{e.detail !== null && <><dt>内容</dt><dd><pre>{JSON.stringify(e.detail, null, 2)}</pre></dd></>}</dl></td></tr>}
          </Fragment>)}
          {first && items.length === 0 && <tr><td colSpan={8} className="muted">当てはまる記録はありません</td></tr>}
        </tbody>
      </table>
      {cursor && <p><button disabled={busy} onClick={() => void run(async () => { const next = await api<Page>('GET', `${base}?${query}&cursor=${encodeURIComponent(cursor)}`); setMore({ of: first!, items: [...(rest?.items ?? []), ...next.items], nextCursor: next.nextCursor }) })}>さらに読み込む</button></p>}
    </main>
  )
}
