import { type Binding, type CellValue, type Check, COMPARE_OPS, type CompareOp, type CompareOptions, parseCell, type Rule, UNARY_OPS } from '@pws/shared'
import { describe, expect, it } from 'vitest'
import { evaluateRule, MASK, type Outcome } from './evaluate.js'
import { fromJson, resolveBinding, type Scope } from './scope.js'

const scope = (over: Partial<Scope> = {}): Scope => ({ columns: [], values: {}, shared: {}, env: {}, run: {}, outputs: {}, ...over })
const val = (value: CellValue): Binding => ({ from: 'const', value })
const out: Binding = { from: 'ref', path: 'steps.s.v' }
/** 実測値は工程の出力(JSON)、期待値はセルの値として比べる */
const run = (op: CompareOp, actual: unknown, expected?: CellValue, options?: CompareOptions, to?: CellValue): Outcome =>
  evaluateRule(
    { op, actual: out, ...(expected && (op === 'in' ? { list: [val(expected)] } : { expected: val(expected) })), ...(to && { to: val(to) }), ...(options && { options }) } as Check,
    (b) => resolveBinding(b, scope({ outputs: { s: actual === undefined ? {} : { v: actual } } })),
  )
const text = (v: string): CellValue => ({ k: 'text', v })
const num = (v: string): CellValue => ({ k: 'number', v })
const date = (v: string): CellValue => ({ k: 'date', v })
const bool = (v: boolean): CellValue => ({ k: 'boolean', v })
const NULL: CellValue = { k: 'null' }

describe('一致', () => {
  it.each<[string, unknown, CellValue, CompareOptions | undefined, Outcome['verdict']]>([
    ['文字は完全一致', 'ABC', text('ABC'), undefined, 'PASS'],
    ['大文字小文字を区別', 'abc', text('ABC'), undefined, 'FAIL'],
    ['全角半角を区別', 'ＡＢＣ', text('ABC'), undefined, 'FAIL'],
    ['NFKC を指定すれば同じ', 'ＡＢＣ', text('ABC'), { nfkc: true }, 'PASS'],
    ['前後の空白を区別', 'ABC ', text('ABC'), undefined, 'FAIL'],
    ['trim を指定すれば同じ', 'ABC ', text('ABC'), { trim: true }, 'PASS'],
    ['文字の列は先頭ゼロを区別', '1', text('001'), undefined, 'FAIL'],
    ['文字の期待に数値の実測', 10, text('10'), undefined, 'PASS'],
    ['1.0 と 1 は同じ数値', '1.0', num('1'), undefined, 'PASS'],
    ['画面の桁区切り', '1,200', num('1200'), undefined, 'PASS'],
    ['0.1+0.2 の誤差を隠さない', 0.1 + 0.2, num('0.3'), undefined, 'FAIL'],
    ['許容差の内側', '100.5', num('100'), { tolerance: '0.5' }, 'PASS'],
    ['許容差の外側', '100.51', num('100'), { tolerance: '0.5' }, 'FAIL'],
    ['丸めは指定した場合だけ', '10.5', num('11'), undefined, 'FAIL'],
    ['四捨五入', '10.5', num('11'), { round: { digits: 0, mode: 'halfUp' } }, 'PASS'],
    ['負の四捨五入は0から遠い方', '-10.5', num('-11'), { round: { digits: 0, mode: 'halfUp' } }, 'PASS'],
    ['偶数丸め', '10.5', num('10'), { round: { digits: 0, mode: 'halfEven' } }, 'PASS'],
    ['切捨て', '10.99', num('10'), { round: { digits: 0, mode: 'down' } }, 'PASS'],
    ['切上げ', '10.001', num('11'), { round: { digits: 0, mode: 'up' } }, 'PASS'],
    ['倍精度を超える桁', '12345678901234567890.1', num('12345678901234567890.2'), undefined, 'FAIL'],
    ['指数表記の実測', 1e21, num('1000000000000000000000'), undefined, 'PASS'],
    ['数値として読めない', '十', num('10'), undefined, 'FAIL'],
    ['空文字は数値でない', '', num('0'), undefined, 'FAIL'],
    ['日付', '2027-01-05', date('2027-01-05'), undefined, 'PASS'],
    ['日付の表記の違い', '2027/1/5', date('2027-01-05'), undefined, 'PASS'],
    ['UTCの日時は日本時間の日付にする', '2027-01-04T15:00:00.000Z', date('2027-01-05'), undefined, 'PASS'],
    ['時差のない日時は書かれた日付', '2027-01-05 23:59:59', date('2027-01-05'), undefined, 'PASS'],
    ['日付でない', '20270105', date('2027-01-05'), undefined, 'FAIL'],
    ['真偽値', true, bool(true), undefined, 'PASS'],
    ['1 を true とみなさない', 1, bool(true), undefined, 'FAIL'],
    ['文字の true も真偽値ではない', 'true', bool(true), undefined, 'FAIL'],
    ['NULL と NULL', null, NULL, undefined, 'PASS'],
    ['NULL と空文字は違う', '', NULL, undefined, 'FAIL'],
    ['Oracle向けの指定', '', NULL, { emptyEqualsNull: true }, 'PASS'],
    ['値の期待に NULL', null, text('A'), undefined, 'FAIL'],
    ['空文字どうし', '', text(''), undefined, 'PASS'],
    ['項目がない', undefined, text('A'), undefined, 'ERROR'],
    ['NULL の期待でも項目がなければエラー', undefined, NULL, undefined, 'ERROR'],
    ['期待が未設定なら対象外', 'A', { k: 'unset' }, undefined, 'SKIP'],
    ['期待が未設定なら実測がなくても対象外', undefined, { k: 'unset' }, undefined, 'SKIP'],
    ['期待に入力エラー', '1', parseCell('十個', { type: 'number' }), undefined, 'ERROR'],
    ['配列は比べられない', [1], text('1'), undefined, 'ERROR'],
  ])('%s', (_, actual, expected, options, verdict) => {
    expect(run('eq', actual, expected, options).verdict).toBe(verdict)
    // 不一致は一致の逆。型が合わない・比べられない・対象外は、逆にしても成功にしない
    const ne = run('ne', actual, expected, options)
    const readable = !/読めません/.test(run('eq', actual, expected, options).reason)
    expect(ne.verdict).toBe(verdict === 'PASS' ? 'FAIL' : verdict === 'FAIL' && readable ? 'PASS' : verdict)
  })
})

