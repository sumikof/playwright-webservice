import { type AttemptStatus, type Binding, type CellValue, type ControlIntent, type Edge, formatCell, hasRole, parseCell, type ProjectRole, type StepStatus, type Verdict } from '@pws/shared'
import { type ReactNode, useCallback, useEffect, useState } from 'react'
import { api } from '../api'
import { ErrorNote, Form } from '../form'
import type { TableColumn } from '../table/TableEditor'
import { type Loaded, useLoad } from '../useLoad'
import { VerdictBadge } from '../Verdict'
import type { CaseState } from './api'
import { type Failure, Records, type Review } from './Records'
import { type CaseRow, isStale } from './CaseWorkspace'
import { type Artifact, Evidence } from './Evidence'
import { History } from './History'

export interface Step {
  id: string; key: string; name: string; kind: string; status: StepStatus; verdict: Verdict; reason: string | null; outcomeUncertain: boolean; sideEffect: string
  input: unknown; output: unknown; error: { message: string; at?: string } | null; startedAt: string | null; finishedAt: string | null
  submissions: { requestId: string; externalRunId: string | null; outcome: string; submittedAt: string; reconciliation: { comment?: string } | null; reconciledBy: string | null }[]
  externalSteps: { name: string; status: 'passed' | 'failed'; durationMs: number; error?: { message: string } }[] | null
  assertions: { name: string; rule: { op?: string; actual?: Binding }; expected?: unknown; actual?: unknown; verdict: Verdict; reason: string }[]
  neededOutputs: string[]
  /** 送った時点で、環境に入っていた版 */ builds: Partial<Record<'system' | 'db' | 'api', string>> | null
  after: Edge[]; day: number; plannedAt: string | null; expectedBusinessDate: string | null; observedBusinessDate: string | null; deadlineAt: string | null; requireComment: boolean
  waits: { id: string; kind: string; config: { at?: string; date?: string; key?: string; label?: string; operationId?: string }; satisfiedAt: string | null; satisfiedBy: string | null; lastEvaluatedAt: string | null; evidence: { message: string; output?: unknown; result?: 'ok' | 'ng'; comment?: string } | null }[]
  artifacts: Artifact[]
}
export interface Attempt {
  id: string; restored: boolean; keepEvidence: boolean; evidenceExpiresAt: string | null; attemptNo: number; status: AttemptStatus; verdict: Verdict; manualVerdict: Verdict | null; reviews: Review[]; failures: Failure[]; startedAt: string | null; finishedAt: string | null; environmentName: string; requestedBy: string; isLatest: boolean; steps: Step[]; variables: { name: string; value: CellValue }[]; intent: ControlIntent; businessDays: string[] | null; plannedDays: string[] | null
}
type Summary = Omit<Attempt, 'restored' | 'keepEvidence' | 'evidenceExpiresAt' | 'reviews' | 'failures' | 'steps' | 'isLatest' | 'variables' | 'intent' | 'businessDays' | 'plannedDays'>

const TABS = ['期待値・実測値', '証跡', '判定・原因', '工程と送受信'] as const
export const STATUS: Record<StepStatus, string> = {
  BLOCKED: '前工程待ち', READY: '順番待ち', SUBMITTING: '送信中', RUNNING: '実行中', WAITING: '条件待ち', RECONCILE: '結果確認が必要', COMPLETED: '完了', ERROR: 'エラー', SKIPPED: '対象外', CANCELLED: '取消済み',
}
const OUTCOME: Record<string, string> = { pending: '応答待ち', accepted: '受付', not_accepted: '受け付けられず', rejected: '拒否', unknown: '結果不明', reconciled_done: '実行済みと確認', reconciled_not_executed: '未実行と確認' }
export const time = (s: string | null): string => (s ? new Date(s).toLocaleString('ja-JP') : '—')
export const show = (v: unknown): string => (v === undefined ? '（値なし）' : v === null ? 'NULL' : v === '' ? '（空文字）' : typeof v === 'object' ? JSON.stringify(v) : String(v))

