import { type AttemptStatus, type ProjectRole, type StepStatus, todayInTokyo, type Verdict } from '@pws/shared'
import { type ReactNode, useCallback, useState } from 'react'
import { api } from '../api'
import { AttemptTabs, STATUS, useAttempt } from '../cases/ResultPanel'
import { useRunEvents } from '../cases/runEvents'
import { ErrorNote } from '../form'
import { dayText, planText, shortTime } from '../format'
import { StepDetail } from '../scenario/StepDetail'
import { usePersisted } from '../persist'
import { useLoad } from '../useLoad'
import { VerdictBadge } from '../Verdict'
import { Panes, Workspace } from '../workspace/Workspace'

interface Attention { kind: 'reconcile' | 'manual' | 'overdue' | 'date_passed'; attemptId: string; stepId: string; caseId: string; specId: string; specKind: string; specName: string; caseCode: string; caseName: string; environmentName: string; stepName: string; message: string | null; since: string; requestedBy: string }
interface Open { attemptId: string; stepId: string; caseId: string; specId: string; specName: string; caseCode: string; caseName: string; environmentName: string; status: AttemptStatus; stepName: string; stepStatus: StepStatus; message: string | null; businessDate: string | null; plannedAt: string | null; requestedBy: string }
interface Batch { id: string; specName: string; environmentName: string; requestedBy: string; createdAt: string; total: number; finished: number; needsAttention: number; verdicts: Partial<Record<Verdict, number>> }

interface Scheduled { planId: string; planName: string; environmentName: string; caseId: string; caseCode: string; caseName: string; specName: string; specKind: string; plannedOn: string; assignee: string | null; mine: boolean; running: boolean }

const KIND: Record<Attention['kind'], [name: string, tone: string]> = { reconcile: ['結果の確認', 'RECONCILE'], overdue: ['期限超過', 'ERROR'], date_passed: ['業務日付の超過', 'ERROR'], manual: ['人の確認', 'WAITING'] }
const today = (s: string | null): boolean => s !== null && new Date(s).toDateString() === new Date().toDateString()
const more = (total: number, shown: number): ReactNode => total > shown && <p className="muted note">ほか{(total - shown).toLocaleString()}件。上から対応すると、続きを表示します</p>

