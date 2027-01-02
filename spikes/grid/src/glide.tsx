import '@glideapps/glide-data-grid/dist/index.css'
import { DataEditor, GridCellKind, CompactSelection, type GridSelection, type Item } from '@glideapps/glide-data-grid'
import { useCallback, useState } from 'react'
import { COL_KEYS, ROWS, title, value } from './data'
const data = Array.from({ length: ROWS }, (_, r) => COL_KEYS.map((_, c) => value(r, c)))
const columns = COL_KEYS.map((id, i) => ({ id, title: title(i), width: 110 }))
export default function Glide() {
  const [sel, setSel] = useState<GridSelection>({ columns: CompactSelection.empty(), rows: CompactSelection.empty() })
  window.bench = { get: (r, c) => data[r]![c]!, ready: true }
  const get = useCallback(([c, r]: Item) => ({ kind: GridCellKind.Text as const, data: data[r]![c]!, displayData: data[r]![c]!, allowOverlay: true }), [])
  return <><DataEditor width={1200} height={800} rows={ROWS} columns={columns} rowHeight={24} headerHeight={26} freezeColumns={1} getCellContent={get}
    getCellsForSelection onPaste gridSelection={sel} onGridSelectionChange={setSel} rowMarkers="both"
    onCellsEdited={(es) => { for (const e of es) data[e.location[1]]![e.location[0]] = String(e.value.data); return true }} /><div id="portal" style={{ position: 'fixed', left: 0, top: 0, zIndex: 9999 }} /></>
}
