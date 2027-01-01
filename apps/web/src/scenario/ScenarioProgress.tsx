import { type AttemptStatus, formatCell, hasRole, type ProjectRole, STEP_KIND_TEXT, UNSET } from '@pws/shared'
import { type ReactNode, useCallback, useMemo, useState } from 'react'
import { api } from '../api'
import { type Case, type CaseState, getCases, queryStates, type Spec } from '../cases/api'
import { branches, FlowChart } from '../cases/FlowChart'
import { type Attempt, AttemptTabs, RESTORED, type Step, STATUS, useAttempt } from '../cases/ResultPanel'
import { useRunEvents } from '../cases/runEvents'
import { ErrorNote } from '../form'
import { dayText, planText, shortTime } from '../format'
import { useLoad } from '../useLoad'
import { VerdictBadge } from '../Verdict'
import { Panes } from '../workspace/Workspace'
import { datePassed, overdue, StepDetail } from './StepDetail'

const ATTEMPT_TEXT: Record<AttemptStatus, string> = {
  READY: '開始前', RUNNING: '実行中', WAITING: '待機中', RECONCILE: '結果確認が必要', PAUSING: '中断処理中', PAUSED: '中断中', CANCELLING: '取消処理中', CANCELLED: '取消済み', COMPLETED: '完了', ERROR: 'エラーで停止',
}
const LIST_MAX = 300

/** 最初に見せる工程。人の対応がいるもの、動いているもの、次に始まるものの順に選ぶ */
export const currentStep = (steps: readonly Step[]): Step | undefined =>
  steps.find((s) => s.status === 'RECONCILE' || s.status === 'ERROR' || datePassed(s)) ?? steps.find((s) => s.status === 'WAITING') ?? steps.find((s) => ['SUBMITTING', 'RUNNING', 'READY'].includes(s.status)) ?? steps.findLast((s) => s.status === 'COMPLETED') ?? steps[0]

/** 人が入力する欄のある工程 */
const needsPerson = (s: Step): boolean => s.status === 'RECONCILE' || s.status === 'ERROR' || datePassed(s) || (s.status === 'WAITING' && s.waits.some((w) => w.kind === 'manual' && !w.satisfiedAt))

