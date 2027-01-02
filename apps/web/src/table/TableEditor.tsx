import { type BlankPolicy, type CellIssue, type ColumnRule, formatCell, parseCell, UNSET, validateCell } from '@pws/shared'
import { type ReactNode, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ApiError, messageOf } from '../api'
import { ErrorNote } from '../form'
import { type CellEdit, DataGrid, type GridColumn, type GridHandle } from '../grid/DataGrid'
import { planPaste } from '../grid/clipboard'
import type { Rect } from '../grid/geometry'
import { useUnsaved } from '../leave'
import { usePersisted } from '../persist'
import { decode, planTableCsv, tableToCsv } from './csv'
import { type Sort, sortRows } from './sort'
import { ColumnPanel, type ColumnSetting } from './ColumnPanel'
import { ConflictDialog, type RowConflict } from './ConflictDialog'
import { type Cells, type CellChange, type Pending, sameCells, type TableRow, type TableStore } from './store'

export interface TableColumn<S> {
  key: string
  title: string
  width: number
  rule: ColumnRule
  tone?: 'input' | 'expected' | undefined
  frozen?: boolean
  /** CSVに値を出さない */
  sensitive?: boolean | undefined
  render?: (row: TableRow<S>) => ReactNode
  text?: (row: TableRow<S>) => string
}

export const ISSUE_TEXT: Record<CellIssue, string> = {
  required: '必須項目が未設定です',
  number: '数値として読めません',
  boolean: 'true / false で入力してください',
  date: '日付として読めません（例: 2027-01-31）',
  select: '選択肢にない値です',
  ref: '参照先がありません',
  undecided: '期待値が未確定です。値を決めてください',
}
const MAX_PASTE_ROWS = 20_000

/** 業務日付を画面の操作で確かめるときは、開始の前の検査に時間がかかる。待っている理由を示す */
export async function explainWait<T>(work: Promise<T>, notify: (n: Notice) => void): Promise<T> {
  const timer = setTimeout(() => notify({ text: '実行の前に、環境の業務日付を確かめています。画面操作で調べるときは、1分ほどかかることがあります', tone: 'info' }), 1500)
  return work.finally(() => clearTimeout(timer))
}

export interface Notice { text: string; tone: 'info' | 'warn'; errors?: { id: string; col: string }[] }
export interface TableActions {
  /** 操作対象: チェックがあればチェック行、なければセル選択中の行 */
  targets: ReadonlySet<string>
  /** 未保存があれば保存する。保存できなければ false */
  save: () => Promise<boolean>
  notify: (notice: Notice) => void
}

export interface TableEditorProps<S> {
  name: string
  store: TableStore<S>
  columns: readonly TableColumn<S>[]
  /** 列の幅・表示・並びの保存先 */
  settingsKey: string
  rowHeight: number
  canEdit: boolean
  /** 読み込みが終わるまで行の追加を止める。途中の末尾へ追加すると、保存後の位置と食い違うため */
  loading?: string | undefined
  empty: string
  /** 差分を送り、行ごとの新しい版を返す */
  onSave: (pending: Pending, key: string) => Promise<Record<string, number>>
  /** 409 の current を、セルの形に変える */
  readConflicts: (current: unknown) => RowConflict[]
  onSaved?: () => void
  copyCells?: (cells: Cells) => Cells
  onActive: (id: string | undefined) => void
  /** CSVの入出力。keys は、同じ行かどうかを見分ける列 */
  csv?: { keys: readonly string[] }
  /** 開いたときの検索の言葉 */
  initialQuery?: string | undefined
  filters?: { key: string; label: string; match: (row: TableRow<S>) => boolean }[]
  actions?: (a: TableActions) => ReactNode
  tools?: (a: TableActions) => ReactNode
}