describe('大小・文字・空', () => {
  it.each<[CompareOp, unknown, CellValue | undefined, Outcome['verdict']]>([
    ['lt', '9', num('10'), 'PASS'], ['lt', '10', num('10'), 'FAIL'], ['lte', '10', num('10'), 'PASS'], ['gt', '10', num('10'), 'FAIL'], ['gte', '10.0', num('10'), 'PASS'],
    ['lt', '2027-01-04', date('2027-01-05'), 'PASS'], ['gt', null, num('1'), 'FAIL'], ['gt', 1, NULL, 'ERROR'], ['gt', true, bool(false), 'ERROR'],
    ['contains', '受注を登録しました', text('登録'), 'PASS'], ['contains', '受注', text('登録'), 'FAIL'], ['notContains', '受注', text('登録'), 'PASS'], ['notContains', null, text('登録'), 'PASS'],
    ['startsWith', 'ORD-001', text('ORD-'), 'PASS'], ['startsWith', 'XORD-', text('ORD-'), 'FAIL'], ['contains', null, text('a'), 'FAIL'],
    ['matches', 'ORD-000123', text('^ORD-\\d{6}$'), 'PASS'], ['matches', 'ORD-12', text('^ORD-\\d{6}$'), 'FAIL'], ['matches', 'a', text('('), 'ERROR'], ['matches', 'aa', text('(a)\\1'), 'ERROR'],
    ['isNull', null, undefined, 'PASS'], ['isNull', '', undefined, 'FAIL'], ['isNull', undefined, undefined, 'ERROR'], ['isNotNull', '', undefined, 'PASS'], ['isNotNull', null, undefined, 'FAIL'],
    ['isEmpty', '', undefined, 'PASS'], ['isEmpty', null, undefined, 'FAIL'], ['isEmpty', [], undefined, 'PASS'], ['isNotEmpty', [1], undefined, 'PASS'], ['isNotEmpty', '', undefined, 'FAIL'],
    ['isBlank', null, undefined, 'PASS'], ['isBlank', '', undefined, 'PASS'], ['isBlank', ' ', undefined, 'FAIL'], ['isNotBlank', 'a', undefined, 'PASS'], ['isNotBlank', null, undefined, 'FAIL'],
  ])('%s: 実測 %j', (op, actual, expected, verdict) => {
    expect(run(op, actual, expected).verdict).toBe(verdict)
  })
  it('範囲は両端を含む', () => {
    const at = (v: unknown, to: CellValue = num('20')) => run('between', v, num('10'), undefined, to).verdict
    expect([at('9.99'), at('10'), at('20'), at('20.01')]).toEqual(['FAIL', 'PASS', 'PASS', 'FAIL'])
    expect(at('10', { k: 'unset' })).toBe('SKIP')
    expect(run('between', '10', num('10')).verdict).toBe('ERROR')
  })
  it('時間のかかる正規表現でも、すぐに終わる', () => {
    const started = performance.now()
    expect(run('matches', `${'a'.repeat(100_000)}!`, text('^(a+)+$')).verdict).toBe('FAIL')
    expect(performance.now() - started).toBeLessThan(2000)
  })
})

