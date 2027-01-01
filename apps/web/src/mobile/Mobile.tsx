import { type AttemptStatus, percent, type ProjectRole, type Verdict } from '@pws/shared'
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { AttemptResult } from '../cases/ResultPanel'
import { useRunEvents } from '../cases/runEvents'
import { ErrorNote } from '../form'
import { shortTime } from '../format'
import { PlanProgress } from '../plans/Progress'
import { useLoad } from '../useLoad'
import { VerdictBadge } from '../Verdict'

/** 開いたときに決め、途中では変えない。画面の向きやキーボードで切り替わると、編集中の内容を失うため */
export const isPhone = (): boolean => matchMedia('(pointer: coarse) and (max-width: 720px), (pointer: coarse) and (max-height: 500px)').matches

interface Row { attemptId: string | null; code: string; name: string; note: string; verdict: Verdict; manual: boolean; stale?: boolean; status: AttemptStatus | null }
interface Batch { id: string; specName: string; environmentName: string; createdAt: string; total: number; finished: number; needsAttention: number; verdicts: Partial<Record<Verdict, number>> }
interface Props { projectId: string; page: 'home' | 'plan' | 'result'; id: string | undefined; sub: string | undefined }

/** スマートフォンでの進捗と結果の確認。編集・実行・判定の記録はPCで行う */
export function Mobile({ page, id, sub, ...p }: Props): ReactNode {
  const tick = useRunEvents(p.projectId, pace)
  const back = (hash: string, text: string): ReactNode => <a className="m-back" href={`#${hash}`}>‹ {text}</a>
  if (page !== 'home' && id && sub) return <main className="m">{back(`${page}/${id}`, 'ケースの一覧')}<AttemptResult key={sub} projectId={p.projectId} attemptId={sub} role={'viewer' satisfies ProjectRole} tick={tick} onChanged={() => {}} /></main>
  if (page === 'plan' && id) return <main className="m">{back('plan', 'テスト計画')}<Plan key={id} {...p} id={id} tick={tick} /></main>
  if (page === 'result' && id) return <main className="m">{back('result', '実行結果')}<BatchCases key={id} {...p} id={id} tick={tick} /></main>
  return <main className="m">{page === 'home' ? <Attention {...p} tick={tick} /> : page === 'plan' ? <PlanList {...p} tick={tick} /> : <Batches {...p} tick={tick} />}</main>
}

/** 通信量を抑えるため、続けて届く通知は3秒ほどにまとめる */
const pace = (): Promise<void> => new Promise((ok) => setTimeout(ok, 700))

/** 変化の通知を受けるたびに取り直す */
function useLive<T>(path: string, tick: number): { data: T | undefined; note: ReactNode } {
  const { data, error, refresh } = useLoad(useCallback((signal: AbortSignal) => api<T>('GET', path, { signal }), [path]))
  useEffect(() => { if (tick > 0) void refresh() }, [tick, refresh])
  return { data, note: error ? <ErrorNote error={error} /> : data ? null : <p className="empty">読み込んでいます…</p> }
}

function Attention({ projectId, tick }: { projectId: string; tick: number }): ReactNode {
  const { data, note } = useLive<{ items: { kind: string; attemptId: string; stepId: string; specName: string; stepName: string; caseCode: string; caseName: string; message: string; environmentName: string }[]; total: number }>(`/projects/${projectId}/attention?limit=50`, tick)
  const [open, setOpen] = useState<string>()
  if (open) return <><button className="m-back" onClick={() => setOpen(undefined)}>‹ 対応が必要</button><AttemptResult key={open} projectId={projectId} attemptId={open} role="viewer" tick={tick} onChanged={() => {}} /></>
  return <><h1>対応が必要 {data && <small>{data.total.toLocaleString()}件</small>}</h1>{note}
    {data?.total === 0 && <p className="empty">対応が必要なものはありません</p>}
    <ul className="m-list" aria-label="対応が必要なもの">{data?.items.map((a) => <li key={a.stepId}><button onClick={() => setOpen(a.attemptId)}><b>{[a.caseCode, a.caseName].filter(Boolean).join(' ') || '（ID未設定）'}</b><span>{a.stepName}: {a.message}</span><small>{a.specName}　{a.environmentName}</small></button></li>)}</ul>
    {data && data.total > 0 && <p className="muted">確認の結果は、PCで記録してください{data.total > data.items.length && `。ほか${(data.total - data.items.length).toLocaleString()}件`}</p>}
  </>
}

function PlanList({ projectId, tick }: { projectId: string; tick: number }): ReactNode {
  const { data, note } = useLive<{ items: { id: string; code: string; name: string; status: 'draft' | 'active' | 'closed'; environmentName: string; items: number }[] }>(`/projects/${projectId}/plans`, tick)
  return <><h1>テスト計画</h1>{note}{data?.items.length === 0 && <p className="empty">計画がまだありません</p>}
    <ul className="m-list" aria-label="テスト計画">{data?.items.map((p) => <li key={p.id}><a href={`#plan/${p.id}`}><b>{p.name}</b><small>{p.code}　{{ draft: '準備中', active: '実行中', closed: '終了' }[p.status]}　{p.environmentName}　{p.items.toLocaleString()}件</small></a></li>)}</ul></>
}

