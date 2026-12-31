import { type Binding, type CellValue, parseCell } from '@pws/shared'
import { describe, expect, it } from 'vitest'
import { buildInput } from './input.js'
import { resolveBinding, resolvePath, type Scope } from './scope.js'

const base: Scope = {
  columns: [{ key: 'a', title: 'a', role: 'input', type: 'text', required: false, sensitive: false }, { key: 'pw', title: 'pw', role: 'input', type: 'text', required: false, sensitive: true }],
  values: { a: { k: 'text', v: 'A1' }, pw: { k: 'ref', path: 'env.password' } },
  shared: {
    customer: { columns: [{ key: 'code', title: '', type: 'text', required: false, sensitive: false }], rows: { A: { code: { k: 'text', v: '001' } }, L: { code: { k: 'ref', path: 'shared.customer.L.code' } }, S: { code: { k: 'ref', path: 'steps.x.y' } } } },
  },
  env: { password: { secretId: 'id1' }, url: { value: { k: 'text', v: 'http://x' } } },
}

describe('参照の解決', () => {
  it('共通データ・環境・列をたどり、機密を引き継ぐ', () => {
    expect(resolvePath('shared.customer.A.code', base)).toEqual({ state: 'ok', value: { k: 'text', v: '001' }, sensitive: false })
    expect(resolvePath('input.pw', { ...base, secrets: new Map([['id1', 'p@ss']]) })).toEqual({ state: 'ok', value: { k: 'text', v: 'p@ss' }, sensitive: true, secret: true })
    expect(resolvePath('steps.order.id', base)).toEqual({ state: 'deferred' })
    expect(resolvePath('steps.q.rows.1.id', { ...base, outputs: { q: { rows: [{ id: 1 }, { id: 2 }] } } })).toMatchObject({ value: { k: 'number', v: '2' } })
  })
  it.each([
    ['input.none', '列 none がありません'], ['shared.none.A.code', '共通データ none'], ['shared.customer.Z.code', '使える行 Z'], ['shared.customer.A.zz', '列 zz'],
    ['shared.customer.L.code', '循環'], ['shared.customer.S.code', 'セルから参照できません'], ['env.none', '環境別の値 none'], ['other.x', '参照できません'],
    ['env.constructor', '環境別の値 constructor'], ['shared.__proto__.A.code', '共通データ __proto__'],
  ])('%s は理由を示して見つからない', (path, message) => {
    expect(resolvePath(path, base)).toMatchObject({ state: 'missing', message: expect.stringContaining(message) })
  })
})

const build = (schema: object, value: string | CellValue, type: 'text' | 'number' | 'boolean' | 'date' = 'text') =>
  buildInput({ x: { from: 'const', value: typeof value === 'string' ? parseCell(value, { type }) : value } }, { type: 'object', properties: { x: schema } }, (b: Binding) => resolveBinding(b, base))

describe('送信する形', () => {
  const S = { type: 'string' }, N = { type: 'number' }, B = { type: 'boolean' }
  it.each<[string, object, string, 'text' | 'number' | 'boolean' | 'date', unknown]>([
    ['数値→string', S, '1,200', 'number', '1200'], ['文字→string', S, '001', 'text', '001'], ['日付→string', S, '2027/1/5', 'date', '2027-01-05'], ['真偽→string', S, 'true', 'boolean', 'true'],
    ['数値→number', N, '1.50', 'number', 1.5], ['真偽→boolean', B, 'false', 'boolean', false], ['空文字→string', S, '""', 'text', ''], ['NULL可', { ...S, nullable: true }, 'NULL', 'text', null],
  ])('%s', (_, schema, input, type, expected) => {
    expect(build(schema, input, type)).toMatchObject({ input: { x: expected }, issues: [] })
  })
  it.each<[string, object, string, 'text' | 'number' | 'boolean' | 'date', string]>([
    ['文字→number', N, 'A', 'text', '数値だけ'], ['日付→number', N, '2027-01-05', 'date', '数値だけ'], ['真偽→number', N, 'true', 'boolean', '数値だけ'],
    ['文字→boolean', B, 'A', 'text', 'true/false だけ'.replace(' ', '')], ['数値→boolean', B, '1', 'number', 'true/falseだけ'], ['日付→boolean', B, '2027-01-05', 'date', 'true/falseだけ'],
    ['NULL不可', S, 'NULL', 'text', 'NULL を受け付けません'], ['桁が多い数値', N, '12345678901234567.8', 'number', '正確に送れません'], ['不正値', S, '十', 'number', '入力エラー'],
  ])('%s はエラー', (_, schema, input, type, message) => {
    const r = build(schema, input, type)
    expect(r.input).toEqual({})
    expect(r.issues).toEqual([{ level: 'error', field: 'x', message: expect.stringContaining(message) }])
  })
  it('未設定の項目は送らず、必須なら実行前にエラーにする', () => {
    expect(build(S, '')).toMatchObject({ input: {}, issues: [] })
    const r = buildInput({}, { properties: { x: S, y: { properties: { z: N }, required: ['z'] } }, required: ['x'] }, () => ({ state: 'deferred' }))
    expect(r.issues).toEqual([{ level: 'error', field: 'x', message: '必須の入力に値が割り当てられていません' }])
  })
  it('範囲や選択肢の違反は警告にして、そのまま送る', () => {
    expect(build({ type: 'integer', maximum: 999 }, '1000', 'number')).toMatchObject({ input: { x: 1000 }, issues: [{ level: 'warning' }] })
    expect(build({ type: 'string', enum: ['A'] }, 'B')).toMatchObject({ input: { x: 'B' }, issues: [{ level: 'warning' }] })
  })
  it('入れ子の項目を組み立て、契約にない項目と機密を示す', () => {
    const contract = { properties: { user: { properties: { name: S, pw: N } }, __proto__x: S } }
    const r = buildInput({ 'user.name': { from: 'ref', path: 'input.a' }, 'user.pw': { from: 'ref', path: 'input.pw' }, zz: { from: 'const', value: { k: 'null' } } }, contract, (b) => resolveBinding(b, { ...base, secrets: new Map([['id1', 'hidden!']]) }))
    expect(r.input).toEqual({ user: { name: 'A1' } })
    expect(r.issues.map((i) => i.field).sort()).toEqual(['user.pw', 'zz'])
    expect(JSON.stringify(r)).not.toContain('hidden!')
  })
})
