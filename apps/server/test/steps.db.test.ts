import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { addOrderOperations, type FakeEngine, startFakeEngine } from './fake-engine.js'
import { createHarness, createTestDb, type Harness, type TestDb } from './harness.js'

let t: TestDb
let h: Harness
let engine: FakeEngine
beforeAll(async () => {
  t = await createTestDb()
  h = createHarness(t)
  engine = await startFakeEngine()
  addOrderOperations(engine)
})
afterAll(async () => { await engine.close(); await t.drop() })

const text = (v: string) => ({ k: 'text', v })
const ref = (path: string) => ({ from: 'ref', path })
const constant = (v: string) => ({ from: 'const', value: text(v) })
const eq = (actual: string, expected: object) => ({ name: '確認', enabled: true, rule: { op: 'eq', actual: ref(actual), expected } })
const columns = [
  { key: 'customer', title: '得意先', role: 'input', type: 'text', required: false, sensitive: false }, { key: 'qty', title: '数量', role: 'input', type: 'number', required: false, sensitive: false },
  { key: 'password', title: 'パスワード', role: 'input', type: 'text', required: false, sensitive: true }, { key: 'message', title: '期待メッセージ', role: 'expected', type: 'text', required: false, sensitive: false },
]
const setup = async () => {
  const p = await h.project()
  const systemId = (await p.admin.post(`${p.base}/systems`, { code: 'sales', name: '販売管理' })).body.id as string
  const envId = (await p.admin.post(`${p.base}/environments`, { name: 'ST' })).body.id as string
  const endpoint = `${p.base}/environments/${envId}/endpoints/${systemId}`
  const setEndpoint = (version: number, o = {}) => p.admin.put(endpoint, { apiBaseUrl: engine.url, maxConcurrency: 2, allowSensitive: false, enabled: true, ...o }, version)
  await setEndpoint(0)
  expect((await p.designer.post(`${endpoint}/sync`)).status).toBe(200)
  const ops = (await p.viewer.get(`${p.base}/operations`)).body.items as { id: string; externalId: string }[]
  const op = (id: string): string => ops.find((o) => o.externalId === id)!.id
  const specId = (await p.designer.post(`${p.base}/specs`, { kind: 'integration', folderId: null, code: 'IT-01', name: '受注登録' })).body.id as string
  const base = `${p.base}/specs/${specId}`
  const steps = [
    {
      key: 'order', name: '受注登録', kind: 'operation', operationId: op('order-create'), inputs: { customer: ref('input.customer'), qty: ref('input.qty') },
      assertions: [eq('steps.order.message', ref('expected.message'))],
    },
    { key: 'db', name: 'DB確認', kind: 'operation', operationId: op('orders'), inputs: { orderId: ref('steps.order.orderId') }, assertions: [eq('steps.db.rowCount', { from: 'const', value: { k: 'number', v: '1' } })] },
  ]
  const save = (body: object, version: number) => p.designer.put(`${base}/definition`, { columns, steps, ...body }, version)
  const addCase = async (values: object): Promise<string> => {
    const id = randomUUID()
    expect((await p.designer.batch(`${base}/cases/batchUpdate`, { creates: [{ id, afterId: null, values }] })).status).toBe(200)
    return id
  }
  const check = async (...caseIds: string[]) => (await p.viewer.post(`${base}/check`, { environmentId: envId, caseIds })).body
  return { p, envId, setEndpoint, op, base, steps, save, addCase, check }
}

