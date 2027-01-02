import { describe, expect, it } from 'vitest'
import type { Definition, StepDef } from './definition.js'
import type { StepStatus } from './execution-state.js'
import { ancestorsOf, decide, edgesOf, expand, normalizeSteps, type Procedure } from './graph.js'

const step = (key: string, more: Partial<StepDef> = {}): StepDef => ({ key, name: key, kind: 'verify', assertions: [], ...more }) as StepDef
const ref = (path: string) => ({ from: 'ref', path }) as const
const column = (key: string, o = {}) => ({ key, title: key, role: 'input', type: 'text', required: false, sensitive: false, ...o }) as const

describe('依存', () => {
  it('省略すると直前の工程に続き、空なら最初から始まる', () => {
    expect([...edgesOf([step('a'), step('b'), step('c', { after: [] })]).values()]).toEqual([[], [{ key: 'a' }], []])
  })
  it('意味の変わらない指定を省く', () => {
    const plain = [step('a'), step('b'), step('c', { after: [{ key: 'a' }], day: 1 })]
    expect(normalizeSteps([step('a', { after: [], day: 0 }), step('b', { after: [{ key: 'a' }] }), step('c', { after: [{ key: 'a' }], day: 1 })])).toEqual(plain)
    expect(normalizeSteps([step('a'), step('b', { after: [] })])[1]!.after).toEqual([])
  })
  it('必ず先に終わる工程だけを挙げ、並列する工程を含めない', () => {
    const { ancestors, cycle } = ancestorsOf([step('a'), step('b'), step('c', { after: [{ key: 'a' }] }), step('d', { after: [{ key: 'b' }, { key: 'c' }] })])
    expect(cycle).toEqual([])
    expect([...ancestors.get('c')!]).toEqual(['a'])
    expect([...ancestors.get('d')!].sort()).toEqual(['a', 'b', 'c'])
  })
  it('循環を見つける', () => {
    expect(ancestorsOf([step('a'), step('b', { after: [{ key: 'c' }] }), step('c')]).cycle).toEqual(['b', 'c'])
  })
  it.each<[string, [StepStatus, string?, string?][], 'start' | 'skip' | undefined]>([
    ['前工程が完了', [['COMPLETED']], 'start'], ['片方が実行中', [['COMPLETED'], ['RUNNING']], undefined], ['片方がエラー', [['COMPLETED'], ['ERROR']], undefined],
    ['選ばれた枝', [['COMPLETED', 'x', 'x']], 'start'], ['選ばれない枝', [['COMPLETED', 'y', 'x']], 'skip'],
    ['片方だけ対象外の合流', [['SKIPPED'], ['COMPLETED']], 'start'], ['すべて対象外の合流', [['SKIPPED'], ['COMPLETED', 'y', 'x']], 'skip'],
    ['対象外だが、もう片方が未定', [['SKIPPED'], ['WAITING']], undefined],
  ])('%s', (_, from, expected) => {
    const edges = from.map(([, , branch], i) => ({ key: String(i), ...(branch && { branch }) }))
    expect(decide(edges, (k) => ({ status: from[Number(k)]![0], branch: from[Number(k)]![1] }))).toBe(expected)
  })
})

