import type { Binding, Calendar, CellValue, Rule, RowsRule, Values } from '@pws/shared'
import { describe, expect, it } from 'vitest'
import { calculate } from './calc.js'
import { evaluateRule, MASK, type Outcome } from './evaluate.js'
import { resolveBinding, type Resolved, type Scope, sharedRows } from './scope.js'
import { VERIFIERS } from './registered.js'
import { REGISTERED } from '@pws/shared'

const text = (v: string): CellValue => ({ k: 'text', v })
const num = (v: string): CellValue => ({ k: 'number', v })
const val = (value: CellValue): Binding => ({ from: 'const', value })
const ref = (path: string): Binding => ({ from: 'ref', path })
const calendar: Calendar = { closedWeekdays: [0, 6], exceptions: { '2027-01-01': false } }
const scope = (output: unknown, over: Partial<Scope> = {}): Scope => ({ columns: [], values: {}, shared: {}, env: {}, run: {}, outputs: { q: output }, calendar, ...over })
const run = (rule: Rule, output: unknown, over?: Partial<Scope>): Outcome => { const s = scope(output, over); return evaluateRule(rule, (b) => resolveBinding(b, s), (p) => sharedRows(p, s)) }
const lines = { rows: [{ code: 'A', qty: 2, price: '100' }, { code: 'B', qty: 1, price: '250.5' }], rowCount: 2 }

describe('計算', () => {
  const calc = (fn: Extract<Binding, { from: 'calc' }>['fn'], ...args: Binding[]): Resolved => resolveBinding({ from: 'calc', fn, args }, scope(lines))
  const shown = (r: Resolved): unknown => (r.state === 'ok' ? ('v' in r.value ? r.value.v : r.value.k) : r.state === 'missing' ? r.message : r.state)
  const n = (v: string): Binding => val(num(v))
  it.each<[string, Resolved, unknown]>([
    ['誤差のない足し算', calc('add', n('0.1'), n('0.2')), '0.3'], ['引き算', calc('sub', n('1'), n('1.50')), '-0.5'], ['掛け算', calc('mul', n('1.10'), n('10')), '11'],
    ['割り切れない割り算', calc('div', n('2'), n('3')), '0.66666666666666666667'], ['負の割り算', calc('div', n('-1'), n('4')), '-0.25'], ['0で割る', calc('div', n('1'), n('0')), '0で割る計算になりました'],
    ['明細の合計', calc('sum', ref('steps.q.rows.*.price')), '350.5'], ['最小', calc('min', ref('steps.q.rows.*.qty'), n('5')), '1'], ['最大', calc('max', ref('steps.q.rows.*.qty'), n('-5')), '2'],
    ['明細の件数', calc('length', ref('steps.q.rows')), '2'], ['文字数は見た目の1文字', calc('length', val(text('𠮷野'))), '2'],
    ['営業日は休日を飛ばす', calc('addBusinessDays', val({ k: 'date', v: '2026-12-31' }), n('1')), '2027-01-04'], ['前の営業日', calc('addBusinessDays', val(text('2027/01/04')), n('-1')), '2026-12-31'],
    ['未設定は未設定のまま', calc('add', val({ k: 'unset' }), n('1')), 'unset'], ['NULL を0とみなさない', calc('add', val({ k: 'null' }), n('1')), '足し算に NULL は使えません'],
    ['数値でない', calc('sum', ref('steps.q.rows.*.code')), '合計に使う値を、数値として読めません（1件目）'], ['ない列', calc('sum', ref('steps.q.rows.*.x')), '工程 q の明細の1行目に x がありません'],
    ['営業日数は整数', calc('addBusinessDays', val(text('2027-01-04')), n('1.5')), '加える営業日数は、-1000〜1000の整数にしてください'], ['引数の不足', calc('add', n('1')), '足し算の値の数が正しくありません'],
  ])('%s', (_, r, expected) => expect(shown(r)).toBe(expected))
  it('入れ子の計算と、機密の引き継ぎ', () => {
    expect(shown(calc('sub', { from: 'calc', fn: 'sum', args: [ref('steps.q.rows.*.price')] }, n('0.5')))).toBe('350')
    expect(calc('add', { ...n('1'), sensitive: true }, n('1'))).toMatchObject({ state: 'ok', sensitive: true })
    expect(calculate({ from: 'calc', fn: 'addBusinessDays', args: [val(text('2027-01-04')), n('1')] }, (b) => resolveBinding(b, scope({})), null)).toMatchObject({ state: 'missing', message: expect.stringContaining('カレンダー') })
  })
  it('一部だけを保存した明細では計算しない', () => {
    expect(resolveBinding(ref('steps.q.rows'), scope({ ...lines, truncated: true }))).toMatchObject({ state: 'missing', message: expect.stringContaining('一部だけ') })
  })
})

