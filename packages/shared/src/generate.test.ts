import { describe, expect, it } from 'vitest'
import { type CellValue, formatCell, parseCell, UNDECIDED, UNSET, validateCell } from './cell-value.js'
import type { ColumnDef } from './definition.js'
import { candidates, type Factor, type FactorGeneration, generate, type StateGeneration } from './generate.js'

const text = (v: string): CellValue => ({ k: 'text', v })
const col = (key: string, o: Partial<ColumnDef> = {}): ColumnDef => ({ key, title: key.toUpperCase(), role: 'input', type: 'text', required: false, sensitive: false, ...o })
const factor = (column: string, ...values: string[]): Factor => ({ column, levels: values.map((v) => ({ value: text(v) })) })
const make = (o: Partial<FactorGeneration>): FactorGeneration => ({ method: 'all_combinations', base: {}, factors: [], exclusions: [], expectations: [], ignored: [], ...o })
const columns = [col('a'), col('b'), col('c'), col('d'), col('result', { role: 'expected' })]
const rowsOf = (g: FactorGeneration | StateGeneration, seed = 1, defs = columns) => generate(g, defs, seed).cases.map((c) => defs.flatMap((d) => (c.values[d.key] ? [formatCell(c.values[d.key]!)] : [])).join(' '))

describe('候補の値', () => {
  const shown = (...args: Parameters<typeof candidates>) => candidates(...args).map((l) => `${formatCell(l.value) || '未設定'}${l.invalid ? '×' : ''}`)
  it('型と範囲から、境界と同値クラスを出す', () => {
    expect(shown('boundary', col('q', { type: 'number', required: true }), { min: '1', max: '99' })).toEqual(['0×', '1', '2', '98', '99', '100×', '未設定×'])
    expect(shown('boundary', col('q', { type: 'number' }), { min: '-0.5', max: '9999999999999999.99', step: '0.01' })).toEqual(['-0.51×', '-0.50', '-0.49', '9999999999999999.98', '9999999999999999.99', '10000000000000000.00×'])
    expect(shown('equivalence', col('q', { type: 'number' }), { min: '1', max: '99' })).toEqual(['50', '0×', '100×', "'abc×".replace("'", '')])
    expect(shown('boundary', col('d', { type: 'date' }), { min: '2028-02-29', max: '2028-12-31' })).toEqual(['2028-02-28×', '2028-02-29', '2028-03-01', '2028-12-30', '2028-12-31', '2029-01-01×'])
    expect(candidates('boundary', col('t'), { min: '0', max: '3' }).map((l) => (l.value.k === 'text' ? l.value.v.length : -1))).toEqual([0, 1, 2, 3, 4])
    expect(shown('pairwise', col('s', { type: 'select', options: ['甲', '乙'] }))).toEqual(['甲', '乙'])
  })
  it('NULL・空文字と、受け付けない文字種を、長さの範囲の中で出す', () => {
    const levels = candidates('equivalence', col('t'), { min: '1', max: '4', blanks: 'invalid', kinds: ['digit'] })
    const of = (label: string) => levels.find((l) => l.label === label)
    expect(of('半角数字')).toEqual({ value: text('0123'), label: '半角数字' })
    expect(of('半角カナ')).toMatchObject({ value: text('ｱｲｳｴ'), invalid: true })
    expect(of('NULL')).toMatchObject({ value: { k: 'null' }, invalid: true })
    expect(levels.filter((l) => l.value.k === 'text' && l.value.v === '')).toMatchObject([{ invalid: true }])
    for (const l of levels) if (l.label && l.label !== 'NULL' && l.value.k === 'text') expect(l.value.v.length).toBeLessThanOrEqual(5)
    // 絵文字を途中で切らない
    for (const max of ['5', '6', '7', '8', '9']) expect(JSON.stringify(candidates('equivalence', col('t'), { min: '1', max, kinds: ['digit'] }))).not.toMatch(/\\ud[89a-f]/)
    expect(candidates('equivalence', col('n', { type: 'number' }), { min: '1', max: '9', blanks: 'valid' }).filter((l) => l.value.k === 'null')).toHaveLength(1)
  })
})