/** ケース表の下に出す結果。履歴から過去の試行も開ける */
export function ResultPanel({ projectId, row, columns, role, tick, onChanged, onRestored, onWatch }: {
  onWatch?: () => void
  /** 渡すと、前の版に戻せる */
  onRestored?: (() => void) | undefined
  projectId: string; row: CaseRow; columns: readonly TableColumn<Omit<CaseState, 'id'>>[]; role: ProjectRole; tick: number; onChanged: () => void
}): ReactNode {
  const [chosen, setChosen] = useState<string>()
  const { state } = row
  // 履歴から選んだ試行は、新しい試行が始まるまで表示し続ける
  const [latestSeen, setLatestSeen] = useState(state.attemptId)
  if (latestSeen !== state.attemptId) { setLatestSeen(state.attemptId); setChosen(undefined) }
  const attemptId = chosen ?? state.attemptId
  return (
    <AttemptResult {...(onWatch && { onWatch })} {...{ projectId, attemptId, role, tick, onChanged }} stale={isStale(row)} badge={<VerdictBadge verdict={state.latest} manual={state.manual} status={state.status} stale={isStale(row)} environment={state.environment} />}
      more={[
        { name: '試行履歴', body: (open) => (attemptId ? <Attempts {...{ projectId, tick }} caseId={row.id} current={attemptId} onOpen={(id) => { setChosen(id); open() }} /> : NOT_RUN) },
        { name: '変更履歴', body: () => (row.saved ? <History {...(onRestored && { onRestored })} path={`/projects/${projectId}/cases/${row.id}`} titles={new Map(columns.map((c) => [c.key, c.title]))} reloadKey={row.saved} /> : <p className="empty">まだ保存していないケースです</p>) },
      ]} />
  )
}
const NOT_RUN = <p className="empty">実行すると、期待値と実測値の差がここに表示されます</p>

/** 1つの試行。実行の変化が届くたびに読み直す */
export function useAttempt(projectId: string, attemptId: string | null, tick: number): Loaded<Attempt | null> {
  const loaded = useLoad(useCallback(async (signal: AbortSignal) => (attemptId ? api<Attempt>('GET', `/projects/${projectId}/attempts/${attemptId}`, { signal }) : null), [projectId, attemptId]))
  const { reload } = loaded
  useEffect(() => { if (tick > 0) reload() }, [tick, reload])
  return loaded
}