describe('候補と集合', () => {
  const inList = (...list: Binding[]): Rule => ({ op: 'in', actual: ref('steps.q.v'), list })
  it('候補のどれかと一致すれば合格。型は候補に合わせる', () => {
    expect(run(inList(val(text('受付')), val(text('完了'))), { v: '完了' })).toMatchObject({ verdict: 'PASS', actual: '完了', expected: ['受付', '完了'] })
    expect(run(inList(val(num('1'))), { v: '1.0' }).verdict).toBe('PASS')
    expect(run(inList(val(text('受付'))), { v: '完了' })).toMatchObject({ verdict: 'FAIL', reason: expect.stringContaining('「受付」') })
  })
  it('未設定の候補は数えず、すべて未設定なら対象外。取得できなければエラー', () => {
    expect(run(inList(val({ k: 'unset' })), { v: 'x' }).verdict).toBe('SKIP')
    expect(run(inList(val(text('a'))), {}).verdict).toBe('ERROR')
  })
  const set = (kind: 'equal' | 'contains', ...list: Binding[]): Rule => ({ set: kind, actual: ref('steps.q.rows.*.code'), list })
  it('順序と重複によらず比べ、足りない値と余分な値を示す', () => {
    expect(run(set('equal', val(text('B')), val(text('A')), val(text('A'))), lines).verdict).toBe('PASS')
    expect(run(set('equal', val(text('A')), val(text('C'))), lines)).toMatchObject({ verdict: 'FAIL', reason: '足りない値: 「C」 / 余分な値: 「B」' })
    expect(run(set('contains', val(text('A'))), lines).verdict).toBe('PASS')
    expect(run(set('equal', val(text('A'))), { rows: [], rowCount: 0 }).verdict).toBe('FAIL')
    expect(run({ set: 'equal', actual: ref('steps.q.rows'), list: [val(text('A'))] }, lines).verdict).toBe('ERROR')
  })
  it('期待の型にそろえ、NULL は NULL とだけ一致する', () => {
    const of = (values: unknown[], ...list: CellValue[]) => run({ set: 'equal', actual: ref('steps.q.rows.*.v'), list: list.map(val) }, { rows: values.map((v) => ({ v })) })
    expect(of(['1.0', 1, null], num('1'), { k: 'null' }).verdict).toBe('PASS')
    expect(of(['1.0'], text('1')).verdict).toBe('FAIL')
    expect(of(['2027/1/5'], { k: 'date', v: '2027-01-05' }).verdict).toBe('PASS')
    expect(of([null], text('null'))).toMatchObject({ verdict: 'FAIL', reason: '足りない値: 「null」 / 余分な値: NULL' })
  })
  it('1,000件どうしでも時間がかからない', () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ code: `C${i}` }))
    const started = performance.now()
    expect(run(set('equal', ...rows.map((r) => val(text(r.code)))), { rows }).verdict).toBe('PASS')
    expect(performance.now() - started).toBeLessThan(1000)
  })
})