describe('生成', () => {
  it('境界値は、1列ずつ変えて、ほかは代表値にする。重なる値は1件にする', () => {
    const g = make({ method: 'boundary', base: { b: text('B'), c: text('C') }, factors: [{ column: 'a', levels: [{ value: text('1') }, { value: text('2'), invalid: true }] }, factor('b', 'B', 'X')] })
    expect(rowsOf(g)).toEqual(['1 B C （未確定）', '2 B C （未確定）', '1 X C （未確定）'])
  })
  it('期待値は、条件に当てはまるものだけを入れ、決まらないものは未確定とする', () => {
    const g = make({ factors: [factor('a', '1', '2', '3')], expectations: [{ when: [{ column: 'a', values: [text('1')] }], set: { result: text('OK') } }, { when: [{ column: 'a', values: [text('1'), text('2')] }], set: { result: text('NG') } }] })
    const { cases } = generate(g, columns, 1)
    expect(cases.map((c) => [formatCell(c.values.result!), c.undecided])).toEqual([['OK', false], ['NG', false], ['（未確定）', true]])
    expect(validateCell(cases[2]!.values.result!, { type: 'text' })).toBe('undecided')
    expect(parseCell(formatCell(UNDECIDED), { type: 'text' })).toEqual(UNDECIDED)
    expect(generate({ ...g, ignored: ['result'] }, columns, 1).cases.every((c) => !c.undecided && !c.values.result)).toBe(true)
  })
  it('全組合せから、理由のある除外だけを除き、件数を残す。受け付けない値は1つずつ試す', () => {
    const g = make({
      factors: [{ column: 'a', levels: [{ value: text('1') }, { value: text('2') }, { value: text('9'), invalid: true }] }, { column: 'b', levels: [{ value: text('x') }, { value: text('y') }, { value: UNSET, invalid: true }] }],
      exclusions: [{ when: [{ column: 'a', values: [text('2')] }, { column: 'b', values: [text('y')] }], reason: '2とyは同時に選べない' }], ignored: ['result'],
    })
    expect(rowsOf(g)).toEqual(['1 x', '1 y', '2 x', '9 x', '1'])
    expect(generate(g, columns, 1).excluded).toEqual([{ reason: '2とyは同時に選べない', count: 1 }])
    expect(() => generate({ ...g, exclusions: [{ ...g.exclusions[0]!, reason: ' ' }] }, columns, 1)).toThrow('理由')
  })
  it('多すぎる組合せは、作らずに件数を示す', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => String(i))
    expect(() => generate(make({ factors: [factor('a', ...many(80)), factor('b', ...many(80))] }), columns, 1)).toThrow('6,400件')
    expect(generate(make({ factors: [factor('a', ...many(50)), factor('b', ...many(100))] }), columns, 1).cases).toHaveLength(5000)
    expect(() => generate(make({ factors: ['a', 'b', 'c', 'd'].map((c) => factor(c, ...many(50))) }), columns, 1)).toThrow('多すぎます')
  })
  it('デシジョンテーブルは規則ごとに1件を作り、漏れと食い違いを示す', () => {
    const rule = (when: Record<string, string[]>, result: string) => ({ when: Object.entries(when).map(([column, v]) => ({ column, values: v.map(text) })), set: { result: text(result) } })
    const g = make({ method: 'decision_table', factors: [factor('a', '1', '2', '3'), factor('b', 'x', 'y')], expectations: [rule({ a: ['1'] }, 'OK'), rule({ a: ['1', '2'], b: ['y'] }, 'NG'), rule({ a: ['7'] }, '？')] })
    const r = generate(g, columns, 1)
    expect(rowsOf(g)).toEqual(['1 x OK', '2 y NG'])
    expect(r.notes).toEqual(['規則1と規則2が重なり、期待値が違います（例: A=1 / B=y）。先の規則を使います', '規則3に当てはまる組合せがありません', 'どの規則にも当てはまらない組合せが3件あります（例: A=2 / B=x）'])
    expect(rowsOf({ ...g, gaps: true }).slice(2)).toEqual(['2 x （未確定）', '3 x （未確定）', '3 y （未確定）'])
  })
  it('状態遷移は、1回ずつと2回続けて、定義のない組を作る', () => {
    const t = (from: string, event: string, to: string) => ({ from, event, to })
    const g: StateGeneration = { method: 'state_transition', base: {}, expectations: [], ignored: [], length: 1, columns: { from: 'a', event: 'b', next: 'c', to: 'result' }, transitions: [t('未承認', '承認', '承認済'), t('承認済', '取消', '未承認')] }
    expect(rowsOf(g)).toEqual(['未承認 承認 承認済', '承認済 取消 未承認'])
    expect(rowsOf({ ...g, length: 2 })).toEqual(['未承認 承認 取消 未承認', '承認済 取消 承認 承認済'])
    expect(rowsOf({ ...g, undefined: true }).slice(2)).toEqual(['未承認 取消 （未確定）', '承認済 承認 （未確定）'])
    expect(() => generate({ ...g, transitions: [...g.transitions, t('未承認', '承認', '却下')] }, columns, 1)).toThrow('2つ定義')
  })
})