/** S20 シナリオの進行状況。ケースごとに、工程・待つ理由・引き継ぐ値を追う */
export function ScenarioProgress({ projectId, spec, role, tabs, caseId, onWatch }: { projectId: string; spec: Spec; role: ProjectRole; tabs: ReactNode; caseId: string | undefined; onWatch: (id: string) => void }): ReactNode {
  const base = `/projects/${projectId}/specs/${spec.id}`
  const states = useLoad(useCallback((signal: AbortSignal) => queryStates(base, signal), [base]))
  const { reload, refresh } = states
  const tick = useRunEvents(projectId, refresh)
  const [onlyOpen, setOnlyOpen] = useState(false)
  const all = states.data ?? NONE
  // 自動で選んだケースと工程は、見ている間に切り替えない。入力中のコメントが消えるため
  const [pinned, setPinned] = useState<string>()
  const active = all.find((s) => s.id === caseId) ?? all.find((s) => s.id === pinned) ?? all.find((s) => s.running) ?? all.find((s) => s.attemptId) ?? all[0]
  if (active && active.id !== pinned) setPinned(active.id)
  const listed = useMemo(() => (onlyOpen ? all.filter((s) => s.running) : all), [all, onlyOpen])
  const shown = listed.slice(0, LIST_MAX)
  const ids = [...new Set([...shown.map((s) => s.id), ...(active ? [active.id] : [])])].join()
  const names = useLoad(useCallback(async (signal: AbortSignal) => new Map((ids ? await getCases(base, ids.split(','), signal) : []).map((c: Case) => [c.id, c])), [base, ids]))
  const label = (s: CaseState): string => { const c = names.data?.get(s.id); return c ? [c.code, c.name].filter(Boolean).join(' ') || '（ID未設定）' : '…' }
  const attempt = useAttempt(projectId, active?.attemptId ?? null, tick)
  const data = attempt.data ?? undefined
  const [chosen, setChosen] = useState<{ attempt: string; step: string }>()
  const [auto, setAuto] = useState<string>()
  const step = data && ((chosen?.attempt === data.id ? data.steps.find((s) => s.key === chosen.step) : undefined) ?? data.steps.find((s) => s.id === auto && needsPerson(s)) ?? currentStep(data.steps))
  if (step && step.id !== auto) setAuto(step.id)
  const changed = (): void => { attempt.reload(); reload() }
  if (!states.data) return <Panes center={<>{tabs}{states.error ? <ErrorNote error={states.error} /> : <p className="empty">読み込んでいます…</p>}</>} />
  return (
    <Panes
      center={<>
        {tabs}
        <div className="watch">
          <div className="watch-list">
            <label className="check"><input type="checkbox" checked={onlyOpen} onChange={(e) => setOnlyOpen(e.target.checked)} />終わっていないケースだけ</label>
            <div role="listbox" aria-label="ケース">
              {shown.map((s) => <button key={s.id} role="option" aria-selected={s.id === active?.id} className={`tree-item ${s.id === active?.id ? 'on' : ''}`} title={label(s)} onClick={() => onWatch(s.id)}><span>{label(s)}</span><VerdictBadge verdict={s.latest} status={s.status} stale={s.stale && !s.running} /></button>)}
            </div>
            {listed.length > LIST_MAX && <p className="muted">ほか{(listed.length - LIST_MAX).toLocaleString()}件。「ケース」タブで検索し、結果の「進行状況を開く」から選べます</p>}
            {listed.length === 0 && <p className="empty">{onlyOpen ? '終わっていないケースはありません' : 'ケースがまだありません'}</p>}
          </div>
          <div className="watch-main">
            <ErrorNote error={attempt.error} />
            {active && <Head key={data?.id} {...{ projectId, role }} title={label(active)} attempt={data} onChanged={changed} />}
            {data && step
              ? <Flow attempt={data} selected={step.key} onSelect={(key) => setChosen({ attempt: data.id, step: key })} />
              : <p className="empty">{active ? (active.attemptId ? '読み込んでいます…' : 'まだ実行していません。「ケース」タブで選んで実行してください') : ''}</p>}
          </div>
        </div>
      </>}
      right={data && step ? <StepDetail key={step.id} {...{ projectId, role, step }} attempt={data} onChanged={changed} /> : <p className="empty">工程を選ぶと、待っている条件と引き継ぐ値を表示します</p>}
      bottom={<AttemptTabs key={active?.id} {...{ projectId, role }} attemptId={active?.attemptId ?? null} loaded={attempt} stale={!!active?.stale} onChanged={changed} />}
    />
  )
}
const NONE: CaseState[] = []