describe('手順の保存', () => {
  it('手順と検証を順序どおりに保存し、入れ替えられる', async () => {
    const { p, base, steps, save } = await setup()
    expect((await save({}, 1)).status).toBe(200)
    expect((await p.viewer.get(base)).body.steps).toEqual(steps)
    const verify = { key: 'last', name: 'まとめ', kind: 'verify', assertions: [{ name: 'いずれか', enabled: false, rule: { any: [{ op: 'isNull', actual: ref('steps.order.message') }, { not: { op: 'isNull', actual: ref('steps.order.status') } }] } }] }
    const variable = { key: 'v', name: '変数', kind: 'set_variable', assertions: [], set: [{ name: 'code', value: ref('run.id') }] }
    const next = [variable, steps[0]!, verify]
    expect((await save({ steps: next }, 2)).status).toBe(200)
    expect((await p.viewer.get(base)).body.steps).toEqual(next)
  })
  it('誤った参照・重複・正規表現を、場所を示して拒否する', async () => {
    const { steps, save } = await setup()
    const [order, db] = steps as [object, object]
    const paths = async (list: object[]): Promise<string[]> => (await save({ steps: list }, 1)).body.error.issues.map((i: { path: string }) => i.path)
    expect(await paths([db, order])).toEqual(['steps.0.inputs.orderId'])
    expect(await paths([order, order])).toEqual(['steps.1.key'])
    expect(await paths([{ ...order, inputs: { customer: ref('input.none') } }])).toEqual(['steps.0.inputs.customer'])
    expect(await paths([{ ...order, operationId: randomUUID() }])).toEqual(['steps.0.operationId'])
    const bad = (rule: object) => ({ ...order, assertions: [{ name: 'x', enabled: true, rule }] })
    expect(await paths([bad({ op: 'matches', actual: ref('steps.order.message'), expected: constant('(?=a)') })])).toEqual(['steps.0.assertions.0'])
    expect(await paths([bad({ op: 'eq', actual: ref('steps.order.message') })])).toEqual(['steps.0.assertions.0'])
    const set = (name: string) => ({ key: `s${name}`, name, kind: 'set_variable', assertions: [], set: [{ name, value: constant('1') }] })
    expect(await paths([set('id')])).toEqual(['steps.0.set.0.name'])
    expect(await paths([set('a'), { ...set('a'), key: 'b' }])).toEqual(['steps.1.set.0.name'])
  })
  it('他プロジェクトの操作は使えない', async () => {
    const [a, b] = [await setup(), await setup()]
    expect((await a.save({ steps: b.steps }, 1)).body.error.issues[0].path).toBe('steps.0.operationId')
  })
  it('検証の条件を変えると内容のハッシュが変わり、列の見出しだけでは変わらない', async () => {
    const { save, steps, p, base } = await setup()
    const hash = async (): Promise<string> => (await t.pool.query('select content_hash from test_spec where id = $1', [base.split('/').at(-1)])).rows[0].content_hash
    await save({}, 1)
    const first = await hash()
    await save({ columns: columns.map((c) => ({ ...c, title: `${c.title}*` })) }, 2)
    expect(await hash()).toBe(first)
    await save({ steps: [{ ...steps[0], assertions: [] }] }, 3)
    expect(await hash()).not.toBe(first)
    expect((await p.viewer.get(`${base}/history`)).body.items[0].diff.definition).toHaveLength(2)
  })
})

