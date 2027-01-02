import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { jobs } from './harness.js'
import { check, column, constant, createScenarioWorld, eq, ref, type ScenarioWorld, text } from './scenario-fixture.js'

let w: ScenarioWorld
beforeAll(async () => { w = await createScenarioWorld() })
afterAll(() => w.close())
beforeEach(() => { jobs.length = 0; w.api.received.length = 0; w.api.hooks.handle = undefined })
const submitted = (): string[] => w.api.received.filter((r) => r.method === 'POST' && r.path.endsWith('/runs')).map((r) => r.body.customer)
const errors = (r: { body: { error?: { issues?: { path: string; message: string }[] }; issues?: { path: string; message: string }[] } }) => JSON.stringify(r.body)

describe('分岐・並列・合流', () => {
  const branching = (order: (key: string, customer: object, more?: object) => object) => [
    { key: 'split', name: '種別', kind: 'branch', assertions: [], cases: [{ branch: 'large', when: eq('input.size', constant(text('大'))) }], otherwise: 'normal' },
    order('big', constant(text('BIG')), { after: [{ key: 'split', branch: 'large' }] }),
    order('approve', constant(text('APPROVE'))),
    order('small', constant(text('SMALL')), { after: [{ key: 'split', branch: 'normal' }] }),
    { key: 'join', name: '合流', kind: 'verify', after: [{ key: 'approve' }, { key: 'small' }], assertions: [check('必ず確かめる', eq('input.size', ref('input.size')))] },
  ]
  it('選ばれた枝だけを実行し、合流の後へ進む', async () => {
    const s = await w.setup()
    const spec = await s.spec('scenario', [column('size')], branching(s.order))
    expect(spec.first.status, errors(spec.first)).toBe(200)
    const [a, b] = [await spec.addCase({ size: text('大') }), await spec.addCase({ size: text('小') })]
    await spec.run([a, b])
    await w.drain()
    expect(await spec.statuses(a)).toEqual({ split: 'COMPLETED', big: 'COMPLETED', approve: 'COMPLETED', small: 'SKIPPED', join: 'COMPLETED' })
    expect(await spec.statuses(b)).toEqual({ split: 'COMPLETED', big: 'SKIPPED', approve: 'SKIPPED', small: 'COMPLETED', join: 'COMPLETED' })
    expect(submitted().sort()).toEqual(['APPROVE', 'BIG', 'SMALL'])
    expect(await spec.state(a)).toMatchObject({ latest: 'PASS', status: 'COMPLETED' })
    const at = await spec.attempt(a)
    expect(at.steps[0].output).toMatchObject({ branch: 'large' })
    expect(at.steps[3].reason).toContain('対象外')
  })
  it('並列の工程を同時に進め、両方が終わってから合流する', async () => {
    const s = await w.setup()
    const spec = await s.spec('scenario', [], [s.order('a', constant(text('A')), { after: [] }), s.order('b', constant(text('B')), { after: [] }), { key: 'join', name: '合流', kind: 'verify', after: [{ key: 'a' }, { key: 'b' }], assertions: [check('両方', { all: [eq('steps.a.orderId', constant(text('O-A'))), eq('steps.b.orderId', constant(text('O-B')))] })] }])
    const c = await spec.addCase({})
    await spec.run([c])
    let hold = true
    const original = w.api.behaviour.run
    w.api.behaviour.run = (id, p) => (hold && p.customer === 'B' ? undefined : original(id, p))
    await w.drain(async () => (await spec.statuses(c)).a === 'COMPLETED')
    expect(await spec.statuses(c)).toEqual({ a: 'COMPLETED', b: 'RUNNING', join: 'BLOCKED' })
    hold = false
    await w.drain()
    w.api.behaviour.run = original
    expect(await spec.state(c)).toMatchObject({ latest: 'PASS', status: 'COMPLETED' })
  })
  it('片方の枝がエラーでも、もう片方は最後まで進め、合流の先は始めない。やり直せば続きから進む', async () => {
    const s = await w.setup()
    const spec = await s.spec('scenario', [], [s.order('a', constant(text('CRASH')), { after: [] }), s.order('b', constant(text('B')), { after: [] }), s.order('b2', constant(text('B2'))), s.order('join', constant(text('J')), { after: [{ key: 'a' }, { key: 'b2' }] })])
    const c = await spec.addCase({})
    await spec.run([c])
    await w.drain()
    expect(await spec.statuses(c)).toEqual({ a: 'ERROR', b: 'COMPLETED', b2: 'COMPLETED', join: 'BLOCKED' })
    expect(await spec.state(c)).toMatchObject({ latest: 'ERROR', status: 'ERROR' })
    const original = w.api.behaviour.run
    w.api.behaviour.run = (id, p) => original(id, p.customer === 'CRASH' ? { customer: 'FIXED' } : p)
    expect((await s.act((await spec.attempt(c)).steps[0].id, 'retry', { confirmedNotExecuted: true })).status).toBe(204)
    await w.drain()
    w.api.behaviour.run = original
    expect(await spec.statuses(c)).toEqual({ a: 'COMPLETED', b: 'COMPLETED', b2: 'COMPLETED', join: 'COMPLETED' })
    expect(submitted().filter((x) => x === 'B')).toHaveLength(1)
  })
  it('条件を判定できないときは、枝を選ばずエラーにする', async () => {
    const s = await w.setup()
    const spec = await s.spec('scenario', [], [s.order('a', constant(text('A'))), { key: 'split', name: '分岐', kind: 'branch', assertions: [], cases: [{ branch: 'x', when: eq('steps.a.nothing', constant(text('1'))) }], otherwise: 'y' }, s.order('next', constant(text('N')), { after: [{ key: 'split', branch: 'y' }] })])
    const c = await spec.addCase({})
    await spec.run([c])
    await w.drain()
    expect(await spec.statuses(c)).toEqual({ a: 'COMPLETED', split: 'ERROR', next: 'BLOCKED' })
  })
  it('進まない枝の入力の不足は警告にとどめ、進んだケースだけをエラーにする', async () => {
    const s = await w.setup()
    const spec = await s.spec('scenario', [column('size'), column('who')], [
      { key: 'split', name: '種別', kind: 'branch', assertions: [], cases: [{ branch: 'large', when: eq('input.size', constant(text('大'))) }], otherwise: 'normal' },
      s.order('big', ref('input.who'), { after: [{ key: 'split', branch: 'large' }] }),
    ])
    const [a, b] = [await spec.addCase({ size: text('小') }), await spec.addCase({ size: text('大') })]
    const checked = (await s.p.viewer.post(`${spec.base}/check`, { environmentId: s.envId, caseIds: [a, b] })).body
    expect(checked.runnable).toBe(2)
    expect(checked.cases[0].findings[0]).toMatchObject({ level: 'warning', at: 'big' })
    await spec.run([a, b])
    await w.drain()
    expect((await spec.state(a)).status).toBe('COMPLETED')
    expect(await spec.statuses(b)).toEqual({ split: 'COMPLETED', big: 'ERROR' })
  })
})