/** 試行の全体の状態と、中断・再開・取消 */
export function Head({ projectId, title, attempt, role, onChanged }: { projectId: string; title: string; attempt: Attempt | undefined; role: ProjectRole; onChanged: () => void }): ReactNode {
  const [error, setError] = useState<unknown>()
  const [busy, setBusy] = useState(false)
  const id = attempt?.id
  const act = async (action: 'pause' | 'resume' | 'cancel'): Promise<void> => {
    if (action === 'cancel' && !confirm('この実行を取り消しますか？ 取り消した実行は再開できません。登録済みの業務データは戻りません')) return
    const restored = action === 'resume' && attempt!.restored
    if (restored && !confirm(`${RESTORED}\n\n確かめましたか？ 再開すると、残りの工程を順に送ります`)) return
    setBusy(true)
    setError(undefined)
    try {
      await api('POST', `/projects/${projectId}/attempts/${id}/${action}`, restored ? { body: { confirmedRestored: true } } : {})
      onChanged()
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }
  const open = attempt && !attempt.finishedAt && attempt.intent !== 'CANCEL' && attempt.isLatest && hasRole(role, 'executor')
  return (
    <div className="bar">
      <b className="spec-name">{title}</b>
      {attempt && <span className={`st st-${attempt.status}`}>{ATTEMPT_TEXT[attempt.status]}</span>}
      {open && <>
        <span className="sep" />
        {attempt.intent === 'PAUSE' ? <button className="primary" disabled={busy} onClick={() => void act('resume')}>再開</button> : <button disabled={busy} onClick={() => void act('pause')}>中断</button>}
        <button disabled={busy} onClick={() => void act('cancel')}>取消</button>
        <span className="muted">中断は続きから再開できます。取消は再開できません</span>
      </>}
      <ErrorNote error={error} />
    </div>
  )
}

/** 工程を営業日ごとに並べ、分岐や並行があるときは流れの図も出す */
export function Flow({ attempt, selected, onSelect }: { attempt: Attempt; selected: string; onSelect: (key: string) => void }): ReactNode {
  const { steps, businessDays, plannedDays } = attempt
  const days = [...new Set(steps.map((s) => s.day))].sort((a, b) => a - b)
  const names = new Map(steps.map((s) => [s.key, s.name]))
  return (
    <div className="flow">
      {branches(steps) && <FlowChart steps={steps.map((s) => ({ ...s, tone: `st-${s.status}`, status: STATUS[s.status] }))} selected={selected} onSelect={onSelect} />}
      <table aria-label="工程">
        <thead><tr><th style={{ width: 36 }}>順</th><th>工程</th><th style={{ width: 70 }}>種類</th><th style={{ width: 112 }}>状態</th><th style={{ width: 80 }}>判定</th><th style={{ width: 92 }}>予定</th><th style={{ width: 92 }}>終了</th><th>待つ理由・先に終わる工程</th></tr></thead>
        {days.map((d) => (
          <tbody key={d}>
            {businessDays && <tr className="day"><th colSpan={8}>D{d}　業務日付 {dayText(businessDays[d] ?? '')}　<span>実施の予定 {plannedDays?.[d] ? dayText(plannedDays[d]) : ''}</span></th></tr>}
            {steps.map((s, i) => s.day === d && (
              <tr key={s.key} className={s.key === selected ? 'on' : ''} onClick={() => onSelect(s.key)}>
                <td className="num">{i + 1}</td>
                <td><button className="link" onClick={() => onSelect(s.key)}>{s.name}</button></td>
                <td>{s.kind === 'procedure' ? <span className="muted" title="共通手順の中の工程が、すべて終わったことを表します">まとめ</span> : STEP_KIND_TEXT[s.kind as keyof typeof STEP_KIND_TEXT]}</td>
                <td><span className={`st st-${s.status}`}>{STATUS[s.status]}</span></td>
                <td>{s.verdict !== 'PENDING' && (s.verdict !== 'SKIP' || s.assertions.length > 0) && <VerdictBadge verdict={s.verdict} />}</td>
                <td>{planText(s.plannedAt)}</td><td>{shortTime(s.finishedAt)}</td>
                <td>{overdue(s) && <b className="bad">期限超過　</b>}{s.reason ?? (s.status === 'BLOCKED' ? <span className="muted">{s.after.map((e) => `${names.get(e.key) ?? e.key}${e.branch ? ` › ${e.branch}` : ''}`).join('、')}</span> : '')}</td>
              </tr>
            ))}
          </tbody>
        ))}
      </table>
      {attempt.variables.length > 0 && <p className="note">実行ごとの値: {attempt.variables.map((v) => <span key={v.name}><code>{v.name}</code> = {formatCell(v.value ?? UNSET) || '（空）'}　</span>)}</p>}
    </div>
  )
}