/** 1つの試行の中断・再開・取消 */
export function useAttemptAction(projectId: string, attempt: Attempt | undefined, onChanged: () => void): { act: (action: 'pause' | 'resume' | 'cancel') => Promise<void>; busy: boolean; error: unknown } {
  const [error, setError] = useState<unknown>()
  const [busy, setBusy] = useState(false)
  const act = async (action: 'pause' | 'resume' | 'cancel'): Promise<void> => {
    if (action === 'cancel' && !confirm('この実行を取り消しますか？ 取り消した実行は再開できません。登録済みの業務データは戻りません')) return
    const restored = action === 'resume' && attempt!.restored
    if (restored && !confirm(`${RESTORED}\n\n確かめましたか？ 再開すると、残りの工程を順に送ります`)) return
    setBusy(true)
    setError(undefined)
    try {
      await api('POST', `/projects/${projectId}/attempts/${attempt!.id}/${action}`, restored ? { body: { confirmedRestored: true } } : {})
      onChanged()
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }
  return { act, busy, error }
}

/** 1つの試行の結果 */
export function AttemptResult({ tick, ...props }: Omit<AttemptTabsProps, 'loaded'> & { tick: number }): ReactNode {
  const loaded = useAttempt(props.projectId, props.attemptId, tick)
  const { data } = loaded
  const { act, busy, error } = useAttemptAction(props.projectId, data ?? undefined, () => { loaded.reload(); props.onChanged() })
  const paused = data && data.intent === 'PAUSE' && !data.finishedAt && hasRole(props.role, 'executor')
  return <AttemptTabs {...props} loaded={loaded} control={paused && <div className="bar" role="group" aria-label="中断中の実行"><b>中断中</b><button className="primary" disabled={busy} onClick={() => void act('resume')}>この実行を再開</button><button disabled={busy} onClick={() => void act('cancel')}>この実行を取消</button><ErrorNote error={error} /></div>} />
}

interface AttemptTabsProps {
  onWatch?: () => void; control?: ReactNode
  projectId: string; attemptId: string | null; role: ProjectRole; loaded: Loaded<Attempt | null>; onChanged: () => void; stale?: boolean; badge?: ReactNode; more?: { name: string; body: (openResult: () => void) => ReactNode }[]
}
export function AttemptTabs({ projectId, attemptId, role, loaded: { data, error, reload }, onChanged, stale = false, badge, more = [], onWatch, control }: AttemptTabsProps): ReactNode {
  const [tab, setTab] = useState<string>(TABS[0])
  const changed = (): void => { reload(); onChanged() }
  const files = data?.steps.flatMap((s) => s.artifacts.map((a) => ({ ...a, step: s.name }))) ?? []

  const body = (): ReactNode => {
    const extra = more.find((m) => m.name === tab)
    if (extra) return extra.body(() => setTab(TABS[0]))
    if (!attemptId) return NOT_RUN
    if (!data) return error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>
    if (tab === '証跡') return <Evidence {...{ projectId, files, role }} attempt={data} onChanged={changed} finished={data.finishedAt !== null} />
    if (tab === '判定・原因') return <Records {...{ projectId }} attempt={data} canRecord={hasRole(role, 'executor')} onChanged={changed} />
    return tab === '工程と送受信' ? <Steps attempt={data} /> : <Checks {...{ projectId }} canRun={hasRole(role, 'executor')} attempt={data} onChanged={changed} />
  }
  return (
    <div className="result">
      {data?.restored && <p className="restored">{RESTORED}</p>}
      {control}
      <div className="tabs" role="tablist" aria-label="結果の内容">
        {[...TABS, ...more.map((m) => m.name)].map((t) => <button key={t} role="tab" aria-selected={t === tab} onClick={() => setTab(t)}>{t}{t === '証跡' && files.length > 0 && `（${files.length}）`}{t === '判定・原因' && data && data.reviews.length + data.failures.length > 0 && `（${data.reviews.length + data.failures.length}）`}</button>)}
        {onWatch && data && <button className="link-tab" onClick={onWatch}>進行状況を開く →</button>}
        <span className="push">{data ? <>{data.manualVerdict && '自動 '}<VerdictBadge verdict={data.verdict} status={data.status} stale={stale && data.isLatest} />{data.manualVerdict && <> 手動 <VerdictBadge verdict={data.manualVerdict} /></>}</> : badge}</span>
        <span className="muted">
          {data ? `${data.environmentName}　${time(data.finishedAt ?? data.startedAt)}　試行${data.attemptNo}回目${data.isLatest ? '' : '（最新ではありません）'}　${data.requestedBy}` : ''}
        </span>
      </div>
      <div className="result-body">{body()}</div>
    </div>
  )
}

const unfinished = ({ status, steps }: Attempt): string => {
  const step = steps.find((s) => s.startedAt && !s.finishedAt) ?? steps.find((s) => s.status === 'READY') ?? steps.find((s) => !s.finishedAt)
  const state = status === 'PAUSED' ? '中断しています' : step?.status === 'WAITING' ? '条件が成り立つのを待っています' : step?.status === 'READY' ? '始まるのを待っています' : 'を実行しています…'
  return state.startsWith('を') ? `${step?.name ?? ''}${state}` : `${step?.name ?? ''}: ${state}`
}

function Checks({ projectId, attempt, canRun, onChanged }: { projectId: string; attempt: Attempt; canRun: boolean; onChanged: () => void }): ReactNode {
  const act = { projectId, onChanged }
  const usable = canRun && attempt.isLatest
  return (
    <>
      {attempt.steps.map((s) => (
        <section key={s.id} aria-label={`${s.name}の結果`}>
          {s.status === 'RECONCILE' && <ReconcileBox {...act} step={s} enabled={usable} />}
          {s.error && <ErrorBox {...act} restored={attempt.restored} step={s} enabled={usable && attempt.status === 'ERROR'} />}
          {!s.error && !['RECONCILE', 'SKIPPED', 'BLOCKED'].includes(s.status) && s.reason && <p className="note muted">{s.name}: {s.reason}</p>}
        </section>
      ))}
      {attempt.steps.some((s) => s.assertions.length > 0) ? (
        <table>
          <thead><tr><th>判定</th><th>工程</th><th>検証</th><th>期待値</th><th>実測値</th><th>理由</th></tr></thead>
          <tbody>{attempt.steps.flatMap((s) => s.assertions.map((a, i) => (
            <tr key={`${s.id}/${i}`} className={a.verdict === 'FAIL' || a.verdict === 'ERROR' ? 'bad' : ''}>
              <td><VerdictBadge verdict={a.verdict} /></td><td>{s.name}</td><td>{a.name}</td><td className="val">{show(a.expected)}</td><td className="val">{isDiff(a.actual) ? <RowsDiff diff={a.actual} /> : show(a.actual)}</td><td>{a.verdict === 'PASS' ? '' : a.reason}</td>
            </tr>
          )))}</tbody>
        </table>
      ) : <p className="muted">{attempt.finishedAt ? '検証した項目はありません' : unfinished(attempt)}</p>}
    </>
  )
}

interface Diff { rows: number; missing: Record<string, unknown>[]; extra: Record<string, unknown>[]; different: { row: string; column: string; expected: unknown; actual: unknown }[] }
const isDiff = (v: unknown): v is Diff => typeof v === 'object' && v !== null && 'missing' in v && 'different' in v
/** 明細の差を、足りない行・余分な行・違う値に分けて示す */
function RowsDiff({ diff }: { diff: Diff }): ReactNode {
  const table = (title: string, rows: Record<string, unknown>[]): ReactNode => rows.length > 0 && <div><b>{title}</b><table><thead><tr>{Object.keys(rows[0]!).map((k) => <th key={k}>{k}</th>)}</tr></thead>
    <tbody>{rows.map((r, i) => <tr key={i}>{Object.entries(r).map(([k, v]) => <td key={k}>{show(v)}</td>)}</tr>)}</tbody></table></div>
  return <div className="diff">
    <span>{diff.rows}行</span>
    {diff.different.length > 0 && <div><b>違う値</b><table><thead><tr><th>行</th><th>列</th><th>期待</th><th>実測</th></tr></thead><tbody>{diff.different.map((d, i) => <tr key={i}><td>{d.row}</td><td>{d.column}</td><td>{show(d.expected)}</td><td>{show(d.actual)}</td></tr>)}</tbody></table></div>}
    {table('足りない行', diff.missing)}{table('余分な行', diff.extra)}
    {[diff.missing, diff.extra, diff.different].some((l) => l.length === 100) && <small className="muted">それぞれ先頭の100件を示しています</small>}
  </div>
}

export const RESTORED = 'バックアップから復元した実行です。復元した時点の後に登録されたデータは、ここに記録されていません。対象のシステムで、すでに登録されていないことを確かめてください。'
export function ErrorBox({ projectId, step, restored, enabled, onChanged }: { projectId: string; step: Step; restored: boolean; enabled: boolean; onChanged: () => void }): ReactNode {
  const [error, setError] = useState<unknown>()
  const retry = async (): Promise<void> => {
    if (restored && !confirm(`${RESTORED}\n\nこの実行の全ての工程について確かめましたか？`)) return
    if (!restored && step.outcomeUncertain && !confirm(`「${step.name}」は失敗しましたが、業務データが更新された可能性があります。対象のシステムで、未登録であることを確かめましたか？`)) return
    try {
      await api('POST', `/projects/${projectId}/step-executions/${step.id}/retry`, { body: { confirmedNotExecuted: step.outcomeUncertain || restored } })
      onChanged()
    } catch (err) {
      setError(err)
    }
  }
  return (
    <div className="errbox">
      <b>{step.name}: 実行エラー</b>{step.error!.at && <>（{step.error!.at}）</>}
      {enabled && <button onClick={() => void retry()}>この工程からやり直す</button>}
      <pre>{step.error!.message}</pre>
      {step.outcomeUncertain && <p>業務データが更新された可能性があります。やり直す前に確かめてください</p>}
      <ErrorNote error={error} />
    </div>
  )
}

export function ReconcileBox({ projectId, step, enabled, onChanged }: { projectId: string; step: Step; enabled: boolean; onChanged: () => void }): ReactNode {
  const [result, setResult] = useState<'done' | 'notExecuted' | 'unknown'>()
  return (
    <div className="errbox review">
      <b>{step.name}: 結果の確認が必要です</b>
      <p>{step.reason}。二重登録を防ぐため、自動では送り直していません。対象のシステムで、次の内容が登録されたかを確かめてください</p>
      <pre>{Object.entries((step.input ?? {}) as object).map(([k, v]) => `${k}: ${show(v)}`).join('\n')}</pre>
      {enabled && (
        <Form submit="確定する" className="line" onSubmit={async ({ comment = '', ...values }) => {
          // 空欄は送らず、サーバーに入力を求めさせる。空文字にすると、確かめていないのに検証が合格することがある
          const output = Object.fromEntries(step.neededOutputs.flatMap((p): [string, string | null][] => { const v = parseCell(values[`output.${p}`] ?? '', { type: 'text' }); return v.k === 'null' ? [[p, null]] : v.k === 'text' ? [[p, v.v]] : v.k === 'ref' ? [[p, values[`output.${p}`] ?? '']] : [] }))
          await api('POST', `/projects/${projectId}/step-executions/${step.id}/reconcile`, { body: { result, comment, ...(result === 'done' && { output }) } })
          onChanged()
        }}>
          {(issue) => <>
            <div role="radiogroup" aria-label="確認した結果">
              {([['done', '登録されていた（続きから進める）'], ['notExecuted', '登録されていなかった（送り直す）'], ['unknown', '確認できない（エラーで終える）']] as const).map(([v, label]) => (
                <label key={v} className="check"><input type="radio" name="kind" required checked={result === v} onChange={() => setResult(v)} />{label}</label>
              ))}
            </div>
            {result === 'done' && step.neededOutputs.map((p) => <label key={p}>{p} <input name={`output.${p}`} aria-label={`結果の ${p}`} aria-invalid={issue(`output.${p}`) !== undefined} title="後の工程と検証で使う値。NULL は NULL、空文字は &quot;&quot; と入力" /></label>)}
            <label>確認した内容 <input name="comment" required aria-invalid={issue('comment') !== undefined} placeholder="受注一覧で受注番号を確認 など" /></label>
          </>}
        </Form>
      )}
    </div>
  )
}

function Steps({ attempt }: { attempt: Attempt }): ReactNode {
  return (<>
    <table>
      <thead><tr><th>工程</th><th>状態</th><th>送った値</th><th>受け取った結果</th><th>操作の内訳</th><th>送信</th><th>対象の版</th></tr></thead>
      <tbody>{attempt.steps.map((s) => (
        <tr key={s.id}>
          <td>{s.name}<br /><code>{s.key}</code></td>
          <td>{STATUS[s.status]}{s.startedAt && s.finishedAt && <><br /><small className="muted">{((Date.parse(s.finishedAt) - Date.parse(s.startedAt)) / 1000).toFixed(1)}秒</small></>}</td>
          <td><Json value={s.input} /></td>
          <td><Json value={s.output} /></td>
          <td>{s.externalSteps?.map((x, i) => <div key={i} className={x.status === 'failed' ? 'bad' : ''}>{x.status === 'failed' ? '✕' : '✓'} {x.name} <small className="muted">{x.durationMs.toLocaleString()}ms</small></div>)}</td>
          <td>{s.submissions.map((x) => <div key={x.requestId} title={`要求ID ${x.requestId}`}>{OUTCOME[x.outcome] ?? x.outcome}　<small className="muted">{time(x.submittedAt)}{x.externalRunId && `　${x.externalRunId}`}{x.reconciledBy && `　${x.reconciledBy}: ${x.reconciliation?.comment ?? ''}`}</small></div>)}</td>
          <td>{buildLines(s.builds).map(([k, v]) => <div key={k}><small className="muted">{k}</small> {v}</div>)}</td>
        </tr>
      ))}</tbody>
    </table>
    {attempt.variables.length > 0 && <p>変数: {attempt.variables.map((v) => <span key={v.name} className="val"><code>{v.name}</code> = {formatCell(v.value) || '（空）'}　</span>)}</p>}
  </>)
}
export const buildLines = (b: Step['builds']): [string, string][] => ([['対象', b?.system], ['DB', b?.db], ['自動化', b?.api]] as [string, string | undefined][]).filter((x): x is [string, string] => !!x[1])
const Json = ({ value }: { value: unknown }): ReactNode => (value === null || value === undefined ? <span className="muted">—</span> : <pre>{JSON.stringify(value, null, 1)}</pre>)

function Attempts({ projectId, caseId, current, tick, onOpen }: { projectId: string; caseId: string; current: string; tick: number; onOpen: (id: string) => void }): ReactNode {
  const { data, error, reload } = useLoad(useCallback((signal: AbortSignal) => api<{ items: Summary[] }>('GET', `/projects/${projectId}/cases/${caseId}/attempts`, { signal }), [projectId, caseId]))
  useEffect(() => { if (tick > 0) reload() }, [tick, reload])
  if (!data) return error ? <ErrorNote error={error} /> : <p className="empty">読み込んでいます…</p>
  return (
    <table>
      <thead><tr><th>試行</th><th>判定</th><th>環境</th><th>開始</th><th>終了</th><th>実行者</th><th><span className="sr-only">操作</span></th></tr></thead>
      <tbody>{data.items.map((a) => (
        <tr key={a.id} aria-current={a.id === current}>
          <td>{a.attemptNo}回目</td><td><VerdictBadge verdict={a.manualVerdict ?? a.verdict} manual={a.manualVerdict !== null} status={a.status} /></td><td>{a.environmentName}</td><td>{time(a.startedAt)}</td><td>{time(a.finishedAt)}</td><td>{a.requestedBy}</td>
          <td><button onClick={() => onOpen(a.id)}>結果を見る</button></td>
        </tr>
      ))}</tbody>
    </table>
  )
}
