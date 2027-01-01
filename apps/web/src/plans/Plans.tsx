import { type AttemptStatus, type CellValue, hasRole, type ProjectRole, UNSET, type Verdict } from '@pws/shared'
import { type ReactNode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { api, ApiError, messageOf } from '../api'
import type { SpecSummary } from '../cases/api'
import { RecordSelected } from '../cases/Records'
import { AttemptResult } from '../cases/ResultPanel'
import { useRunEvents } from '../cases/runEvents'
import { type Dates, StartDate, useStartCheck } from '../cases/startCheck'
import { ErrorNote, Field, Form, type Values } from '../form'
import { type TableRow, TableStore } from '../table/store'
import { type TableActions, type TableColumn, TableEditor } from '../table/TableEditor'
import { useLoad } from '../useLoad'
import { VERDICT_TEXT, VerdictBadge } from '../Verdict'
import { Panes, Workspace } from '../workspace/Workspace'
import type { Plan } from './AddToPlan'

interface Item { caseId: string; specId: string; specName: string; specKind: string; caseCode: string; caseName: string; frozen: boolean; outdated: boolean; deleted: boolean; latest: Verdict; manual: boolean; attemptId: string | null; status: AttemptStatus | null; finishedAt: string | null }
type State = Pick<Item, 'latest' | 'manual' | 'attemptId' | 'status' | 'finishedAt' | 'frozen' | 'outdated' | 'deleted'>
const EMPTY: State = { latest: 'PENDING', manual: false, attemptId: null, status: null, finishedAt: null, frozen: false, outdated: false, deleted: false }
const STATUS: Record<Plan['status'], string> = { draft: '準備中', active: '実行中', closed: '終了' }
const plain = { type: 'text', plain: true } as const
const revision = (s: State): string => (!s.frozen ? '未固定' : s.deleted ? '削除済み' : s.outdated ? '改訂あり' : '固定済み')
const COLUMNS: TableColumn<State>[] = [
  { key: 'code', title: 'ケースID', width: 130, rule: plain, frozen: true },
  { key: 'latest', title: '計画での結果', width: 110, frozen: true, rule: plain, text: (r) => VERDICT_TEXT(r.state.latest), render: (r) => <VerdictBadge verdict={r.state.latest} manual={r.state.manual} status={r.state.status} /> },
  { key: 'name', title: '名称', width: 300, rule: plain }, { key: 'spec', title: '仕様', width: 220, rule: plain },
  { key: 'revision', title: '版', width: 90, rule: plain, text: (r) => revision(r.state), render: (r) => <span className={r.state.frozen && !r.state.outdated ? 'muted' : 'bad'} title={r.state.outdated ? '固定した後に、ケースか手順が変わりました。計画の実行では、固定した版を使います' : undefined}>{revision(r.state)}</span> },
  { key: 'finished', title: '終了', width: 150, rule: plain, text: (r) => r.state.finishedAt ?? '', render: (r) => (r.state.finishedAt ? new Date(r.state.finishedAt).toLocaleString('ja-JP') : '') },
]
const failed = (r: TableRow<State>): boolean => r.state.latest === 'FAIL' || r.state.latest === 'ERROR'
const FILTERS = [
  ...(['FAIL', 'ERROR', 'PASS', 'PENDING'] as const).map((v) => ({ key: v, label: VERDICT_TEXT(v), match: (r: TableRow<State>) => r.state.latest === v })),
  { key: 'REVISED', label: '改訂あり・未固定', match: (r: TableRow<State>) => !r.state.frozen || r.state.outdated },
]

/** S30 テスト計画。対象を選び、版を固定して実行する。担当・日別の予定・進捗は Phase 3 */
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
  const input = (v: Values) => ({ code: v.code, name: v.name, targetBuild: v.targetBuild || null, startsOn: v.startsOn || null, endsOn: v.endsOn || null, ...(v.environmentId && { environmentId: v.environmentId }) })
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
  const [adding, setAdding] = useState(false)
  const loaded = useRef('')
  useEffect(() => {
    if (!data) return
    const cell = (v: string): CellValue => (v === '' ? UNSET : { k: 'text', v })
    const ids = data.items.map((i) => i.caseId).join()
    if (loaded.current !== ids ) store.replace(data.items.map((i) => ({ id: i.caseId, version: 1, cells: { code: cell(i.caseCode), name: cell(i.caseName), spec: cell(i.specName) }, state: i })))
    else store.setStates(new Map(data.items.map((i) => [i.caseId, i])))
    loaded.current = ids
  }, [data, store])
  const { rows } = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const active = rows.find((r) => r.id === activeId)
  const changed = (): void => { onChanged(); reload() }
  if (error && !data) return <Panes center={<ErrorNote error={error} />} />
  return (
    <Panes
      center={<>
        <TableEditor
          {...{ store, rowHeight }} columns={COLUMNS} name={plan.name} settingsKey="columns.plan" filters={FILTERS} canEdit={false} loading={data ? undefined : '読み込み中'} empty={canEdit ? '「仕様を追加」か、ケースの表の「計画に追加」で、対象を加えてください' : '対象がまだありません'}
          onSave={() => Promise.resolve({})} readConflicts={() => []} onActive={setActiveId}
          actions={(a) => <><PlanActions {...{ base, plan, role, canEdit, rows, onEdit }} actions={a} onAdd={() => setAdding(true)} onChanged={changed} />{hasRole(role, 'executor') && <RecordSelected projectId={projectId} actions={a} attemptOf={(id) => rows.find((r) => r.id === id)?.state.attemptId} onDone={changed} />}</>}
        />
        {adding && <SpecPicker projectId={projectId} onClose={() => setAdding(false)} onPick={async (addSpecIds) => { await api('POST', `${base}/items/batchUpdate`, { body: { addSpecIds } }); setAdding(false); changed() }} />}
      </>}
      bottom={active?.state.attemptId ? <AttemptResult key={active.id} {...{ projectId, role, tick }} attemptId={active.state.attemptId} onChanged={changed} /> : <p className="empty">{active ? 'この計画では、まだ実行していません' : 'ケースを選ぶと、計画での結果を表示します'}</p>}
    />
  )
}

