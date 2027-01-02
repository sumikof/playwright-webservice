import { zipSync, strToU8, unzipSync } from 'fflate'
import ExcelJS from 'exceljs'
import { SaxesParser } from 'saxes'
import { readSheet } from 'read-excel-file/node'
import * as W from 'write-excel-file/node'
import { Readable } from 'node:stream'
const xml = (s) => strToU8('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + s)
const M = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"', R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const book = (sheet, shared) => Buffer.from(zipSync({
  '[Content_Types].xml': xml('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>'),
  '_rels/.rels': xml(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
  'xl/workbook.xml': xml(`<workbook ${M} xmlns:r="${R}"><sheets><sheet name="ケース" sheetId="1" r:id="rId1"/></sheets></workbook>`),
  'xl/_rels/workbook.xml.rels': xml(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${R}/styles" Target="styles.xml"/><Relationship Id="rId3" Type="${R}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`),
  'xl/styles.xml': xml(`<styleSheet ${M}><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy&quot;年&quot;m&quot;月&quot;d&quot;日&quot;"/></numFmts><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="14" applyNumberFormat="1"/><xf numFmtId="164" applyNumberFormat="1"/><xf numFmtId="49" applyNumberFormat="1"/></cellXfs></styleSheet>`),
  'xl/sharedStrings.xml': xml(`<sst ${M}>${shared.map((s) => `<si>${s}</si>`).join('')}</sst>`),
  'xl/worksheets/sheet1.xml': xml(`<worksheet ${M}><sheetData>${sheet}</sheetData></worksheet>`),
}))
const cells = [
  ['先頭ゼロの文字', '<c r="A1" t="s" s="3"><v>0</v></c>'], ['空文字', '<c r="B1" t="s"><v>1</v></c>'], ['空白のみ', '<c r="C1" t="s"><v>2</v></c>'],
  ['ふりがな', '<c r="D1" t="s"><v>3</v></c>'], ['装飾', '<c r="E1" t="s"><v>4</v></c>'], ['改行', '<c r="F1" t="s"><v>5</v></c>'],
  ['数値0.1+0.2', '<c r="G1"><v>0.30000000000000004</v></c>'], ['指数', '<c r="H1"><v>1E+20</v></c>'], ['日付14', '<c r="I1" s="1"><v>46296</v></c>'], ['日付 独自', '<c r="J1" s="2"><v>46296</v></c>'],
  ['真偽', '<c r="K1" t="b"><v>1</v></c>'], ['エラー', '<c r="L1" t="e"><v>#N/A</v></c>'], ['数式', '<c r="M1" t="str"><f>"a"&amp;"b"</f><v>ab</v></c>'], ['直接文字', '<c r="N1" t="inlineStr"><is><t>直接</t></is></c>'], ['_x000D_', '<c r="O1" t="s"><v>6</v></c>'],
]
const f = book(`<row r="1">${cells.map((c) => c[1]).join('')}</row>`, ['<t>00001</t>', '<t></t>', '<t xml:space="preserve">  </t>', '<t>東京</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh><phoneticPr fontId="1"/>', '<r><t>赤</t></r><r><rPr><b/></rPr><t>太</t></r>', '<t>a&#10;b</t>', '<t>x_x000D_y</t>'])

