import { setImmediate } from 'node:timers/promises'
import { unzipSync } from 'fflate'
import { SaxesParser, type SaxesTagPlain } from 'saxes'
import { columnName, MAX_CELL } from './write.js'

export class WorkbookError extends Error {}
/** 取り込めないセル。数式は計算結果が古いことがあるため、値として扱わない */
export interface ReadCell { text: string; bad?: 'formula' | 'error' }
export interface ReadSheet { name: string; rows: { line: number; cells: (ReadCell | undefined)[] }[] }

const LIMITS = { bytes: 200e6, sheets: 500, columns: 1000, lines: 100_000, cells: 3_000_000, /** 共有の文字列を展開した後の合計 */ chars: 50_000_000 }
const USED = /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|styles\.xml|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/i

function unzip(data: Uint8Array): Map<string, Uint8Array> {
  if (data[0] === 0xd0 && data[1] === 0xcf) throw new WorkbookError('パスワードの付いたファイルか、古い形式（xls）のファイルは読み取れません。パスワードを外し、xlsx 形式で保存してください')
  let total = 0
  let macro = false
  let files: Record<string, Uint8Array>
  try {
    files = unzipSync(data, { filter: (f) => {
      if (/vbaProject\.bin$/i.test(f.name)) macro = true
      if (!USED.test(f.name)) return false
      total += f.originalSize
      if (total > LIMITS.bytes) throw new WorkbookError('展開した大きさが上限を超えます。シートを分けてください')
      return true
    } })
  } catch (err) {
    throw err instanceof WorkbookError ? err : new WorkbookError('Excel ファイル（xlsx）として読み取れません')
  }
  if (macro) throw new WorkbookError('マクロの付いたファイルは取り込めません。xlsx 形式で保存してください')
  return new Map(Object.entries(files).map(([k, v]) => [k.toLowerCase(), v]))
}

interface Handler { open?: (tag: string, a: SaxesTagPlain['attributes']) => void; text?: (s: string) => void; close?: (tag: string) => void }
const local = (name: string): string => name.slice(name.indexOf(':') + 1)
/** 分けて読み、合間に他の要求を処理する */
async function parse(data: Uint8Array | undefined, h: Handler): Promise<void> {
  if (!data) return
  const p = new SaxesParser()
  const fail = (): never => { throw new WorkbookError('Excel ファイルの中身を読み取れません。Excel で開いて保存し直してください') }
  p.on('doctype', fail)
  p.on('error', fail)
  if (h.open) p.on('opentag', (n) => h.open!(local(n.name), n.attributes))
  if (h.text) { p.on('text', h.text); p.on('cdata', h.text) }
  if (h.close) p.on('closetag', (n) => h.close!(local(n.name)))
  const d = new TextDecoder('utf-8', { fatal: true })
  const size = 1 << 19
  for (let i = 0; i < data.length; i += size) {
    let text: string
    try { text = d.decode(data.subarray(i, i + size), { stream: true }) } catch { return fail() }
    p.write(text)
    await setImmediate()
  }
  p.close()
}
const unescape = (s: string): string => s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))

