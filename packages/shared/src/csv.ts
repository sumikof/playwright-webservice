import { type CellValue, type ColumnRule, formatCell, parseCell } from './cell-value.js'

/** 機密の列は値を出力せず、この文字にする。取り込むときは、今の値を残す印として扱う */
export const CSV_MASK = '＊＊＊'

/** 数式として実行されうる始まり方(OWASP CSV Injection)。全角も、日本語版の表計算ソフトが半角と同じに扱うことがある */
const FORMULA = /^[=+\-@\t\r\n＝＋－＠]/
/** 開いて保存するだけで、表計算ソフトが別の値に変えてしまう文字列(先頭ゼロ、桁の多い数字、日付・指数・真偽値に見えるもの、全角の数字) */
const altered = (s: string): boolean => {
  const n = s.normalize('NFKC').trim()
  return (/^[\d.,]+(?:[eE][+-]?\d+)?$/.test(n) && (n.length > 15 || String(Number(n)) !== s))
    || /^\d{1,4}[-/]\d{1,2}(?:[-/]\d{1,4})?$|^\d{1,3}:\d{2}|^(?:true|false)$/i.test(n)
    || (/\d/.test(n) && /^(?:\d{1,4}[-/ ]?)?(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:[-/ ]?\d{1,4})?$/i.test(n))
}

/** セルの表記に、表計算ソフトで開いても値が変わらず、数式にもならない印(先頭の ')を付ける */
export function exportCell(value: CellValue, rule: ColumnRule): string {
  const s = formatCell(value, rule)
  if (value.k !== 'text' && value.k !== 'invalid') return s
  return FORMULA.test(s) || altered(s) || (rule.plain && s.startsWith("'")) ? `'${s}` : s
}
export const importCell = (s: string, rule: ColumnRule): CellValue => parseCell(rule.plain && s.startsWith("'") ? s.slice(1) : s, rule)

/** RFC 4180。Excel が文字コードを見分けられるよう BOM を付ける */
export const toCsv = (rows: readonly (readonly string[])[]): string =>
  `\uFEFF${rows.map((r) => r.map((s) => (/[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replaceAll('"', '""')}"` : s)).join(',')).join('\r\n')}\r\n`

export class CsvError extends Error {}
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = []
  let i = 0
  while (i < src.length) {
    let value = ''
    if (src[i] === '"') {
      for (;;) {
        const end = src.indexOf('"', i + 1)
        if (end < 0) throw new CsvError(`${rows.length + 1}行目の引用符（"）が閉じていません`)
        value += src.slice(i + 1, end)
        i = end + 1
        if (src[i] !== '"') break
        value += '"'
      }
      if (i < src.length && !/[,\r\n]/.test(src[i]!)) throw new CsvError(`${rows.length + 1}行目の引用符（"）の後に、余分な文字があります`)
    } else {
      const start = i
      while (i < src.length && !/[,\r\n]/.test(src[i]!)) i++
      value = src.slice(start, i)
    }
    row.push(value)
    if (src[i] === ',') {
      i++
      // 行末のコンマの後にも、空のセルがある
      if (i < src.length && !/[\r\n]/.test(src[i]!)) continue
      row.push('')
    }
    if (src[i] === '\r') i++
    if (src[i] === '\n') i++
    rows.push(row)
    row = []
  }
  return rows
}
