import { strToU8, zipSync } from 'fflate'

/** 文字は文字列の書式で書き、先頭ゼロや日付が変わらないようにする。数値は計算できる値として書く */
export type Cell = string | number | null | undefined
export interface Sheet {
  name: string; head: readonly string[]; rows: readonly (readonly Cell[])[]; widths?: readonly number[]
  /** 列の番号 → 選べる値 */ options?: Readonly<Record<number, readonly string[]>>
}
/** Excel の1セルに入る文字数 */
export const MAX_CELL = 32_767

const M = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main', R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG = 'http://schemas.openxmlformats.org/package/2006'
const xml = (s: string): Uint8Array => strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${s}`)
/** XML に書けない文字と、Excel が読み替える _xHHHH_ の形を、Excel の決まりで書き換える */
// eslint-disable-next-line no-control-regex
const escape = (s: string): string => s.replace(/_(?=x[0-9A-Fa-f]{4}_)/g, '_x005F_').replace(/[\x00-\x08\x0B\x0C\x0D\x0E-\x1F\uFFFE\uFFFF]/g, (c) => `_x${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}_`)
  .toWellFormed().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
export function columnName(n: number): string {
  let s = ''
  for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s
  return s
}

/** シート名に使えない文字を除き、31文字以内で、大文字・小文字を区別せずに重ならない名前にする */
export function sheetNames(wanted: readonly string[]): string[] {
  const used = new Set<string>(['history'])
  return wanted.map((w) => {
    // eslint-disable-next-line no-control-regex
    const base = w.replace(/[[\]:*?/\\\x00-\x1F]/g, '_').replace(/^'|'$/g, '_').trim() || 'Sheet'
    for (let i = 1; ; i++) {
      const tail = i === 1 ? '' : `~${i}`
      const name = [...base].reduce((s, c) => (s.length + c.length + tail.length <= 31 ? s + c : s), '') + tail
      if (!used.has(name.toLowerCase())) { used.add(name.toLowerCase()); return name }
    }
  })
}

const cellXml = (v: Cell, at: string, style: number): string => {
  if (v === null || v === undefined || v === '') return ''
  if (typeof v === 'number') return Number.isFinite(v) ? `<c r="${at}"><v>${v}</v></c>` : ''
  return `<c r="${at}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escape(v)}</t></is></c>`
}
function sheetXml({ head, rows, widths, options }: Sheet): string {
  const last = `${columnName(Math.max(head.length - 1, 0))}${rows.length + 1}`
  const body = [head, ...rows].map((r, i) => `<row r="${i + 1}">${r.map((v, c) => cellXml(v, `${columnName(c)}${i + 1}`, i === 0 ? 2 : 1)).join('')}</row>`).join('')
  // 数式の中の " は、2つ重ねて書く
  const quoted = (o: readonly string[]): string => o.join(',').replaceAll('"', '""')
  const lists = Object.entries(options ?? {}).filter(([, o]) => quoted(o).length <= 255 && !o.some((x) => x.includes(',')))
  return `<worksheet xmlns="${M}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    + (head.length > 0 ? `<cols>${head.map((h, i) => `<col min="${i + 1}" max="${i + 1}" width="${widths?.[i] ?? Math.min(40, Math.max(12, h.length * 2))}" style="1" customWidth="1"/>`).join('')}</cols>` : '')
    + `<sheetData>${body}</sheetData>${head.length > 0 ? `<autoFilter ref="A1:${last}"/>` : ''}`
    + (lists.length > 0 ? `<dataValidations count="${lists.length}">${lists.map(([c, o]) => `<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="${columnName(Number(c))}2:${columnName(Number(c))}20001"><formula1>"${escape(quoted(o))}"</formula1></dataValidation>`).join('')}</dataValidations>` : '')
    + `<ignoredErrors><ignoredError sqref="A1:${last}" numberStoredAsText="1"/></ignoredErrors></worksheet>`
}

/** シート名は sheetNames で作ったものを渡す */
export function writeWorkbook(sheets: readonly Sheet[]): Uint8Array<ArrayBuffer> {
  const each = (f: (i: number) => string): string => sheets.map((_, i) => f(i + 1)).join('')
  const rel = (id: string, type: string, target: string): string => `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}"/>`
  return zipSync({
    '[Content_Types].xml': xml(`<Types xmlns="${PKG}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${each((i) => `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`),
    '_rels/.rels': xml(`<Relationships xmlns="${PKG}/relationships">${rel('rId1', 'officeDocument', 'xl/workbook.xml')}</Relationships>`),
    'xl/workbook.xml': xml(`<workbook xmlns="${M}" xmlns:r="${R}"><sheets>${sheets.map((s, i) => `<sheet name="${escape(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`),
    'xl/_rels/workbook.xml.rels': xml(`<Relationships xmlns="${PKG}/relationships">${each((i) => rel(`rId${i}`, 'worksheet', `worksheets/sheet${i}.xml`))}${rel('styles', 'styles', 'styles.xml')}</Relationships>`),
    // 書式: 0 標準、1 文字列、2 見出し
    'xl/styles.xml': xml(`<styleSheet xmlns="${M}"><fonts count="2"><font><sz val="11"/><name val="Yu Gothic"/></font><font><b/><sz val="11"/><name val="Yu Gothic"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFDCEBEC"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top"/></xf><xf numFmtId="49" fontId="1" fillId="2" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`),
    ...Object.fromEntries(sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, xml(sheetXml(s))])),
  }, { level: 5 }) as Uint8Array<ArrayBuffer>
}
