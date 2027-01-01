import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHarness, createTestDb, type Harness, type TestDb } from './harness.js'

let t: TestDb
let h: Harness
beforeAll(async () => { t = await createTestDb(); h = createHarness(t) })
afterAll(() => t.drop())

const cond = (code: string, o = {}) => ({ id: randomUUID(), code, title: `観点${code}`, technique: null, requirementId: null, specId: null, excludedReason: null, ...o })
const req = (code: string, o = {}) => ({ id: randomUUID(), code, title: `要求${code}`, body: '', parentId: null, excludedReason: null, ...o })

const setup = async () => {
  const p = await h.project()
  const spec = async (code: string, kind = 'integration') => (await p.designer.post(`${p.base}/specs`, { kind, folderId: null, code, name: code })).body.id as string
  const addCases = async (specId: string, n: number, o = {}) => {
    const ids = Array.from({ length: n }, () => randomUUID())
    const r = await p.designer.batch(`${p.base}/specs/${specId}/cases/batchUpdate`, { creates: ids.map((id, i) => ({ id, afterId: ids[i - 1] ?? null, code: `C${i + 1}`, values: {}, ...o })) })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    return ids
  }
  const ok = async (r: Promise<{ status: number; body: unknown }>) => { const x = await r; expect(x.status, JSON.stringify(x.body)).toBe(200) }
  const requirements = (...creates: object[]) => ok(p.designer.batch(`${p.base}/requirements/batchUpdate`, { creates }))
  const conditions = (...creates: object[]) => ok(p.designer.batch(`${p.base}/conditions/batchUpdate`, { creates }))
  const link = (c: { id: string }, caseIds: string[]) => ok(p.designer.post(`${p.base}/conditions/links`, { conditionIds: [c.id], caseIds, linked: true }))
  const coverage = async (query = '') => { const r = await p.viewer.get(`${p.base}/coverage${query}`); expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body }
  const envId = (await p.admin.post(`${p.base}/environments`, { name: 'ST' })).body.id as string
  /** 1件の実行を、終わった状態で作る */
  const ran = async (specId: string, caseId: string, verdicts: string[], o: { stale?: boolean } = {}) => {
    const { rows: [k] } = await t.pool.query(`select c.project_id, c.content_hash as ch, s.content_hash as sh, (select id from app_user limit 1) as u from test_case c join test_spec s on s.id = c.spec_id where c.id = $1`, [caseId])
    const rev = async (type: string, id: string, hash: string) => (await t.pool.query(`insert into asset_revision (project_id, asset_type, asset_id, revision, content, content_hash, created_by) values ($1, $2, $3, (select coalesce(max(revision), 0) + 1 from asset_revision where asset_id = $3), '{}', $4, $5) on conflict do nothing`, [k.project_id, type, id, hash, k.u]), (await t.pool.query('select id from asset_revision where asset_id = $1 and content_hash = $2', [id, hash])).rows[0].id)
    const [cr, sr] = [await rev('case', caseId, o.stale ? 'old' : k.ch), await rev('spec', specId, k.sh)]
    const batch = (await t.pool.query(`insert into run_batch (project_id, environment_id, requested_by, idempotency_key) values ($1, $2, $3, gen_random_uuid()::text) returning id`, [k.project_id, envId, k.u])).rows[0].id
    const e = (await t.pool.query(`insert into execution (project_id, case_id, environment_id, attempt_count, first_verdict, latest_verdict) values ($1, $2, $3, $4, $5, $6) returning id`, [k.project_id, caseId, envId, verdicts.length, verdicts[0], verdicts.at(-1)])).rows[0].id
    for (const [i, v] of verdicts.entries()) await t.pool.query(`insert into execution_attempt (project_id, execution_id, batch_id, attempt_no, requested_by, spec_revision_id, case_revision_id, status, verdict, finished_at) values ($1, $2, $3, $4, $5, $6, $7, 'COMPLETED', $8, now())`, [k.project_id, e, batch, i + 1, k.u, sr, cr, v])
  }
  return { p, spec, addCases, requirements, conditions, link, coverage, ran }
}

