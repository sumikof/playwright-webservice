import type { CellValue, ColumnRule } from '@pws/shared'
import { describe, expect, it } from 'vitest'
import { decode, planTableCsv, tableToCsv } from './csv'
import { sortRows } from './sort'
import type { TableRow } from './store'
import type { TableColumn } from './TableEditor'

const text = (v: string): CellValue => ({ k: 'text', v })
const num = (v: string): CellValue => ({ k: 'number', v })
const column = (key: string, title: string, rule: ColumnRule = { type: 'text' }, o = {}): TableColumn<unknown> => ({ key, title, width: 100, rule, ...o })
const columns = [column('key', '名前'), column('qty', '数量', { type: 'number' }), column('pw', '暗証', { type: 'text' }, { sensitive: true }), column('state', '状態', undefined, { render: () => null })]
const row = (id: string, cells: TableRow<unknown>['cells']): TableRow<unknown> => ({ id, version: 1, cells, state: undefined, dirty: false }) as unknown as TableRow<unknown>
const rows = [row('1', { key: text('A'), qty: num('10'), pw: text('himitsu') }), row('2', { key: text('=1+1'), qty: num('9') }), row('3', { key: text('C') })]

describe('表のCSV', () => {
  it('出したものをそのまま取り込むと、何も変わらない。機密の値は出さず、上書きもしない', () => {
    const csv = tableToCsv(columns, rows)
    expect(csv).not.toContain('himitsu')
    expect(csv).not.toMatch(/(^|,|\n)"?=1/)
    expect(csv).not.toContain('状態')
    expect(planTableCsv(csv, columns, rows, ['key'])).toMatchObject({ changes: [], added: [], updated: 0, unchanged: 3 })
  })
  it('同じ名前の行は変え、ない行は加え、CSVにない行は残す', () => {
    const plan = planTableCsv('名前,数量 [qty]\r\nA,11\r\nD,5\r\n', columns, rows, ['key'])
    expect(plan.changes).toEqual([{ id: '1', col: 'qty', value: num('11') }])
    expect(plan.added).toEqual([{ key: text('D'), qty: num('5') }])
  })
  it.each([['知らない見出し', '名前,単価\nA,1', '「単価」に当たる列がありません'], ['鍵の列がない', '数量\n1', '「名前」の列が必要です'], ['同じ行が2つ', '名前,数量\nA,1\nA,2', '2行目と3行目が、同じ行'], ['列が二重', '名前,名前 [key]\nA,B', '列が2つあります'], ['列が多い', '名前\nA,余分', '見出しより多く']])('%s', (_, csv, message) => {
    expect(() => planTableCsv(csv, columns, rows, ['key'])).toThrow(message)
  })
  it('Shift_JIS のファイルも読み、読めないものは断る', () => {
    expect(decode(new Uint8Array([0x93, 0xfa, 0x96, 0x7b]).buffer)).toEqual({ text: '日本', encoding: 'Shift_JIS' })
    expect(decode(new TextEncoder().encode('日本').buffer as ArrayBuffer).encoding).toBe('UTF-8')
    expect(() => decode(new Uint8Array([0xff, 0xff]).buffer)).toThrow('文字コード')
  })
})

it('並べ替えは、数値を大きさで、文字を数字の並びで比べ、値のない行を最後に置く', () => {
  expect(sortRows(rows, columns[1]!, false)).toEqual(['2', '1', '3'])
  expect(sortRows(rows, columns[1]!, true)).toEqual(['1', '2', '3'])
  const codes = ['T-10', 'T-2', 'T-1'].map((v, i) => row(String(i), { key: text(v) }))
  expect(sortRows(codes, columns[0]!, false)).toEqual(['2', '1', '0'])
})
