import { type AttemptStatus, type CellValue, hasRole, type ProjectRole, UNSET, type Verdict, VERDICT_TEXT } from '@pws/shared'
import { type ReactNode, useCallback, useDeferredValue, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { api } from '../api'
import { AttemptResult } from '../cases/ResultPanel'
import { RecordSelected } from '../cases/Records'
import { useRunEvents } from '../cases/runEvents'
import { ErrorNote } from '../form'
import { type TableRow, TableStore } from '../table/store'
import { type TableColumn, TableEditor } from '../table/TableEditor'
import { useLoad } from '../useLoad'
import { VerdictBadge } from '../Verdict'
import { Panes, Workspace } from '../workspace/Workspace'

interface Batch { id: string; specId: string; specKind: string; specName: string; environmentName: string; requestedBy: string; createdAt: string; total: number; finished: number; needsAttention: number; verdicts: Partial<Record<Verdict, number>>; manual: number }
interface Item { id: string; caseId: string; caseCode: string; caseName: string; attemptNo: number; status: AttemptStatus; verdict: Verdict; manualVerdict: Verdict | null; startedAt: string | null; finishedAt: string | null }
type State = Pick<Item, 'status' | 'verdict' | 'manualVerdict' | 'startedAt' | 'finishedAt'>
const EMPTY: State = { status: 'READY', verdict: 'PENDING', manualVerdict: null, startedAt: null, finishedAt: null }
const PAGE = 50
interface Filter { q?: string; environmentId?: string; from?: string; to?: string; failed?: boolean; mine?: boolean }

const plain = { type: 'text', plain: true } as const
const seconds = (s: State): string => (s.startedAt && s.finishedAt ? ((Date.parse(s.finishedAt) - Date.parse(s.startedAt)) / 1000).toFixed(1) : '')
/** 手動判定があれば、それを結果とする */
const result = ({ state }: TableRow<State>): Verdict => state.manualVerdict ?? state.verdict
const COLUMNS: TableColumn<State>[] = [
  { key: 'code', title: 'ケースID', width: 130, rule: plain, frozen: true },
  { key: 'verdict', title: '結果', width: 106, frozen: true, rule: plain, text: (r) => VERDICT_TEXT(result(r)), render: (r) => <VerdictBadge verdict={result(r)} manual={r.state.manualVerdict !== null} status={r.state.status} /> },
  { key: 'name', title: '名称', width: 320, rule: plain }, { key: 'attemptNo', title: '試行', width: 60, rule: plain },
  { key: 'finished', title: '終了', width: 150, rule: plain, text: (r) => (r.state.finishedAt ? new Date(r.state.finishedAt).toLocaleString('ja-JP') : ''), render: (r) => (r.state.finishedAt ? new Date(r.state.finishedAt).toLocaleString('ja-JP') : '') },
  { key: 'seconds', title: '時間(秒)', width: 80, rule: plain, text: (r) => seconds(r.state), render: (r) => seconds(r.state) },
]
const FILTERS = [
  ...(['FAIL', 'ERROR', 'PASS'] as const).map((v) => ({ key: v, label: v, match: (r: TableRow<State>) => result(r) === v })),
  { key: 'REVIEW', label: '要確認', match: (r: TableRow<State>) => result(r) === 'REVIEW' || r.state.status === 'RECONCILE' },
  { key: 'RUNNING', label: '終わっていない', match: (r: TableRow<State>) => r.state.finishedAt === null },
]

/** 実行操作ごとの一覧と、その結果。仕様をまたいで進み具合と失敗を追う */
export function Results({ projectId, role, rowHeight, batchId, onSelect }: { projectId: string; role: ProjectRole; rowHeight: number; batchId: string | undefined; onSelect: (id: string | undefined, replace?: boolean) => void }): ReactNode {
  const [filter, setFilter] = useState<Filter>({})
  const query = useDeferredValue(new URLSearchParams(Object.entries(filter).flatMap(([k, v]) => (v ? [[k, String(v)]] : []))).toString())
  const current = useRef(query)
  useEffect(() => { current.current = query }, [query])
  const path = `/projects/${projectId}/batches`
  const { data: environments } = useLoad(useCallback((signal: AbortSignal) => api<{ items: { id: string; name: string }[] }>('GET', `/projects/${projectId}/environments`, { signal }), [projectId]))
  // 読んだものを持ち続ける。最初のページを取り直しても、その間に増えた分で続きとの間が抜けない
  const [seen, setSeen] = useState<{ query: string; items: ReadonlyMap<string, Batch>; end: boolean }>({ query, items: new Map(), end: false })
  const latest = useRef(seen)
  useEffect(() => { latest.current = seen }, [seen])
  const keep = useCallback((found: readonly Batch[], end?: boolean, gone?: ReadonlySet<string>) => setSeen((s) => ({ query, items: new Map([...(s.query === query ? [...s.items].filter(([id]) => !gone?.has(id)) : []), ...found.map((b) => [b.id, b] as const)]), end: end ?? (s.query === query && s.end) })), [query])
  const list = useLoad(useCallback(async (signal: AbortSignal) => {
    const { items } = await api<{ items: Batch[] }>('GET', `${path}?limit=${PAGE}&${query}`, { signal })
    // 51件目より後の、終わっていない実行も取り直す
    const fresh = new Set(items.map((b) => b.id))
    const shown = latest.current.query === query ? [...latest.current.items.values()] : []
    const rest = shown.filter((b) => !fresh.has(b.id) && (b.finished < b.total || b.needsAttention > 0)).slice(0, 20)
    const found = (await Promise.all(rest.map((b) => api<{ items: Batch[] }>('GET', `${path}?id=${b.id}&${query}`, { signal })))).flatMap((r) => r.items)
    // 条件から外れた実行は、一覧からも外す
    const last = items.length < PAGE ? '' : items.at(-1)!.createdAt
    const gone = new Set([...rest.filter((b) => !found.some((f) => f.id === b.id)), ...shown.filter((b) => !fresh.has(b.id) && b.createdAt > last)].map((b) => b.id))
    keep([...items, ...found], items.length < PAGE ? true : undefined, gone)
    return items.length
  }, [path, query, keep]))
  const { refresh } = list
  const [more, setMore] = useState<{ busy: boolean; error?: unknown }>({ busy: false })
  const filtered = query !== ''
  const tick = useRunEvents(projectId, refresh)
  const items = seen.query === query ? [...seen.items.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1)) : []
  const selected = batchId ?? items[0]?.id
  const next = async (): Promise<void> => {
    setMore({ busy: true })
    try {
      const { items: older } = await api<{ items: Batch[] }>('GET', `${path}?limit=${PAGE}&before=${items.at(-1)!.id}&${query}`)
      // 待つ間に条件が変わっていれば、前の条件の続きは使わない
      if (current.current === query) keep(older, older.length < PAGE)
      setMore({ busy: false })
    } catch (error) { setMore({ busy: false, error }) }
  }
  // 一覧にない実行を、リンクから開いたとき
  const absent = batchId && !seen.items.has(batchId) ? batchId : undefined
  const { data: linked, reload: reloadLinked } = useLoad(useCallback((signal: AbortSignal) => (absent ? api<{ items: Batch[] }>('GET', `${path}?id=${absent}`, { signal }) : Promise.resolve({ items: [] })), [path, absent]))
  useEffect(() => { if (tick > 0) reloadLinked() }, [tick, reloadLinked])
  const set = (patch: Filter): void => setFilter({ ...filter, ...patch })
  const left = (
    <nav className="tree" aria-label="実行の一覧">
      <div className="filters">
        <input type="search" aria-label="仕様で絞り込む" placeholder="仕様を検索" value={filter.q ?? ''} onChange={(e) => set({ q: e.target.value })} />
        <select aria-label="環境で絞り込む" value={filter.environmentId ?? ''} onChange={(e) => set({ environmentId: e.target.value })}><option value="">すべての環境</option>{environments?.items.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}</select>
        <div className="line"><input type="date" aria-label="この日から" value={filter.from ?? ''} onChange={(e) => set({ from: e.target.value })} />〜<input type="date" aria-label="この日まで" value={filter.to ?? ''} onChange={(e) => set({ to: e.target.value })} /></div>
        <div className="line"><label className="check"><input type="checkbox" checked={!!filter.failed} onChange={(e) => set({ failed: e.target.checked })} />失敗あり</label><label className="check"><input type="checkbox" checked={!!filter.mine} onChange={(e) => set({ mine: e.target.checked })} />自分の実行</label>{filtered && <button onClick={() => setFilter({})}>解除</button>}</div>
      </div>
      {items.map((b) => (
        <button key={b.id} className={`batch${b.id === selected ? ' on' : ''}`} aria-current={b.id === selected} onClick={() => onSelect(b.id)}>
          <b>{b.specName}</b>
          <span className="muted">{new Date(b.createdAt).toLocaleString('ja-JP')}　{b.environmentName}　{b.requestedBy}</span>
          <span>
            {b.finished < b.total ? `${b.finished.toLocaleString()} / ${b.total.toLocaleString()}件` : `${b.total.toLocaleString()}件`}
            {(['PASS', 'FAIL', 'ERROR', 'REVIEW'] as const).map((v) => b.verdicts[v] ? <span key={v} className="count"><VerdictBadge verdict={v} /> {b.verdicts[v].toLocaleString()}</span> : null)}
            {b.manual > 0 && <span className="muted">うち手動判定 {b.manual.toLocaleString()}</span>}
            {b.needsAttention > 0 && <span className="bad">結果確認 {b.needsAttention}</span>}
          </span>
        </button>
      ))}
      {items.length > 0 && !seen.end && <button disabled={more.busy} onClick={() => void next()}>さらに表示</button>}
      <ErrorNote error={more.error} />
      {list.data !== undefined && items.length === 0 && <p className="empty">{filtered ? '条件に合う実行がありません' : 'まだ実行していません。「結合テスト」でケースを選んで実行してください'}</p>}
      <ErrorNote error={list.error} />
    </nav>
  )
  const batch = seen.items.get(selected ?? '') ?? linked?.items.find((b) => b.id === selected)
  return <Workspace storageKey="results" left={left}>{selected ? <BatchResult key={selected} {...{ projectId, role, rowHeight, tick, batch }} batchId={selected} /> : <Panes center={<p className="empty">実行の結果がここに表示されます</p>} />}</Workspace>
}

