import {
  memo, type ReactNode, type Ref, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState,
} from 'react'
import { type CellValue, type ColumnRule, formatCell, UNSET, validateCell } from '@pws/shared'
import { parseTsv, toTsv } from './clipboard'
import { type CellPos, clamp, columnAt, columnOffsets, type Rect, type Selection, single, toRect } from './geometry'
import './grid.css'

export interface GridColumn<R> {
  key: string
  title: string
  width: number
  rule: ColumnRule
  readOnly?: boolean
  frozen?: boolean
  /** 見出しの色分け(入力・期待値など) */
  tone?: 'input' | 'expected'
  /** 指定時は値の代わりに描画する。読取専用列で使う */
  render?: (row: R) => ReactNode
  /** render を使う列をコピーしたときの文字 */
  text?: (row: R) => string
}

export interface GridRow {
  id: string
  cells: Readonly<Record<string, CellValue>>
}

export interface CellEdit {
  row: number
  col: string
  value: CellValue | string
}

export interface GridHandle {
  focus(): void
  select(selection: Selection): void
}

export interface DataGridProps<R extends GridRow> {
  label: string
  columns: readonly GridColumn<R>[]
  rows: readonly R[]
  rowHeight: number
  /** 0件のときに示す文 */
  empty: string
  checked: ReadonlySet<string>
  onCheck: (ids: string[], checked: boolean) => void
  onEdit: (edits: CellEdit[]) => void
  onPaste: (matrix: string[][], selection: Rect) => Rect | undefined
  onSelectionChange?: (selection: Rect, active: CellPos) => void
  onResizeColumn?: (key: string, width: number) => void
  onCommand?: (command: 'undo' | 'redo') => void
  ref?: Ref<GridHandle>
}

const GUTTER = 64
const OVERSCAN_ROWS = 6
const isMac = navigator.platform.startsWith('Mac')

function CellContent({ value }: { value: CellValue }): ReactNode {
  switch (value.k) {
    case 'unset':
      return null
    case 'null':
      return <span className="g-token">NULL</span>
    case 'ref':
      return <span className="g-ref">{value.path}</span>
    case 'text':
      return value.v === '' ? <span className="g-token">空文字</span> : value.v
    default:
      return formatCell(value)
  }
}

interface RowViewProps<R extends GridRow> {
  row: R
  index: number
  top: number
  height: number
  columns: readonly GridColumn<R>[]
  offsets: readonly number[]
  frozenCount: number
  firstCol: number
  lastCol: number
  selLeft: number
  selRight: number
  activeCol: number
  checked: boolean
}

function RowViewImpl<R extends GridRow>(p: RowViewProps<R>): ReactNode {
  const cell = (c: number, base: number): ReactNode => {
    const column = p.columns[c]!
    const value = p.row.cells[column.key] ?? UNSET
    const issue = column.render ? undefined : validateCell(value, column.rule)
    const cls = [
      'g-cell',
      column.rule.type === 'number' && 'g-num',
      column.readOnly && 'g-ro',
      c >= p.selLeft && c <= p.selRight && 'g-sel',
      c === p.activeCol && 'g-active',
      issue && 'g-invalid',
    ].filter(Boolean).join(' ')
    return (
      <div
        key={column.key} role="gridcell" className={cls} data-col={column.key} aria-colindex={c + 2}
        aria-selected={c >= p.selLeft && c <= p.selRight} aria-invalid={issue ? true : undefined}
        style={{ left: p.offsets[c]! - base, width: p.offsets[c + 1]! - p.offsets[c]! }}
      >
        {column.render ? column.render(p.row) : <CellContent value={value} />}
      </div>
    )
  }
  const range = (from: number, to: number, base: number): ReactNode[] => {
    const out: ReactNode[] = []
    for (let c = from; c <= to; c++) out.push(cell(c, base))
    return out
  }
  return (
    <div
      role="row" aria-rowindex={p.index + 2} className={p.checked ? 'g-row g-checked' : 'g-row'}
      style={{ transform: `translateY(${p.top}px)`, height: p.height }}
    >
      <div className="g-frozen" style={{ width: GUTTER + p.offsets[p.frozenCount]! }}>
        <div className="g-gutter" role="gridcell" aria-colindex={1} style={{ width: GUTTER }}>
          <input type="checkbox" tabIndex={-1} checked={p.checked} readOnly aria-label={`${p.index + 1}行目を選択`} />
          <span>{p.index + 1}</span>
        </div>
        <div className="g-lane">{range(0, p.frozenCount - 1, 0)}</div>
      </div>
      {range(Math.max(p.firstCol, p.frozenCount), p.lastCol, -GUTTER)}
    </div>
  )
}
const RowView = memo(RowViewImpl) as typeof RowViewImpl

