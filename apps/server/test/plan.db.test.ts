import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { jobs } from './harness.js'
import { check, column, constant, createScenarioWorld, eq, ref, type ScenarioWorld, text } from './scenario-fixture.js'

let w: ScenarioWorld
beforeAll(async () => { w = await createScenarioWorld() })
afterAll(() => w.close())
beforeEach(() => { jobs.length = 0; w.api.received.length = 0 })
const submitted = (): string[] => w.api.received.filter((r) => r.method === 'POST' && r.path.endsWith('/runs')).map((r) => r.body.customer)

describe('計画', () => {
  const setup = async () => {
    const s = await w.setup()
    const { p } = s
    const set = (await p.designer.post(`${p.base}/shared-data`, { code: 'who', name: '得意先' })).body.id as string
    await p.designer.patch(`${p.base}/shared-data/${set}`, 1, { columns: [{ key: 'code', title: 'コード', type: 'text', required: false, sensitive: false }] })
    const row = '00000000-0000-4000-8000-000000000001'.replace('0001', Math.random().toString(16).slice(2, 6).padEnd(4, '0'))
    await p.designer.batch(`${p.base}/shared-data/${set}/rows/batchUpdate`, { creates: [{ id: row, key: 'A', environmentId: null, values: { code: text('SHARED1') } }], updates: [], deletes: [] })
    const shared = async (v: string, version: number) => expect((await p.designer.batch(`${p.base}/shared-data/${set}/rows/batchUpdate`, { creates: [], updates: [{ id: row, version, values: { code: text(v) } }], deletes: [] })).status).toBe(200)
    const proc = await s.spec('procedure', [column('x')], [s.order('in', ref('input.x'))])
    const spec = await s.spec('integration', [column('who')], [s.order('a', ref('input.who')), s.order('b', ref('shared.who.A.code')), { key: 'p', name: 'p', kind: 'procedure', procedureId: proc.id, inputs: { x: constant(text('PROC1')) }, assertions: [] }, { key: 'v', name: 'v', kind: 'verify', assertions: [check('x', eq('input.who', ref('input.who')))] }])
    expect(spec.first.status, JSON.stringify(spec.first.body)).toBe(200)
    const c = await spec.addCase({ who: text('CASE1') })
    const id = (await p.designer.post(`${p.base}/plans`, { code: 'PL-1', name: '結合', environmentId: s.envId, targetBuild: '1.2', startsOn: '2026-10-01', endsOn: null })).body.id as string
    const url = `${p.base}/plans/${id}`
    const items = (body: object) => p.designer.post(`${url}/items/batchUpdate`, body)
    const view = async () => (await p.viewer.get(url)).body
    const freeze = async () => p.designer.raw('POST', `${url}/freeze`, undefined, { 'if-match': `"${(await view()).version}"` })
    const run = (body: object = {}, key?: string) => p.executor.batch(`${url}/run`, body, key)
    return { s, p, shared, proc, spec, c, url, items, view, freeze, run }
  }
  it('開始した後に、手順・ケース・共通データ・共通手順を変えても、固定した版で実行する。改訂は明示して取り込む', async () => {
    const { s, p, shared, proc, spec, c, url, items, view, freeze, run } = await setup()
    expect((await run()).status).toBe(409)
    expect((await items({ addSpecIds: [spec.id] })).body).toEqual({ added: 1, removed: 0 })
    expect((await items({ addSpecIds: [spec.id] })).body).toEqual({ added: 0, removed: 0 })
    expect((await freeze()).body).toMatchObject({ changed: 1 })
    expect(await view()).toMatchObject({ status: 'active', items: 1, unfrozen: 0, outdated: 0 })

    await shared('SHARED2', 1)
    await proc.save({ steps: [s.order('in', constant(text('PROC2')))] })
    expect((await p.designer.batch(`${spec.base}/cases/batchUpdate`, { updates: [{ id: c, version: 1, values: { who: text('CASE2') } }] })).status).toBe(200)
    expect(await view()).toMatchObject({ outdated: 1 })
    expect((await run()).body).toMatchObject({ batches: [{ started: 1 }], failed: [] })
    await w.drain()
    expect(submitted()).toEqual(['CASE1', 'SHARED1', 'PROC1'])

    // 計画の外での実行は現在の内容を使い、計画の結果には混ざらない
    w.api.received.length = 0
    await spec.run([c])
    await w.drain()
    expect(submitted()).toEqual(['CASE2', 'SHARED2', 'PROC2'])
    expect((await p.viewer.get(`${url}/items`)).body.items).toMatchObject([{ latest: 'PASS', frozen: true, outdated: true }])
    expect(await w.sql('select e.attempt_count from execution e join plan_item i on i.id = e.plan_item_id join test_plan p on p.id = i.plan_id where p.project_id = (select project_id from test_case where id = $1)', [c])).toEqual([{ attempt_count: 1 }])

    expect((await freeze()).body).toMatchObject({ changed: 1 })
    w.api.received.length = 0
    await run()
    await w.drain()
    expect(submitted()).toEqual(['CASE2', 'SHARED2', 'PROC2'])
    expect(await w.sql('select count(*) filter (where superseded_at is null)::int as live, count(*)::int as n from plan_asset a join test_plan p on p.id = a.plan_id where p.id = $1', [url.split('/').pop()])).toEqual([{ live: 1, n: 2 }])
  })
  it('後から加えたケースは、固定するまで実行しない。終了した計画は実行できない。同じ要求の再送で二重に実行しない', async () => {
    const { p, spec, c, url, items, view, freeze, run } = await setup()
    await items({ addCaseIds: [c] })
    await freeze()
    const later = await spec.addCase({ who: text('LATER') })
    await items({ addCaseIds: [later] })
    expect(await view()).toMatchObject({ items: 2, unfrozen: 1 })
    const [x, y] = [await run({}, 'same-key-1'), await run({}, 'same-key-1')]
    expect(y.body).toEqual(x.body)
    await w.drain()
    expect(submitted()).not.toContain('LATER')
    expect((await run({ caseIds: [later] })).status).toBe(400)
    await items({ removeCaseIds: [c] })
    await freeze()
    await run()
    await w.drain()
    expect(submitted().filter((v) => v === 'LATER')).toHaveLength(1)
    const { version } = await view()
    expect((await p.designer.patch(url, version, { environmentId: '00000000-0000-4000-8000-000000000000' })).status).toBe(409)
    expect((await p.designer.patch(url, version, { closed: true })).status).toBe(200)
    expect((await run()).status).toBe(409)
    expect((await items({ addCaseIds: [c] })).status).toBe(409)
  })
  it('権限と、ほかのプロジェクトのケースを確かめる', async () => {
    const { p, url, items, view } = await setup()
    const other = await setup()
    expect((await p.executor.post(`${url}/items/batchUpdate`, {})).status).toBe(403)
    expect((await p.viewer.batch(`${url}/run`, {})).status).toBe(403)
    expect((await p.outsider.get(url)).status).toBe(404)
    expect((await items({ addCaseIds: [other.c] })).status).toBe(400)
    expect((await items({ addSpecIds: [other.spec.id] })).body).toEqual({ added: 0, removed: 0 })
    expect((await p.designer.raw('POST', `${url}/freeze`, undefined, { 'if-match': `"${(await view()).version}"` })).status).toBe(400)
    expect((await other.p.viewer.get(url)).status).toBe(404)
  })
  it('実行中のケースは、計画の内外をまたいで二重に動かさない', async () => {
    const { spec, c, items, freeze, run } = await setup()
    await items({ addCaseIds: [c] })
    await freeze()
    await run()
    expect(JSON.stringify((await spec.run([c])).body)).toContain('実行中です')
  })
})