describe('実行前検査', () => {
  it('実行できる件数と、変更を伴う操作を示す', async () => {
    const { save, addCase, check } = await setup()
    await save({}, 1)
    const id = await addCase({ customer: text('001'), qty: { k: 'number', v: '10' } })
    expect(await check(id)).toEqual({ total: 1, runnable: 1, setup: [], dates: null, presets: [], restored: 0, cases: [], writes: [{ name: '受注を登録する', unclassified: true }] })
  })
  it('値の問題を、ケースごとに項目を示して返す', async () => {
    const { save, addCase, check } = await setup()
    await save({}, 1)
    const none = await addCase({})
    const bad = await addCase({ customer: text('001'), qty: { k: 'invalid', raw: '十', reason: 'number' } })
    const missing = await addCase({ customer: { k: 'ref', path: 'shared.customer.A.code' } })
    const r = await check(none, bad, missing)
    expect(r).toMatchObject({ total: 3, runnable: 0 })
    const of = (id: string) => r.cases.find((c: { id: string }) => c.id === id).findings
    expect(of(none)).toEqual([{ level: 'error', at: 'order', message: '受注登録の入力 customer: 必須の入力が未設定です' }])
    expect(of(bad)).toEqual([{ level: 'error', at: 'qty', message: '数量: 値の形式が正しくありません' }])
    expect(of(missing)[0].message).toContain('共通データ customer がありません')
  })
  it('共通データは、環境別の値を全環境の値に重ねて使う', async () => {
    const { p, envId, save, addCase, check } = await setup()
    await save({}, 1)
    const other = (await p.admin.post(`${p.base}/environments`, { name: 'UT' })).body.id
    const setId = (await p.designer.post(`${p.base}/shared-data`, { code: 'customer', name: '得意先' })).body.id
    await p.designer.patch(`${p.base}/shared-data/${setId}`, 1, { columns: [{ key: 'code', title: 'コード', type: 'text', required: false, sensitive: false }] })
    const add = (key: string, environmentId: string | null, values: object) => p.designer.batch(`${p.base}/shared-data/${setId}/rows/batchUpdate`, { creates: [{ id: randomUUID(), key, environmentId, values }] })
    await add('A', null, {})
    await add('A', envId, { code: text('S-1') })
    await add('B', other, { code: text('U-1') })
    const [a, b] = [await addCase({ customer: { k: 'ref', path: 'shared.customer.A.code' } }), await addCase({ customer: { k: 'ref', path: 'shared.customer.B.code' } })]
    const r = await check(a, b)
    expect(r.cases.map((c: { id: string }) => c.id)).toEqual([b])
    expect(r.cases[0].findings[0].message).toContain('この環境で使える行 B がありません')
  })
  it('機密の列は、接続先で許可しない限り送らない', async () => {
    const { save, steps, addCase, check, setEndpoint } = await setup()
    await save({ steps: [{ ...steps[0], inputs: { customer: ref('input.customer'), password: ref('input.password') } }] }, 1)
    const id = await addCase({ customer: text('001'), password: text('hidden-pw') })
    const r = await check(id)
    expect(r.cases[0].findings[0].message).toContain('機密の値（password）を送る許可')
    expect(JSON.stringify(r)).not.toContain('hidden-pw')
    await setEndpoint(1, { allowSensitive: true })
    expect((await check(id)).runnable).toBe(1)
    // 変数は後から見られるため、機密を入れる手順は実行前に止める
    await save({ steps: [{ key: 'v', name: '控え', kind: 'set_variable', set: [{ name: 'pw', value: ref('input.password') }], assertions: [] }, ...steps] }, 2)
    expect((await check(id)).cases[0].findings[0].message).toContain('変数「pw」に入れられません')
  })
  it('手順・接続先・操作の問題は、全ケースの問題として示す', async () => {
    const { p, save, steps, addCase, check, setEndpoint, base } = await setup()
    await save({ steps: [] }, 1)
    const id = await addCase({ customer: text('001') })
    expect((await check(id)).setup[0].message).toContain('手順がありません')
    await save({ steps: [{ ...steps[0], assertions: [] }] }, 2)
    expect((await check(id)).setup).toEqual([{ level: 'warning', at: '', message: expect.stringContaining('要確認') }])
    await setEndpoint(1, { enabled: false })
    expect(await check(id)).toMatchObject({ runnable: 0, setup: [expect.anything(), { level: 'error', at: 'order', message: expect.stringContaining('無効') }] })
    const empty = (await p.admin.post(`${p.base}/environments`, { name: '別' })).body.id
    expect((await p.viewer.post(`${base}/check`, { environmentId: empty, caseIds: [id] })).body.setup[1].message).toContain('接続先がありません')
    expect((await p.viewer.post(`${base}/check`, { environmentId: empty, caseIds: [randomUUID()] })).status).toBe(404)
  })
})