export function DataGrid<R extends GridRow>(props: DataGridProps<R>): ReactNode {
  const { label, columns, rows, rowHeight, checked, onCheck, onEdit, onPaste, onSelectionChange, onResizeColumn, onCommand, empty, ref } = props
  const headerHeight = rowHeight + 2
  const scroller = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const [selection, setSelection] = useState<Selection>(() => single({ row: 0, col: 0 }))
  /** overwrite: 文字入力で開始(矢印で確定) / modify: F2・ダブルクリックで開始(矢印はカーソル移動) */
  const [editing, setEditing] = useState<false | 'overwrite' | 'modify'>(false)
  const [viewport, setViewport] = useState({ top: 0, left: 0, width: 800, height: 400 })

  const offsets = useMemo(() => columnOffsets(columns.map((c) => c.width)), [columns])
  const frozenCount = useMemo(() => {
    const i = columns.findIndex((c) => !c.frozen)
    return i === -1 ? columns.length : i
  }, [columns])
  const frozenWidth = GUTTER + offsets[frozenCount]!

  const maxRow = Math.max(rows.length - 1, 0)
  const maxCol = Math.max(columns.length - 1, 0)
  // 絞り込みや列の非表示で範囲外になった選択を収める
  const sel: Selection = {
    anchor: { row: clamp(selection.anchor.row, 0, maxRow), col: clamp(selection.anchor.col, 0, maxCol) },
    focus: { row: clamp(selection.focus.row, 0, maxRow), col: clamp(selection.focus.col, 0, maxCol) },
  }
  const rect = toRect(sel)
  const active = sel.anchor

  const { top: rTop, bottom: rBottom, left: rLeft, right: rRight } = rect
  useEffect(() => {
    onSelectionChange?.({ top: rTop, bottom: rBottom, left: rLeft, right: rRight }, { row: active.row, col: active.col })
  }, [onSelectionChange, rTop, rBottom, rLeft, rRight, active.row, active.col])

  const syncViewport = useCallback(() => {
    const el = scroller.current
    if (!el) return
    setViewport({ top: el.scrollTop, left: el.scrollLeft, width: el.clientWidth, height: el.clientHeight })
  }, [])
  useLayoutEffect(() => {
    const el = scroller.current!
    const observer = new ResizeObserver(syncViewport)
    observer.observe(el)
    return () => observer.disconnect()
  }, [syncViewport])

  const reveal = useCallback(
    ({ row, col }: CellPos) => {
      const el = scroller.current!
      const y = row * rowHeight
      const bodyHeight = el.clientHeight - headerHeight
      if (y < el.scrollTop) el.scrollTop = y
      else if (y + rowHeight > el.scrollTop + bodyHeight) el.scrollTop = y + rowHeight - bodyHeight
      if (col >= frozenCount) {
        const x1 = GUTTER + offsets[col]!
        const x2 = GUTTER + offsets[col + 1]!
        if (x1 < el.scrollLeft + frozenWidth) el.scrollLeft = x1 - frozenWidth
        else if (x2 > el.scrollLeft + el.clientWidth) el.scrollLeft = x2 - el.clientWidth
      }
    },
    [rowHeight, headerHeight, offsets, frozenCount, frozenWidth],
  )

  const select = useCallback(
    (next: Selection, show: CellPos | false = next.focus) => {
      setSelection(next)
      if (show) reveal(show)
    },
    [reveal],
  )

  useImperativeHandle(ref, () => ({
    focus: () => input.current?.focus({ preventScroll: true }),
    select: (s) => select(s, s.anchor),
  }), [select])

  const cellAt = (pos: CellPos): CellValue => {
    const row = rows[pos.row]
    const column = columns[pos.col]
    if (!row || !column) return UNSET
    return column.text ? { k: 'text', v: column.text(row) } : row.cells[column.key] ?? UNSET
  }

  /** 編集を始めた行。編集中に行がずれても、別の行へ書き込まない */
  const editingRow = useRef<string>(undefined)

  const beginEdit = (mode: 'overwrite' | 'modify'): boolean => {
    const column = columns[active.col]
    if (!column || column.readOnly || rows.length === 0) {
      input.current!.value = ''
      return false
    }
    if (mode === 'modify') {
      input.current!.value = formatCell(cellAt(active), column.rule)
      input.current!.setSelectionRange(input.current!.value.length, input.current!.value.length)
    }
    reveal(active)
    editingRow.current = rows[active.row]!.id
    setEditing(mode)
    return true
  }
  const cancelEdit = (): void => {
    input.current!.value = ''
    setEditing(false)
  }
  const commit = (fill = false): void => {
    if (!editing) return
    const value = input.current!.value
    const row = rows[active.row]?.id === editingRow.current ? active.row : rows.findIndex((r) => r.id === editingRow.current)
    if (row < 0) return cancelEdit()
    const target = fill ? rect : { top: row, bottom: row, left: active.col, right: active.col }
    const edits: CellEdit[] = []
    for (let row = target.top; row <= target.bottom; row++) {
      for (let c = target.left; c <= target.right; c++) {
        if (!columns[c]!.readOnly) edits.push({ row, col: columns[c]!.key, value })
      }
    }
    cancelEdit()
    onEdit(edits)
  }

  const setRange = (make: (row: number, col: number) => CellValue): void => {
    if (rows.length === 0) return
    const edits: CellEdit[] = []
    for (let row = rect.top; row <= rect.bottom; row++) {
      for (let c = rect.left; c <= rect.right; c++) {
        if (!columns[c]!.readOnly) edits.push({ row, col: columns[c]!.key, value: make(row, c) })
      }
    }
    if (edits.length > 0) onEdit(edits)
  }

  /** Ctrl+矢印: 値の入っている塊の端まで移動 */
  const jump = (from: CellPos, dr: number, dc: number): CellPos => {
    const filled = (p: CellPos): boolean => cellAt(p).k !== 'unset' || columns[p.col]!.render !== undefined
    const step = (p: CellPos): CellPos => ({ row: p.row + dr, col: p.col + dc })
    const inside = (p: CellPos): boolean => p.row >= 0 && p.row <= maxRow && p.col >= 0 && p.col <= maxCol
    let cur = from
    let next = step(cur)
    if (!inside(next)) return cur
    const run = filled(cur) && filled(next)
    while (inside(next) && filled(next) === run) {
      cur = next
      next = step(cur)
    }
    return run || !inside(next) ? cur : next
  }

  const move = (e: { shiftKey: boolean }, target: CellPos): void => {
    const pos = { row: clamp(target.row, 0, maxRow), col: clamp(target.col, 0, maxCol) }
    select(e.shiftKey ? { anchor: sel.anchor, focus: pos } : single(pos), pos)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    // 変換中のEnterや矢印はIMEのもの
    if (e.nativeEvent.isComposing || e.keyCode === 229 || columns.length === 0) return
    const ctrl = isMac ? e.metaKey : e.ctrlKey
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key

    if (editing) {
      if (key === 'Escape') cancelEdit()
      else if (key === 'Enter' && e.altKey) {
        input.current!.setRangeText('\n', input.current!.selectionStart, input.current!.selectionEnd, 'end')
      } else if (key === 'Enter' && ctrl) commit(true)
      else if (key === 'Enter') {
        commit()
        select(single({ row: clamp(active.row + (e.shiftKey ? -1 : 1), 0, maxRow), col: active.col }))
      } else if (key === 'Tab') {
        commit()
        select(single({ row: active.row, col: clamp(active.col + (e.shiftKey ? -1 : 1), 0, maxCol) }))
      } else if (editing === 'overwrite' && key.startsWith('Arrow')) {
        commit()
        const d = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[key]!
        select(single({ row: clamp(active.row + d[0]!, 0, maxRow), col: clamp(active.col + d[1]!, 0, maxCol) }))
      } else return
      e.preventDefault()
      return
    }

    const from = e.shiftKey ? sel.focus : sel.anchor
    const page = Math.max(1, Math.floor((viewport.height - headerHeight) / rowHeight) - 1)
    const arrows: Record<string, [number, number]> = {
      ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1],
    }
    const arrow = arrows[key]
    if (arrow) {
      move(e, ctrl ? jump(from, ...arrow) : { row: from.row + arrow[0], col: from.col + arrow[1] })
    } else if (key === 'PageDown' || key === 'PageUp') {
      move(e, { row: from.row + (key === 'PageDown' ? page : -page), col: from.col })
    } else if (key === 'Home') move(e, { row: ctrl ? 0 : from.row, col: 0 })
    else if (key === 'End') move(e, { row: ctrl ? maxRow : from.row, col: maxCol })
    else if (key === 'Enter') move({ shiftKey: false }, { row: sel.anchor.row + (e.shiftKey ? -1 : 1), col: sel.anchor.col })
    else if (key === 'Tab') {
      // 端では既定の動作に任せ、キーボードだけで表の外へ出られるようにする
      if (sel.anchor.col === (e.shiftKey ? 0 : maxCol)) return
      move({ shiftKey: false }, { row: sel.anchor.row, col: sel.anchor.col + (e.shiftKey ? -1 : 1) })
    }
    else if (key === 'F2') beginEdit('modify')
    else if (key === 'Delete' || key === 'Backspace') setRange(() => UNSET)
    else if (key === 'Escape') select(single(sel.anchor), false)
    else if (ctrl && key === 'a') select({ anchor: { row: 0, col: 0 }, focus: { row: maxRow, col: maxCol } }, false)
    else if (ctrl && key === 'z') onCommand?.(e.shiftKey ? 'redo' : 'undo')
    else if (ctrl && key === 'y') onCommand?.('redo')
    else if (ctrl && key === 'd') setRange((_, c) => cellAt({ row: rect.top, col: c }))
    else if (key === ' ' && e.shiftKey) {
      const ids = rows.slice(rect.top, rect.bottom + 1).map((r) => r.id)
      onCheck(ids, !ids.every((id) => checked.has(id)))
    } else return
    e.preventDefault()
  }

  const copy = (e: React.ClipboardEvent, cut: boolean): void => {
    if (editing) return
    e.preventDefault()
    if (rows.length === 0 || columns.length === 0) return
    const matrix: CellValue[][] = []
    for (let row = rect.top; row <= rect.bottom; row++) {
      const line: CellValue[] = []
      for (let c = rect.left; c <= rect.right; c++) line.push(cellAt({ row, col: c }))
      matrix.push(line)
    }
    // navigator.clipboard はHTTPS以外で使えないため、イベントの clipboardData を使う(閉域のHTTP環境でも動く)
    e.clipboardData.setData('text/plain', toTsv(matrix, columns.slice(rect.left, rect.right + 1).map((c) => c.rule)))
    if (cut) setRange(() => UNSET)
  }

  // ---- マウス ----
  const hit = (e: { clientX: number; clientY: number }): CellPos => {
    const el = scroller.current!
    const box = el.getBoundingClientRect()
    const x = clamp(e.clientX - box.left, 0, el.clientWidth - 1)
    const y = e.clientY - box.top - headerHeight + el.scrollTop
    const contentX = (x < frozenWidth ? x : x + el.scrollLeft) - GUTTER
    return { row: clamp(Math.floor(y / rowHeight), 0, maxRow), col: clamp(columnAt(offsets, contentX), 0, maxCol) }
  }
  const dragging = useRef<CellPos>(null)
  const lastChecked = useRef(0)
  const onPointerDown = (e: React.PointerEvent): void => {
    const el = scroller.current!
    const box = el.getBoundingClientRect()
    if (e.button !== 0 || e.target === input.current) return
    if (e.clientX - box.left >= el.clientWidth || e.clientY - box.top >= el.clientHeight) return // スクロールバー
    if ((e.target as Element).closest('.g-resizer')) return
    e.preventDefault()
    if (editing) commit()
    input.current!.focus({ preventScroll: true })
    const inHeader = e.clientY - box.top < headerHeight
    const inGutter = e.clientX - box.left < GUTTER
    if (inHeader && inGutter) {
      onCheck(rows.map((r) => r.id), !rows.every((r) => checked.has(r.id)))
      return
    }
    if (rows.length === 0) return
    const pos = hit(e)
    if (inHeader) {
      const anchorCol = e.shiftKey ? sel.anchor.col : pos.col
      select({ anchor: { row: 0, col: anchorCol }, focus: { row: maxRow, col: pos.col } }, false)
      return
    }
    if (inGutter) {
      const id = rows[pos.row]!.id
      const on = !checked.has(id)
      const [a, b] = e.shiftKey ? [Math.min(lastChecked.current, pos.row), Math.max(lastChecked.current, pos.row)] : [pos.row, pos.row]
      onCheck(rows.slice(a, b + 1).map((r) => r.id), on)
      lastChecked.current = pos.row
      return
    }
    dragging.current = e.shiftKey ? sel.anchor : pos
    select({ anchor: dragging.current, focus: pos })
    el.setPointerCapture(e.pointerId)
  }
  const onPointerMove = (e: React.PointerEvent): void => {
    if (!dragging.current) return
    const pos = hit(e)
    if (pos.row !== sel.focus.row || pos.col !== sel.focus.col) select({ anchor: dragging.current, focus: pos })
  }

  const startResize = (e: React.PointerEvent, column: GridColumn<R>): void => {
    e.preventDefault()
    const startX = e.clientX
    const target = e.currentTarget as HTMLElement
    target.setPointerCapture(e.pointerId)
    const onMove = (ev: PointerEvent): void =>
      onResizeColumn?.(column.key, Math.max(36, column.width + ev.clientX - startX))
    target.addEventListener('pointermove', onMove)
    target.addEventListener('pointerup', () => target.removeEventListener('pointermove', onMove), { once: true })
  }

  // ---- 描画範囲 ----
  const firstRow = clamp(Math.floor(viewport.top / rowHeight) - OVERSCAN_ROWS, 0, maxRow)
  // 0件・0列では -1 になり、何も描画しない
  const lastRow = Math.min(rows.length - 1, Math.ceil((viewport.top + viewport.height) / rowHeight) + OVERSCAN_ROWS)
  // 列は2列単位に丸め、横スクロール中の再描画を減らす
  const firstCol = Math.max(frozenCount, (columnAt(offsets, viewport.left + offsets[frozenCount]!) - 1) & ~1)
  const lastCol = Math.min(columns.length - 1, columnAt(offsets, viewport.left + viewport.width - GUTTER) | 1)

  const header = (c: number, base: number): ReactNode => {
    const column = columns[c]!
    return (
      <div
        key={column.key} role="columnheader" aria-colindex={c + 2} title={column.title}
        className={`g-th ${column.tone ? `g-${column.tone}` : ''} ${c >= rect.left && c <= rect.right ? 'g-th-on' : ''}`}
        style={{ left: offsets[c]! - base, width: column.width }}
      >
        {column.title}
        {column.rule.required && <span className="g-req" title="必須">*</span>}
        <div className="g-resizer" onPointerDown={(e) => startResize(e, column)} />
      </div>
    )
  }
  const headers = (from: number, to: number, base: number): ReactNode[] => {
    const out: ReactNode[] = []
    for (let c = from; c <= to; c++) out.push(header(c, base))
    return out
  }

  const body: ReactNode[] = []
  for (let i = firstRow; i <= lastRow; i++) {
    const row = rows[i]!
    const inSel = i >= rect.top && i <= rect.bottom
    body.push(
      <RowView
        key={row.id} row={row} index={i} top={i * rowHeight} height={rowHeight} columns={columns} offsets={offsets}
        frozenCount={frozenCount} firstCol={firstCol} lastCol={lastCol} checked={checked.has(row.id)}
        selLeft={inSel ? rect.left : -1} selRight={inSel ? rect.right : -2} activeCol={i === active.row ? active.col : -1}
      />,
    )
  }

  const activeColumn = columns[active.col]
  // 入力欄は、入力を始めるまで空のため、今の値と誤りを読み上げに渡す
  const activeValue = activeColumn && !activeColumn.render ? rows[active.row]?.cells[activeColumn.key] ?? UNSET : undefined
  const spoken = activeValue && [
    activeValue.k === 'unset' ? '未入力' : activeValue.k === 'null' ? 'NULL' : activeValue.k === 'ref' ? `参照 ${activeValue.path}` : formatCell(activeValue) || '空文字',
    activeColumn!.readOnly && '変更できません', validateCell(activeValue, activeColumn!.rule),
  ].filter(Boolean).join('。')
  const inputLeft = GUTTER + (offsets[active.col] ?? 0) + (active.col < frozenCount ? viewport.left : 0)

  return (
    <div
      ref={scroller} className="g-root" role="grid" aria-label={label} aria-multiselectable
      aria-rowcount={rows.length + 1} aria-colcount={columns.length + 1}
      style={{ '--g-row': `${rowHeight}px` } as React.CSSProperties}
      onScroll={syncViewport} onPointerDown={onPointerDown} onPointerMove={onPointerMove}
      onPointerUp={() => (dragging.current = null)} onPointerCancel={() => (dragging.current = null)}
      onDoubleClick={(e) => {
        // ポインタを捕捉しているため e.target はセルにならない。座標で判定する
        const box = e.currentTarget.getBoundingClientRect()
        const x = e.clientX - box.left
        const y = e.clientY - box.top
        if (e.target !== input.current && x >= GUTTER && x < e.currentTarget.clientWidth && y >= headerHeight && y < e.currentTarget.clientHeight) beginEdit('modify')
      }}
    >
      <div className="g-canvas" style={{ width: GUTTER + offsets.at(-1)!, height: headerHeight + rows.length * rowHeight }}>
        <div className="g-head" role="row" aria-rowindex={1} style={{ height: headerHeight }}>
          <div className="g-frozen" style={{ width: frozenWidth }}>
            <div className="g-gutter" role="columnheader" aria-colindex={1} style={{ width: GUTTER }}>
              <input
                type="checkbox" tabIndex={-1} readOnly aria-label="表示中の全行を選択"
                checked={rows.length > 0 && checked.size > 0 && rows.every((r) => checked.has(r.id))}
              />
              <span>#</span>
            </div>
            <div className="g-lane">{headers(0, frozenCount - 1, 0)}</div>
          </div>
          {headers(firstCol, lastCol, -GUTTER)}
        </div>
        <div className="g-body">
          {body}
          <textarea
            ref={input} rows={1} spellCheck={false} autoComplete="off"
            aria-label={activeColumn ? `${active.row + 1}行 ${activeColumn.title}` : label} aria-description={spoken}
            className={editing ? 'g-input g-editing' : 'g-input'}
            style={{
              transform: `translate(${inputLeft}px, ${active.row * rowHeight}px)`,
              width: activeColumn?.width, minHeight: rowHeight,
            }}
            onKeyDown={onKeyDown}
            onCompositionStart={() => { if (!editing) beginEdit('overwrite') }}
            onInput={() => { if (!editing) beginEdit('overwrite') }}
            onBlur={() => commit()}
            onCopy={(e) => copy(e, false)}
            onCut={(e) => copy(e, true)}
            onPaste={(e) => {
              if (editing) return
              e.preventDefault()
              const text = e.clipboardData.getData('text/plain')
              if (text === '') return
              const area = onPaste(parseTsv(text), rect)
              if (area) {
                select({ anchor: { row: area.top, col: area.left }, focus: { row: area.bottom, col: area.right } }, false)
              }
            }}
          />
        </div>
      </div>
      {rows.length === 0 && <div className="g-empty">{empty}</div>}
    </div>
  )
}
