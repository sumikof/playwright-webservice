import { zipSync, strToU8, unzipSync } from 'fflate'
import ExcelJS from 'exceljs'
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
const wb = new ExcelJS.Workbook(); await wb.xlsx.load(f)
const a = wb.worksheets[0].getRow(1)
let b; try { b = (await readSheet(f, { trim: false, parseNumber: (s) => 'raw:' + s }))[0] } catch (e) { b = []; console.log('read-excel-file:', e.message) }
console.table(cells.map(([n], i) => ({ 項目: n, exceljs: JSON.stringify(a.getCell(i + 1).value), 'read-excel-file': JSON.stringify(b[i]) })))
// 10,000行×40列
const rows = Array.from({ length: 10000 }, (_, r) => Array.from({ length: 40 }, (_, c) => (c % 4 ? `値${r}-${c}` : r * c)))
const T = async (n, w) => { const m = process.memoryUsage().rss, t = performance.now(); const r = await w(); console.log(n, Math.round(performance.now() - t), 'ms', '+' + Math.round((process.memoryUsage().rss - m) / 1e6), 'MB'); return r }
const ex = await T('exceljs 書', async () => { const w = new ExcelJS.Workbook(); const s = w.addWorksheet('a'); for (const r of rows) s.addRow(r); return Buffer.from(await w.xlsx.writeBuffer()) })
await T('exceljs 読', async () => { const w = new ExcelJS.Workbook(); await w.xlsx.load(ex) })
await T('read-excel-file 読', () => readSheet(ex))
try { const d = W.default ?? W.writeExcelFile; await T('write-excel-file 書', async () => { const r = await d(rows.map((r) => r.map((v) => ({ value: v })))); return r.toBuffer ? r.toBuffer() : r }) } catch (e) { console.log('write', e.message, Object.keys(W)) }
await T('fflate 展開のみ', async () => unzipSync(ex))
// 展開すると巨大になるファイル
const bomb = book(`<row r="1"><c r="A1" t="inlineStr"><is><t>${'a'.repeat(300e6)}</t></is></c></row>`, [])
console.log('爆弾', bomb.length, 'B'); const t0 = performance.now(); unzipSync(bomb, { filter: (x) => { if (x.originalSize > 50e6) { console.log('fflate filter で展開前に拒否', x.originalSize, Math.round(performance.now() - t0) + 'ms') ; return false } return true } })