describe('旧版の復元と利用箇所', () => {
  it('仕様を前の版に戻し、履歴は残す', async () => {
    const s = await w.setup()
    const [a, b] = [s.order('a', constant(text('A'))), s.order('b', constant(text('B')), { after: [] })]
    const spec = await s.spec('scenario', [column('x')], [a])
    await spec.save({ steps: [a, b] })
    const { p } = s
    const old = `${spec.base}/revisions/2`
    expect((await p.viewer.get(old)).body.content.steps).toEqual([a])
    const restore = (version: number, who = p.designer) => who.raw('POST', `${old}/restore`, undefined, { 'if-match': `"${version}"` })
    expect((await restore(3, p.executor)).status).toBe(403)
    expect((await restore(2)).status).toBe(409)
    expect((await restore(3)).body).toEqual({ version: 4 })
    expect((await p.viewer.get(spec.base)).body).toMatchObject({ version: 4, steps: [a] })
    expect((await p.viewer.get(`${spec.base}/history`)).body.items).toHaveLength(4)
    expect((await p.viewer.get(`${spec.base}/revisions/99`)).status).toBe(404)
  })
  it('ケースを前の版に戻す。後から加えた列は未設定に、型が変わった列は読み直す。機密の値は設計者だけが見られる', async () => {
    const s = await w.setup()
    const { p } = s
    const spec = await s.spec('integration', [column('x'), column('pw', { sensitive: true })], [])
    const c = await spec.addCase({ x: text('1'), pw: text('himitsu') })
    const edit = (version: number, body: object) => p.designer.batch(`${spec.base}/cases/batchUpdate`, { updates: [{ id: c, version, ...body }] })
    await edit(1, { name: '変更後', values: { x: text('2') } })
    await spec.save({ columns: [column('x', { type: 'number' }), column('pw', { sensitive: true }), column('y')] })
    const now = (await p.designer.get(`${p.base}/cases/${c}/history`)).body.items[0].version as number
    await edit(now, { values: { y: text('新') } })
    const url = `${p.base}/cases/${c}/revisions/1`
    expect((await p.designer.get(url)).body.content).toMatchObject({ name: '', values: { x: text('1'), pw: text('himitsu') } })
    expect((await p.executor.get(url)).status).toBe(403)
    expect((await p.designer.raw('POST', `${url}/restore`, undefined, { 'if-match': `"${now + 1}"` })).status).toBe(200)
    expect(await w.sql('select name, "values" from test_case where id = $1', [c])).toEqual([{ name: '', values: { x: { k: 'number', v: '1' }, pw: text('himitsu') } }])
  })
  it('共通データを、列と行をまとめて前の版に戻す。使っている仕様とケースの数を示す', async () => {
    const s = await w.setup()
    const { p } = s
    const id = (await p.designer.post(`${p.base}/shared-data`, { code: 'item', name: '商品' })).body.id as string
    const url = `${p.base}/shared-data/${id}`
    const col = (type: string) => [{ key: 'price', title: '単価', type, required: false, sensitive: false }]
    const [r1, r2] = [crypto.randomUUID(), crypto.randomUUID()]
    await p.designer.patch(url, 1, { columns: col('text') })
    await p.designer.batch(`${url}/rows/batchUpdate`, { creates: [{ id: r1, key: 'A', environmentId: null, values: { price: text('010') } }], updates: [], deletes: [] })
    await p.designer.patch(url, 3, { columns: col('number') })
    await p.designer.batch(`${url}/rows/batchUpdate`, { creates: [{ id: r2, key: 'B', environmentId: null, values: {} }], updates: [], deletes: [{ id: r1, version: 2 }] })
    expect((await p.designer.get(`${url}/rows`)).body.items.map((r: { key: string }) => r.key)).toEqual(['B'])
    const restored = await p.designer.raw('POST', `${url}/revisions/3/restore`, undefined, { 'if-match': '"5"' })
    expect([restored.status, restored.body]).toEqual([200, { version: 6 }])
    expect((await p.designer.get(`${url}/rows`)).body.items).toMatchObject([{ id: r1, key: 'A', values: { price: text('010') }, version: 6 }])
    expect((await p.designer.raw('POST', `${url}/revisions/5/restore`, undefined, { 'if-match': '"6"' })).status).toBe(200)
    expect((await p.designer.get(`${url}/rows`)).body.items).toMatchObject([{ key: 'B' }])

    const spec = await s.spec('integration', [column('x')], [s.order('a', ref('shared.item.B.price'))])
    await spec.addCase({ x: { k: 'ref', path: 'shared.item.B.price' } })
    await s.spec('integration', [column('x')], [s.order('a', ref('shared.item2.B.price'))])
    expect((await p.viewer.get(`${url}/usages`)).body.items).toMatchObject([{ id: spec.id, inSteps: true, cases: 1 }])
  })
})