describe('保存時の検査', () => {
  it('並列する工程の参照、循環、ない枝、変数の競合、日の逆転を拒否する', async () => {
    const s = await w.setup()
    const spec = await s.spec('scenario', [], [s.order('a', constant(text('A')))])
    const a = s.order('a', constant(text('A')))
    const set = (key: string, more = {}) => ({ key, name: key, kind: 'set_variable', assertions: [], set: [{ name: 'x', value: constant(text('1')) }], ...more })
    const cases: [object[], string][] = [
      [[a, s.order('b', constant(text('B')), { after: [] }), s.order('c', ref('steps.a.orderId'), { after: [{ key: 'b' }] })], '工程 a は、この工程より前にありません'],
      [[{ ...a, after: [{ key: 'b' }] }, s.order('b', constant(text('B')))], '循環'],
      [[a, s.order('b', constant(text('B')), { after: [{ key: 'a', branch: 'x' }] })], '枝 x がありません'],
      [[a, s.order('b', constant(text('B')), { after: [{ key: 'zzz' }] })], '前の工程 zzz がありません'],
      [[set('p', { after: [] }), set('q', { after: [] })], '一度だけ'],
      [[set('p'), s.order('b', ref('run.x'), { after: [] })], '変数 x は、この工程より前で設定されていません'],
      [[{ ...a, day: 2 }, s.order('b', constant(text('B')), { day: 1 })], '前の営業日'],
    ]
    for (const [steps, message] of cases) {
      const r = await spec.save({ steps })
      expect([r.status, errors(r)]).toEqual([400, expect.stringContaining(message)])
    }
    const integration = await s.spec('integration', [], [{ ...a, day: 1 }])
    expect(integration.first.status).toBe(400)
  })
  it('依存と営業日を保存した形で読み戻し、直前に続くだけの指定は省く', async () => {
    const s = await w.setup()
    const steps = [s.order('a', constant(text('A'))), s.order('b', constant(text('B')), { after: [] }), s.order('c', constant(text('C')), { after: [{ key: 'a' }, { key: 'b' }], day: 1 })]
    const spec = await s.spec('scenario', [], [steps[0]!, steps[1]!, steps[2]!, s.order('d', constant(text('D')), { after: [{ key: 'c' }], day: 1 })])
    expect((await s.p.viewer.get(spec.base)).body.steps).toEqual([...steps, s.order('d', constant(text('D')), { day: 1 })])
  })
})