describe('すべての組合せ', () => {
  const cells: CellValue[] = [{ k: 'unset' }, NULL, text(''), text('a'), text('1'), num('1'), bool(true), date('2027-01-01'), { k: 'invalid', raw: 'x', reason: 'number' }]
  const actuals: unknown[] = [undefined, null, '', 'a', '1', 1, true, '2027-01-01', [], {}]
  it('どの演算・期待・実測でも、判定と理由を返し、比べられないものを PASS にしない', () => {
    let count = 0
    for (const op of COMPARE_OPS) {
      for (const expected of cells) {
        for (const actual of actuals) {
          const r = run(op, actual, expected, undefined, op === 'between' ? expected : undefined)
          count++
          expect(r.reason).not.toBe('')
          if (UNARY_OPS.has(op)) {
            if (actual === undefined) expect(r.verdict).not.toBe('PASS')
            continue
          }
          if (expected.k === 'unset') expect(r.verdict).toBe('SKIP')
          else if (actual === undefined || expected.k === 'invalid') expect(r.verdict).toBe('ERROR')
          else if (typeof actual === 'object' && actual !== null) expect(r.verdict, `${op} ${JSON.stringify(expected)}`).not.toBe(expected.k === 'null' ? 'SKIP' : 'PASS')
        }
      }
    }
    expect(count).toBe(COMPARE_OPS.length * cells.length * actuals.length)
  })
})

describe('組合せと機密', () => {
  const leaf = (verdict: 'PASS' | 'FAIL' | 'ERROR' | 'SKIP'): Rule =>
    ({ op: 'eq', actual: verdict === 'ERROR' ? { from: 'ref', path: 'steps.x.y' } : val(text('a')), expected: val(verdict === 'SKIP' ? { k: 'unset' } : text(verdict === 'FAIL' ? 'b' : 'a')) })
  const of = (rule: Rule) => evaluateRule(rule, (b) => resolveBinding(b, scope())).verdict
  it.each([
    [['PASS', 'PASS'], 'PASS', 'PASS'], [['PASS', 'FAIL'], 'FAIL', 'PASS'], [['FAIL', 'ERROR'], 'FAIL', 'ERROR'], [['PASS', 'ERROR'], 'ERROR', 'PASS'],
    [['SKIP', 'PASS'], 'PASS', 'PASS'], [['SKIP', 'SKIP'], 'SKIP', 'SKIP'], [[], 'SKIP', 'SKIP'],
  ] as const)('%j → すべて %s・いずれか %s', (list, all, any) => {
    expect(of({ all: list.map(leaf) })).toBe(all)
    expect(of({ any: list.map(leaf) })).toBe(any)
  })
  it('否定は PASS と FAIL だけを入れ替える', () => {
    expect((['PASS', 'FAIL', 'ERROR', 'SKIP'] as const).map((v) => of({ not: leaf(v) }))).toEqual(['FAIL', 'PASS', 'ERROR', 'SKIP'])
  })
  it('機密の値は、理由にも結果にも残さない', () => {
    const s = scope({
      columns: [{ key: 'pw', title: 'pw', role: 'expected', type: 'text', required: false, sensitive: true }], values: { pw: text('s3cret-A') }, outputs: { s: { v: 's3cret-B' } },
    })
    const r = evaluateRule({ op: 'eq', actual: out, expected: { from: 'ref', path: 'expected.pw' } }, (b) => resolveBinding(b, s))
    expect(r).toMatchObject({ verdict: 'FAIL', expected: MASK, actual: MASK })
    expect(JSON.stringify(r)).not.toContain('s3cret')
  })
  it('JSON の値の種類を保つ', () => {
    expect([null, 'a', 1.5, false, [1]].map((v) => fromJson(v).k)).toEqual(['null', 'text', 'number', 'boolean', 'json'])
  })
})
