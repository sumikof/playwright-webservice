import { RevoGrid } from '@revolist/react-datagrid'
import { useMemo } from 'react'
import { COL_KEYS, ROWS, title, value } from './data'
const rows = Array.from({ length: ROWS }, (_, r) => Object.fromEntries(COL_KEYS.map((k, c) => [k, value(r, c)])) as Record<string, string>)
export default function Revo() {
  const cols = useMemo(() => COL_KEYS.map((prop, i) => ({ prop, name: title(i), size: 110, ...(i === 0 ? { pin: 'colPinStart' as const } : {}) })), [])
  window.bench = { get: (r, c) => String((document.querySelector('revo-grid') as unknown as { source: Record<string, string>[] }).source[r]![`c${c}`]), ready: true }
  return <RevoGrid style={{ width: 1200, height: 800 }} source={rows} columns={cols} rowSize={24} range useClipboard rowHeaders theme="compact" />
}
