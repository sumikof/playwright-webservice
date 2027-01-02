import { type AttemptStatus, type CellValue, hasRole, type ProjectRole, todayInTokyo, UNSET, type Verdict, VERDICT_TEXT } from '@pws/shared'
import { type ReactNode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { api, ApiError, messageOf } from '../api'
import { RecordSelected } from '../cases/Records'
import { AttemptResult, RESTORED } from '../cases/ResultPanel'
import { useRunEvents } from '../cases/runEvents'
import { type Dates, type Preset, StartDate, useStartCheck } from '../cases/startCheck'
import { ErrorNote, Field, Form, type Values } from '../form'
import { type TableRow, TableStore } from '../table/store'
import { explainWait, type TableActions, type TableColumn, TableEditor } from '../table/TableEditor'
import { useLoad } from '../useLoad'
import { PlanFiles } from './PlanFiles'
import { VerdictBadge } from '../Verdict'
import { Panes, Workspace } from '../workspace/Workspace'
import { Coverage } from '../quality/Coverage'
import type { Plan } from './AddToPlan'
import { SpecPicker, SuitePicker } from './Pickers'
import { PlanProgress } from './Progress'
import { ScheduleDialog } from './Schedule'

interface Item { caseId: string; specId: string; specName: string; specKind: string; caseCode: string; caseName: string; frozen: boolean; outdated: boolean; deleted: boolean; latest: Verdict; manual: boolean; stale: boolean; attemptId: string | null; status: AttemptStatus | null; finishedAt: string | null; first: Verdict; judgedOn: string | null; attempts: number; assigneeId: string | null; assignee: string | null; assigneeActive: boolean; plannedOn: string | null }
type State = Pick<Item, 'specId' | 'specName' | 'latest' | 'manual' | 'stale' | 'attemptId' | 'status' | 'finishedAt' | 'frozen' | 'outdated' | 'deleted' | 'first' | 'judgedOn' | 'attempts' | 'assignee' | 'assigneeActive' | 'plannedOn'>
const EMPTY: State = { specId: '', specName: '', latest: 'PENDING', manual: false, stale: false, attemptId: null, status: null, finishedAt: null, frozen: false, outdated: false, deleted: false, first: 'PENDING', judgedOn: null, attempts: 0, assignee: null, assigneeActive: false, plannedOn: null }
const STATUS: Record<Plan['status'], string> = { draft: '準備中', active: '実行中', closed: '終了' }
const plain = { type: 'text', plain: true } as const
const revision = (s: State): string => (!s.frozen ? '未固定' : s.deleted ? '削除済み' : s.outdated ? '改訂あり' : '固定済み')
const late = (s: State): boolean => s.plannedOn !== null && s.judgedOn === null && s.plannedOn < todayInTokyo()
const who = (s: State): string => (s.assignee === null ? '' : s.assigneeActive ? s.assignee : `${s.assignee}（実行できません）`)
const COLUMNS: TableColumn<State>[] = [
  { key: 'code', title: 'ケースID', width: 130, rule: plain, frozen: true },
  { key: 'latest', title: '計画での結果', width: 110, frozen: true, rule: plain, text: (r) => VERDICT_TEXT(r.state.latest), render: (r) => <VerdictBadge verdict={r.state.latest} manual={r.state.manual} stale={r.state.stale} status={r.state.status} /> },
  { key: 'assignee', title: '担当', width: 120, rule: plain, text: (r) => who(r.state), render: (r) => <span className={r.state.assigneeActive ? '' : 'bad'} title={r.state.assignee !== null && !r.state.assigneeActive ? '無効になったか、実行の権限がなくなっています。担当を決め直してください' : undefined}>{who(r.state)}</span> },
  { key: 'planned', title: '予定日', width: 110, rule: plain, text: (r) => r.state.plannedOn ?? '', render: (r) => <span className={late(r.state) ? 'bad' : ''} title={late(r.state) ? '予定を過ぎても、まだ実行していません' : undefined}>{r.state.plannedOn}</span> },
  { key: 'name', title: '名称', width: 300, rule: plain }, { key: 'spec', title: '仕様', width: 220, rule: plain },
  { key: 'revision', title: '版', width: 90, rule: plain, text: (r) => revision(r.state), render: (r) => <span className={r.state.frozen && !r.state.outdated ? 'muted' : 'bad'} title={r.state.outdated ? '固定した後に、ケースか手順が変わりました。計画の実行では、固定した版を使います' : undefined}>{revision(r.state)}</span> },
  { key: 'finished', title: '終了', width: 150, rule: plain, text: (r) => r.state.finishedAt ?? '', render: (r) => (r.state.finishedAt ? new Date(r.state.finishedAt).toLocaleString('ja-JP') : '') },
  { key: 'first', title: '初回の結果', width: 100, rule: plain, text: (r) => (r.state.attempts > 0 ? VERDICT_TEXT(r.state.first) : ''), render: (r) => r.state.attempts > 0 && <VerdictBadge verdict={r.state.first} status={null} /> },
  { key: 'attempts', title: '試行', width: 60, rule: plain, text: (r) => String(r.state.attempts), render: (r) => String(r.state.attempts) },
]
const failed = (r: TableRow<State>): boolean => r.state.latest === 'FAIL' || r.state.latest === 'ERROR'
const FILTERS = [
  ...(['FAIL', 'ERROR', 'PASS', 'PENDING'] as const).map((v) => ({ key: v, label: VERDICT_TEXT(v), match: (r: TableRow<State>) => r.state.latest === v })),
  { key: 'REVISED', label: '改訂あり・未固定', match: (r: TableRow<State>) => !r.state.frozen || r.state.outdated },
  { key: 'UNASSIGNED', label: '担当なし', match: (r: TableRow<State>) => !r.state.assigneeActive },
  { key: 'LATE', label: '予定を過ぎて未実行', match: (r: TableRow<State>) => late(r.state) },
]

/** S30 テスト計画。対象を選び、版を固定して実行する。担当と予定を決め、進み具合を見る */
export function Plans({ projectId, role, rowHeight, planId, onSelect }: { projectId: string; role: ProjectRole; rowHeight: number; planId: string | undefined; onSelect: (id: string | undefined, replace?: boolean) => void }): ReactNode {
  const base = `/projects/${projectId}`
  const canEdit = hasRole(role, 'designer')
  const { data, error, reload, refresh } = useLoad(useCallback(async (signal: AbortSignal) => {
    const [plans, environments] = await Promise.all([api<{ items: Plan[] }>('GET', `${base}/plans`, { signal }), api<{ items: { id: string; name: string }[] }>('GET', `${base}/environments`, { signal })])
    return { plans: plans.items, environments: environments.items }
  }, [base]))
  const tick = useRunEvents(projectId, refresh)
  const [dialog, setDialog] = useState<'new' | Plan>()
  const plan = data?.plans.find((p) => p.id === planId) ?? (planId ? undefined : data?.plans[0])
  const left = (
    <>
      <div className="tree-tools"><b>テスト計画</b>{canEdit && <button onClick={() => setDialog('new')}>＋計画</button>}</div>
      <div role="listbox" aria-label="テスト計画">{data?.plans.map((p) => (
        <button key={p.id} role="option" aria-selected={p.id === plan?.id} className={`batch${p.id === plan?.id ? ' on' : ''}`} onClick={() => onSelect(p.id)}><b>{p.name}</b><span className="muted">{p.code}　{STATUS[p.status]}　{p.environmentName}　{p.items.toLocaleString()}件</span></button>
      ))}</div>
      {data?.plans.length === 0 && <p className="empty">{canEdit ? '「＋計画」から作成してください' : '計画がまだありません'}</p>}
      <ErrorNote error={error} />
    </>
  )
  return (
    <Workspace storageKey="plans" left={left}>
      {plan ? <PlanItems key={plan.id} {...{ projectId, role, rowHeight, tick, plan, canEdit }} onChanged={reload} onEdit={() => setDialog(plan)} /> : <Panes center={<p className="empty">{data && planId ? 'この計画は見つかりません' : data ? '計画を作ると、対象のケースと版を固定して実行できます' : '読み込んでいます…'}</p>} />}
      {dialog && data && <PlanDialog {...{ base }} environments={data.environments} plan={dialog === 'new' ? undefined : dialog} onClose={() => setDialog(undefined)} onDone={(id) => { setDialog(undefined); reload(); if (id) onSelect(id) }} />}
    </Workspace>
  )
}

function PlanDialog({ base, environments, plan, onClose, onDone }: { base: string; environments: { id: string; name: string }[]; plan: Plan | undefined; onClose: () => void; onDone: (id?: string) => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const title = plan ? '計画の設定' : '計画の作成'
  const input = (v: Values) => ({ code: v.code, name: v.name, targetBuild: v.targetBuild || null, maxConcurrency: v.maxConcurrency ? Number(v.maxConcurrency) : null, startsOn: v.startsOn || null, endsOn: v.endsOn || null, ...(v.environmentId && { environmentId: v.environmentId }) })
  return (
    <dialog ref={ref} className="dialog" aria-label={title} onCancel={onClose}>
      <h2>{title}</h2>
      <Form submit={plan ? '変更する' : '作成する'} onSubmit={async (v) => {
        if (plan) { await api('PATCH', `${base}/plans/${plan.id}`, { version: plan.version, body: input(v) }); return onDone() }
        onDone((await api<{ id: string }>('POST', `${base}/plans`, { body: input(v) })).id)
      }}>
        {(issue) => <>
          <Field label="計画ID" hint="例: 2026-10-結合" issue={issue('code')}>{(p) => <input {...p} name="code" defaultValue={plan?.code} required autoFocus />}</Field>
          <Field label="名称" issue={issue('name')}>{(p) => <input {...p} name="name" defaultValue={plan?.name} required />}</Field>
          <Field label="環境" hint={plan && plan.status !== 'draft' ? '開始した計画の環境は変えられません' : ''} issue={issue('environmentId')}>{(p) => <select {...p} name="environmentId" defaultValue={plan?.environmentId} disabled={!!plan && plan.status !== 'draft'} required>{environments.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}</select>}</Field>
          <Field label="対象のビルド" issue={issue('targetBuild')}>{(p) => <input {...p} name="targetBuild" defaultValue={plan?.targetBuild ?? ''} />}</Field>
          <Field label="同時に動かす操作の数" hint="空欄なら、接続先ごとの上限だけで決まります" issue={issue('maxConcurrency')}>{(p) => <input {...p} name="maxConcurrency" type="number" min={1} max={100} defaultValue={plan?.maxConcurrency ?? ''} />}</Field>
          <Field label="開始日" issue={issue('startsOn')}>{(p) => <input {...p} name="startsOn" type="date" defaultValue={plan?.startsOn ?? ''} />}</Field>
          <Field label="終了日" issue={issue('endsOn')}>{(p) => <input {...p} name="endsOn" type="date" defaultValue={plan?.endsOn ?? ''} />}</Field>
        </>}
      </Form>
      <div className="line end"><button onClick={onClose}>閉じる</button></div>
    </dialog>
  )
}

function PlanItems({ projectId, role, rowHeight, tick, plan, canEdit, onChanged, onEdit }: { projectId: string; role: ProjectRole; rowHeight: number; tick: number; plan: Plan; canEdit: boolean; onChanged: () => void; onEdit: () => void }): ReactNode {
  const base = `/projects/${projectId}/plans/${plan.id}`
  const { data, error, reload } = useLoad(useCallback((signal: AbortSignal) => api<{ items: Item[] }>('GET', `${base}/items`, { signal }), [base]))
  useEffect(() => { if (tick > 0) reload() }, [tick, reload])
  const [store] = useState(() => new TableStore<State>(EMPTY))
  const [activeId, setActiveId] = useState<string>()
  const [adding, setAdding] = useState<'spec' | 'suite'>()
  const [tab, setTab] = useState<'items' | 'progress' | 'coverage'>('items')
  /** 集計から移ってきたときの、検索の言葉 */
  const [word, setWord] = useState('')
  const loaded = useRef('')
  useEffect(() => {
    if (!data) return
    const cell = (v: string): CellValue => (v === '' ? UNSET : { k: 'text', v })
    const ids = data.items.map((i) => `${i.caseId}/${i.assigneeActive ? i.assignee ?? '' : ''}`).join()
    if (loaded.current !== ids) store.replace(data.items.map((i) => ({ id: i.caseId, version: 1, cells: { code: cell(i.caseCode), name: cell(i.caseName), spec: cell(i.specName), assignee: cell(i.assigneeActive ? i.assignee ?? '' : '') }, state: i })))
    else store.setStates(new Map(data.items.map((i) => [i.caseId, i])))
    loaded.current = ids
  }, [data, store])
  const { rows } = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const active = rows.find((r) => r.id === activeId)
  const changed = (): void => { onChanged(); reload() }
  if (error && !data) return <Panes center={<ErrorNote error={error} />} />
  const tabs = <div className="tabs" role="tablist" aria-label="計画の内容">{([['items', '対象'], ['progress', '進捗'], ['coverage', '網羅性']] as const).map(([k, label]) => <button key={k} role="tab" aria-selected={tab === k} onClick={() => { setWord(''); setTab(k) }}>{label}</button>)}</div>
  if (tab === 'progress') return <PlanProgress {...{ base, tick, tabs }} onPick={(word) => { setWord(word); setTab('items') }} />
  if (tab === 'coverage') return <Coverage projectId={projectId} planId={plan.id} tabs={tabs} />
  const add = async (body: object): Promise<void> => { await api('POST', `${base}/items/batchUpdate`, { body }); setAdding(undefined); changed() }
  return (
    <Panes
      center={<>
        {tabs}
        <TableEditor
          {...{ store, rowHeight }} initialQuery={word} columns={COLUMNS} name={plan.name} settingsKey="columns.plan" filters={FILTERS} canEdit={false} loading={data ? undefined : '読み込み中'} empty={canEdit ? '「仕様を追加」「スイートを追加」か、ケースの表の「計画に追加」で、対象を加えてください' : '対象がまだありません'}
          onSave={() => Promise.resolve({})} readConflicts={() => []} onActive={setActiveId}
          actions={(a) => <><PlanActions {...{ projectId, base, plan, role, canEdit, rows, onEdit }} actions={a} onAdd={setAdding} onChanged={changed} />{hasRole(role, 'executor') && <RecordSelected projectId={projectId} actions={a} attemptOf={(id) => rows.find((r) => r.id === id)?.state.attemptId} onDone={changed} />}</>}
        />
        {adding === 'spec' && <SpecPicker projectId={projectId} note="選んだ仕様の、いまあるケースをすべて加えます。一部だけ加えるときは、ケースの表で選んで「計画に追加」を押してください。" onClose={() => setAdding(undefined)} onPick={(addSpecIds) => add({ addSpecIds })} />}
        {adding === 'suite' && <SuitePicker projectId={projectId} onClose={() => setAdding(undefined)} onPick={(addSuiteIds) => add({ addSuiteIds })} />}
      </>}
      bottom={active?.state.attemptId ? <AttemptResult key={active.id} {...{ projectId, role, tick }} attemptId={active.state.attemptId} onChanged={changed} /> : <p className="empty">{active ? 'この計画では、まだ実行していません' : 'ケースを選ぶと、計画での結果を表示します'}</p>}
    />
  )
}

function PlanActions({ projectId, base, plan, role, canEdit, rows, actions: { targets, notify }, onAdd, onEdit, onChanged }: {
  projectId: string; base: string; plan: Plan; role: ProjectRole; canEdit: boolean; rows: readonly TableRow<State>[]; actions: TableActions; onAdd: (kind: 'spec' | 'suite') => void; onEdit: () => void; onChanged: () => void
}): ReactNode {
  const [busy, setBusy] = useState(false)
  const lost = useRef<{ body: string; key: string }>(undefined)
  const act = async (work: () => Promise<string>): Promise<void> => {
    setBusy(true)
    try {
      notify({ text: await work(), tone: 'info' })
    } catch (err) {
      notify({ text: messageOf(err), tone: 'warn' })
    } finally {
      setBusy(false)
      onChanged()
    }
  }
  const freeze = (): void => {
    const revised = `${plan.outdated > 0 ? `改訂された${plan.outdated.toLocaleString()}件を含め、` : ''}すべての対象と、使っている共通データ・環境別の値を、いまの内容に固定し直しますか？ 実行済みの結果は残りますが、次の実行から新しい版を使います`
    if (confirm(plan.status === 'draft' ? `${plan.items.toLocaleString()}件のケースと手順、共通データ、環境別の値を、いまの内容で固定して開始しますか？ 開始した後に編集しても、計画の実行には影響しません` : revised)) {
      void act(async () => { const { changed } = await api<{ changed: number }>('POST', `${base}/freeze`, { version: plan.version }); return plan.status === 'draft' ? '計画を開始しました' : `${changed.toLocaleString()}件の版を更新しました` })
    }
  }
  const [scheduling, setScheduling] = useState<string[]>()
  const [starting, setStarting] = useState<{ ids: string[]; check: PlanCheck }>()
  const inspect = (ids: string[], businessDate?: string): Promise<PlanCheck> => api<PlanCheck>('POST', `${base}/check`, { body: { caseIds: ids, ...(businessDate && { businessDate }) } })
  const ask = async (ids: string[]): Promise<void> => {
    setBusy(true)
    try {
      setStarting({ ids, check: await explainWait(inspect(ids), notify) })
    } catch (err) {
      notify({ text: messageOf(err), tone: 'warn' })
    } finally {
      setBusy(false)
    }
  }
  const run = (ids: string[], fresh: boolean, businessDate: string | undefined, confirmedRestored: boolean): void => {
    setStarting(undefined)
    void act(async () => {
      const body = { caseIds: ids, fresh, ...(businessDate && { businessDate }), ...(confirmedRestored && { confirmedRestored }) }
      // 応答を失ったときは、同じ内容の押し直しを同じ要求として扱う
      const same = JSON.stringify(body)
      const key = lost.current?.body === same ? lost.current.key : crypto.randomUUID()
      lost.current = { body: same, key }
      const r = await api<{ batches: { started: number; skipped: { reason: string }[] }[]; failed: { reason: string }[] }>('POST', `${base}/run`, { headers: { 'idempotency-key': key }, body }).catch((err: unknown) => {
        if (err instanceof ApiError && err.status > 0 && err.status < 500) lost.current = undefined
        throw err
      })
      lost.current = undefined
      const started = r.batches.reduce((n, b) => n + b.started, 0)
      const reasons = [...r.failed, ...r.batches.flatMap((b) => b.skipped)]
      return `${started.toLocaleString()}件の実行を始めました${reasons.length > 0 ? `。実行していないものがあります（${reasons[0]!.reason}）` : ''}`
    })
  }
  const runnable = rows.filter((r) => r.state.frozen && !r.state.status?.match(/READY|RUNNING|WAITING|RECONCILE|PAUS|CANCELLING/))
  const chosen = runnable.filter((r) => targets.has(r.id)).map((r) => r.id)
  const bad = runnable.filter(failed).map((r) => r.id)
  const canRun = hasRole(role, 'executor') && plan.status === 'active'
  return <>
    <span className={`st st-${{ draft: 'BLOCKED', active: 'RUNNING', closed: 'COMPLETED' }[plan.status]}`}>{STATUS[plan.status]}</span>
    <span className="muted">{plan.environmentName}{plan.targetBuild && `　${plan.targetBuild}`}{plan.maxConcurrency && `　同時 ${plan.maxConcurrency}件まで`}{(plan.startsOn || plan.endsOn) && `　${plan.startsOn ?? ''}〜${plan.endsOn ?? ''}`}</span>
    {canRun && <>
      <button className="run" disabled={busy || chosen.length === 0} onClick={() => void ask(chosen)}>▶ 実行（{chosen.length.toLocaleString()}件）</button>
      <button disabled={busy || runnable.length === 0} onClick={() => void ask(runnable.map((r) => r.id))}>すべて実行</button>
      {bad.length > 0 && <button disabled={busy} onClick={() => void ask(bad)}>失敗のみ再実行（{bad.length.toLocaleString()}件）</button>}
    </>}
    {canEdit && plan.status !== 'closed' && <>
      <button onClick={() => onAdd('spec')}>仕様を追加…</button><button onClick={() => onAdd('suite')}>スイートを追加…</button>
      <button disabled={busy || targets.size === 0} onClick={() => setScheduling([...targets])}>担当・予定…</button>
      <button disabled={busy || targets.size === 0} onClick={() => confirm(`選んだ${targets.size.toLocaleString()}件を、計画の対象から外しますか？ 結果は残ります`) && void act(async () => `${(await api<{ removed: number }>('POST', `${base}/items/batchUpdate`, { body: { removeCaseIds: [...targets] } })).removed.toLocaleString()}件を外しました`)}>対象から外す</button>
      <button className={plan.status === 'draft' || plan.unfrozen > 0 ? 'primary' : ''} disabled={busy || plan.items === 0} onClick={freeze}>{plan.status === 'draft' ? '版を固定して開始' : `改訂を取り込む${plan.outdated + plan.unfrozen > 0 ? `（${(plan.outdated + plan.unfrozen).toLocaleString()}件）` : ''}`}</button>
    </>}
    {starting && <PlanStart {...{ plan }} first={starting.check} count={starting.ids.length} inspect={(date) => inspect(starting.ids, date)} onClose={() => setStarting(undefined)} onStart={(fresh, date, seen) => run(starting.ids, fresh, date, seen)} />}
    {scheduling && <ScheduleDialog {...{ projectId, base }} caseIds={scheduling} period={{ from: plan.startsOn, to: plan.endsOn }} onClose={() => setScheduling(undefined)} onDone={(text) => { setScheduling(undefined); notify({ text, tone: 'info' }); onChanged() }} />}
    {rows.length > 0 && <PlanFiles {...{ base, role, notify }} specs={[...new Map(rows.map((r) => [r.state.specId, { id: r.state.specId, name: r.state.specName }])).values()]} />}
    {canEdit && <button onClick={onEdit}>設定…</button>}
    {canEdit && plan.status !== 'draft' && <button disabled={busy} onClick={() => (plan.status === 'closed' || confirm('計画を終了しますか？ 終了した計画は実行できません。あとで再開できます')) && void act(async () => { await api('PATCH', base, { version: plan.version, body: { closed: plan.status === 'active' } }); return plan.status === 'active' ? '計画を終了しました' : '計画を再開しました' })}>{plan.status === 'closed' ? '計画を再開' : '終了'}</button>}
  </>
}

interface PlanCheck { total: number; executed: number; writes: { name: string; unclassified: boolean }[]; setup: { specId: string; level: 'error' | 'warning'; message: string }[]; dates: Dates | null; presets: Preset[]; dated: boolean; restored: number }
/** 計画の実行の確認。固定した版で使う操作と、二重に登録するおそれ、開始日を示す */
function PlanStart({ plan, first, count, inspect, onStart, onClose }: { plan: Plan; first: PlanCheck; count: number; inspect: (date?: string) => Promise<PlanCheck>; onStart: (fresh: boolean, businessDate: string | undefined, seen: boolean) => void; onClose: () => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const [fresh, setFresh] = useState(false)
  const [seen, setSeen] = useState(false)
  const date = useStartCheck(inspect, first)
  const { check } = date
  const problems = [...new Set(check.setup.filter((f) => f.level === 'error').map((f) => f.message))]
  return (
    <dialog ref={ref} className="dialog" aria-label="計画の実行の確認" onCancel={onClose}>
      <h2>{plan.environmentName} で{count.toLocaleString()}件を、固定した版で実行します</h2>
      {problems.length > 0 && <><p className="bad">次の問題がある仕様は実行しません</p><ul className="reasons">{problems.slice(0, 10).map((m) => <li key={m}>{m}</li>)}</ul></>}
      {check.dated && <StartDate value={date} />}
      {check.writes.length > 0 && <p>業務データを更新する操作: <b>{check.writes.map((w) => `${w.name}${w.unclassified ? '（未分類）' : ''}`).join('、')}</b></p>}
      {check.executed > 0 && check.writes.length > 0 && <p className="bad">{check.executed.toLocaleString()}件は実行済みです。もう一度更新するため、同じデータが二重に登録されることがあります</p>}
      {check.restored > 0 && <><p className="restored">{check.restored.toLocaleString()}件は、{RESTORED}</p><p><label className="check"><input type="checkbox" checked={seen} onChange={(e) => setSeen(e.target.checked)} />業務画面で、登録されていないことを確かめました</label></p></>}
      {check.executed > 0 && <label className="check"><input type="checkbox" checked={fresh} onChange={(e) => setFresh(e.target.checked)} />再実行ではなく、新しい実行として数え直す（初回の結果を今回のものにする）</label>}
      <div className="line end"><button onClick={onClose}>やめる</button><button className="primary" autoFocus disabled={date.pending || (check.restored > 0 && !seen)} onClick={() => onStart(fresh, date.businessDate, seen)}>{count.toLocaleString()}件を実行する</button></div>
    </dialog>
  )
}