function PlanActions({ base, plan, role, canEdit, rows, actions: { targets, notify }, onAdd, onEdit, onChanged }: {
  base: string; plan: Plan; role: ProjectRole; canEdit: boolean; rows: readonly TableRow<State>[]; actions: TableActions; onAdd: () => void; onEdit: () => void; onChanged: () => void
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
  const [starting, setStarting] = useState<{ ids: string[]; check: PlanCheck }>()
  const inspect = (ids: string[], businessDate?: string): Promise<PlanCheck> => api<PlanCheck>('POST', `${base}/check`, { body: { caseIds: ids, ...(businessDate && { businessDate }) } })
  const ask = async (ids: string[]): Promise<void> => {
    setBusy(true)
    try {
      setStarting({ ids, check: await inspect(ids) })
    } catch (err) {
      notify({ text: messageOf(err), tone: 'warn' })
    } finally {
      setBusy(false)
    }
  }
  const run = (ids: string[], fresh: boolean, businessDate?: string): void => {
    setStarting(undefined)
    void act(async () => {
      const body = { caseIds: ids, fresh, ...(businessDate && { businessDate }) }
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
    <span className="muted">{plan.environmentName}{plan.targetBuild && `　${plan.targetBuild}`}{(plan.startsOn || plan.endsOn) && `　${plan.startsOn ?? ''}〜${plan.endsOn ?? ''}`}</span>
    {canRun && <>
      <button className="run" disabled={busy || chosen.length === 0} onClick={() => void ask(chosen)}>▶ 実行（{chosen.length.toLocaleString()}件）</button>
      <button disabled={busy || runnable.length === 0} onClick={() => void ask(runnable.map((r) => r.id))}>すべて実行</button>
      {bad.length > 0 && <button disabled={busy} onClick={() => void ask(bad)}>失敗のみ再実行（{bad.length.toLocaleString()}件）</button>}
    </>}
    {canEdit && plan.status !== 'closed' && <>
      <button onClick={onAdd}>仕様を追加…</button>
      <button disabled={busy || targets.size === 0} onClick={() => confirm(`選んだ${targets.size.toLocaleString()}件を、計画の対象から外しますか？ 結果は残ります`) && void act(async () => `${(await api<{ removed: number }>('POST', `${base}/items/batchUpdate`, { body: { removeCaseIds: [...targets] } })).removed.toLocaleString()}件を外しました`)}>対象から外す</button>
      <button className={plan.status === 'draft' || plan.unfrozen > 0 ? 'primary' : ''} disabled={busy || plan.items === 0} onClick={freeze}>{plan.status === 'draft' ? '版を固定して開始' : `改訂を取り込む${plan.outdated + plan.unfrozen > 0 ? `（${(plan.outdated + plan.unfrozen).toLocaleString()}件）` : ''}`}</button>
    </>}
    {starting && <PlanStart {...{ plan }} first={starting.check} count={starting.ids.length} inspect={(date) => inspect(starting.ids, date)} onClose={() => setStarting(undefined)} onStart={(fresh, date) => run(starting.ids, fresh, date)} />}
    {canEdit && <button onClick={onEdit}>設定…</button>}
    {canEdit && plan.status !== 'draft' && <button disabled={busy} onClick={() => (plan.status === 'closed' || confirm('計画を終了しますか？ 終了した計画は実行できません。あとで再開できます')) && void act(async () => { await api('PATCH', base, { version: plan.version, body: { closed: plan.status === 'active' } }); return plan.status === 'active' ? '計画を終了しました' : '計画を再開しました' })}>{plan.status === 'closed' ? '計画を再開' : '終了'}</button>}
  </>
}

interface PlanCheck { total: number; executed: number; writes: { name: string; unclassified: boolean }[]; setup: { specId: string; level: 'error' | 'warning'; message: string }[]; dates: Dates | null; dated: boolean }
/** 計画の実行の確認。固定した版で使う操作と、二重に登録するおそれ、開始日を示す */
function PlanStart({ plan, first, count, inspect, onStart, onClose }: { plan: Plan; first: PlanCheck; count: number; inspect: (date?: string) => Promise<PlanCheck>; onStart: (fresh: boolean, businessDate?: string) => void; onClose: () => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const [fresh, setFresh] = useState(false)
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
      {check.executed > 0 && <label className="check"><input type="checkbox" checked={fresh} onChange={(e) => setFresh(e.target.checked)} />再実行ではなく、新しい実行として数え直す（初回の結果を今回のものにする）</label>}
      <div className="line end"><button onClick={onClose}>やめる</button><button className="primary" autoFocus disabled={date.pending} onClick={() => onStart(fresh, date.businessDate)}>{count.toLocaleString()}件を実行する</button></div>
    </dialog>
  )
}

function SpecPicker({ projectId, onPick, onClose }: { projectId: string; onPick: (ids: string[]) => Promise<void>; onClose: () => void }): ReactNode {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
  const { data, error } = useLoad(useCallback(async (signal: AbortSignal) => (await Promise.all((['integration', 'scenario'] as const).map(async (kind) => (await api<{ items: SpecSummary[] }>('GET', `/projects/${projectId}/specs?kind=${kind}`, { signal })).items.map((s) => ({ ...s, kind }))))).flat(), [projectId]))
  const [q, setQ] = useState('')
  const [on, setOn] = useState<ReadonlySet<string>>(new Set())
  const word = q.trim().toLowerCase()
  const count = data?.filter((s) => on.has(s.id)).reduce((n, s) => n + s.caseCount, 0) ?? 0
  return (
    <dialog ref={ref} className="dialog" aria-label="仕様を追加" onCancel={onClose}>
      <h2>計画に加える仕様</h2>
      <p className="muted">選んだ仕様の、いまあるケースをすべて加えます。一部だけ加えるときは、ケースの表で選んで「計画に追加」を押してください。</p>
      <ErrorNote error={error} />
      <input type="search" aria-label="仕様を検索" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="scroll">{data?.filter((s) => `${s.code} ${s.name}`.toLowerCase().includes(word)).map((s) => <div key={s.id}><label className="check"><input type="checkbox" checked={on.has(s.id)} onChange={() => setOn(on.has(s.id) ? on.difference(new Set([s.id])) : new Set(on).add(s.id))} />{s.code} {s.name}<small className="muted">{s.kind === 'scenario' ? 'シナリオ' : '結合'}・{s.caseCount.toLocaleString()}件</small></label></div>)}</div>
      <Form submit={`${count.toLocaleString()}件を加える`} onSubmit={() => onPick([...on])}>{() => null}</Form>
      <div className="line end"><button onClick={onClose}>閉じる</button></div>
    </dialog>
  )
}