/** S02 ホーム。人が動かないと進まないものを、ここだけで処理できるようにする */
export function Home({ projectId, role }: { projectId: string; role: ProjectRole }): ReactNode {
  const base = `/projects/${projectId}`
  const [mine, setMine] = usePersisted('home.mine', false)
  const { data, error, reload, refresh } = useLoad(useCallback(async (signal: AbortSignal) => {
    const [schedule, attention, open, batches] = await Promise.all([
      api<{ items: Scheduled[]; total: number; mine: number }>('GET', `${base}/schedule?limit=200${mine ? '&mine=true' : ''}`, { signal }),
      api<{ items: Attention[]; total: number }>('GET', `${base}/attention?limit=100`, { signal }), api<{ items: Open[]; total: number }>('GET', `${base}/open-scenarios?limit=200`, { signal }), api<{ items: Batch[] }>('GET', `${base}/batches?limit=20`, { signal }),
    ])
    return { schedule, attention, open, batches: batches.items }
  }, [base, mine]))
  const tick = useRunEvents(projectId, refresh)
  const [view, setView] = useState<'attention' | 'today' | 'open' | 'recent'>('attention')
  const [chosen, setChosen] = useState<{ attemptId: string; stepId: string }>()
  const attempt = useAttempt(projectId, chosen?.attemptId ?? null, tick)
  const step = attempt.data?.steps.find((s) => s.id === chosen?.stepId)
  const changed = (): void => { attempt.reload(); reload() }
  if (!data) return <main className="page">{error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>}</main>
  const { schedule, attention, open, batches } = data
  const now = todayInTokyo()
  const failed = batches.filter((b) => b.verdicts.FAIL || b.verdicts.ERROR)
  const due = open.items.filter((o) => today(o.plannedAt)).length
  const pick = (r: { attemptId: string; stepId: string }) => ({ className: chosen?.stepId === r.stepId ? 'on' : '', onClick: () => setChosen({ attemptId: r.attemptId, stepId: r.stepId }) })
  const caseName = (r: Attention | Open): ReactNode => <button className="link">{[r.caseCode, r.caseName].filter(Boolean).join(' ') || '（ID未設定）'}</button>
  const views = [['attention', '対応が必要', attention.total], ['today', '本日の予定', schedule.total], ['open', '進行中のシナリオ', open.total], ['recent', '最近の実行', batches.length]] as const
  return (
    <Workspace storageKey="home" left={
      <div role="tablist" aria-label="ホームの内容" aria-orientation="vertical">
        {views.map(([id, name, n]) => <button key={id} role="tab" aria-selected={view === id} className={`tree-item ${view === id ? 'on' : ''}`} onClick={() => { setView(id); setChosen(undefined) }}><span>{name}</span><small className={id === 'attention' && n > 0 ? 'bad' : ''}>{n.toLocaleString()}</small></button>)}
        {schedule.mine > 0 && <p className="muted note">本日の予定のうち、自分の担当 {schedule.mine.toLocaleString()}件</p>}
        {due > 0 && <p className="muted note">今日が予定のシナリオ {due.toLocaleString()}件</p>}
      </div>
    }>
      <Panes
        center={<div className="flow">
          <ErrorNote error={error} />
          {view === 'attention' && failed.length > 0 && <p className="note" role="region" aria-label="失敗のある最近の実行">失敗のある最近の実行: {failed.slice(0, 5).map((b) => <span key={b.id}><a href={`#result/${b.id}`}>{b.specName}（{shortTime(b.createdAt)}）</a> {(['FAIL', 'ERROR'] as const).map((v) => b.verdicts[v] ? <span key={v} className="count"><VerdictBadge verdict={v} /> {b.verdicts[v].toLocaleString()}件　</span> : null)}</span>)}{failed.length > 5 && <>ほか{failed.length - 5}件は「最近の実行」にあります</>}</p>}
          {view === 'attention' && (attention.items.length === 0 ? <p className="empty">対応が必要なものはありません</p> : <>
            <table aria-label="対応が必要なもの">
              <thead><tr><th style={{ width: 110 }}>内容</th><th>ケース</th><th>仕様</th><th>工程</th><th>理由</th><th>環境</th><th style={{ width: 92 }}>いつから</th><th>実行者</th></tr></thead>
              <tbody>{attention.items.map((a) => <tr key={a.stepId} {...pick(a)}><td><span className={`st st-${KIND[a.kind][1]}`}>{KIND[a.kind][0]}</span></td><td>{caseName(a)}</td><td>{a.specName}</td><td>{a.stepName}</td><td>{a.message}</td><td>{a.environmentName}</td><td>{shortTime(a.since)}</td><td>{a.requestedBy}</td></tr>)}</tbody>
            </table>{more(attention.total, attention.items.length)}
          </>)}
          {view === 'today' && <>
            <div className="bar"><label className="check"><input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />自分の担当だけ</label><span className="muted">進行中の計画で、今日までに予定していて、まだ判定の出ていないケースです</span></div>
            {schedule.items.length === 0 ? <p className="empty">{mine ? '自分の担当で、今日までに残っている予定はありません' : '今日までに残っている予定はありません'}</p> : <>
              <table aria-label="本日の予定">
                <thead><tr><th style={{ width: 170 }}>予定日</th><th>計画</th><th>ケース</th><th>仕様</th><th style={{ width: 120 }}>担当</th><th>環境</th><th style={{ width: 90 }}>状態</th></tr></thead>
                <tbody>{schedule.items.map((i) => <tr key={`${i.planId}/${i.caseId}`}><td className={i.plannedOn < now ? 'bad' : ''}>{i.plannedOn}{i.plannedOn < now && '（超過）'}</td><td><a href={`#plan/${i.planId}`}>{i.planName}</a></td><td>{[i.caseCode, i.caseName].filter(Boolean).join(' ') || '（ID未設定）'}</td><td>{i.specName}</td><td>{i.mine ? <b>{i.assignee}</b> : i.assignee ?? <span className="bad">担当なし</span>}</td><td>{i.environmentName}</td><td>{i.running ? '実行中' : '未実行'}</td></tr>)}</tbody>
              </table>{more(mine ? schedule.mine : schedule.total, schedule.items.length)}
            </>}
          </>}
          {view === 'open' && (open.items.length === 0 ? <p className="empty">進行中のシナリオはありません</p> : <>
            <table aria-label="進行中のシナリオ">
              <thead><tr><th style={{ width: 92 }}>予定</th><th style={{ width: 130 }}>業務日付</th><th>ケース</th><th>シナリオ</th><th>いまの工程</th><th style={{ width: 112 }}>状態</th><th>待つ理由</th><th>環境</th></tr></thead>
              <tbody>{open.items.map((o) => <tr key={o.attemptId} {...pick(o)}><td>{planText(o.plannedAt)}{today(o.plannedAt) && <b>（今日）</b>}</td><td>{o.businessDate && dayText(o.businessDate)}</td><td>{caseName(o)}</td><td><a href={`#scenario/${o.specId}/${o.caseId}`}>{o.specName}</a></td><td>{o.stepName}</td><td><span className={`st st-${o.status === 'PAUSED' ? 'PAUSED' : o.stepStatus}`}>{o.status === 'PAUSED' ? '中断中' : STATUS[o.stepStatus]}</span></td><td>{o.message}</td><td>{o.environmentName}</td></tr>)}</tbody>
            </table>{more(open.total, open.items.length)}
          </>)}
          {view === 'recent' && (batches.length === 0 ? <p className="empty">まだ実行していません</p> : (
            <table aria-label="最近の実行">
              <thead><tr><th style={{ width: 130 }}>開始</th><th>仕様</th><th>環境</th><th>進み具合</th><th>結果</th><th>実行者</th></tr></thead>
              <tbody>{batches.map((b) => <tr key={b.id}><td>{shortTime(b.createdAt)}</td><td><a href={`#result/${b.id}`}>{b.specName}</a></td><td>{b.environmentName}</td><td>{b.finished.toLocaleString()} / {b.total.toLocaleString()}件</td><td>{(['FAIL', 'ERROR', 'REVIEW', 'PASS'] as const).map((v) => b.verdicts[v] ? <span key={v} className="count"><VerdictBadge verdict={v} /> {b.verdicts[v].toLocaleString()}　</span> : null)}{b.needsAttention > 0 && <span className="bad">結果確認 {b.needsAttention}</span>}</td><td>{b.requestedBy}</td></tr>)}</tbody>
            </table>
          ))}
        </div>}
        {...(view !== 'recent' && view !== 'today' && {
          right: attempt.data && step ? <StepDetail key={step.id} {...{ projectId, role, step }} attempt={attempt.data} onChanged={changed} /> : <p className="empty">左の行を選ぶと、内容の確認と対応ができます</p>,
          bottom: chosen ? <AttemptTabs key={chosen.attemptId} {...{ projectId, role }} attemptId={chosen.attemptId} loaded={attempt} onChanged={changed} /> : <p className="empty">行を選ぶと、これまでの結果と証跡を表示します</p>,
        })}
      />
    </Workspace>
  )
}
