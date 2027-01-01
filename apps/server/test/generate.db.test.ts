import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHarness, createTestDb, type Harness, type TestDb } from './harness.js'

let t: TestDb
let h: Harness
beforeAll(async () => { t = await createTestDb(); h = createHarness(t) })
afterAll(() => t.drop())

const text = (v: string) => ({ k: 'text', v })
const column = (key: string, o = {}) => ({ key, title: key, role: 'input', type: 'text', required: false, sensitive: false, ...o })
const definition = (o = {}) => ({
  method: 'all_combinations', base: {}, ignored: [], factors: ['a', 'b'].map((c) => ({ column: c, levels: [{ value: text('1') }, { value: text('2') }] })),
  exclusions: [{ when: [{ column: 'a', values: [text('1')] }, { column: 'b', values: [text('1')] }], reason: '同時に選べない' }], expectations: [{ when: [{ column: 'a', values: [text('1')] }], set: { message: text('OK') } }], ...o,
})
const setup = async () => {
  const p = await h.project()
  const specId = (await p.designer.post(`${p.base}/specs`, { kind: 'integration', folderId: null, code: 'IT', name: '受注' })).body.id as string
  const base = `${p.base}/specs/${specId}`
  expect((await p.designer.put(`${base}/definition`, { columns: [column('a'), column('b'), column('message', { role: 'expected' })], steps: [] }, 1)).status).toBe(200)
  const make = (o = {}, seed = 1) => p.designer.post(`${base}/generations`, { definition: definition(o), seed })
  return { p, base, make }
}

describe('ケース生成', () => {
  it('条件と除外を記録し、ケースは保存しない。作ったケースは保存のときに条件と結び付く', async () => {
    const { p, base, make } = await setup()
    const r = (await make()).body
    expect(r.cases.map((c: { name: string; undecided: boolean }) => [c.name, c.undecided])).toEqual([['a=1 / b=2', false], ['a=2 / b=1', true], ['a=2 / b=2', true]])
    expect(r.excluded).toEqual([{ reason: '同時に選べない', count: 1 }])
    expect((await p.viewer.post(`${base}/cases/query`, {})).body.items).toEqual([])
    const creates = r.cases.map((c: { name: string; values: object }, i: number) => ({ id: randomUUID(), afterId: null, code: `G-${i}`, name: c.name, values: c.values, generationId: r.id }))
    expect((await p.designer.batch(`${base}/cases/batchUpdate`, { creates })).status).toBe(200)
    // 期待値が未確定のケースは、人が決めるまで実行の対象にならない
    const envId = (await p.admin.post(`${p.base}/environments`, { name: 'ST' })).body.id
    const check = (await p.viewer.post(`${base}/check`, { environmentId: envId, caseIds: creates.map((c: { id: string }) => c.id) })).body
    expect(JSON.stringify(check)).toContain('message: 期待値が未確定です')
    const [past] = (await p.designer.get(`${base}/generations`)).body.items
    expect(past).toMatchObject({ id: r.id, method: 'all_combinations', seed: 1, algorithmVersion: 2, cases: 3, definition: definition() })
    // 記録した条件から、同じケースを作れる
    expect((await p.designer.post(`${base}/generations`, { definition: past.definition, seed: past.seed })).body.cases).toEqual(r.cases)
  })
  it('誤った条件は、理由を示して拒否し、記録しない', async () => {
    const { p, base, make } = await setup()
    const message = async (o: object) => { const r = await make(o); expect(r.status).toBe(400); return r.body.error.issues?.[0]?.message ?? r.body.error.message }
    expect(await message({ exclusions: [{ when: [{ column: 'a', values: [text('1')] }], reason: ' ' }] })).toBe('除外する理由を入力してください')
    expect(await message({ factors: [{ column: 'none', levels: [{ value: text('1') }] }] })).toBe('列 none がありません')
    expect(await message({ factors: [{ column: 'a', levels: [] }] })).toContain('値がありません')
    const many = Array.from({ length: 80 }, (_, i) => ({ value: text(String(i)) }))
    expect(await message({ factors: ['a', 'b'].map((c) => ({ column: c, levels: many })), exclusions: [] })).toContain('6,400件')
    expect((await p.designer.get(`${base}/generations`)).body.items).toEqual([])
  })
  it('設計者以上だけが使え、他の仕様の生成とは結び付けられない', async () => {
    const [x, y] = [await setup(), await setup()]
    for (const c of [x.p.viewer, x.p.executor]) {
      expect((await c.post(`${x.base}/generations`, { definition: definition(), seed: 1 })).status).toBe(403)
      expect((await c.get(`${x.base}/generations`)).status).toBe(403)
    }
    expect((await y.p.designer.post(`${x.base}/generations`, { definition: definition(), seed: 1 })).status).toBe(404)
    const other = (await y.make()).body.id
    expect((await x.p.designer.batch(`${x.base}/cases/batchUpdate`, { creates: [{ id: randomUUID(), afterId: null, values: {}, generationId: other }] })).status).toBe(404)
  })
})
