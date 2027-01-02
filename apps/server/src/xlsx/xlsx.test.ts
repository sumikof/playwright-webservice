import { strToU8, unzipSync, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { cellAt, readWorkbook, WorkbookError } from './read.js'
import { columnName, sheetNames, writeWorkbook } from './write.js'

const X = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
/** 他の道具が作ったファイルの形 */
const book = (sheet: string, o: { strings?: string[]; formats?: string; workbook?: string; files?: Record<string, Uint8Array> } = {}): Uint8Array => zipSync({
  'xl/workbook.xml': strToU8(`<workbook ${X} xmlns:r="r">${o.workbook ?? ''}<sheets><sheet name="A" sheetId="1" r:id="x1"/></sheets></workbook>`),
  'xl/_rels/workbook.xml.rels': strToU8('<Relationships><Relationship Id="x1" Target="/xl/worksheets/other.xml"/></Relationships>'),
  'xl/styles.xml': strToU8(`<styleSheet ${X}>${o.formats ?? ''}</styleSheet>`),
  'xl/sharedStrings.xml': strToU8(`<sst ${X}>${(o.strings ?? []).map((s) => `<si>${s}</si>`).join('')}</sst>`),
  'xl/worksheets/other.xml': strToU8(`<worksheet ${X}><sheetData>${sheet}</sheetData></worksheet>`), ...o.files,
})
const texts = async (sheet: string, o?: Parameters<typeof book>[1]) => (await readWorkbook(book(sheet, o)))[0]!.rows.map((r) => r.cells.map((c) => (c ? (c.bad ? `!${c.bad}` : c.text) : undefined)))

describe('Excel の読み書き', () => {
  it('書いたものを読むと、同じ文字に戻る', async () => {
    const values = ['00001', '=1+1', '+A1', '  前後の空白  ', '改行\nタブ\t', 'CR\r\n付き', '<&>"\'', '_x000D_ そのもの', '制御\u0001文字', '𠮷野家😀', 'NULL', '1E5', '2026-10-01', "'0"]
    const [s] = await readWorkbook(writeWorkbook([{ name: 'ケース', head: values.map((_, i) => `列${i}`), rows: [values, [], [null, 12.5, -3]] }]))
    expect(s!.name).toBe('ケース')
    expect(s!.rows.map((r) => r.line)).toEqual([1, 2, 4])
    expect(s!.rows[1]!.cells.map((c) => c!.text)).toEqual(values)
    expect(s!.rows[2]!.cells.map((c) => c?.text)).toEqual([undefined, '12.5', '-3'])
  })
  it('数値の誤差・指数・日付・真偽値・ふりがな・装飾を、画面の表記にする', async () => {
    expect(await texts('<row r="1"><c r="A1"><v>0.30000000000000004</v></c><c r="B1"><v>1E+20</v></c><c r="C1" s="1"><v>46296</v></c><c r="D1" s="2"><v>46296.5</v></c><c r="E1" t="b"><v>1</v></c><c r="F1" t="s"><v>0</v></c><c r="G1" t="s"><v>1</v></c><c r="H1"><v>1.5E-7</v></c><c r="I1" s="3"><v>5</v></c><c r="J1" s="1"><v>59</v></c></row>', {
      strings: ['<t>東京</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh>', '<r><t>赤</t></r><r><rPr><b/></rPr><t>太</t></r>'],
      formats: '<numFmts><numFmt numFmtId="164" formatCode="yyyy&quot;年&quot;m&quot;月&quot;"/><numFmt numFmtId="165" formatCode="0&quot;days&quot;"/></numFmts><cellXfs><xf/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs>',
    })).toEqual([['0.3', '100000000000000000000', '2026-10-01', '2026-10-01 12:00', 'true', '東京', '赤太', '0.00000015', '5', '1900-02-28']])
    expect(await texts('<row><c s="1"><v>0</v></c></row>', { workbook: '<workbookPr date1904="1"/>', formats: '<cellXfs><xf/><xf numFmtId="14"/></cellXfs>' })).toEqual([['1904-01-01']])
  })
  it('数式とセルのエラーを見分け、書式だけのセルは読み飛ばす', async () => {
    expect(await texts('<row r="2"><c r="A2" t="str"><f>1+1</f><v>2</v></c><c r="B2" t="e"><v>#N/A</v></c></row><row r="9"><c r="XFD9" s="1"/></row>')).toEqual([['!formula', '!error']])
    expect(cellAt('仕様', 3, 27)).toBe('仕様!AB3')
  })
  it('壊れたもの・危険なものは、理由を示して拒否する', async () => {
    const reject = async (data: Uint8Array, text: string) => {
      const err: unknown = await readWorkbook(data).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(WorkbookError)
      expect((err as Error).message).toContain(text)
    }
    await reject(new Uint8Array([0xd0, 0xcf, 0x11]), 'パスワード')
    await reject(strToU8('ただの文字'), 'Excel ファイル（xlsx）')
    await reject(zipSync({ 'a.txt': strToU8('a') }), 'Excel ファイル（xlsx）')
    await reject(book('', { files: { 'xl/vbaProject.bin': strToU8('x') } }), 'マクロ')
    await reject(book('', { files: { 'xl/sharedStrings.xml': new Uint8Array(201e6) } }), '大きさ')
    await reject(book('', { files: { 'xl/styles.xml': strToU8('<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>') } }), '中身')
    await reject(book('', { files: { 'xl/workbook.xml': strToU8('<workbook xmlns:r="r"><sheets><sheet name="a" r:id="x1"/><sheet name="b" r:id="x1"/></sheets></workbook>') } }), '同じ内容を指す')
    await reject(book('<row r="1"><c r="XFD1"><v>1</v></c></row>'), '列が多すぎます')
    await reject(book('<row r="1000000"><c r="A1000000"><v>1</v></c></row>'), '行が多すぎます')
  }, 20_000)
  it('シート名を、使える文字と長さに直し、重ならないようにする', () => {
    expect(sheetNames(['a/b', 'A:B', 'a_b', 'x'.repeat(40), 'x'.repeat(40), ''])).toEqual(['a_b', 'A_B~2', 'a_b~3', 'x'.repeat(31), `${'x'.repeat(29)}~2`, 'Sheet'])
    expect([0, 25, 26, 701, 702].map(columnName)).toEqual(['A', 'Z', 'AA', 'ZZ', 'AAA'])
  })
  it('選択肢の書き込みで、数式を作らない', () => {
    const files = unzipSync(writeWorkbook([{ name: 'a', head: ['種類'], rows: [['=cmd()']], options: { 0: ['はい', 'いいえ'] } }]))
    const sheet = new TextDecoder().decode(files['xl/worksheets/sheet1.xml'])
    expect(sheet).not.toMatch(/<f>/)
    expect(sheet).toContain('<formula1>"はい,いいえ"</formula1>')
  })
})

describe('レビューで見つかった誤り', () => {
  it('共有の文字列を繰り返して膨らむもの、長すぎるセル、保存できない文字を拒否する', async () => {
    const reject = async (data: Uint8Array): Promise<string> => String(await readWorkbook(data).then(() => '読めた', (e: unknown) => e))
    const many = `<row>${'<c t="s"><v>0</v></c>'.repeat(1000)}</row>`.repeat(3)
    expect(await reject(book(many, { strings: [`<t>${'a'.repeat(30_000)}</t>`] }))).toContain('文字が多すぎます')
    expect(await reject(book('<row r="2"><c r="B2" t="s"><v>0</v></c></row>', { strings: [`<t>${'a'.repeat(32_768)}</t>`] }))).toContain('A!B2')
    for (const bad of ['_x0000_', '_xD800_']) expect(await reject(book(`<row r="3"><c r="A3" t="inlineStr"><is><t>a${bad}</t></is></c></row>`))).toContain('A!A3 に、保存できない文字')
  })
  it('選択肢の引用符を、数式の中で重ねて書く', () => {
    const xml = (o: string[]): string => new TextDecoder().decode(unzipSync(writeWorkbook([{ name: 'a', head: ['種類'], rows: [['x']], options: { 0: o } }]))['xl/worksheets/sheet1.xml'])
    expect(xml(['5"管', '通常'])).toMatch(/<formula1>(&quot;|")5(&quot;|"){2}管,通常(&quot;|")<\/formula1>/)
    expect(xml(['"'.repeat(200)])).not.toContain('formula1')
  })
})
