import { type BlankPolicy, type CellValue, type ColumnRule, formatCell, parseCell, UNSET, validateCell } from '@pws/shared'
import type { Rect } from './geometry'

/**
 * Excelのクリップボード形式(TSV)を行列にする。
 * 引用符で囲まれたセルは、改行・タブ・二重の引用符を含む場合だけ復元する。
 * Excelはそれ以外を囲まないため、`"` を文字として扱う(空文字を表す `""` を失わないため)。
 */
export function parseTsv(text: string): string[][] {
  const src = text.replace(/\r\n?/g, '\n')
  const rows: string[][] = [[]]
  let i = 0
  for (;;) {
    let value: string | undefined
    if (src[i] === '"') {
      const quoted = /^"((?:[^"]|"")*)"(?=\t|\n|$)/.exec(src.slice(i))
      if (quoted && /[\n\t]|""/.test(quoted[1]!)) {
        value = quoted[1]!.replaceAll('""', '"')
        i += quoted[0].length
      }
    }
    if (value === undefined) {
      let end = i
      while (end < src.length && src[end] !== '\t' && src[end] !== '\n') end++
      value = src.slice(i, end)
      i = end
    }
    rows.at(-1)!.push(value)
    if (i >= src.length) break
    if (src[i] === '\n') {
      // Excelは最終行の後にも改行を付ける
      if (i === src.length - 1) break
      rows.push([])
    }
    i++
  }
  return rows
}

export function toTsv(matrix: readonly (readonly CellValue[])[], rules: readonly ColumnRule[] = []): string {
  const lines = matrix
    .map((row) =>
      row
        .map((v, i) => {
          const s = formatCell(v, rules[i])
          return /[\n\t]/.test(s) || (s.startsWith('"') && s !== '""') ? `"${s.replaceAll('"', '""')}"` : s
        })
        .join('\t'),
    )
  // 末尾の空セルを行として残す。Excelも最終行の後に改行を付ける
  return lines.join('\r\n') + (lines.at(-1) === '' ? '\r\n' : '')
}

export interface PasteColumn {
  key: string
  rule: ColumnRule
  readOnly?: boolean | undefined
}

export interface PasteCell {
  /** 既存行数以上なら新規行 */
  row: number
  col: string
  value: CellValue
}

export interface PastePlan {
  cells: PasteCell[]
  newRows: number
  invalid: { row: number; col: string }[]
  /** 右端からはみ出して貼れなかった列数 */
  clippedColumns: number
  readOnlyCells: number
  area: Rect
}

export interface PasteOptions {
  matrix: readonly (readonly string[])[]
  selection: Rect
  columns: readonly PasteColumn[]
  rowCount: number
  blank: BlankPolicy
  canAddRows: boolean
}

export function planPaste(o: PasteOptions): PastePlan {
  const srcRows = o.matrix.length
  const srcCols = o.matrix.reduce((n, r) => Math.max(n, r.length), 0)
  const selRows = o.selection.bottom - o.selection.top + 1
  const selCols = o.selection.right - o.selection.left + 1
  // Excelと同じく、選択範囲が貼り付け元の整数倍なら繰り返して埋める
  const repeat = selRows % srcRows === 0 && selCols % srcCols === 0
  const rows = repeat ? selRows : srcRows
  const wantedCols = repeat ? selCols : srcCols

  const { top, left } = o.selection
  const cols = Math.min(wantedCols, o.columns.length - left)
  const lastRow = o.canAddRows ? top + rows : Math.min(top + rows, o.rowCount)

  const plan: PastePlan = {
    cells: [],
    newRows: Math.max(0, lastRow - o.rowCount),
    invalid: [],
    clippedColumns: wantedCols - cols,
    readOnlyCells: 0,
    area: { top, left, bottom: lastRow - 1, right: left + cols - 1 },
  }
  for (let row = top; row < lastRow; row++) {
    for (let c = 0; c < cols; c++) {
      const column = o.columns[left + c]!
      if (column.readOnly) {
        plan.readOnlyCells++
        continue
      }
      const raw = o.matrix[(row - top) % srcRows]![c % srcCols] ?? ''
      let value = parseCell(raw, column.rule)
      if (raw === '') {
        if (o.blank === 'keep') continue
        value = o.blank === 'empty' && !column.rule.plain ? { k: 'text', v: '' } : UNSET
      }
      plan.cells.push({ row, col: column.key, value })
      if (validateCell(value, column.rule)) plan.invalid.push({ row, col: column.key })
    }
  }
  return plan
}