const LIMIT = 200e6
function unzip(buf) { let total = 0; return unzipSync(buf, { filter: (f) => { total += f.originalSize; if (total > LIMIT) throw new Error('展開後が大きすぎます'); return /^xl\/(workbook|styles|sharedStrings|worksheets\/sheet\d+)\.xml$/.test(f.name) } }) }
const un = (s) => s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
function parse(u8, on) { const p = new SaxesParser({ fragment: false }); p.on('doctype', () => { throw new Error('DOCTYPE') }); p.on('error', (e) => { throw e }); on(p); const d = new TextDecoder(); for (let i = 0; i < u8.length; i += 1 << 20) p.write(d.decode(u8.subarray(i, i + (1 << 20)), { stream: true })); p.close() }
function read(buf) {
  const z = unzip(buf); const sst = []
  if (z['xl/sharedStrings.xml']) parse(z['xl/sharedStrings.xml'], (p) => { let t = null, ph = 0, cur = ''; p.on('opentag', (n) => { if (n.name === 'si') cur = ''; if (n.name === 'rPh') ph++; if (n.name === 't' && !ph) t = '' }); p.on('text', (x) => { if (t !== null) t += x }); p.on('closetag', (n) => { if (n.name === 't' && t !== null) { cur += t; t = null } if (n.name === 'rPh') ph--; if (n.name === 'si') sst.push(un(cur)) }) })
  const xfs = [], fmt = {}
  if (z['xl/styles.xml']) parse(z['xl/styles.xml'], (p) => { let on = false; p.on('opentag', (n) => { if (n.name === 'cellXfs') on = true; if (n.name === 'numFmt') fmt[n.attributes.numFmtId] = n.attributes.formatCode; if (n.name === 'xf' && on) xfs.push(+n.attributes.numFmtId) }); p.on('closetag', (n) => { if (n.name === 'cellXfs') on = false }) })
  const isDate = (i) => { const f = xfs[i] ?? 0; return (f >= 14 && f <= 22) || (f >= 27 && f <= 36) || (f >= 50 && f <= 58) || /[ymdhs]/i.test((fmt[f] ?? '').replace(/"[^"]*"|\[[^\]]*\]|\\./g, '')) }
  const rows = []
  parse(z['xl/worksheets/sheet1.xml'], (p) => { let row, c, v = null; p.on('opentag', (n) => { if (n.name === 'row') rows.push(row = []); else if (n.name === 'c') c = { r: n.attributes.r, t: n.attributes.t, s: +(n.attributes.s ?? 0), v: undefined, f: false }; else if (n.name === 'v' || n.name === 't') v = ''; else if (n.name === 'f') c.f = true }); p.on('text', (x) => { if (v !== null) v += x }); p.on('closetag', (n) => { if (n.name === 'v' || n.name === 't') { c.v = (c.v ?? '') + v; v = null } else if (n.name === 'c') { const k = c.v === undefined ? { k: 'none' } : c.t === 's' ? { k: 'text', v: sst[+c.v] } : c.t === 'b' ? { k: 'bool', v: c.v === '1' } : c.t === 'e' ? { k: 'error', v: c.v } : c.t ? { k: 'text', v: un(c.v) } : { k: isDate(c.s) ? 'date' : 'number', v: c.v }; if (c.f) k.formula = true; row.push(k) } }) })
  return rows
}
const mine = read(f)[0]
console.table(cells.map(([n], i) => ({ 項目: n, 自作: JSON.stringify(mine[i]) })))
const rows = Array.from({ length: 10000 }, (_, r) => Array.from({ length: 40 }, (_, c) => (c % 4 ? `値${r}-${c}` : r * c)))
const T = async (n, w) => { const t = performance.now(); const r = await w(); console.log(n, Math.round(performance.now() - t), 'ms'); return r }
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const col = (n) => { let s = ''; for (n++; n; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s; return s }
const ours = await T('自作 書', () => book(rows.map((r, i) => `<row r="${i + 1}">${r.map((v, c) => typeof v === 'number' ? `<c r="${col(c)}${i + 1}"><v>${v}</v></c>` : `<c r="${col(c)}${i + 1}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`).join('')}</row>`).join(''), []))
const back = await T('自作 読', () => read(ours)); console.log('一致', back.length, back.every((r, i) => r.every((c, j) => String(c.v) === String(rows[i][j]))))
const w = new ExcelJS.Workbook(); await w.xlsx.load(ours); console.log('exceljs で読める', w.worksheets[0].name, w.worksheets[0].rowCount, w.worksheets[0].getRow(3).getCell(2).value)
const ew = new ExcelJS.Workbook(); const es = ew.addWorksheet('a'); rows.slice(0, 50).forEach((r) => es.addRow(r)); const eb = read(Buffer.from(await ew.xlsx.writeBuffer())); console.log('exceljs の出力を読める', eb.length, eb[2][1].v)
const bomb = Buffer.from(zipSync({ 'xl/sharedStrings.xml': new Uint8Array(300e6) })); await T('爆弾', () => { try { read(bomb); console.log('NG') } catch (e) { console.log('拒否', e.message) } })
// 大きさを偽ったヘッダー
const lie = Buffer.from(bomb); for (let i = 0; i < lie.length - 4; i++) if (lie.readUInt32LE(i) === 300e6) lie.writeUInt32LE(1000, i)
const m0 = process.memoryUsage().rss; await T('大きさを偽った爆弾', () => { try { const z = unzip(lie); console.log('展開量', Object.values(z)[0].length) } catch (e) { console.log('拒否', e.message) } }); console.log('+MB', Math.round((process.memoryUsage().rss - m0) / 1e6))
