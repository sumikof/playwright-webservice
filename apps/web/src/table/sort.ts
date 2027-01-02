import { type CellValue, formatCell, UNSET } from '@pws/shared'
import type { TableRow } from './store'
import type { TableColumn } from './TableEditor'

export interface Sort { key: string; desc: boolean }

const number = (v: CellValue | undefined): number | undefined => (v?.k === 'number' ? Number(v.v) : undefined)
/** 数値は大きさ、日付は前後、文字は人が並べる順(2 の後に 10)で比べる */
const collator = new Intl.Collator('ja', { numeric: true })

/** 並べた後の行の順。値のない行は、昇順でも降順でも最後に置く。同じ値は元の順 */
export function sortRows<S>(rows: readonly TableRow<S>[], column: TableColumn<S>, desc: boolean): string[] {
  const keyed = rows.map((r) => {
    const v = r.cells[column.key] ?? UNSET
    return { id: r.id, text: column.text ? column.text(r) : formatCell(v, { type: 'text', plain: true }), n: column.text ? undefined : number(v) }
  })
  const empty = keyed.filter((k) => k.text === '')
  const filled = keyed.filter((k) => k.text !== '')
  filled.sort((a, b) => (a.n !== undefined && b.n !== undefined ? a.n - b.n : collator.compare(a.text, b.text)) * (desc ? -1 : 1))
  return [...filled, ...empty].map((k) => k.id)
}