describe('担当・予定・進捗', () => {
  const setup = async (n = 4) => {
    const s = await w.setup()
    const { p } = s
    const spec = await s.spec('integration', [column('who')], [{ ...s.order('a', ref('input.who')), assertions: [check('文言', eq('steps.a.message', constant(text('登録しました'))))] }])
    expect(spec.first.status, JSON.stringify(spec.first.body)).toBe(200)
    const cases: string[] = []
    for (let i = 0; i < n; i++) cases.push(await spec.addCase({ who: text(`W${i}`) }))
    const id = (await p.designer.post(`${p.base}/plans`, { code: 'PL-P', name: '進捗', environmentId: s.envId, targetBuild: null, startsOn: null, endsOn: null })).body.id as string
    const url = `${p.base}/plans/${id}`
    await p.designer.post(`${url}/items/batchUpdate`, { addSpecIds: [spec.id] })
    const schedule = (body: object, who = p.designer) => who.post(`${url}/items/schedule`, { caseIds: cases, ...body })
    const items = async () => (await p.viewer.get(`${url}/items`)).body.items
    const progress = async () => { const r = await p.viewer.get(`${url}/progress`); expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body }
    const people = (await p.viewer.get(`${p.base}/assignees`)).body.items as { id: string; name: string }[]
    // 表の順に揃える
    cases.splice(0, n, ...(await items()).map((i: { caseId: string }) => i.caseId))
    return { s, p, spec, cases, url, schedule, items, progress, people }
  }

  it('営業日に均等に割り振り、担当を決める。実行できない人や、対象でないケースは拒否する', async () => {
    const { p, cases, schedule, items, people } = await setup(5)
    // 2026-10-02 は金曜。土日を除く
    expect((await schedule({ spread: { from: '2026-10-02', to: '2026-10-05' } })).body).toEqual({ changed: 5, days: 2 })
    expect((await items()).map((i: { plannedOn: string }) => i.plannedOn)).toEqual(['2026-10-02', '2026-10-02', '2026-10-02', '2026-10-05', '2026-10-05'])
    expect((await schedule({ caseIds: cases.slice(0, 1), assigneeId: people[0]!.id })).status).toBe(200)
    expect((await items())[0]).toMatchObject({ assignee: people[0]!.name, assigneeActive: true, plannedOn: '2026-10-02' })
    expect((await schedule({ caseIds: cases.slice(0, 1), plannedOn: null })).status).toBe(200)
    expect((await items())[0]).toMatchObject({ assigneeId: people[0]!.id, plannedOn: null })

    for (const spread of [{ from: '2026-10-03', to: '2026-10-04' }, { from: '2026-10-05', to: '2026-10-02' }]) expect((await schedule({ spread })).status).toBe(400)
    const viewer = (await w.sql(`select user_id from project_member where role = 'viewer' and project_id = (select project_id from test_case where id = $1)`, [cases[0]]))[0].user_id
    expect((await schedule({ assigneeId: viewer })).body.error.issues[0].message).toContain('実行できる人だけ')
    expect((await schedule({ caseIds: [...cases, viewer], plannedOn: '2026-10-02' })).status).toBe(400)
    expect((await schedule({ plannedOn: '2026-10-02' }, p.executor)).status).toBe(403)
  })

  it('やり直しても件数と実績は増えず、初回と最新の成功率を分ける。権限を失った担当は「担当なし」に数える', async () => {
    const { p, cases, url, schedule, progress, people, items } = await setup(3)
    await schedule({ plannedOn: '2020-01-06', assigneeId: people[0]!.id })
    const version = (await p.viewer.get(url)).body.version
    expect((await p.designer.raw('POST', `${url}/freeze`, undefined, { 'if-match': `"${version}"` })).status).toBe(200)
    expect((await progress()).totals).toMatchObject({ total: 3, late: 3, unassigned: 0, executed: { n: 0, of: 3 } })
    const answer = w.api.behaviour.run
    w.api.behaviour.run = () => ({ status: 'failed', error: { message: 'x' } })
    await p.executor.batch(`${url}/run`, { caseIds: cases.slice(0, 2) }); await w.drain()
    w.api.behaviour.run = answer
    const day = (await items())[0].judgedOn as string
    // 翌日以降にやり直しても、実績の日は変わらない
    await w.sql(`update execution set first_judged_at = first_judged_at - interval '3 days' where plan_item_id is not null`)
    const moved = (await items())[0].judgedOn as string
    expect(moved < day).toBe(true)
    await p.executor.batch(`${url}/run`, { caseIds: cases.slice(0, 1) }); await w.drain()
    const r = await progress()
    expect(r.totals).toMatchObject({ total: 3, attempts: 3, late: 1, executed: { n: 2, of: 3 }, passed: { n: 1, of: 2 }, firstPassed: { n: 0, of: 2 } })
    expect(r.days.find((d: { day: string }) => d.day === moved)).toMatchObject({ actual: 2 })
    expect(r.days.at(-1)).toMatchObject({ plannedTotal: 3, actualTotal: 2 })
    expect(r.assignees).toMatchObject([{ name: people[0]!.name, total: 3, passed: { n: 1, of: 2 } }])

    await w.sql(`update project_member set role = 'viewer' where user_id = $1 and project_id = (select project_id from test_case where id = $2)`, [people[0]!.id, cases[0]])
    expect((await progress()).totals.unassigned).toBe(3)
  })

  it('スイートを計画に加えた後にスイートを変えても、計画は変わらない。スイートは仕様の後から増えたケースを含む', async () => {
    const { s, p, spec, cases } = await setup(2)
    const suiteId = (await p.designer.post(`${p.base}/suites`, { code: 'SMOKE', name: '疎通' })).body.id as string
    const suite = `${p.base}/suites/${suiteId}`
    const change = (body: object, who = p.designer) => who.post(`${suite}/items/batchUpdate`, body)
    expect((await change({ addSpecIds: [spec.id], addCaseIds: [cases[0]!] })).body).toEqual({ added: 2, removed: 0 })
    expect((await change({ addSpecIds: [spec.id] })).body).toEqual({ added: 0, removed: 0 })
    expect((await p.viewer.get(`${p.base}/suites`)).body.items).toMatchObject([{ code: 'SMOKE', cases: 2 }])
    const plan = (await p.designer.post(`${p.base}/plans`, { code: 'PL-S', name: 's', environmentId: s.envId, targetBuild: null, startsOn: null, endsOn: null })).body.id as string
    const add = () => p.designer.post(`${p.base}/plans/${plan}/items/batchUpdate`, { addSuiteIds: [suiteId] })
    expect((await add()).body).toEqual({ added: 2, removed: 0 })
    await spec.addCase({ who: text('NEW') })
    expect((await p.viewer.get(`${p.base}/suites`)).body.items[0].cases).toBe(3)
    const rows = (await p.viewer.get(`${suite}/items`)).body.items as { id: string }[]
    await change({ removeIds: rows.map((r) => r.id) })
    expect((await p.viewer.get(`${p.base}/plans/${plan}/items`)).body.items).toHaveLength(2)
    expect((await change({ addCaseIds: [] }, p.executor)).status).toBe(403)
    const other = await w.setup()
    expect((await other.p.designer.post(`${other.p.base}/suites/${suiteId}/items/batchUpdate`, { addSpecIds: [] })).status).toBe(404)
    const theirs = (await other.p.designer.post(`${other.p.base}/plans`, { code: 'X', name: 'x', environmentId: other.envId, targetBuild: null, startsOn: null, endsOn: null })).body.id
    expect((await other.p.designer.post(`${other.p.base}/plans/${theirs}/items/batchUpdate`, { addSuiteIds: [suiteId] })).status).toBe(400)
    expect((await p.designer.patch(suite, 1, { archived: true })).status).toBe(200)
    expect((await add()).status).toBe(400)
  })
})

