import { describe, expect, it } from 'vitest'
import { type CellValue, parseCell } from '@pws/shared'
import { parseTsv, planPaste, toTsv, type PasteOptions } from './clipboard'

describe('parseTsv', () => {
  it('Excelの末尾改行を行として数えず、空セルを保つ', () => {
    expect(parseTsv('0012\t\tA\r\n\t2\t\r\n')).toEqual([['0012', '', 'A'], ['', '2', '']])
  })
  it('セル内改行を引用符から復元する', () => {
    expect(parseTsv('"1行目\n""2""行目"\tB\n')).toEqual([['1行目\n"2"行目', 'B']])
  })
  it('空文字を表す "" と引用符で始まる文字を保つ', () => {
    expect(parseTsv('""\t"abc\tx')).toEqual([['""', '"abc', 'x']])
  })
  it('途中の空行を保つ', () => {
    expect(parseTsv('a\n\nb')).toEqual([['a'], [''], ['b']])
  })
})

it('コピーした値は貼り付けで元に戻る', () => {
  const values: CellValue[] = [
    { k: 'unset' }, { k: 'null' }, { k: 'text', v: '' }, { k: 'text', v: 'a\tb\n"c"' }, { k: 'text', v: '007' },
  ]
  const rule = { type: 'text' } as const
  const columns = values.map((_, i) => ({ key: `c${i}`, rule }))
  const plan = planPaste({
    matrix: parseTsv(toTsv([values])), columns, rowCount: 1, blank: 'unset', canAddRows: false,
    selection: { top: 0, left: 0, bottom: 0, right: 0 },
  })
  expect(plan.cells.map((c) => c.value)).toEqual(values)
})

it.each<[string, CellValue[][]]>([
  ['末尾の未設定', [[{ k: 'text', v: 'A' }], [{ k: 'unset' }]]],
  ['未設定1セル', [[{ k: 'unset' }]]],
  ['横に並ぶ引用符', [[{ k: 'text', v: '"x' }, { k: 'text', v: 'y"' }]]],
  ['縦に並ぶ引用符', [[{ k: 'text', v: '"x' }], [{ k: 'text', v: 'y"' }]]],
  ['引用符だけの文字', [[{ k: 'text', v: '""' }, { k: 'text', v: '"a"' }, { k: 'text', v: '"' + '""' }]]],
])('コピーして貼り付けても行と列がずれない: %s', (_, matrix) => {
  const parsed = parseTsv(toTsv(matrix)).map((row) => row.map((s) => parseCell(s, { type: 'text' })))
  expect(parsed).toEqual(matrix)
})

it('大量の行でも貼り付け計画を作れる', () => {
  const matrix = Array.from({ length: 150_000 }, () => ['1'])
  const plan = planPaste({ matrix, selection: { top: 0, left: 0, bottom: 0, right: 0 }, columns: [{ key: 'a', rule: { type: 'text' } }], rowCount: 1, blank: 'unset', canAddRows: true })
  expect(plan.cells).toHaveLength(150_000)
})

describe('planPaste', () => {
  const base: PasteOptions = {
    matrix: [['1', 'x'], ['', 'y']],
    selection: { top: 0, left: 0, bottom: 0, right: 0 },
    columns: [{ key: 'qty', rule: { type: 'number', required: true } }, { key: 'note', rule: { type: 'text' } }],
    rowCount: 3, blank: 'unset', canAddRows: true,
  }
  it('型違反と必須違反のセルを示し、正しい値と原文を残す(AT-02)', () => {
    const plan = planPaste({ ...base, matrix: [['1', 'x'], ['abc', 'y'], ['', 'z']] })
    expect(plan.invalid).toEqual([{ row: 1, col: 'qty' }, { row: 2, col: 'qty' }])
    expect(plan.cells[2]!.value).toEqual({ k: 'invalid', raw: 'abc', reason: 'number' })
    expect(plan.cells).toHaveLength(6)
  })
  it('末尾を超えた分は新規行にする', () => {
    expect(planPaste({ ...base, selection: { top: 2, left: 0, bottom: 2, right: 0 } }).newRows).toBe(1)
    const clipped = planPaste({ ...base, canAddRows: false, selection: { top: 2, left: 0, bottom: 2, right: 0 } })
    expect(clipped.newRows).toBe(0)
    expect(clipped.cells).toHaveLength(2)
  })
  it('1セルを選択範囲全体へ、整数倍の範囲へは繰り返して貼る', () => {
    const plan = planPaste({ ...base, matrix: [['5']], selection: { top: 0, left: 0, bottom: 2, right: 0 } })
    expect(plan.cells.map((c) => c.value)).toEqual(Array(3).fill({ k: 'number', v: '5' }))
  })
  it('右端の超過と読取専用セルを報告する', () => {
    const plan = planPaste({
      ...base, columns: [base.columns[0]!, { ...base.columns[1]!, readOnly: true }], matrix: [['1', 'x', 'over']],
    })
    expect(plan).toMatchObject({ clippedColumns: 1, readOnlyCells: 1 })
  })
  it('空セルの扱いを選べる', () => {
    const only = { ...base, matrix: [['', '']] }
    expect(planPaste({ ...only, blank: 'keep' }).cells).toEqual([])
    expect(planPaste({ ...only, blank: 'empty' }).cells[1]!.value).toEqual({ k: 'text', v: '' })
  })
})
