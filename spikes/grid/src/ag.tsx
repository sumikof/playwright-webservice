import { AllCommunityModule, ModuleRegistry, themeQuartz } from 'ag-grid-community'
import { AgGridReact } from 'ag-grid-react'
import { COL_KEYS, ROWS, title, value } from './data'
ModuleRegistry.registerModules([AllCommunityModule])
const rows = Array.from({ length: ROWS }, (_, r) => Object.fromEntries(COL_KEYS.map((k, c) => [k, value(r, c)])) as Record<string, string>)
const cols = COL_KEYS.map((field, i) => ({ field, headerName: title(i), width: 110, editable: true, pinned: i === 0 ? ('left' as const) : undefined }))
const theme = themeQuartz.withParams({ rowHeight: 24, headerHeight: 26, fontSize: 12, cellHorizontalPadding: 6 })
export default function Ag() {
  window.bench = { get: (r, c) => rows[r]![`c${c}`]!, ready: true }
  return <div style={{ width: 1200, height: 800 }}><AgGridReact theme={theme} rowData={rows} columnDefs={cols} undoRedoCellEditing rowSelection={{ mode: 'multiRow' }} /></div>
}
