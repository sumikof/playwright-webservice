import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHarness, createTestDb, type Harness, type TestDb } from './harness.js'

let t: TestDb
let h: Harness
beforeAll(async () => { t = await createTestDb(); h = createHarness(t) })
afterAll(() => t.drop())

const req = (code: string, o = {}) => ({ id: randomUUID(), code, title: `要求${code}`, body: '', parentId: null, excludedReason: null, ...o })
const cond = (code: string, o = {}) => ({ id: randomUUID(), code, title: `観点${code}`, technique: null, requirementId: null, specId: null, excludedReason: null, ...o })
const setup = async () => {
  const p = await h.project()
  const specId = (await p.designer.post(`${p.base}/specs`, { kind: 'integration', folderId: null, code: 'IT', name: '受注' })).body.id as string
  const caseIds = [randomUUID(), randomUUID(), randomUUID()]
  expect((await p.designer.batch(`${p.base}/specs/${specId}/cases/batchUpdate`, { creates: caseIds.map((id, i) => ({ id, afterId: caseIds[i - 1] ?? null, code: `C${i + 1}`, values: {} })) })).status).toBe(200)
  const save = (kind: 'requirements' | 'conditions', body: object) => p.designer.batch(`${p.base}/${kind}/batchUpdate`, body)
  const list = async (kind: 'requirements' | 'conditions') => (await p.viewer.get(`${p.base}/${kind}`)).body.items
  const link = (conditionIds: string[], cases: string[], linked = true) => p.designer.post(`${p.base}/conditions/links`, { conditionIds, caseIds: cases, linked })
  return { p, specId, caseIds, save, list, link }
}

describe('要求と観点', () => {
  it('順序によらず親子をまとめて追加し、コードを入れ替え、履歴を残す', async () => {
    const { p, save, list } = await setup()
    const parent = req('B')
    const child = req('A', { parentId: parent.id })
    expect((await save('requirements', { creates: [child, parent] })).body).toEqual({ versions: { [child.id]: 1, [parent.id]: 1 } })
    expect((await save('requirements', { updates: [{ id: child.id, version: 1, code: 'B' }, { id: parent.id, version: 1, code: 'A' }] })).status).toBe(200)
    expect((await list('requirements')).map((r: { code: string; id: string; parentId: string | null }) => [r.code, r.id, r.parentId])).toEqual([['A', parent.id, null], ['B', child.id, parent.id]])
    expect((await p.viewer.get(`${p.base}/requirements/${child.id}/history`)).body.items.map((i: { diff: unknown }) => i.diff)).toEqual([{ code: ['A', 'B'] }, { created: child }])
  })
  it('循環、使用中の削除、理由のない除外、重複、古い版を拒否し、何も変えない', async () => {
    const { save, list } = await setup()
    const [a, b] = [req('A'), req('B')]
    await save('requirements', { creates: [a, { ...b, parentId: a.id }] })
    const c = cond('V1', { requirementId: b.id })
    expect((await save('conditions', { creates: [c] })).status).toBe(200)
    const before = await list('requirements')
    const message = async (body: object, kind: 'requirements' | 'conditions' = 'requirements') => { const r = await save(kind, body); return [r.status, r.body.error.issues?.[0]?.message ?? r.body.error.message] }
    expect(await message({ updates: [{ id: a.id, version: 1, parentId: b.id }] })).toEqual([400, '要求 A の親子が循環しています'])
    expect(await message({ updates: [{ id: a.id, version: 1, parentId: a.id }] })).toEqual([400, '要求 A の親子が循環しています'])
    expect(await message({ deletes: [{ id: a.id, version: 1 }] })).toEqual([400, expect.stringContaining('要求 B の親がありません')])
    expect(await message({ deletes: [{ id: a.id, version: 1 }, { id: b.id, version: 1 }] })).toEqual([400, expect.stringContaining('観点 V1 が使っている')])
    expect(await message({ updates: [{ id: a.id, version: 1, excludedReason: ' ' }] })).toEqual([400, '対象外にする理由を入力してください'])
    expect(await message({ creates: [req('A')] })).toEqual([400, '同じコードの要求があります'])
    expect((await message({ updates: [{ id: a.id, version: 9, title: 'x' }] }))[0]).toBe(409)
    expect(await list('requirements')).toEqual(before)
    // 観点を先に外せば、親子を一緒に消せる
    await save('conditions', { deletes: [{ id: c.id, version: 1 }] })
    expect((await save('requirements', { deletes: [{ id: a.id, version: 1 }, { id: b.id, version: 1 }] })).status).toBe(200)
    expect(await list('requirements')).toEqual([])
  })
  it('ケースと結び付け、外し、削除したケースは数えない', async () => {
    const { p, specId, caseIds, save, list, link } = await setup()
    const [a, b] = [cond('V1', { specId }), cond('V2', { excludedReason: '手作業で確かめるため' })]
    await save('conditions', { creates: [a, b] })
    expect((await link([a.id, b.id], caseIds)).body).toEqual({ changed: 6 })
    expect((await link([a.id], caseIds)).body).toEqual({ changed: 0 })
    expect((await link([b.id], [caseIds[0]!], false)).body).toEqual({ changed: 1 })
    await p.designer.batch(`${p.base}/specs/${specId}/cases/batchUpdate`, { deletes: [{ id: caseIds[2], version: 1 }] })
    expect((await list('conditions')).map((c: { code: string; cases: number }) => [c.code, c.cases])).toEqual([['V1', 2], ['V2', 1]])
    const links = (await p.viewer.get(`${p.base}/conditions/links?conditionId=${a.id}`)).body.items
    expect(links.map((l: { code: string; latest: string }) => [l.code, l.latest])).toEqual([['C1', 'PENDING'], ['C2', 'PENDING']])
    expect((await p.viewer.get(`${p.base}/conditions/links?specId=${specId}`)).body.items).toHaveLength(3)
  })
  it('他のプロジェクトの要求・仕様・ケース・観点とは結び付けられず、変更は設計者以上', async () => {
    const [x, y] = [await setup(), await setup()]
    const [mine, other, r] = [cond('V1'), cond('V1'), req('R1')]
    await x.save('conditions', { creates: [mine] })
    await y.save('conditions', { creates: [other] })
    await y.save('requirements', { creates: [r] })
    expect((await x.save('requirements', { creates: [req('R2', { parentId: r.id })] })).status).toBe(400)
    expect((await x.save('requirements', { updates: [{ id: r.id, version: 1, title: 'x' }] })).status).toBe(409)
    expect((await x.save('conditions', { updates: [{ id: mine.id, version: 1, requirementId: r.id }] })).status).toBe(400)
    expect((await x.save('conditions', { updates: [{ id: mine.id, version: 1, specId: y.specId }] })).status).toBe(400)
    expect((await x.link([mine.id], [y.caseIds[0]!])).status).toBe(404)
    expect((await x.link([other.id], [x.caseIds[0]!])).status).toBe(404)
    expect((await x.p.viewer.get(`${x.p.base}/conditions/links?conditionId=${other.id}`)).body.items).toEqual([])
    for (const c of [x.p.viewer, x.p.executor]) {
      for (const path of ['requirements', 'conditions']) expect((await c.batch(`${x.p.base}/${path}/batchUpdate`, {})).status).toBe(403)
      expect((await c.post(`${x.p.base}/conditions/links`, { conditionIds: [mine.id], caseIds: [x.caseIds[0]], linked: true })).status).toBe(403)
    }
  })
})
