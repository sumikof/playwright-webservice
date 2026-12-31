import { type BlankPolicy, type CellIssue, formatCell, parseCell, UNSET, validateCell, type Verdict } from '@pws/shared'
import { type FocusEvent, type FormEvent, type KeyboardEvent, type ReactNode, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { type CellEdit, DataGrid, type GridColumn, type GridHandle } from '../grid/DataGrid'
import { type PastePlan, planPaste } from '../grid/clipboard'
import type { Rect } from '../grid/geometry'
import { usePersisted } from '../persist'
import { VERDICT_TEXT, VerdictBadge } from '../Verdict'
import { Workspace } from '../workspace/Workspace'
import { ColumnPanel, type ColumnSetting } from './ColumnPanel'
import { CASE_COLUMNS, createCases, simulateVerdict, TREE, type TreeNode } from './mock'
import { ResultPanel } from './ResultPanel'
import { type CaseRow, type CellChange, CaseStore, isStale } from './store'

const COLUMN = new Map(CASE_COLUMNS.map((c) => [c.key, c]))
const TITLES = new Map([['latest', '最新結果'], ['first', '初回'], ...CASE_COLUMNS.map((c) => [c.key, c.title] as const)])
const DEFAULT_SETTINGS: ColumnSetting[] = [
  { key: 'code', width: 84, frozen: true },
  { key: 'latest', width: 106, frozen: true },
  { key: 'first', width: 74 },
  ...CASE_COLUMNS.filter((c) => c.key !== 'code').map((c) => ({ key: c.key, width: c.width })),
]
export const ISSUE_TEXT: Record<CellIssue, string> = {
  required: '必須項目が未設定です',
  number: '数値として読めません',
  boolean: 'true / false で入力してください',
  date: '日付として読めません（例: 2027-01-31）',
  select: '選択肢にない値です',
  ref: '参照先がありません',
}
type VerdictFilter = 'all' | Verdict | 'invalid'
const FILTERS: [VerdictFilter, string][] = [['all', 'すべて'], ['FAIL', 'FAIL'], ['ERROR', 'ERROR'], ['PASS', 'PASS'], ['PENDING', '未実行'], ['invalid', '入力エラー']]
const MOCK_PARALLEL = 40
const MAX_PASTE_ROWS = 20_000

const hasIssue = (row: CaseRow): boolean =>
  CASE_COLUMNS.some((c) => validateCell(row.cells[c.key] ?? UNSET, c.rule) !== undefined)

function Tree({ nodes, selected, onSelect, depth = 0 }: { nodes: TreeNode[]; selected: string; onSelect: (n: TreeNode) => void; depth?: number }): ReactNode {
  return nodes.map((n) => (
    <div key={n.id} role="none">
      <button
        role="treeitem" aria-selected={n.id === selected} className={`tree-item ${n.id === selected ? 'on' : ''}`}
        style={{ paddingLeft: 8 + depth * 14 }} disabled={!!n.children} onClick={() => onSelect(n)}
      >
        <span>{n.children ? '▾ ' : ''}{n.name}</span>
        {n.count !== undefined && <small>{n.count.toLocaleString()}</small>}
      </button>
      {n.children && <Tree nodes={n.children} selected={selected} onSelect={onSelect} depth={depth + 1} />}
    </div>
  ))
}

export function CaseWorkspace({ rowHeight }: { rowHeight: number }): ReactNode {
  const [spec, setSpec] = useState<TreeNode>(TREE[0]!.children![0]!)
  return <SpecCases key={spec.id} spec={spec} onSelectSpec={setSpec} rowHeight={rowHeight} />
}

function SpecCases({ spec, onSelectSpec, rowHeight }: { spec: TreeNode; onSelectSpec: (n: TreeNode) => void; rowHeight: number }): ReactNode {
  const [store] = useState(() => new CaseStore(createCases(spec.count ?? 0)))
  const { rows, dirty, undo, redo } = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [settings, setSettings] = usePersisted<ColumnSetting[]>('columns.v2', DEFAULT_SETTINGS)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<VerdictFilter>('all')
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set())
  const [selection, setSelection] = useState<{ rect: Rect; row: number; col: number }>({ rect: { top: 0, left: 0, bottom: 0, right: 0 }, row: 0, col: 0 })
  const [blank, setBlank] = usePersisted<BlankPolicy>('paste.blank', 'unset')
  const [notice, setNotice] = useState<{ text: string; tone: 'info' | 'warn'; errors?: { id: string; col: string }[] } | null>(null)
  const [showColumns, setShowColumns] = useState(false)
  const [fill, setFill] = useState('')
  const grid = useRef<GridHandle>(null)
  const deferredQuery = useDeferredValue(query)

  const columns = useMemo<GridColumn<CaseRow>[]>(
    () =>
      settings.filter((s) => !s.hidden).map((s) => {
        const base = { key: s.key, title: TITLES.get(s.key)!, width: s.width, frozen: !!s.frozen }
        if (s.key === 'latest' || s.key === 'first') {
          const which = s.key
          return {
            ...base, rule: { type: 'text' }, readOnly: true,
            text: (r) => VERDICT_TEXT(r[which]),
            render: (r) => <VerdictBadge verdict={r[which]} running={which === 'latest' && r.running} stale={which === 'latest' && isStale(r)} />,
          }
        }
        const def = COLUMN.get(s.key)!
        return { ...base, rule: def.rule, ...(def.tone ? { tone: def.tone } : {}) }
      }),
    [settings],
  )

  // 絞り込みは条件を変えたときだけ適用する(Excelと同じ)。編集や実行結果の到着で行が消えたりずれたりしない
  const q = deferredQuery.trim().toLowerCase()
  const filtered = q !== '' || filter !== 'all'
  const matches = useCallback((r: CaseRow): boolean => {
    if (filter === 'invalid' ? !hasIssue(r) : filter !== 'all' && r.latest !== filter) return false
    return q === '' || Object.values(r.cells).some((v) => formatCell(v).toLowerCase().includes(q))
  }, [filter, q])
  const [refilter, setRefilter] = useState(0)
  const [applied, setApplied] = useState<{ matches: typeof matches; refilter: number; excluded: ReadonlySet<string> }>({ matches, refilter, excluded: new Set() })
  if (applied.matches !== matches || applied.refilter !== refilter) {
    setApplied({ matches, refilter, excluded: new Set(filtered ? rows.filter((r) => !matches(r)).map((r) => r.id) : []) })
  }
  const view = useMemo(() => (applied.excluded.size === 0 ? rows : rows.filter((r) => !applied.excluded.has(r.id))), [rows, applied])
  const outdated = useMemo(() => filtered && rows.some((r) => matches(r) === applied.excluded.has(r.id)), [filtered, rows, matches, applied])

  const onSelectionChange = useCallback((rect: Rect, active: { row: number; col: number }) => setSelection({ rect, ...active }), [])
  const active = view[Math.min(selection.row, view.length - 1)]

  const onEdit = useCallback(
    (edits: CellEdit[]) => {
      const changes: CellChange[] = edits.map((e) => ({
        id: view[e.row]!.id, col: e.col,
        value: typeof e.value === 'string' ? parseCell(e.value, COLUMN.get(e.col)!.rule) : e.value,
      }))
      store.edit(changes.length === 1 ? 'セルの編集' : `${changes.length}セルの編集`, changes)
    },
    [store, view],
  )

  const onPaste = useCallback(
    (matrix: string[][], rect: Rect): Rect | undefined => {
      if (matrix.length > MAX_PASTE_ROWS) {
        setNotice({ text: `一度に貼り付けられるのは${MAX_PASTE_ROWS.toLocaleString()}行までです（${matrix.length.toLocaleString()}行）。何も変更していません`, tone: 'warn' })
        return undefined
      }
      const plan: PastePlan = planPaste({ matrix, selection: rect, columns, rowCount: view.length, blank, canAddRows: !filtered })
      const added = Array.from({ length: plan.newRows }, () => store.newRow())
      const idAt = (i: number): string => view[i]?.id ?? added[i - view.length]!.id
      store.edit(
        `${matrix.length}行の貼り付け`,
        plan.cells.map((c) => ({ id: idAt(c.row), col: c.col, value: c.value })),
        { index: rows.length, rows: added },
      )
      const parts = [`${plan.area.bottom - plan.area.top + 1}行 × ${plan.area.right - plan.area.left + 1}列を貼り付けました`]
      if (plan.newRows) parts.push(`${plan.newRows}行を追加`)
      if (plan.clippedColumns) parts.push(`右端を超えた${plan.clippedColumns}列は貼り付けていません`)
      if (plan.readOnlyCells) parts.push(`読取専用の${plan.readOnlyCells}セルは変更していません`)
      const lost = matrix.length - (plan.area.bottom - plan.area.top + 1)
      if (lost > 0) parts.push(`絞り込み中のため${lost}行は追加していません`)
      if (plan.invalid.length) parts.push(`入力エラー ${plan.invalid.length}件（元の文字は残しています）`)
      setNotice({
        text: parts.join('。'), tone: plan.invalid.length || plan.clippedColumns || lost > 0 ? 'warn' : 'info',
        errors: plan.invalid.map((c) => ({ id: idAt(c.row), col: c.col })),
      })
      return plan.area
    },
    [blank, columns, filtered, rows.length, store, view],
  )

  const onCheck = useCallback((ids: string[], on: boolean) => {
    setChecked((prev) => {
      const next = new Set(prev)
      for (const id of ids) if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])
  const onResizeColumn = useCallback(
    (key: string, width: number) => setSettings((list) => list.map((s) => (s.key === key ? { ...s, width } : s))),
    [setSettings],
  )
  const onCommand = useCallback((c: 'undo' | 'redo') => (c === 'undo' ? store.undo() : store.redo()), [store])

  /** 操作対象: チェックがあればチェック行、なければセル選択中の行 */
  const existing = useMemo(() => {
    const ids = new Set(rows.map((r) => r.id))
    return new Set([...checked].filter((id) => ids.has(id)))
  }, [checked, rows])
  const targets = useMemo(
    () => (existing.size > 0 ? existing : new Set(view.slice(selection.rect.top, selection.rect.bottom + 1).map((r) => r.id))),
    [existing, view, selection.rect],
  )
  const hiddenTargets = useMemo(() => {
    if (!filtered || existing.size === 0) return 0
    const visible = new Set(view.map((r) => r.id))
    return [...existing].filter((id) => !visible.has(id)).length
  }, [existing, filtered, view])
  const failed = useMemo(() => rows.filter((r) => r.latest === 'FAIL' || r.latest === 'ERROR').map((r) => r.id), [rows])

  const duplicate = (): void => {
    const last = rows.findLastIndex((r) => targets.has(r.id))
    const copies = rows.filter((r) => targets.has(r.id)).map((r) => {
      const code = r.cells.code?.k === 'text' ? r.cells.code.v : ''
      return store.newRow({ ...r.cells, code: { k: 'text', v: `${code}-複製` } })
    })
    store.edit(`${copies.length}行の複製`, [], { index: last + 1, rows: copies })
  }
  const addRow = (): void => {
    const index = active ? rows.indexOf(active) + 1 : rows.length
    store.edit('行の追加', [], { index, rows: [store.newRow()] })
  }

  // ---- 模擬実行 ----
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>())
  useEffect(() => {
    const pending = timers.current
    return () => pending.forEach(clearTimeout)
  }, [])
  const run = (ids: ReadonlySet<string>): void => {
    const runnable = rows.filter((r) => ids.has(r.id) && !r.running && !hasIssue(r))
    const skipped = ids.size - runnable.length
    setNotice({
      text: `${runnable.length.toLocaleString()}件の模擬実行を開始しました${skipped ? `。入力エラーまたは実行中の${skipped}件は対象外です` : ''}`,
      tone: skipped ? 'warn' : 'info',
    })
    store.setResults(new Map(runnable.map((r) => [r.id, { running: true }])))
    for (let i = 0; i < runnable.length; i += MOCK_PARALLEL) {
      const chunk = runnable.slice(i, i + MOCK_PARALLEL)
      const timer = setTimeout(() => {
        timers.current.delete(timer)
        store.setResults(new Map(chunk.map((r) => {
          const verdict = simulateVerdict(r)
          return [r.id, { running: false, latest: verdict, first: r.attempts === 0 ? verdict : r.first, attempts: r.attempts + 1, executedAt: '模擬実行', executedCells: r.cells }]
        })))
      }, 500 + (i / MOCK_PARALLEL) * 120)
      timers.current.add(timer)
    }
  }

  const jump = (id: string, col: string): void => {
    const row = view.findIndex((r) => r.id === id)
    const c = columns.findIndex((x) => x.key === col)
    if (row < 0 || c < 0) return
    grid.current?.select({ anchor: { row, col: c }, focus: { row, col: c } })
    grid.current?.focus()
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
  const cellCount = (selection.rect.bottom - selection.rect.top + 1) * (selection.rect.right - selection.rect.left + 1)

  const center = (
    <>
      <div className="bar">
        <b className="spec-name">{spec.name}</b>
        <button className="primary" onClick={() => run(targets)} disabled={targets.size === 0}>▶ 実行（{targets.size.toLocaleString()}件）</button>
        <button onClick={() => run(new Set(failed))} disabled={failed.length === 0}>失敗のみ再実行（{failed.length.toLocaleString()}件）</button>
        <span className="sep" />
        <button onClick={addRow}>行追加</button>
        <button onClick={duplicate} disabled={targets.size === 0}>複製</button>
        <button onClick={() => { store.remove(targets); setChecked(new Set()) }} disabled={targets.size === 0}>削除</button>
        <span className="sep" />
        <button onClick={() => store.undo()} disabled={!undo} title={undo ? `元に戻す: ${undo}` : '元に戻す'} aria-label="元に戻す">↶</button>
        <button onClick={() => store.redo()} disabled={!redo} title={redo ? `やり直す: ${redo}` : 'やり直す'} aria-label="やり直す">↷</button>
        <button onClick={() => { store.markSaved(); setNotice({ text: '模擬保存しました（サーバーには保存されません）', tone: 'info' }) }} disabled={dirty === 0}>保存（{dirty.toLocaleString()}件）</button>
      </div>
      <div className="bar">
        <input type="search" className="search" placeholder="全列を検索" aria-label="ケースを検索" value={query} onChange={(e) => setQuery(e.target.value)} />
        <div className="seg" role="group" aria-label="結果で絞り込み">
          {FILTERS.map(([k, label]) => <button key={k} aria-pressed={filter === k} onClick={() => setFilter(k)}>{label}</button>)}
        </div>
        <span className="sep" />
        <form className="fill" onSubmit={(e) => { e.preventDefault(); applyFill() }}>
          <input value={fill} onChange={(e) => setFill(e.target.value)} placeholder="一括入力する値" aria-label="一括入力する値" />
          <button disabled={cellCount < 1}>選択{cellCount.toLocaleString()}セルに入力</button>
        </form>
        <label className="inline">空セルの貼り付け
          <select value={blank} onChange={(e) => setBlank(e.target.value as BlankPolicy)}>
            <option value="unset">未設定にする</option><option value="empty">空文字にする</option><option value="keep">元の値を残す</option>
          </select>
        </label>
        <button aria-expanded={showColumns} onClick={() => setShowColumns((v) => !v)}>列…</button>
        {showColumns && <ColumnPanel settings={settings} titles={TITLES} onChange={setSettings} onReset={() => setSettings(DEFAULT_SETTINGS)} onClose={() => setShowColumns(false)} />}
      </div>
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
          ref={grid} label={`${spec.name}のケース表`} columns={columns} rows={view} rowHeight={rowHeight} checked={existing}
          onCheck={onCheck} onEdit={onEdit} onPaste={onPaste} onSelectionChange={onSelectionChange}
          onResizeColumn={onResizeColumn} onCommand={onCommand}
        />
      </div>
      <div className="status">
        <span>{filtered ? `${view.length.toLocaleString()} / ${rows.length.toLocaleString()}件を表示` : `${rows.length.toLocaleString()}件`}</span>
        {outdated && <button onClick={() => setRefilter((n) => n + 1)} title="編集や実行の結果、条件に合わなくなった行・合うようになった行があります">絞り込みを更新</button>}
        <span>{existing.size > 0 ? `チェック ${existing.size.toLocaleString()}件${hiddenTargets ? `（うち${hiddenTargets.toLocaleString()}件は絞り込みで非表示）` : ''}` : `選択 ${selection.rect.bottom - selection.rect.top + 1}行 × ${selection.rect.right - selection.rect.left + 1}列`}</span>
        <span className="push hint">F2 編集　Ctrl+Enter 範囲入力　Ctrl+D 下へコピー　Shift+Space 行チェック</span>
      </div>
    </>
  )

  return (
    <Workspace
      storageKey="integration"
      left={<div role="tree" aria-label="テスト資産"><Tree nodes={TREE} selected={spec.id} onSelect={onSelectSpec} /></div>}
      center={center}
      right={active ? <CaseDetail row={active} onEdit={(col, value) => store.edit('セルの編集', [{ id: active.id, col, value: parseCell(value, COLUMN.get(col)!.rule) }])} /> : <p className="empty">ケースを選択してください</p>}
      bottom={active ? <ResultPanel row={active} /> : <p className="empty">ケースを選択してください</p>}
    />
  )
}

function CaseDetail({ row, onEdit }: { row: CaseRow; onEdit: (col: string, value: string) => void }): ReactNode {
  const group = (title: string, tone: 'input' | 'expected' | undefined): ReactNode => (
    <fieldset>
      <legend className={tone ? `tone-${tone}` : ''}>{title}</legend>
      {CASE_COLUMNS.filter((c) => c.tone === tone).map((c) => {
        const value = row.cells[c.key] ?? UNSET
        const issue = validateCell(value, c.rule)
        const text = formatCell(value, c.rule)
        // 入力欄は改行などを変形することがあるため、利用者が入力したときだけ反映する
        const field = {
          defaultValue: text, 'aria-invalid': issue !== undefined, placeholder: '未設定',
          onInput: (e: FormEvent<HTMLElement>) => { e.currentTarget.dataset.touched = '1' },
          onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
            e.preventDefault()
            e.currentTarget.blur()
          },
          onBlur: (e: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
            if (e.target.dataset.touched && e.target.value !== text) onEdit(c.key, e.target.value)
          },
        }
        return (
          <label key={c.key} className="field">
            <span>{c.title}{c.rule.required && <em>*</em>}</span>
            {c.rule.options ? <input key={`${row.id}:${text}`} list={`opt-${c.key}`} {...field} /> : <textarea key={`${row.id}:${text}`} rows={1} {...field} />}
            {c.rule.options && <datalist id={`opt-${c.key}`}>{c.rule.options.map((o) => <option key={o} value={o} />)}</datalist>}
            {issue && <small className="err">{ISSUE_TEXT[issue]}</small>}
          </label>
        )
      })}
    </fieldset>
  )
  return (
    <div className="detail">
      <header><b>{formatCell(row.cells.code ?? UNSET) || '（ID未設定）'}</b><VerdictBadge verdict={row.latest} running={row.running} stale={isStale(row)} /></header>
      {group('ケース', undefined)}
      {group('入力値', 'input')}
      {group('期待値', 'expected')}
    </div>
  )
}
