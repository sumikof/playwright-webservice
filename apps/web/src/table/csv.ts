import { cellEquals, CSV_MASK, exportCell, importCell, parseCsv, toCsv, UNSET } from '@pws/shared'
import type { CellChange, Cells, TableRow } from './store'
import type { TableColumn } from './TableEditor'

const MAX_ROWS = 20_000
const own = <S>(c: TableColumn<S>): boolean => !c.render

/** 見出しは「題名 [参照名]」。題名を変えても取り込める */
export function tableToCsv<S>(columns: readonly TableColumn<S>[], rows: readonly TableRow<S>[]): string {
  const used = columns.filter(own)
  return toCsv([used.map((c) => exportCell({ k: 'text', v: `${c.title} [${c.key}]` }, { type: 'text', plain: true })), ...rows.map((r) => used.map((c) => (c.sensitive && r.cells[c.key] && r.cells[c.key]!.k !== 'unset' ? CSV_MASK : exportCell(r.cells[c.key] ?? UNSET, c.rule))))])
}

export interface CsvPlan { changes: CellChange[]; added: Cells[]; updated: number; unchanged: number; masked: number }
/** CSV を表の編集に変える。keys の列の値が同じ行は変更、なければ追加。CSVにない行は、そのまま残す */
export function planTableCsv<S>(text: string, columns: readonly TableColumn<S>[], rows: readonly TableRow<S>[], keys: readonly string[]): CsvPlan {
  const [head, ...lines] = parseCsv(text)
  if (!head) throw new Error('CSVに内容がありません')
  const used = columns.filter(own)
  const at = head.map((raw) => {
    const h = raw.replace(/^'/, '').trim()
    const key = /\[([^[\]]+)\]$/.exec(h)?.[1]
    const same = used.filter((c) => c.title === h)
    const found = used.find((c) => c.key === key) ?? (same.length === 1 ? same[0] : undefined)
    if (!found && h !== '') throw new Error(`見出し「${h}」に当たる列がありません`)
    return found
  })
  const twice = at.find((c, i) => c && at.indexOf(c) !== i)
  if (twice) throw new Error(`「${twice.title}」の列が2つあります`)
  for (const k of keys) if (!at.some((c) => c?.key === k)) throw new Error(`「${used.find((c) => c.key === k)!.title}」の列が必要です`)
  const body = lines.map((cells, i) => ({ cells, no: i + 2 })).filter((l) => l.cells.some((v) => v !== ''))
  if (body.length > MAX_ROWS) throw new Error(`一度に取り込めるのは${MAX_ROWS.toLocaleString()}行までです`)
  const idOf = (cells: Cells): string => JSON.stringify(keys.map((k) => exportCell(cells[k] ?? UNSET, { type: 'text', plain: true })))
  const current = new Map(rows.map((r) => [idOf(r.cells), r]))
  const seen = new Map<string, number>()
  const plan: CsvPlan = { changes: [], added: [], updated: 0, unchanged: 0, masked: 0 }
  for (const { cells, no } of body) {
    if (cells.length > head.length && cells.slice(head.length).some((v) => v !== '')) throw new Error(`${no}行目の列が、見出しより多くあります`)
    const masked = new Set<string>()
    const next = Object.fromEntries(at.flatMap((c, i) => {
      if (!c) return []
      if (c.sensitive && cells[i] === CSV_MASK) { masked.add(c.key); return [] }
      return [[c.key, importCell(cells[i] ?? '', c.rule)]]
    })) as Cells
    const id = idOf(next)
    if (seen.has(id)) throw new Error(`${seen.get(id)}行目と${no}行目が、同じ行を指しています`)
    seen.set(id, no)
    const row = current.get(id)
    if (!row) { plan.added.push(next); plan.masked += masked.size; continue }
    const diff = Object.entries(next).filter(([k, v]) => !cellEquals(row.cells[k] ?? UNSET, v))
    if (diff.length === 0) plan.unchanged++
    else plan.updated++
    plan.changes.push(...diff.map(([col, value]) => ({ id: row.id, col, value })))
  }
  return plan
}

/** 日本語版 Excel の「CSV（コンマ区切り）」は Shift_JIS で保存される */
export function decode(bytes: ArrayBuffer): { text: string; encoding: string } {
  for (const [label, encoding] of [['utf-8', 'UTF-8'], ['shift_jis', 'Shift_JIS']] as const) {
    try { return { text: new TextDecoder(label, { fatal: true }).decode(bytes), encoding } } catch { /* 次の文字コードを試す */ }
  }
  throw new Error('文字コードを読み取れません。UTF-8 か Shift_JIS の CSV を選んでください')
}
