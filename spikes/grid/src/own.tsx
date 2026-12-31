import { type CellValue, formatCell, parseCell } from '@pws/shared'
import { useCallback, useState } from 'react'
import { DataGrid, type GridColumn } from '../../../apps/web/src/grid/DataGrid'
import { planPaste } from '../../../apps/web/src/grid/clipboard'
import { COL_KEYS, ROWS, title, value } from './data'
type Row = { id: string; cells: Record<string, CellValue> }
const initial: Row[] = Array.from({ length: ROWS }, (_, r) => ({ id: String(r), cells: Object.fromEntries(COL_KEYS.map((k, c) => [k, { k: 'text', v: value(r, c) }])) }))
const cols: GridColumn<Row>[] = COL_KEYS.map((key, i) => ({ key, title: title(i), width: 110, rule: { type: 'text' }, frozen: i === 0 }))
const none = new Set<string>()
export default function Own() {
  const [rows, setRows] = useState(initial)
  window.bench = { get: (r, c) => formatCell(rows[r]!.cells[`c${c}`]!), ready: true }
  const apply = useCallback((es: { row: number; col: string; value: CellValue }[]) => setRows((p) => {
    const n = [...p]; const by = Map.groupBy(es, (e) => e.row)
    for (const [r, list] of by) n[r] = { ...n[r]!, cells: { ...n[r]!.cells, ...Object.fromEntries(list.map((e) => [e.col, e.value])) } }
    return n }), [])
  return <DataGrid label="bench" columns={cols} rows={rows} rowHeight={24} checked={none} onCheck={() => {}}
    onEdit={(es) => apply(es.map((e) => ({ ...e, value: typeof e.value === 'string' ? parseCell(e.value, { type: 'text' }) : e.value })))}
    onPaste={(matrix, selection) => { const p = planPaste({ matrix, selection, columns: cols, rowCount: rows.length, blank: 'unset', canAddRows: false }); apply(p.cells); return p.area }} />
}