describe('レビューで見つかった誤り', () => {
  const cond = (code: string) => ({ id: crypto.randomUUID(), code, title: code, technique: null, requirementId: null, specId: null, excludedReason: null })
  const setup = async () => {
    const s = await w.setup()
    const { p } = s
    const spec = await s.spec('integration', [column('who')], [s.order('a', ref('input.who'), { assertions: [check('番号', { op: 'isNotNull', actual: ref('steps.a.orderId') })] })])
    const [a, b] = [await spec.addCase({ who: text('A') }), await spec.addCase({ who: text('B') })]
    const c = cond('V1')
    await p.designer.batch(`${p.base}/conditions/batchUpdate`, { creates: [c] })
    await p.designer.post(`${p.base}/conditions/links`, { conditionIds: [c.id], caseIds: [a, b], linked: true })
    const coverage = async (q = '') => { const r = (await p.viewer.get(`${p.base}/coverage${q}`)).body; return { state: r.conditions[0].state, cases: r.summary.cases } }
    return { s, p, spec, a, b, c, coverage }
  }

  it('実行し直している間は、前の合格を今の結果として数えない', async () => {
    const { spec, a, b, coverage } = await setup()
    await spec.run([a, b]); await w.drain()
    expect((await coverage()).state).toBe('verified')
    await spec.run([a])
    expect(await coverage()).toMatchObject({ state: 'open', cases: { pass: 1, none: 1 } })
    await w.drain()
    expect((await coverage()).state).toBe('verified')
  })

  it('計画の外のケースを合格とみなさず、固定し直した後は前の結果を数えない', async () => {
    const { s, p, spec, a, b, coverage } = await setup()
    const id = (await p.designer.post(`${p.base}/plans`, { code: 'P', name: 'P', environmentId: s.envId, targetBuild: null, startsOn: null, endsOn: null })).body.id as string
    const url = `${p.base}/plans/${id}`
    await p.designer.post(`${url}/items/batchUpdate`, { addCaseIds: [a] })
    const freeze = async () => expect((await p.designer.raw('POST', `${url}/freeze`, undefined, { 'if-match': `"${(await p.viewer.get(url)).body.version}"` })).status).toBe(200)
    await freeze()
    await p.executor.batch(`${url}/run`, {}); await w.drain()
    await spec.run([b]); await w.drain()
    expect(await coverage(`?planId=${id}`)).toMatchObject({ state: 'open', cases: { pass: 1, none: 0 } })
    expect((await coverage()).cases).toMatchObject({ pass: 2 })

    expect((await p.designer.batch(`${spec.base}/cases/batchUpdate`, { updates: [{ id: a, version: 1, values: { who: text('C') } }] })).status).toBe(200)
    await freeze()
    expect((await p.viewer.get(`${url}/items`)).body.items[0]).toMatchObject({ stale: true })
    expect((await p.viewer.get(`${url}/progress`)).body.totals).toMatchObject({ stale: 1, cases: { pass: 0, none: 1 } })
    await p.executor.batch(`${url}/run`, {}); await w.drain()
    expect((await p.viewer.get(`${url}/progress`)).body.totals).toMatchObject({ stale: 0, cases: { pass: 1, none: 0 } })
  })

  it('消した観点と同じIDの観点を、同じ保存で加えられる', async () => {
    const { p, c } = await setup()
    const r = await p.designer.batch(`${p.base}/conditions/batchUpdate`, { creates: [cond('V1')], deletes: [{ id: c.id, version: 1 }] })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
  })
})