describe('各行', () => {
  const each = (kind: 'every' | 'some', rule: Rule): Rule => ({ each: kind, of: ref('steps.q.rows'), rule })
  const positive: Rule = { op: 'gt', actual: ref('row.qty'), expected: val(num('1')) }
  it('すべての行・いずれかの行', () => {
    expect(run(each('every', positive), lines)).toMatchObject({ verdict: 'FAIL', reason: expect.stringContaining('1行が条件に合いません（2行目:') })
    expect(run(each('some', positive), lines).verdict).toBe('PASS')
    expect(run(each('some', { op: 'eq', actual: ref('row.code'), expected: val(text('Z')) }), lines).verdict).toBe('FAIL')
  })
  it('行の中で計算できる。0件は合格にしない', () => {
    const amount: Rule = { op: 'gte', actual: { from: 'calc', fn: 'mul', args: [ref('row.qty'), ref('row.price')] }, expected: val(num('200')) }
    expect(run(each('every', amount), lines).verdict).toBe('PASS')
    expect(run(each('every', positive), { rows: [] })).toMatchObject({ verdict: 'FAIL', reason: '明細が0件です' })
    expect(run(each('every', { op: 'eq', actual: ref('row.none'), expected: val(text('a')) }), lines).verdict).toBe('ERROR')
  })
})

describe('明細の比較', () => {
  const columns = [{ actual: 'code', expected: 'code', key: true }, { actual: 'qty', expected: 'qty' }]
  const table = (...rows: [string, string][]): RowsRule['expected'] => ({ from: 'table', rows: rows.map(([code, qty]) => ({ code: val(text(code)), qty: val(num(qty)) })) })
  const equal = (expected: RowsRule['expected'], more: Partial<RowsRule> = {}): Rule => ({ rows: 'equal', actual: ref('steps.q.rows'), expected, columns, ...more })
  it('列で対応付けるときは、並び順によらない', () => {
    expect(run(equal(table(['B', '1'], ['A', '2.0'])), lines)).toMatchObject({ verdict: 'PASS', expected: '2行', actual: '2行' })
    expect(run(equal(table(['B', '1'], ['A', '2']), { ordered: true }), lines)).toMatchObject({ verdict: 'FAIL', reason: '値の違い 4件' })
  })
  it('不足・余分・値の違いを分けて示す', () => {
    const r = run(equal(table(['A', '3'], ['C', '1'])), lines)
    expect(r).toMatchObject({ verdict: 'FAIL', reason: '足りない行 1件、余分な行 1件、値の違い 1件' })
    expect(r.actual).toEqual({ rows: 2, missing: [{ code: 'C', qty: '1' }], extra: [{ code: 'B', qty: '1' }], different: [{ row: 'code=A', column: 'qty', expected: '3', actual: '2' }] })
    expect(run(equal(table(['A', '2']), { allowExtra: true }), lines).verdict).toBe('PASS')
  })
  it('二重登録を見つける', () => {
    expect(run(equal(table(['A', '2'])), { rows: [lines.rows[0], lines.rows[0]] })).toMatchObject({ verdict: 'FAIL', reason: '余分な行 1件' })
  })
  it('期待が0件・列の不足・対応付けの値の不足は、合格にしない', () => {
    expect(run(equal({ from: 'table', rows: [] }), { rows: [] }).verdict).toBe('ERROR')
    expect(run(equal(table(['A', '2'])), { rows: [{ code: 'A' }] })).toMatchObject({ verdict: 'ERROR', reason: '実測の1行目に、列 qty がありません' })
    expect(run(equal({ from: 'table', rows: [{ code: val({ k: 'unset' }), qty: val(num('1')) }] }), lines).verdict).toBe('ERROR')
  })
  const shared = (rows: Record<string, Values>, sensitive = false): Partial<Scope> => ({ shared: { exp: { columns: [{ key: 'case', title: '', type: 'text', required: false, sensitive: false }, { key: 'code', title: '', type: 'text', required: false, sensitive: false }, { key: 'qty', title: '', type: 'number', required: false, sensitive }], rows } } })
  const two = { r1: { case: text('Q01'), code: text('A'), qty: num('2') }, r2: { case: text('Q01'), code: text('B'), qty: num('1') }, r3: { case: text('Q02'), code: text('A'), qty: num('9') } }
  const fromShared = (v: CellValue): Rule => equal({ from: 'shared', path: 'shared.exp', match: { column: 'case', value: val(v) } })
  it('共通データから、ケースに合う行だけを期待とする', () => {
    expect(run(fromShared(text('Q01')), lines, shared(two)).verdict).toBe('PASS')
    expect(run(fromShared(text('Q02')), lines, shared(two)).verdict).toBe('FAIL')
    expect(run(fromShared(text('Q99')), lines, shared(two))).toMatchObject({ verdict: 'ERROR', reason: expect.stringContaining('0件') })
    expect(run(fromShared({ k: 'unset' }), lines, shared(two)).verdict).toBe('SKIP')
  })
  it('機密の列は、期待と実測の両方を伏せる', () => {
    const r = run(fromShared(text('Q02')), lines, shared(two, true))
    expect(r.verdict).toBe('FAIL')
    expect(JSON.stringify(r)).not.toMatch(/"9"/)
    expect(r.actual).toMatchObject({ different: [{ column: 'qty', expected: MASK, actual: MASK }], extra: [{ code: 'B', qty: MASK }] })
  })
})