describe('共通手順', () => {
  const procedure = (s: Awaited<ReturnType<ScenarioWorld['setup']>>, prefix = 'S') =>
    s.spec('procedure', [column('who', { required: true })], [s.order('entry', ref('input.who'), { assertions: [check('登録', eq('steps.entry.status', constant(text('OK'))))] }), { key: 'out', name: '結果', kind: 'set_variable', assertions: [], set: [{ name: 'orderNo', value: ref('steps.entry.orderId') }, { name: 'mark', value: constant(text(prefix)) }] }])
  const call = (key: string, procedureId: string, who: object, more = {}) => ({ key, name: key, kind: 'procedure', procedureId, inputs: { who }, assertions: [], ...more })

  it('入力を渡して中の工程を実行し、変数だけを外で使える', async () => {
    const s = await w.setup()
    const proc = await procedure(s)
    const spec = await s.spec('scenario', [column('who')], [call('one', proc.id, ref('input.who')), call('two', proc.id, ref('steps.one.orderNo')), { key: 'last', name: '確認', kind: 'verify', assertions: [check('引継ぎ', eq('steps.two.orderNo', constant(text('O-O-Z'))))] }])
    expect(spec.first.status, errors(spec.first)).toBe(200)
    const c = await spec.addCase({ who: text('Z') })
    await spec.run([c])
    await w.drain()
    expect(submitted()).toEqual(['Z', 'O-Z'])
    expect(await spec.state(c)).toMatchObject({ latest: 'PASS', stale: false })
    const at = await spec.attempt(c)
    expect(at.steps.map((x: { key: string }) => x.key)).toEqual(['one/entry', 'one/out', 'one', 'two/entry', 'two/out', 'two', 'last'])
    expect(at.steps[2].output).toEqual({ orderNo: 'O-Z', mark: 'S' })
  })
  it('変更すると呼び出す側も「編集前」になり、動いている実行は始めた時の手順で進む', async () => {
    const s = await w.setup()
    const proc = await procedure(s)
    const outer = await s.spec('procedure', [], [call('in', proc.id, constant(text('I')))])
    const spec = await s.spec('scenario', [], [s.order('first', constant(text('F'))), call('sub', outer.id, constant(text('x')), { inputs: {} })])
    const c = await spec.addCase({})
    await spec.run([c])
    await w.drain(async () => (await spec.statuses(c)).first === 'COMPLETED')
    expect((await proc.save({ steps: [s.order('entry', constant(text('CHANGED')))] })).status).toBe(200)
    await w.drain()
    expect(submitted()).toEqual(['F', 'I'])
    expect(await spec.state(c)).toMatchObject({ status: 'COMPLETED', stale: true })
    expect((await s.p.viewer.get(`${proc.base}/usages`)).body.items.map((u: { id: string; indirect: boolean }) => [u.id, u.indirect]).sort()).toEqual([[outer.id, false], [spec.id, true]].sort())
    expect((await s.p.outsider.get(`${proc.base}/usages`)).status).toBe(404)
    const view = (await s.p.viewer.get(proc.base)).body
    expect((await s.p.designer.patch(proc.base, view.version, { archived: true })).status).toBe(409)
  })
  it('循環する呼び出しと、外から中の工程を参照することを拒否する', async () => {
    const s = await w.setup()
    const a = await procedure(s)
    const b = await s.spec('procedure', [], [call('x', a.id, constant(text('1')))])
    const loop = await a.save({ steps: [call('y', b.id, constant(text('1')), { inputs: {} })] })
    expect([loop.status, errors(loop)]).toEqual([400, expect.stringContaining('自分自身')])
    const self = await a.save({ steps: [call('y', a.id, constant(text('1')))] })
    expect(self.status).toBe(400)
    const peek = await s.spec('scenario', [], [call('one', a.id, constant(text('1'))), s.order('n', ref('steps.one/entry.orderId'))])
    expect(peek.first.status).toBe(400)
  })
  it('必須の入力が割り当てられていなければ、実行前に示す', async () => {
    const s = await w.setup()
    const proc = await procedure(s)
    const spec = await s.spec('scenario', [], [call('one', proc.id, constant(text('1')), { inputs: {} })])
    expect(spec.first.status).toBe(200)
    const c = await spec.addCase({})
    const r = await spec.run([c])
    expect([r.status, errors(r)]).toEqual([400, expect.stringContaining('割り当てられていません')])
  })
  it('入力を後から機密に変えるとき、固定値を渡している仕様があれば断る', async () => {
    const s = await w.setup()
    const steps = [s.order('entry', ref('input.pw'))]
    const proc = await s.spec('procedure', [column('pw')], steps)
    const user = await s.spec('scenario', [column('mine', { sensitive: true })], [{ key: 'one', name: 'one', kind: 'procedure', procedureId: proc.id, inputs: { pw: constant(text('himitsu-888')) }, assertions: [] }])
    const secret = { columns: [column('pw', { sensitive: true })], steps }
    const refused = await proc.save(secret)
    expect([refused.status, refused.body.error.message]).toEqual([400, expect.stringContaining('固定値')])
    expect((await user.save({ steps: [{ key: 'one', name: 'one', kind: 'procedure', procedureId: proc.id, inputs: { pw: ref('input.mine') }, assertions: [] }] })).status).toBe(200)
    expect((await proc.save(secret)).status).toBe(200)
  })
  it('機密の入力に渡した値を、結果に残さない', async () => {
    const s = await w.setup()
    const proc = await s.spec('procedure', [column('pw', { sensitive: true })], [s.order('entry', constant(text('A')), { inputs: { customer: constant(text('CRASH')), password: ref('input.pw') } })])
    const spec = await s.spec('scenario', [column('plain')], [{ key: 'one', name: 'one', kind: 'procedure', procedureId: proc.id, inputs: { pw: ref('input.plain') }, assertions: [] }])
    const c = await spec.addCase({ plain: text('himitsu-999') })
    await spec.run([c])
    await w.drain()
    const at = await spec.attempt(c)
    expect(at.steps[0].status).toBe('ERROR')
    expect(JSON.stringify(at.steps)).not.toContain('himitsu-999')
  })
})