describe('網羅性', () => {
  it('再試行で件数を増やさず、分母から除いたものと理由を示す(AT-09)', async () => {
    const { spec, addCases, requirements, conditions, link, coverage, ran } = await setup()
    const specId = await spec('IT')
    const [a, b, c, d] = await addCases(specId, 4) as [string, string, string, string]
    const top = req('R1'); const sub = req('R1-1', { parentId: top.id }); const out = req('R2', { excludedReason: '次の版で作る' })
    await requirements(top, sub, out, req('R3'))
    const [v1, v2, v3, v4, v5] = [cond('V1', { requirementId: sub.id }), cond('V2'), cond('V3', { specId }), cond('V4', { requirementId: out.id }), cond('V5', { excludedReason: '手で確かめる' })]
    await conditions(v1, v2, v3, v4, v5)
    await link(v1, [a]); await link(v2, [a, b, c]); await link(v4, [d])
    await ran(specId, a, ['FAIL', 'FAIL', 'PASS'])
    await ran(specId, b, ['PASS'], { stale: true })
    await ran(specId, d, ['FAIL'])

    const r = await coverage()
    expect(r.summary).toMatchObject({ designed: { n: 2, of: 3 }, executed: { n: 1, of: 3 }, passed: { n: 1, of: 1 }, verified: { n: 1, of: 3 }, excluded: 2, cases: { pass: 1, stale: 1, none: 1, fail: 0 } })
    expect(r.conditions.map((x: { code: string; state: string; excluded: string | null }) => [x.code, x.state, x.excluded])).toEqual([
      ['V1', 'verified', null], ['V2', 'open', null], ['V3', 'undesigned', null], ['V4', 'excluded', '要求 R2 が対象外: 次の版で作る'], ['V5', 'excluded', '手で確かめる'],
    ])
    // 下位のある要求は、下位で数える
    expect(r.requirements).toMatchObject({ n: 1, of: 2, missing: [{ code: 'R3' }], excluded: [{ code: 'R2', reason: '次の版で作る' }] })
  })

  it('仕様で絞っても、観点の状態はほかの仕様のケースも含めて決める。保管した仕様は数えない', async () => {
    const { p, spec, addCases, conditions, link, coverage, ran } = await setup()
    const [s1, s2] = [await spec('S1'), await spec('S2')]
    const [a] = await addCases(s1, 1) as [string]
    const [b] = await addCases(s2, 1) as [string]
    const v = cond('V1')
    await conditions(v, cond('V2'))
    await link(v, [a, b])
    await ran(s1, a, ['PASS'])
    expect((await coverage(`?specId=${s1}`)).conditions).toMatchObject([{ code: 'V1', state: 'open', cases: [0, 1] }])
    expect((await p.designer.patch(`${p.base}/specs/${s2}`, 1, { archived: true })).status).toBe(200)
    expect((await coverage()).conditions[0]).toMatchObject({ state: 'verified', cases: [0] })
  })

  it('ほかのプロジェクトの網羅性は見えず、仕様や計画の指定でも漏れない', async () => {
    const [mine, other] = [await setup(), await setup()]
    const theirs = await other.spec('X')
    expect((await mine.p.viewer.get(`${other.p.base}/coverage`)).status).toBe(404)
    expect((await mine.p.viewer.get(`${mine.p.base}/coverage?specId=${theirs}`)).status).toBe(404)
    expect((await mine.p.viewer.get(`${mine.p.base}/coverage?planId=${randomUUID()}`)).status).toBe(404)
  })

  it('10,000件のケースと500の観点を、2秒以内に集計する', async () => {
    const { p, spec, conditions, coverage } = await setup()
    const specId = await spec('BIG')
    await conditions(...Array.from({ length: 500 }, (_, i) => cond(`V${i}`)))
    await t.pool.query(`insert into test_case (project_id, spec_id, code, name, position, content_hash) select s.project_id, s.id, 'C' || n, 'x', n, 'h' from test_spec s, generate_series(1, 10000) n where s.id = $1`, [specId])
    await t.pool.query(`insert into coverage_link (project_id, condition_id, case_id) select c.project_id, v.id, c.id from test_case c join lateral (select id from test_condition t where t.project_id = c.project_id order by code offset (c.position::int % 500) limit 1) v on true where c.spec_id = $1`, [specId])
    await t.pool.query('analyze test_case'); await t.pool.query('analyze coverage_link')
    const at = Date.now()
    expect((await coverage()).summary.executed).toEqual({ n: 0, of: 10_000 })
    expect(Date.now() - at).toBeLessThan(2000)
    expect(p).toBeDefined()
  })
})
