import { describe, expect, it } from 'vitest'
import type { CellValue, ColumnRule } from './cell-value.js'
import { CsvError, exportCell, importCell, parseCsv, toCsv } from './csv.js'

const text = (v: string): CellValue => ({ k: 'text', v })
const TEXTS = ['', 'NULL', '""', "'", "''", "'x", '0012', '1E5', '12345678901234567890', '1.50', '1-2', '2027/1/5', '10:30', '=1+1', '+81', '-5', '@SUM(A1)', '\t=1', '＝1', '${a.b}', 'a,b', 'a"b', '1行目\n2行目', '1行目\r\n2行目', ' 前後 ', '100', 'true', '＊＊＊']

describe('CSV', () => {
  it('どの種類の値も、出力して取り込むと同じ値に戻る', () => {
    const cases: [ColumnRule, CellValue][] = [
      ...(['text', 'number', 'date', 'boolean', 'select'] as const).flatMap((type) => TEXTS.map((v): [ColumnRule, CellValue] => [{ type }, text(v)])),
      ...TEXTS.filter((v) => v !== '').map((v): [ColumnRule, CellValue] => [{ type: 'text', plain: true }, text(v)]),
      [{ type: 'text' }, { k: 'unset' }], [{ type: 'text' }, { k: 'null' }], [{ type: 'number' }, { k: 'number', v: '-12.50' }], [{ type: 'date' }, { k: 'date', v: '2027-01-05' }],
      [{ type: 'boolean' }, { k: 'boolean', v: false }], [{ type: 'number' }, { k: 'ref', path: 'shared.a.b' }], [{ type: 'number' }, { k: 'invalid', raw: '十個', reason: 'number' }],
    ]
    const [cells] = parseCsv(toCsv([cases.map(([rule, v]) => exportCell(v, rule))]))
    cases.forEach(([rule, v], i) => expect(importCell(cells![i]!, rule), `${rule.type} ${JSON.stringify(v)}`).toEqual(v))
  })
  it('数式になる文字列と、表計算ソフトが書き換える文字列を守る', () => {
    for (const v of ['=1+1', '+1', '-1', '@a', '\t=1', '＝1', '0012', '1E5', '1-2', '12345678901234567890', '1,200', 'TRUE', 'MAR1', '1-Mar', '１２３']) expect(exportCell(text(v), { type: 'text' }), v).toBe(`'${v}`)
    for (const v of ['=1+1', '0012', "'a"]) expect(exportCell(text(v), { type: 'text', plain: true }), v).toBe(`'${v}`)
    expect(exportCell({ k: 'invalid', raw: '=1+1', reason: 'number' }, { type: 'number' })).toBe("'=1+1")
    for (const v of ['1000', '1.5', 'Q00001', '東京', 'Margin', '第1回']) expect(exportCell(text(v), { type: 'text' }), v).toBe(v)
  })
  it('表計算ソフトが作るCSVの違いを受け入れる', () => {
    expect(parseCsv('\uFEFFa,b\r\n1,\r\n,2\n"x\r\ny","p""q"')).toEqual([['a', 'b'], ['1', ''], ['', '2'], ['x\r\ny', 'p"q']])
    expect(parseCsv('')).toEqual([])
    expect(parseCsv('a,b,\r\n')).toEqual([['a', 'b', '']])
  })
  it('壊れたCSVは、行を示して拒否する', () => {
    expect(() => parseCsv('a\n"b')).toThrow(new CsvError('2行目の引用符（"）が閉じていません'))
    expect(() => parseCsv('"a"b')).toThrow(CsvError)
  })
})
