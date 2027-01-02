import type { Verdict } from '@pws/shared'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, messageOf } from '../api'
import { usePersisted } from '../persist'
import { explainWait, type TableActions } from '../table/TableEditor'
import { useLoad } from '../useLoad'
import { VerdictBadge } from '../Verdict'
import type { CaseRow } from './CaseWorkspace'
import { type Dates, type Preset, StartDate, useStartCheck } from './startCheck'
import { RESTORED } from './ResultPanel'

interface Finding { level: 'error' | 'warning'; at: string; message: string }
interface Check { total: number; runnable: number; writes: { name: string; unclassified: boolean }[]; setup: Finding[]; cases: { id: string; findings: Finding[] }[]; dates: Dates | null; presets: Preset[]; restored: number }
/** 開始日の業務日付が決まらないときは、確認の画面で入力できるようにする */
const needsDate = (check: Check): boolean => check.dates !== null || check.setup.some((f) => f.message.includes('開始日（D0）'))
interface Batch { id: string; environmentName: string; requestedBy: string; total: number; finished: number; needsAttention: number; paused: number; restored: number; verdicts: Partial<Record<Verdict, number>> }

/** これ以上の件数は、押し間違いを防ぐため件数を示して確かめる */
const CONFIRM_FROM = 100

export function RunControls({ projectId, specId, rows, tick, actions: { targets, save, notify }, busy }: { projectId: string; specId: string; rows: readonly CaseRow[]; tick: number; actions: TableActions; busy: boolean }): ReactNode {
  const { data: environments } = useLoad(useCallback((signal: AbortSignal) => api<{ items: { id: string; name: string }[] }>('GET', `/projects/${projectId}/environments`, { signal }), [projectId]))
  const batches = useLoad(useCallback((signal: AbortSignal) => api<{ items: Batch[] }>('GET', `/projects/${projectId}/batches?specId=${specId}&open=true&limit=20`, { signal }), [projectId, specId]))
  const { reload } = batches
  useEffect(() => { if (tick > 0) reload() }, [tick, reload])
  const [stored, setEnvironment] = usePersisted<string>(`run.environment.${projectId}`, '')
  const [working, setWorking] = useState(false)
  const [confirming, setConfirming] = useState<{ ids: string[]; check: Check }>()

  const list = environments?.items ?? []
  const env = list.find((e) => e.id === stored) ?? list[0]
  const failed = rows.filter((r) => (r.state.latest === 'FAIL' || r.state.latest === 'ERROR') && !r.state.running)
  const executed = new Set(rows.filter((r) => r.state.attempts > 0).map((r) => r.id))

  // 応答を失っても、同じ内容をもう一度押したときは同じ要求として扱い、二重に実行しない
  const lost = useRef<{ body: string; key: string }>(undefined)
  const start = async (ids: string[], fresh: boolean, businessDate?: string, confirmedRestored = false): Promise<void> => {
    const body = { specId, environmentId: env!.id, caseIds: ids, fresh, ...(businessDate && { businessDate }), ...(confirmedRestored && { confirmedRestored }) }
    const text = JSON.stringify(body)
    const key = lost.current?.body === text ? lost.current.key : crypto.randomUUID()
    lost.current = { body: text, key }
    const r = await api<{ started: number; skipped: { id: string; reason: string }[] }>('POST', `/projects/${projectId}/batches`, { headers: { 'idempotency-key': key }, body }).catch((err: unknown) => {
      if (err instanceof ApiError && err.status > 0 && err.status < 500) lost.current = undefined
      throw err
    })
    lost.current = undefined
    const skipped = r.skipped.length > 0 ? `。${r.skipped.length.toLocaleString()}件は実行していません（${r.skipped[0]!.reason}）` : ''
    notify({ text: `${env!.name} で${r.started.toLocaleString()}件の実行を始めました${skipped}`, tone: skipped ? 'warn' : 'info', ...(skipped && { errors: r.skipped.map((s) => ({ id: s.id, col: 'code' })) }) })
  }
  const guard = async (work: () => Promise<void>): Promise<void> => {
    setWorking(true)
    try {
      await work()
    } catch (err) {
      notify({ text: messageOf(err), tone: 'warn' })
    } finally {
      setWorking(false)
    }
  }
  const inspect = (environmentId: string, ids: string[], businessDate?: string): Promise<Check> => api<Check>('POST', `/projects/${projectId}/specs/${specId}/check`, { body: { environmentId, caseIds: ids, ...(businessDate && { businessDate }) } })
  const request = (ids: string[]): Promise<void> => guard(async () => {
    if (!(await save())) return
    const check = await explainWait(inspect(env!.id, ids), notify)
    const repeated = check.writes.length > 0 && ids.some((id) => executed.has(id))
    if (check.setup.length > 0 || check.cases.length > 0 || check.restored > 0 || repeated || needsDate(check) || ids.length >= CONFIRM_FROM) setConfirming({ ids, check })
    else await start(ids, false)
  })
  const off = busy || working || !env

  return (
    <>
      <select aria-label="実行する環境" value={env?.id ?? ''} onChange={(e) => setEnvironment(e.target.value)} disabled={list.length === 0} title="実行する環境">
        {list.length === 0 && <option value="">環境なし</option>}
        {list.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
      </select>
      <button className="run" disabled={off || targets.size === 0} title={env ? undefined : '「環境・設定」で環境と接続先を登録してください'} onClick={() => void request([...targets])}>▶ 実行（{targets.size.toLocaleString()}件）</button>
      {failed.length > 0 && <button disabled={off} onClick={() => void request(failed.map((r) => r.id))}>失敗のみ再実行（{failed.length.toLocaleString()}件）</button>}
      {batches.data?.items.filter((b) => b.finished < b.total).map((b) => (
        <span key={b.id} className="progress" role="status" aria-label="実行の進捗">
          <progress max={b.total} value={b.finished} />{b.environmentName} {b.finished.toLocaleString()} / {b.total.toLocaleString()}件
          {(['FAIL', 'ERROR'] as const).map((v) => b.verdicts[v] ? <span key={v} className="count"><VerdictBadge verdict={v} />{b.verdicts[v]}</span> : null)}
          {b.needsAttention > 0 && <span className="bad">結果確認 {b.needsAttention}</span>}
          {([['pause', '中断'], ['resume', '再開']] as const).filter(([action]) => (action === 'resume' ? b.paused > 0 : b.finished + b.paused < b.total)).map(([action, label]) => <button key={action} disabled={working} title={action === 'pause' ? '続きから再開できます。送信済みの操作は、結果を受け取ってから止まります' : '中断したところから続けます'} onClick={() => void guard(async () => {
            const restored = action === 'resume' && b.restored > 0
            if (restored && !confirm(`${RESTORED}（${b.restored.toLocaleString()}件）\n\n全てのケースについて確かめましたか？ 1件ずつ再開するか取り消すには、ケースを選び、下の結果の欄で行ってください`)) return
            const { changed } = await api<{ changed: number }>('POST', `/projects/${projectId}/batches/${b.id}/${action}`, restored ? { body: { confirmedRestored: true } } : {})
            notify({ text: `${changed.toLocaleString()}件を${label}しました`, tone: 'info' })
          })}>{label}</button>)}
          <button disabled={working} title={`${b.requestedBy} の実行。送信済みの操作は、結果を受け取ってから止まります`} onClick={() => {
            if (confirm(`残り${(b.total - b.finished).toLocaleString()}件の実行を取り消しますか？ 取り消した実行は再開できません。登録済みの業務データは戻りません`)) void guard(async () => { await api('POST', `/projects/${projectId}/batches/${b.id}/cancel`) })
          }}>取消</button>
        </span>
      ))}
      {confirming && env && <Confirm {...confirming} environment={env.name} rows={rows} repeated={confirming.ids.filter((id) => executed.has(id)).length} onClose={() => setConfirming(undefined)} onStart={(fresh, businessDate, seen) => { const { ids } = confirming; setConfirming(undefined); void guard(() => start(ids, fresh, businessDate, seen)) }} inspect={(date) => inspect(env.id, confirming.ids, date)} />}
    </>
  )
}

function Confirm({ check: first, environment, rows, repeated, inspect, onStart, onClose }: { inspect: (date?: string) => Promise<Check>; check: Check; environment: string; rows: readonly CaseRow[]; repeated: number; onStart: (fresh: boolean, businessDate: string | undefined, seen: boolean) => void; onClose: () => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const [fresh, setFresh] = useState(false)
  const [seen, setSeen] = useState(false)
  const date = useStartCheck(inspect, first)
  const { check } = date
  const codes = new Map(rows.map((r) => [r.id, r.cells.code?.k === 'text' ? r.cells.code.v : '（ID未設定）']))
  const blocked = check.cases.filter((c) => c.findings.some((f) => f.level === 'error'))
  const warned = check.cases.length - blocked.length
  // 同じ理由をまとめ、多いものから示す
  const reasons = [...Map.groupBy(check.cases.flatMap((c) => c.findings.map((f) => ({ id: c.id, ...f }))), (f) => `${f.level}:${f.message}`).values()].sort((a, b) => b.length - a.length)
  return (
    <dialog ref={ref} className="dialog" aria-label="実行の確認" onCancel={onClose}>
      <h2>{environment} で{check.runnable.toLocaleString()}件を実行します</h2>
      {check.setup.map((f) => <p key={f.message} className={f.level === 'error' ? 'bad' : 'muted'}>{f.message}</p>)}
      {(needsDate(check) || needsDate(first)) && <StartDate value={date} />}
      {check.writes.length > 0 && <p>業務データを更新する操作: <b>{check.writes.map((w) => `${w.name}${w.unclassified ? '（未分類）' : ''}`).join('、')}</b></p>}
      {repeated > 0 && check.writes.length > 0 && <p className="bad">{repeated.toLocaleString()}件は実行済みです。もう一度更新するため、同じデータが二重に登録されることがあります</p>}
      {check.restored > 0 && <><p className="restored">{check.restored.toLocaleString()}件は、{RESTORED}</p><p><label className="check"><input type="checkbox" checked={seen} onChange={(e) => setSeen(e.target.checked)} />業務画面で、登録されていないことを確かめました</label></p></>}
      {blocked.length > 0 && <p className="bad">入力に問題がある{blocked.length.toLocaleString()}件は実行しません</p>}
      {warned > 0 && <p className="muted">{warned.toLocaleString()}件は契約の範囲外の値を含みますが、そのまま送ります</p>}
      {reasons.length > 0 && (
        <ul className="reasons">{reasons.slice(0, 20).map((g) => <li key={`${g[0]!.level}${g[0]!.message}`}>{g[0]!.message}<small className="muted">　{g.length.toLocaleString()}件: {g.slice(0, 5).map((f) => codes.get(f.id)).join('、')}{g.length > 5 && ' ほか'}</small></li>)}</ul>
      )}
      {repeated > 0 && <label className="check"><input type="checkbox" checked={fresh} onChange={(e) => setFresh(e.target.checked)} />再実行ではなく、新しい実行として数え直す（初回の結果を今回のものにする）</label>}
      <div className="line end"><button onClick={onClose}>やめる</button><button className="primary" autoFocus disabled={check.runnable === 0 || date.pending || (check.restored > 0 && !seen)} onClick={() => onStart(fresh, date.businessDate, seen)}>{check.runnable.toLocaleString()}件を実行する</button></div>
    </dialog>
  )
}