/** 表示しない桁の誤差を除き、指数を使わずに書く。Excel の精度は15桁 */
function decimal(raw: string): string {
  const n = Number(raw)
  if (!Number.isFinite(n)) return raw
  const [digits = '', exp = '0'] = n.toExponential(14).split('e')
  const negative = digits.startsWith('-')
  const all = digits.replace(/[-.]/g, '')
  const point = Number(exp) + 1
  const s = point <= 0 ? `0.${'0'.repeat(-point)}${all}` : point >= all.length ? all + '0'.repeat(point - all.length) : `${all.slice(0, point)}.${all.slice(point)}`
  const out = (s.includes('.') ? s.replace(/\.?0+$/, '') : s).replace(/^0+(?=\d)/, '')
  return negative && out !== '0' ? `-${out}` : out
}
/** 日付の通し番号。1900年を閏年として数える Excel の決まりに合わせる */
function dateText(raw: string, from1904: boolean): string {
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0 || n > 2_958_466) return raw
  const day = Math.floor(n)
  const seconds = Math.round((n - day) * 86_400)
  const base = from1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, day < 60 ? 31 : 30)
  const iso = new Date(base + (day * 86_400 + seconds) * 1000).toISOString()
  const time = iso.slice(11, 19).replace(/:00$/, '')
  return n < 1 && !from1904 ? time : seconds === 0 ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${time}`
}
function column(ref: string): number {
  let n = 0
  for (const c of ref) { const v = c.charCodeAt(0) - 64; if (v < 1 || v > 26) break; n = n * 26 + v }
  return n - 1
}

export async function readWorkbook(data: Uint8Array): Promise<ReadSheet[]> {
  const files = unzip(data)
  const sheets: { name: string; rel: string }[] = []
  const targets = new Map<string, string>()
  let from1904 = false
  await parse(files.get('xl/workbook.xml'), { open: (tag, a) => {
    if (tag === 'workbookPr') from1904 = a.date1904 === '1' || a.date1904 === 'true'
    if (tag === 'sheet') sheets.push({ name: a.name ?? '', rel: Object.entries(a).find(([k]) => local(k) === 'id' && k.includes(':'))?.[1] ?? '' })
  } })
  if (sheets.length === 0) throw new WorkbookError('Excel ファイル（xlsx）として読み取れません')
  if (sheets.length > LIMITS.sheets) throw new WorkbookError(`シートが多すぎます（${LIMITS.sheets}枚まで）`)
  await parse(files.get('xl/_rels/workbook.xml.rels'), { open: (tag, a) => { if (tag === 'Relationship' && a.Id && a.Target) targets.set(a.Id, a.Target.startsWith('/') ? a.Target.slice(1) : `xl/${a.Target}`) } })

  const strings: string[] = []
  {
    let [si, t, ruby] = ['', '', 0]
    let inside = false
    await parse(files.get('xl/sharedstrings.xml'), {
      open: (tag) => { if (tag === 'si') si = ''; else if (tag === 'rPh') ruby++; else if (tag === 't') { inside = ruby === 0; t = '' } },
      text: (s) => { if (inside) t += s },
      close: (tag) => { if (tag === 't') { if (inside) si += t; inside = false } else if (tag === 'rPh') ruby--; else if (tag === 'si') strings.push(unescape(si)) },
    })
  }
  const formats: number[] = []
  const codes = new Map<number, string>()
  let inCells = false
  await parse(files.get('xl/styles.xml'), {
    open: (tag, a) => { if (tag === 'cellXfs') inCells = true; else if (tag === 'numFmt') codes.set(Number(a.numFmtId), a.formatCode ?? ''); else if (tag === 'xf' && inCells) formats.push(Number(a.numFmtId ?? 0)) },
    close: (tag) => { if (tag === 'cellXfs') inCells = false },
  })
  const dated = formats.map((f) => (f >= 14 && f <= 22) || (f >= 27 && f <= 36) || (f >= 45 && f <= 47) || (f >= 50 && f <= 58) || /[ymdhs]/i.test((codes.get(f) ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\.|general/gi, '')))

  const out: ReadSheet[] = []
  let [count, chars] = [0, 0]
  // 1つの中身を多くのシートから指すと、小さなファイルで長い解析をさせられる
  const used = sheets.flatMap(({ rel }) => targets.get(rel)?.toLowerCase() ?? [])
  if (new Set(used).size < used.length) throw new WorkbookError('同じ内容を指すシートがあります。Excel で保存し直してください')
  for (const { name, rel } of sheets) {
    const rows: ReadSheet['rows'] = []
    let [line, at, depth, style] = [0, -1, 0, 0]
    let type: string | undefined
    let value: string | undefined
    let formula = false
    let inside = false
    await parse(files.get((targets.get(rel) ?? '').toLowerCase()), {
      open: (tag, a) => {
        if (tag === 'row') { line = a.r ? Number(a.r) : line + 1; at = -1; rows.push({ line, cells: [] }) }
        else if (tag === 'c') { at = a.r ? column(a.r) : at + 1; type = a.t; style = Number(a.s ?? 0); value = undefined; formula = false }
        else if (tag === 'rPh') depth++
        else if (tag === 'v' || (tag === 't' && depth === 0)) { inside = true; value ??= '' }
        else if (tag === 'f') formula = true
      },
      text: (s) => { if (inside) value! += s },
      close: (tag) => {
        if (tag === 'rPh') depth--
        else if (tag === 'v' || tag === 't') inside = false
        else if (tag === 'row' && rows.at(-1)!.cells.length === 0) rows.pop()
        else if (tag === 'c' && (value !== undefined || formula)) {
          const v = value ?? ''
          const text = type === 's' ? strings[Number(v)] ?? '' : type === 'b' ? (v === '1' ? 'true' : 'false') : type === undefined || type === 'n' ? (v === '' ? '' : dated[style] ? dateText(v, from1904) : decimal(v)) : type === 'd' ? v : unescape(v)
          if (text === '' && !formula) return
          if (at < 0 || at >= LIMITS.columns) throw new WorkbookError(`シート「${name}」の列が多すぎます（${LIMITS.columns}列まで）`)
          if (!(line >= 1 && line <= LIMITS.lines)) throw new WorkbookError(`シート「${name}」の行が多すぎます（${LIMITS.lines.toLocaleString()}行まで）`)
          if (++count > LIMITS.cells) throw new WorkbookError('セルが多すぎます。シートを分けてください')
          const where = `${name}!${columnName(at)}${line}`
          if (text.length > MAX_CELL) throw new WorkbookError(`${where} の文字が多すぎます（1つのセルに${MAX_CELL.toLocaleString()}文字まで）`)
          if ((chars += text.length) > LIMITS.chars) throw new WorkbookError('文字が多すぎます。ファイルを分けてください')
          if (text.includes('\0') || !text.isWellFormed()) throw new WorkbookError(`${where} に、保存できない文字が含まれています。入力し直してください`)
          rows.at(-1)!.cells[at] = formula ? { text, bad: 'formula' } : type === 'e' ? { text, bad: 'error' } : { text }
        }
      },
    })
    out.push({ name, rows })
  }
  return out
}
export const cellAt = (sheet: string, line: number, col: number): string => `${sheet}!${columnName(col)}${line}`