describe('登録済みの検証', () => {
  it('説明と処理が対応している', () => expect(Object.keys(VERIFIERS).sort()).toEqual(Object.keys(REGISTERED).sort()))
  const of = (registered: string, args: Record<string, CellValue>): Outcome => run({ registered, args: Object.fromEntries(Object.entries(args).map(([k, v]) => [k, val(v)])) }, {})
  it('チェックデジット', () => {
    expect(of('checkDigit', { value: text('4901234567894') }).verdict).toBe('PASS')
    expect(of('checkDigit', { value: text('4901234567890') })).toMatchObject({ verdict: 'FAIL', reason: expect.stringContaining('計算 4') })
    expect(of('checkDigit', { value: { k: 'unset' } }).verdict).toBe('SKIP')
  })
  it('消費税', () => {
    const tax = (net: string, rounding: string, v: string) => of('consumptionTax', { net: num(net), rate: num('10'), rounding: text(rounding), tax: num(v) }).verdict
    expect([tax('1005', '切捨て', '100'), tax('1005', '四捨五入', '101'), tax('1001', '切上げ', '101'), tax('1005', '切捨て', '101'), tax('1005', '適当', '100')]).toEqual(['PASS', 'PASS', 'PASS', 'FAIL', 'ERROR'])
  })
  it('登録のない名前・不足した引数はエラー', () => {
    expect(of('constructor', {}).verdict).toBe('ERROR')
    expect(of('checkDigit', {}).verdict).toBe('ERROR')
  })
})

describe('レビューで見つかった誤り', () => {
  const data = { rows: [], rowCount: 0 }
  const each: Rule = { each: 'every', of: ref('steps.q.rows'), rule: { op: 'eq', actual: ref('row.code'), expected: val(text('A')) } }
  it('0件の明細を、否定や空の期待で合格・対象外にしない', () => {
    expect(run(each, data).verdict).toBe('FAIL')
    expect(run({ not: each }, data).verdict).toBe('ERROR')
    expect(run({ not: { set: 'contains', actual: ref('steps.q.rows.*.code'), list: [val(text('A'))] } }, data).verdict).toBe('ERROR')
    expect(run({ not: { not: each } }, data).verdict).not.toBe('PASS')
    expect(run({ op: 'in', actual: ref('steps.q.v'), list: [ref('steps.q.rows.*.code')] }, { ...data, v: 'A' }).verdict).toBe('ERROR')
  })
  it('指数で書かれた数値も計算に使える', () => {
    expect(resolveBinding({ from: 'calc', fn: 'add', args: [ref('steps.q.v'), val(num('1'))] }, scope({ v: 1e-7 }))).toMatchObject({ state: 'ok', value: { v: '1.0000001' } })
  })
})