describe('共通手順の展開', () => {
  const ship: Definition = {
    columns: [column('orderId', { required: true }), column('pin', { sensitive: true })],
    steps: [
      step('entry', { kind: 'operation', operationId: 'op', inputs: { id: ref('input.orderId'), pin: ref('input.pin') } } as Partial<StepDef>),
      step('out', { kind: 'set_variable', set: [{ name: 'shipId', value: ref('steps.entry.shipId') }] } as Partial<StepDef>),
    ],
  }
  const call = (key: string, more = {}): StepDef => step(key, { kind: 'procedure', procedureId: 'P', inputs: { orderId: ref('steps.order.orderId'), pin: ref('input.pin') }, ...more } as Partial<StepDef>)
  const procedures = new Map<string, Procedure>([['P', { name: '出荷', definition: ship }]])

  it('参照と依存を呼び出し元に合わせ、日数を足す', () => {
    const { definition, issues } = expand({ columns: [], steps: [step('order'), call('ship', { day: 1 }), step('after')] }, procedures)
    expect(issues).toEqual([])
    expect(definition.steps.map((s) => [s.key, s.after?.map((e) => e.key), s.day])).toEqual([
      ['order', undefined, undefined], ['ship/entry', ['order'], 1], ['ship/out', ['ship/entry'], 1], ['ship', ['ship/entry', 'ship/out'], 1], ['after', ['ship'], undefined],
    ])
    expect(definition.steps[1]).toMatchObject({ inputs: { id: ref('steps.order.orderId'), pin: { ...ref('input.pin'), sensitive: true } } })
    expect(definition.steps[2]).toMatchObject({ set: [{ name: 'ship/shipId', value: ref('steps.ship/entry.shipId') }] })
  })
  it('入れ子を展開し、同じ共通手順を2回呼んでも混ざらない', () => {
    const outer: Procedure = { name: '外', definition: { columns: [column('o')], steps: [step('in', { kind: 'procedure', procedureId: 'P', inputs: { orderId: ref('input.o') } } as Partial<StepDef>), step('pick', { kind: 'set_variable', set: [{ name: 'x', value: ref('steps.in.shipId') }] } as Partial<StepDef>)] } }
    const { definition, issues } = expand({ columns: [], steps: ['a', 'b'].map((k) => step(k, { kind: 'procedure', procedureId: 'O', inputs: { o: ref(`input.${k}`) } } as Partial<StepDef>)) }, new Map([...procedures, ['O', outer]]))
    expect(issues).toEqual([])
    expect(definition.steps.find((s) => s.key === 'b/in/entry')).toMatchObject({ inputs: { id: ref('input.b') }, after: [{ key: 'a' }] })
    expect(definition.steps.find((s) => s.key === 'a/pick')).toMatchObject({ set: [{ name: 'a/x', value: ref('steps.a/in.shipId') }] })
  })
  it('自分自身の呼び出し、必須の入力の不足、見つからない共通手順を示す', () => {
    const loop = new Map<string, Procedure>([['P', { name: '出荷', definition: { columns: [], steps: [call('again')] } }]])
    expect(expand({ columns: [], steps: [call('ship')] }, loop).issues[0]!.message).toContain('自分自身')
    expect(expand({ columns: [], steps: [call('ship', { inputs: {} })] }, procedures).issues[0]!.message).toContain('orderId')
    expect(expand({ columns: [], steps: [call('ship')] }, new Map()).issues[0]!.message).toContain('見つかりません')
  })
  it('入れ子の掛け算で工程が増えすぎるときは、組み立てる前に止める', () => {
    const nest = (to: string): Procedure => ({ name: to, definition: { columns: [], steps: Array.from({ length: 100 }, (_, i) => step(`s${i}`, { kind: 'procedure', procedureId: to, inputs: {} } as Partial<StepDef>)) } })
    const many = new Map([['A', nest('B')], ['B', nest('C')], ['C', nest('D')], ['D', { name: 'D', definition: { columns: [], steps: [step('x')] } }]])
    const started = Date.now()
    const r = expand({ columns: [], steps: [step('top', { kind: 'procedure', procedureId: 'A', inputs: {} } as Partial<StepDef>)] }, many)
    expect([r.tooLarge, r.issues.map((i) => i.message)]).toEqual([true, ['共通手順を展開すると、工程が500件を超えます']])
    expect(Date.now() - started).toBeLessThan(1000)
  })
  it('機密の入力に固定値を渡せない。入れ子を通しても同じ', () => {
    const fixed = { from: 'const', value: { k: 'text', v: 'hunter2' } } as const
    expect(expand({ columns: [], steps: [call('ship', { inputs: { orderId: ref('input.o'), pin: fixed } })] }, procedures).issues).toEqual([{ key: 'ship', exposed: true, message: expect.stringContaining('機密の入力') }])
    const outer: Procedure = { name: '外', definition: { columns: [column('p')], steps: [call('in', { inputs: { orderId: ref('input.p'), pin: ref('input.p') } })] } }
    expect(expand({ columns: [], steps: [step('a', { kind: 'procedure', procedureId: 'O', inputs: { p: fixed } } as Partial<StepDef>)] }, new Map([...procedures, ['O', outer]])).issues.map((i) => i.key)).toEqual(['a'])
  })
  it('共通手順がなければ、元の定義をそのまま返す', () => {
    const def: Definition = { columns: [], steps: [step('a'), step('b')] }
    expect(expand(def, procedures).definition).toBe(def)
  })
})