function BatchResult({ projectId, role, rowHeight, tick, batchId, batch }: { projectId: string; role: ProjectRole; rowHeight: number; tick: number; batchId: string; batch: Batch | undefined }): ReactNode {
  const { data, error, reload } = useLoad(useCallback((signal: AbortSignal) => api<{ items: Item[] }>('GET', `/projects/${projectId}/batches/${batchId}/attempts`, { signal }), [projectId, batchId]))
  useEffect(() => { if (tick > 0) reload() }, [tick, reload])
  const [store] = useState(() => new TableStore<State>(EMPTY))
  const [activeId, setActiveId] = useState<string>()
  useEffect(() => {
    if (!data) return
    const cell = (v: string): CellValue => (v === '' ? UNSET : { k: 'text', v })
    if (store.getSnapshot().rows.length === 0) store.load(data.items.map((i) => ({ id: i.id, version: 1, cells: { code: cell(i.caseCode), name: cell(i.caseName), attemptNo: cell(String(i.attemptNo)) }, state: i })))
    else store.setStates(new Map(data.items.map((i) => [i.id, i])))
  }, [data, store])
  const { rows } = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const active = rows.some((r) => r.id === activeId) ? activeId! : null
  if (error && !data) return <Panes center={<ErrorNote error={error} />} />
  return (
    <Panes
      center={<TableEditor
        {...{ store, rowHeight }} columns={COLUMNS} name={batch?.specName ?? '実行結果'} settingsKey="columns.results" filters={FILTERS} canEdit={false} loading={data ? undefined : '読み込み中'} empty="実行したケースがありません"
        onSave={() => Promise.resolve({})} readConflicts={() => []} onActive={setActiveId}
        actions={(a) => batch && <>{hasRole(role, 'executor') && <RecordSelected projectId={projectId} actions={a} attemptOf={(id) => id} onDone={reload} />}<a href={`#${batch.specKind}/${batch.specId}`}>{batch.specKind === 'scenario' ? 'シナリオ' : 'テスト仕様'}を開く</a></>}
      />}
      bottom={active ? <AttemptResult key={active} projectId={projectId} attemptId={active} {...{ role, tick }} onChanged={reload} /> : <p className="empty">ケースを選ぶと、期待値と実測値、証跡を表示します</p>}
    />
  )
}