export function TableEditor<S>(props: TableEditorProps<S>): ReactNode {
  const { name, store, columns: defs, rowHeight, canEdit, loading, onSave, readConflicts, onSaved, copyCells, onActive, filters = [] } = props
  const { rows, dirty, undo, redo } = useSyncExternalStore(store.subscribe, store.getSnapshot)
  useUnsaved(dirty)
  const defOf = useMemo(() => new Map(defs.map((c) => [c.key, c])), [defs])
  const defaults = useMemo<ColumnSetting[]>(() => defs.map((c) => ({ key: c.key, width: c.width, ...(c.frozen && { frozen: true }) })), [defs])
  const [stored, setStored] = usePersisted<ColumnSetting[]>(props.settingsKey, defaults)
  // 定義から消えた列を除き、増えた列を末尾に足す
  const settings = useMemo(() => {
    const known = stored.filter((s) => defOf.has(s.key))
    const all = [...known, ...defaults.filter((d) => !known.some((s) => s.key === d.key))]
    return all.some((s) => !s.hidden) ? all : defaults
  }, [stored, defaults, defOf])
  const [query, setQuery] = useState(props.initialQuery ?? '')
  const [sort, setSort] = useState<Sort>()
  const [filter, setFilter] = useState('all')
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set())
  const [selection, setSelection] = useState<{ rect: Rect; row: number }>({ rect: { top: 0, left: 0, bottom: 0, right: 0 }, row: 0 })
  const [blank, setBlank] = usePersisted<BlankPolicy>('paste.blank', 'unset')
  const [notice, setNotice] = useState<Notice | null>(null)
  const [failure, setFailure] = useState<unknown>()
  const [showColumns, setShowColumns] = useState(false)
  const [fill, setFill] = useState('')
  const [saving, setSaving] = useState(false)
  const [conflicts, setConflicts] = useState<RowConflict[]>()
  const grid = useRef<GridHandle>(null)
  const deferredQuery = useDeferredValue(query)

  const columns = useMemo<GridColumn<TableRow<S>>[]>(
    () => settings.filter((s) => !s.hidden).map((s) => {
      const { tone, render, text, title, rule } = defOf.get(s.key)!
      return { key: s.key, title, rule, width: s.width, frozen: !!s.frozen, readOnly: !canEdit || !!render, ...(tone && { tone }), ...(render && { render }), ...(text && { text }) }
    }),
    [settings, defOf, canEdit],
  )
  const hasIssue = useCallback((r: TableRow<S>) => defs.some((c) => !c.render && validateCell(r.cells[c.key] ?? UNSET, c.rule) !== undefined), [defs])
  const allFilters = [{ key: 'all', label: 'すべて', match: () => true }, ...filters, { key: 'invalid', label: '入力エラー', match: hasIssue }]
  const match = allFilters.find((f) => f.key === filter)!.match

  // 絞り込みは条件を変えたときだけ適用する(Excelと同じ)。編集や実行結果の到着で行が消えたりずれたりしない
  const q = deferredQuery.trim().toLowerCase()
  const filtered = q !== '' || filter !== 'all'
  const matches = (r: TableRow<S>): boolean => match(r) && (q === '' || Object.values(r.cells).some((v) => formatCell(v, { type: 'text', plain: true }).toLowerCase().includes(q)))
  const [refilter, setRefilter] = useState(0)
  const sorted = sort && defOf.get(sort.key) ? sort : undefined
  const condition = `${sorted ? `${sorted.key}/${sorted.desc}` : ''} ${filter} ${refilter} ${loading ? rows.length : ''} ${q}`
  const [applied, setApplied] = useState<{ condition: string; excluded: ReadonlySet<string>; /** 並べ替えた後の位置 */ order?: ReadonlyMap<string, number> }>({ condition: props.initialQuery ? '' : condition, excluded: new Set() })
  if (applied.condition !== condition) setApplied({ condition, excluded: new Set(filtered ? rows.filter((r) => !matches(r)).map((r) => r.id) : []), ...(sorted && { order: new Map(sortRows(rows, defOf.get(sorted.key)!, sorted.desc).map((id, i) => [id, i])) }) })
  const view = useMemo(() => {
    const shown = applied.excluded.size === 0 ? rows : rows.filter((r) => !applied.excluded.has(r.id))
    const { order } = applied
    // 並べた後に足した行は、最後に置く。編集しても、並べ直すまで動かさない
    return order ? shown.toSorted((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity) || 0) : shown
  }, [rows, applied])
  const outdated = filtered && rows.some((r) => matches(r) === applied.excluded.has(r.id))

  const onSelectionChange = useCallback((rect: Rect, active: { row: number }) => {
    setSelection({ rect, row: active.row })
  }, [])
  const activeId = view[Math.min(selection.row, view.length - 1)]?.id
  useEffect(() => onActive(activeId), [onActive, activeId])

  const onEdit = useCallback(
    (edits: CellEdit[]) => {
      const changes: CellChange[] = edits.map((e) => ({
        id: view[e.row]!.id, col: e.col, value: typeof e.value === 'string' ? parseCell(e.value, defOf.get(e.col)!.rule) : e.value,
      }))
      store.edit(changes.length === 1 ? 'セルの編集' : `${changes.length}セルの編集`, changes)
    },
    [store, view, defOf],
  )

  const onPaste = (matrix: string[][], rect: Rect): Rect | undefined => {
    if (!canEdit) return undefined
    if (matrix.length > MAX_PASTE_ROWS) {
      setNotice({ text: `一度に貼り付けられるのは${MAX_PASTE_ROWS.toLocaleString()}行までです（${matrix.length.toLocaleString()}行）。何も変更していません`, tone: 'warn' })
      return undefined
    }
    const plan = planPaste({ matrix, selection: rect, columns, rowCount: view.length, blank, canAddRows: !filtered && !loading })
    const added = Array.from({ length: plan.newRows }, () => store.newRow())
    const idAt = (i: number): string => view[i]?.id ?? added[i - view.length]!.id
    store.edit(`${matrix.length}行の貼り付け`, plan.cells.map((c) => ({ id: idAt(c.row), col: c.col, value: c.value })), { index: rows.length, rows: added })
    const parts = [`${plan.area.bottom - plan.area.top + 1}行 × ${plan.area.right - plan.area.left + 1}列を貼り付けました`]
    if (plan.newRows) parts.push(`${plan.newRows}行を追加`)
    if (plan.clippedColumns) parts.push(`右端を超えた${plan.clippedColumns}列は貼り付けていません`)
    if (plan.readOnlyCells) parts.push(`読取専用の${plan.readOnlyCells}セルは変更していません`)
    const lost = matrix.length - (plan.area.bottom - plan.area.top + 1)
    if (lost > 0) parts.push(`${loading ? '読み込み中' : '絞り込み中'}のため${lost}行は追加していません`)
    if (plan.invalid.length) parts.push(`入力エラー ${plan.invalid.length}件（元の文字は残しています）`)
    setNotice({
      text: parts.join('。'), tone: plan.invalid.length || plan.clippedColumns || lost > 0 ? 'warn' : 'info',
      errors: plan.invalid.map((c) => ({ id: idAt(c.row), col: c.col })),
    })
    return plan.area
  }

  const onCheck = useCallback((ids: string[], on: boolean) => {
    setChecked((prev) => (on ? prev.union(new Set(ids)) : prev.difference(new Set(ids))))
  }, [])
  const onCommand = useCallback((c: 'undo' | 'redo') => (c === 'undo' ? store.undo() : store.redo()), [store])

  const existing = useMemo(() => checked.intersection(new Set(rows.map((r) => r.id))), [checked, rows])
  const targets = useMemo(
    () => (existing.size > 0 ? existing : new Set(view.slice(selection.rect.top, selection.rect.bottom + 1).map((r) => r.id))),
    [existing, view, selection.rect],
  )
  const hiddenTargets = useMemo(() => (filtered ? existing.difference(new Set(view.map((r) => r.id))).size : 0), [existing, filtered, view])

  // ---- 保存 ----
  const save = async (): Promise<boolean> => {
    if (saving) return false
    setSaving(true)
    setFailure(undefined)
    try {
      // 応答を失った保存がすでに反映されていた場合など、内容が同じ競合は取り込んで送り直す
      for (let round = 0; ; round++) {
        const pending = store.pending()
        if (pending.creates.length + pending.updates.length + pending.deletes.length === 0) {
          store.markSaved(pending, {})
          return true
        }
        try {
          store.markSaved(pending, await onSave(pending, store.requestKey(pending)))
          store.answered()
          setNotice({ text: `${(pending.creates.length + pending.updates.length + pending.deletes.length).toLocaleString()}件を保存しました`, tone: 'info' })
          onSaved?.()
          return true
        } catch (err) {
          if (err instanceof ApiError && err.status !== 0) store.answered()
          if (!(err instanceof ApiError && err.code === 'CONFLICT' && Array.isArray(err.current))) throw err
          const all = readConflicts(err.current)
          const mine = new Map(store.getSnapshot().rows.map((r) => [r.id, r.cells]))
          const same = all.filter((c) => (c.current && mine.has(c.id) ? sameCells(c.current.cells, mine.get(c.id)!) : !c.current && !mine.has(c.id)))
          if (same.length > 0) store.rebase(same.map((c) => ({ ...c, cells: c.current?.cells ?? null })))
          const real = all.filter((c) => !same.includes(c))
          if (real.length === 0 && round < 3) continue
          setConflicts(real)
          return false
        }
      }
    } catch (err) {
      const errors = err instanceof ApiError ? err.issues.map((i) => ({ id: i.path.split('.')[0]!, col: i.path.split('.')[1] ?? '' })) : []
      if (errors.some((e) => defOf.has(e.col))) setNotice({ text: (err as ApiError).message, tone: 'warn', errors })
      else setFailure(err)
      return false
    } finally {
      setSaving(false)
    }
  }

  const many = targets.size > 1 ? `（${targets.size.toLocaleString()}行）` : ''
  const jump = (id: string, col: string): void => {
    const row = view.findIndex((r) => r.id === id)
    const c = columns.findIndex((x) => x.key === col)
    if (row < 0 || c < 0) return
    grid.current?.select({ anchor: { row, col: c }, focus: { row, col: c } })
    grid.current?.focus()
  }
  const duplicate = (): void => {
    const last = rows.findLastIndex((r) => targets.has(r.id))
    const copies = rows.filter((r) => targets.has(r.id)).map((r) => store.newRow(copyCells ? copyCells(r.cells) : r.cells))
    store.edit(`${copies.length}行の複製`, [], { index: last + 1, rows: copies })
  }
  const addRow = (): void => {
    const at = rows.findIndex((r) => r.id === activeId)
    store.edit('行の追加', [], { index: at < 0 || sorted ? rows.length : at + 1, rows: [store.newRow()] })
  }
  const csvInput = useRef<HTMLInputElement>(null)
  const exportCsv = (): void => {
    const url = URL.createObjectURL(new Blob([tableToCsv(defs, rows)], { type: 'text/csv' }))
    Object.assign(document.createElement('a'), { href: url, download: `${name.replaceAll(/[\\/:*?"<>|]/g, '_')}.csv` }).click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }
  const importCsv = async (file: File): Promise<void> => {
    try {
      const p = planTableCsv(decode(await file.arrayBuffer()).text, defs, rows, props.csv!.keys)
      const added = p.added.map((c) => store.newRow(c))
      if (added.length + p.changes.length > 0) store.edit('CSVの取り込み', p.changes, { index: rows.length, rows: added })
      setNotice({ tone: p.masked > 0 ? 'warn' : 'info', text: added.length + p.updated === 0 ? 'CSVの内容は、表と同じです' : `CSVから、追加 ${added.length.toLocaleString()}行、変更 ${p.updated.toLocaleString()}行を表に反映しました（変更なし ${p.unchanged.toLocaleString()}行）。確かめて保存してください。元に戻すこともできます${p.masked > 0 ? `。追加する行の機密の値${p.masked.toLocaleString()}件は伏せられているため、未設定です` : ''}` })
    } catch (err) {
      setNotice({ text: `CSVを取り込めません。${messageOf(err)}。何も変更していません`, tone: 'warn' })
    }
  }
  const applyFill = (): void => {
    const { rect } = selection
    const edits: CellEdit[] = []
    for (let r = rect.top; r <= Math.min(rect.bottom, view.length - 1); r++) {
      for (const c of columns.slice(rect.left, rect.right + 1)) if (!c.readOnly) edits.push({ row: r, col: c.key, value: fill })
    }
    onEdit(edits)
    grid.current?.focus()
  }
  const { rect } = selection
  const cellCount = (rect.bottom - rect.top + 1) * (rect.right - rect.left + 1)
  const noTarget = targets.size === 0 || !!loading

  return (
    <>
      <div className="bar">
        <b className="spec-name">{name}</b>
        {props.actions?.({ targets, save, notify: setNotice })}
        {canEdit && <>
          <button onClick={addRow} disabled={!!loading}>行追加</button>
          <button onClick={duplicate} disabled={noTarget}>複製{many}</button>
          <button onClick={() => { store.remove(targets); setChecked(new Set()) }} disabled={noTarget}>削除{many}</button>
          <span className="sep" />
          <button onClick={() => store.undo()} disabled={!undo} title={undo ? `元に戻す: ${undo}` : '元に戻す'} aria-label="元に戻す">↶</button>
          <button onClick={() => store.redo()} disabled={!redo} title={redo ? `やり直す: ${redo}` : 'やり直す'} aria-label="やり直す">↷</button>
          <button className={dirty > 0 ? 'primary' : ''} onClick={() => void save()} disabled={dirty === 0 || saving || !!loading}>{saving ? '保存中…' : `保存（${dirty.toLocaleString()}件）`}</button>
        </>}
        {props.tools && <><span className="sep" />{props.tools({ targets, save, notify: setNotice })}</>}
      </div>
      <div className="bar">
        <input type="search" className="search" placeholder="全列を検索" aria-label={`${name}を検索`} value={query} onChange={(e) => setQuery(e.target.value)} />
        <div className="seg" role="group" aria-label="絞り込み">
          {allFilters.map((f) => <button key={f.key} aria-pressed={filter === f.key} onClick={() => setFilter(f.key)}>{f.label}</button>)}
        </div>
        <span className="sep" />
        <label className="inline">並べ替え
          <select value={sorted?.key ?? ''} onChange={(e) => setSort(e.target.value ? { key: e.target.value, desc: sort?.desc ?? false } : undefined)}>
            <option value="">元の順</option>{defs.map((d) => <option key={d.key} value={d.key}>{d.title}</option>)}
          </select>
        </label>
        {sorted && <button aria-label={sorted.desc ? '昇順にする' : '降順にする'} title={sorted.desc ? '大きい順・後ろから。押すと昇順' : '小さい順・前から。押すと降順'} onClick={() => setSort({ ...sorted, desc: !sorted.desc })}>{sorted.desc ? '▼ 降順' : '▲ 昇順'}</button>}
        {canEdit && <>
          <form className="fill" onSubmit={(e) => { e.preventDefault(); applyFill() }}>
            <input value={fill} onChange={(e) => setFill(e.target.value)} placeholder="一括入力する値" aria-label="一括入力する値" />
            <button disabled={cellCount < 1 || view.length === 0}>選択{cellCount.toLocaleString()}セルに入力</button>
          </form>
          <label className="inline">空セルの貼り付け
            <select value={blank} onChange={(e) => setBlank(e.target.value as BlankPolicy)}>
              <option value="unset">未設定にする</option><option value="empty">空文字にする</option><option value="keep">元の値を残す</option>
            </select>
          </label>
        </>}
        <button aria-expanded={showColumns} onClick={() => setShowColumns((v) => !v)}>表示する列…</button>
        {props.csv && <button disabled={!!loading} onClick={exportCsv}>CSV出力</button>}
        {props.csv && canEdit && <button disabled={!!loading} title="CSVの内容を表に反映します。保存するまでは、元に戻せます" onClick={() => csvInput.current?.click()}>CSV取込…</button>}
        {props.csv && <input ref={csvInput} type="file" accept=".csv,text/csv" hidden aria-label="取り込むCSV" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void importCsv(f) }} />}
        {showColumns && <ColumnPanel settings={settings} titles={new Map(defs.map((d) => [d.key, d.title]))} onChange={setStored} onReset={() => setStored(defaults)} onClose={() => setShowColumns(false)} />}
      </div>
      <ErrorNote error={failure} />
      {notice && (
        <div className={`notice notice-${notice.tone}`} role="status">
          <span>{notice.text}</span>
          {!!notice.errors?.length && <button onClick={() => jump(notice.errors![0]!.id, notice.errors![0]!.col)}>最初のエラーへ</button>}
          {!!notice.errors?.length && <button onClick={() => setFilter('invalid')}>エラー行だけ表示</button>}
          <button aria-label="通知を閉じる" onClick={() => setNotice(null)}>✕</button>
        </div>
      )}
      <div className="grid-host">
        <DataGrid
          ref={grid} label={`${name}の表`} columns={columns} rows={view} rowHeight={rowHeight} checked={existing} empty={filtered ? '条件に一致する行がありません' : loading ?? props.empty}
          onCheck={onCheck} onEdit={onEdit} onPaste={onPaste} onSelectionChange={onSelectionChange} onCommand={onCommand}
          onResizeColumn={(key, width) => setStored(settings.map((s) => (s.key === key ? { ...s, width } : s)))}
        />
      </div>
      <div className="status">
        {loading ? <span role="progressbar">{loading}</span> : <span>{filtered ? `${view.length.toLocaleString()} / ${rows.length.toLocaleString()}件を表示` : `${rows.length.toLocaleString()}件`}</span>}
        {sorted && <button onClick={() => setRefilter((n) => n + 1)} title="編集した値や、追加した行を含めて並べ直します">並べ直す</button>}
        {outdated && <button onClick={() => setRefilter((n) => n + 1)} title="編集や実行の結果、条件に合わなくなった行・合うようになった行があります">絞り込みを更新</button>}
        <span>{existing.size > 0 ? `チェック ${existing.size.toLocaleString()}件${hiddenTargets ? `（うち${hiddenTargets.toLocaleString()}件は絞り込みで非表示）` : ''}` : `選択 ${rect.bottom - rect.top + 1}行 × ${rect.right - rect.left + 1}列`}</span>
        {canEdit && <span className="push hint">F2 編集　Ctrl+Enter 範囲入力　Ctrl+D 下へコピー　Shift+Space 行チェック</span>}
      </div>
      {conflicts && (
        <ConflictDialog
          conflicts={conflicts} columns={defs} mine={(id) => rows.find((r) => r.id === id)?.cells ?? null} base={store.savedCells}
          onCancel={() => setConflicts(undefined)}
          onResolve={(items) => { store.rebase(items); setConflicts(undefined); void save() }}
        />
      )}
    </>
  )
}