describe('ペアワイズ', () => {
  const keys = ['a', 'b', 'c', 'd']
  const g = make({ method: 'pairwise', ignored: ['result'], factors: keys.map((k) => factor(k, '1', '2', '3')) })
  const pairs = (cases: { values: Record<string, CellValue> }[]) => new Set(cases.flatMap((c) => keys.flatMap((x, i) => keys.slice(i + 1).map((y) => `${x}${formatCell(c.values[x]!)}${y}${formatCell(c.values[y]!)}`))))
  it('全ての2因子の組を含み、全組合せよりずっと少ない。種が同じなら同じ結果になる', () => {
    for (const seed of [0, 1, 7, 99]) {
      const { cases } = generate(g, columns, seed)
      expect(pairs(cases).size).toBe(6 * 9)
      expect(cases.length).toBeLessThanOrEqual(13)
      expect(generate(g, columns, seed).cases).toEqual(cases)
    }
  })
  it('除外に当たるケースを作らず、作れない組だけを一覧にする', () => {
    const when = (o: Record<string, string>) => Object.entries(o).map(([column, v]) => ({ column, values: [text(v)] }))
    // a=1 なら b=1、b=1 なら c=1。このため a=1 と c=2・3 の組も、間接的に作れない
    const not = (x: string, v: string, y: string, ...ws: string[]) => ws.map((w) => ({ when: when({ [x]: v, [y]: w }), reason: '業務上ありえない' }))
    const limited = { ...g, exclusions: [...not('a', '1', 'b', '2', '3'), ...not('b', '1', 'c', '2', '3')] }
    const r = generate(limited, columns, 3)
    expect(r.infeasible.toSorted()).toEqual(['A=1 と B=2', 'A=1 と B=3', 'A=1 と C=2', 'A=1 と C=3', 'B=1 と C=2', 'B=1 と C=3'])
    expect(pairs(r.cases).size).toBe(6 * 9 - 6)
    for (const c of r.cases) expect(limited.exclusions.some((e) => e.when.every((w) => formatCell(c.values[w.column]!) === formatCell(w.values[0]!)))).toBe(false)
  })
  it('20列×5値でも、すぐに終わる', () => {
    const defs = Array.from({ length: 20 }, (_, i) => col(`f${i}`))
    const big = make({ method: 'pairwise', factors: defs.map((d) => factor(d.key, '1', '2', '3', '4', '5')) })
    const start = Date.now()
    const { cases } = generate(big, defs, 1)
    expect(Date.now() - start).toBeLessThan(3000)
    expect(cases.length).toBeLessThan(75)
  })
})

describe('レビューで見つかった誤り', () => {
  it('機密の列の値を、ケースの名前に出さない', () => {
    const defs = [col('a', { sensitive: true }), col('b'), col('f', { sensitive: true }), col('e'), col('n'), col('t', { role: 'expected' })]
    const names = (g: FactorGeneration | StateGeneration): string => generate(g, defs, 1).cases.map((c) => c.name).join('|')
    const shown = names(make({ factors: [factor('a', 'Himitsu-1', 'Himitsu-2'), factor('b', 'X')] }))
    expect(shown).not.toContain('Himitsu')
    expect(shown).toContain('A=値2')
    const g0 = { method: 'state_transition', base: {}, expectations: [], ignored: [], length: 2, transitions: [{ from: 'Himitsu-1', event: 'x', to: 'B' }], columns: { from: 'f', event: 'e', next: 'n', to: 't' } } as unknown as StateGeneration
    const g = generate(g0, defs, 1)
    expect(JSON.stringify([g.cases.map((c) => c.name), g.notes])).not.toContain('Himitsu')
    const more = generate({ ...g0, transitions: [{ from: 'Himitsu-1', event: 'x', to: 'B' }, { from: 'Himitsu-2', event: 'y', to: 'C' }], length: 1 }, defs, 1)
    expect(more.notes).toHaveLength(2)
    expect(more.notes.join()).not.toContain('Himitsu')
    // 前後につながらない遷移があることを知らせる
    expect(g.notes.join()).toContain('1件')
  })
  it('狭い範囲では、下限+1 なども範囲外として扱う', () => {
    const levels = candidates('boundary', col('q', { type: 'number' }), { min: '5', max: '5' })
    expect(levels.filter((l) => !l.invalid).map((l) => formatCell(l.value)).filter((v) => v !== '')).toEqual(['5'])
  })
})