function Plan({ projectId, id, tick }: { projectId: string; id: string; tick: number }): ReactNode {
  const base = `/projects/${projectId}/plans/${id}`
  const [tab, setTab] = useState<'progress' | 'cases'>('progress')
  const { data, note } = useLive<{ items: { caseId: string; caseCode: string; caseName: string; specName: string; latest: Verdict; manual: boolean; stale: boolean; status: AttemptStatus | null; attemptId: string | null; assignee: string | null; plannedOn: string | null }[] }>(`${base}/items`, tick)
  const tabs = <div className="tabs" role="tablist" aria-label="計画の内容">{([['progress', '進捗'], ['cases', 'ケース']] as const).map(([k, label]) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{label}</button>)}</div>
  if (tab === 'progress') return <>{tabs}<PlanProgress base={base} tick={tick} /></>
  return <>{tabs}{note}{data && <Cases base={`plan/${id}`} rows={data.items.map((i) => ({ attemptId: i.attemptId, code: i.caseCode, name: i.caseName, note: [i.specName, i.assignee, i.plannedOn].filter(Boolean).join('　'), verdict: i.latest, manual: i.manual, stale: i.stale, status: i.status }))} />}</>
}

function Batches({ projectId, tick }: { projectId: string; tick: number }): ReactNode {
  const { data, note } = useLive<{ items: Batch[] }>(`/projects/${projectId}/batches?limit=50`, tick)
  return <><h1>実行結果 <small>新しい順に50件まで</small></h1>{note}{data?.items.length === 0 && <p className="empty">まだ実行していません</p>}
    <ul className="m-list" aria-label="実行の一覧">{data?.items.map((b) => <li key={b.id}><a href={`#result/${b.id}`}><b>{b.specName}</b><small>{shortTime(b.createdAt)}　{b.environmentName}</small>
      <span>{b.finished.toLocaleString()} / {b.total.toLocaleString()}件（{percent({ n: b.finished, of: b.total })}）{(['PASS', 'FAIL', 'ERROR', 'REVIEW'] as const).map((v) => b.verdicts[v] ? <span key={v} className="count"><VerdictBadge verdict={v} /> {b.verdicts[v].toLocaleString()}</span> : null)}{b.needsAttention > 0 && <b className="bad">結果確認 {b.needsAttention}</b>}</span></a></li>)}</ul></>
}

function BatchCases({ projectId, id, tick }: { projectId: string; id: string; tick: number }): ReactNode {
  const { data, note } = useLive<{ items: { id: string; caseCode: string; caseName: string; attemptNo: number; status: AttemptStatus; verdict: Verdict; manualVerdict: Verdict | null }[] }>(`/projects/${projectId}/batches/${id}/attempts`, tick)
  return <>{note}{data && <Cases base={`result/${id}`} rows={data.items.map((i) => ({ attemptId: i.id, code: i.caseCode, name: i.caseName, note: i.attemptNo > 1 ? `${i.attemptNo}回目` : '', verdict: i.manualVerdict ?? i.verdict, manual: i.manualVerdict !== null, status: i.status }))} />}</>
}

const PAGE = 100
const FILTERS = { bad: ['失敗', (r: Row) => r.verdict === 'FAIL' || r.verdict === 'ERROR'], review: ['要確認', (r: Row) => r.verdict === 'REVIEW' || r.status === 'RECONCILE'], all: ['すべて', () => true] } as const
function Cases({ base, rows }: { base: string; rows: readonly Row[] }): ReactNode {
  const [chosen, setChosen] = useState<keyof typeof FILTERS>()
  const [shown, setShown] = useState(PAGE)
  // 確かめたいのは失敗なので、あれば先に示す
  const filter = chosen ?? (rows.some(FILTERS.bad[1]) ? 'bad' : 'all')
  const list = rows.filter(FILTERS[filter][1])
  return <>
    <div className="line" role="group" aria-label="絞り込み">{(Object.keys(FILTERS) as (keyof typeof FILTERS)[]).map((k) => <button key={k} aria-pressed={filter === k} onClick={() => { setChosen(k); setShown(PAGE) }}>{FILTERS[k][0]} {rows.filter(FILTERS[k][1]).length.toLocaleString()}</button>)}</div>
    {list.length === 0 && <p className="empty">該当するケースはありません</p>}
    <ul className="m-list" aria-label="ケース">{list.slice(0, shown).map((r, i) => {
      const body = <><span><VerdictBadge verdict={r.verdict} manual={r.manual} stale={r.stale ?? false} status={r.status} /> <b>{r.code || '（ID未設定）'}</b></span>{r.name && <span>{r.name}</span>}{r.note && <small>{r.note}</small>}</>
      return <li key={r.attemptId ?? i}>{r.attemptId ? <a href={`#${base}/${r.attemptId}`}>{body}</a> : <div>{body}</div>}</li>
    })}</ul>
    {list.length > shown && <button onClick={() => setShown(shown + PAGE)}>さらに表示（残り{(list.length - shown).toLocaleString()}件）</button>}
  </>
}
