import { describe, expect, it } from 'vitest'
import { type CellValue, type ColumnRule, formatCell, parseCell, validateCell } from './cell-value.js'

const text: ColumnRule = { type: 'text' }
const number: ColumnRule = { type: 'number' }
const date: ColumnRule = { type: 'date' }

describe('parseCell', () => {
  it('未設定・空文字・NULLを区別する', () => {
    expect(parseCell('', text)).toEqual({ k: 'unset' })
    expect(parseCell('""', text)).toEqual({ k: 'text', v: '' })
    expect(parseCell('NULL', text)).toEqual({ k: 'null' })
  })

  it('文字しか入らない列では、特別な表記を解釈しない', () => {
    const plain: ColumnRule = { type: 'text', plain: true }
    for (const v of ['NULL', '""', "'001", '${a.b}']) {
      expect(parseCell(v, plain)).toEqual({ k: 'text', v })
      expect(formatCell({ k: 'text', v }, plain)).toBe(v)
    }
  })

  it('文字列列では先頭ゼロ・空白・数値風の文字をそのまま保持する', () => {
    for (const s of ['00123', ' 12 ', '1e5', '1,000', '2026/1/5']) {
      expect(parseCell(s, text)).toEqual({ k: 'text', v: s })
    }
  })

  it('数値は桁落ちなく10進文字列で保持し、Excelの桁区切りを受け付ける', () => {
    expect(parseCell('12345678901234567890.10', number)).toEqual({ k: 'number', v: '12345678901234567890.10' })
    expect(parseCell('1,234,567', number)).toEqual({ k: 'number', v: '1234567' })
    expect(parseCell('-0', number)).toEqual({ k: 'number', v: '0' })
    expect(parseCell('007', number)).toEqual({ k: 'number', v: '7' })
  })

  it.each(['abc', '1,00', '１２', '1.', '--1', '1e5'])('数値列の %s は原文を残して不正とする', (raw) => {
    expect(parseCell(raw, number)).toEqual({ k: 'invalid', raw, reason: 'number' })
  })

  it('存在しない日付を不正とし、区切りを正規化する', () => {
    expect(parseCell('2028/2/29', date)).toEqual({ k: 'date', v: '2028-02-29' })
    expect(parseCell('2027-02-29', date)).toMatchObject({ k: 'invalid', raw: '2027-02-29' })
    expect(parseCell('2026-13-01', date)).toMatchObject({ k: 'invalid' })
  })

  it('選択肢にない値を不正とする', () => {
    const rule: ColumnRule = { type: 'select', options: ['通常', '至急'] }
    expect(parseCell('至急', rule)).toEqual({ k: 'text', v: '至急' })
    expect(parseCell('特急', rule)).toMatchObject({ k: 'invalid', reason: 'select' })
  })

  it('参照はどの型の列でも使える', () => {
    expect(parseCell('${shared.customerA.code}', number)).toEqual({ k: 'ref', path: 'shared.customerA.code' })
  })
})

describe('formatCell', () => {
  it.each<CellValue>([
    { k: 'unset' },
    { k: 'null' },
    { k: 'text', v: '' },
    { k: 'text', v: 'NULL' },
    { k: 'text', v: '""' },
    { k: 'text', v: "'quoted" },
    { k: 'text', v: '${shared.a}' },
    { k: 'text', v: '0012' },
    { k: 'ref', path: 'steps.order.orderId' },
  ])('文字列列で往復しても同じ値になる: %j', (value) => {
    expect(parseCell(formatCell(value), text)).toEqual(value)
  })
})

it.each<[string, ColumnRule]>([
  ['abc', number], ['001', number], ['10', number], ['NULL', number], ['2027-01-05', date], ['true', { type: 'boolean' }],
  ['特急', { type: 'select', options: ['通常'] }], ['通常', { type: 'select', options: ['通常'] }],
])("' を付けると、どの型の列でも文字 %s を意図して入れられ、往復しても変わらない", (v, rule) => {
  const value = parseCell(`'${v}`, rule)
  expect(value).toEqual({ k: 'text', v })
  expect(validateCell(value, rule)).toBeUndefined()
  expect(parseCell(formatCell(value, rule), rule)).toEqual(value)
})

describe('validateCell', () => {
  it('必須は未設定だけを違反とし、空文字とNULLは意図した値として許す', () => {
    const rule: ColumnRule = { type: 'text', required: true }
    expect(validateCell({ k: 'unset' }, rule)).toBe('required')
    expect(validateCell({ k: 'text', v: '' }, rule)).toBeUndefined()
    expect(validateCell({ k: 'null' }, rule)).toBeUndefined()
  })
})
