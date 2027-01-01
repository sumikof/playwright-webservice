import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Client, jobs } from './harness.js'
import { check, column, createScenarioWorld, eq, num, ref, type ScenarioWorld, text } from './scenario-fixture.js'

/** 公式のクライアントから、MCP のツールを使う */
let w: ScenarioWorld
beforeAll(async () => { w = await createScenarioWorld() })
afterAll(() => w.close())

const issue = async (who: Client, base: string, role: string, scope = 'api'): Promise<string> => {
  const r = await who.post(`${base}/tokens`, { name: 'AI', role, scope, days: 1 })
  expect(r.status, JSON.stringify(r.body)).toBe(200)
  return r.body.token
}
const send = (token: string | undefined, headers: Record<string, string> = {}, method = 'POST') => w.h.app.request('/mcp', {
  method, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token && { authorization: `Bearer ${token}` }), ...headers },
  ...(method === 'POST' && { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }),
})
const connect = async (token: string) => {
  const client = new McpClient({ name: 'test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL('http://pws.test/mcp'), { requestInit: { headers: { authorization: `Bearer ${token}` } }, fetch: async (url, init) => w.h.app.request(String(url), init) }) as never)
  const call = async (name: string, args: object = {}): Promise<{ ok: boolean; body: any; content: any[] }> => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const r = await client.callTool({ name, arguments: args as Record<string, unknown> }) as any // eslint-disable-line @typescript-eslint/no-explicit-any
    if (r.structuredContent) expect(JSON.parse(r.content[0].text)).toEqual(r.structuredContent)
    return { ok: !r.isError, body: r.structuredContent ?? r.content, content: r.content }
  }
  const names = async () => (await client.listTools()).tools.map((x) => x.name)
  return { client, call, names }
}
const world = async () => {
  const s = await w.setup()
  const columns = [column('customer'), column('qty', { type: 'number' }), column('password', { sensitive: true }), column('kind', { type: 'select', options: ['新規', '変更'] }), column('message', { role: 'expected' })]
  const spec = await s.spec('integration', columns, [
    { key: 'order', name: '受注登録', kind: 'operation', operationId: s.op('order-create'), inputs: { customer: ref('input.customer'), qty: ref('input.qty') }, assertions: [check('文言', eq('steps.order.message', ref('expected.message')))] },
  ])
  return { ...s, spec, as: async (who: 'viewer' | 'executor' | 'designer' | 'admin', role: string = who) => connect(await issue(s.p[who], s.p.base, role)) }
}

describe('接続と認証', () => {
  it('資産と実行に使えるトークンだけを受け付ける', async () => {
    const { p } = await w.setup()
    expect((await send(undefined)).status).toBe(401)
    expect((await send('pws_unknown')).status).toBe(401)
    expect((await send(await issue(p.designer, p.base, 'executor', 'notify'))).status).toBe(403)
    const token = await issue(p.designer, p.base, 'designer')
    expect((await send(token)).status).toBe(200)
    expect((await send(token, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await send(token, {}, 'GET')).status).toBe(405)
    expect((await send(token, {}, 'DELETE')).status).toBe(405)
    // ログイン中の Cookie では使えない
    expect((await p.designer.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401)
    await w.sql(`update api_token set revoked_at = $1 where name = 'AI'`, [new Date()])
    expect((await send(token)).status).toBe(401)
  })
  it('使えないツールは一覧に出さず、呼んでも実行しない', async () => {
    const { as, spec } = await world()
    const [viewer, executor, designer] = [await as('viewer'), await as('executor'), await as('designer')]
    expect(await viewer.names()).not.toContain('run_cases')
    expect(await executor.names()).toContain('run_cases')
    expect(await executor.names()).not.toContain('upsert_cases')
    expect(await designer.names()).toHaveLength(17)
    expect((await viewer.call('upsert_cases', { specId: spec.id, dryRun: false, cases: [{ code: 'A' }] })).ok).toBe(false)
    expect(await spec.state('x')).toBeUndefined()
  })
  it('他のプロジェクトの資産には届かない', async () => {
    const [mine, other] = [await world(), await world()]
    const caseId = await other.spec.addCase({ customer: text('秘密の顧客') })
    const ai = await mine.as('designer')
    for (const [name, args] of [
      ['get_spec', { specId: other.spec.id }], ['query_cases', { specId: other.spec.id }], ['upsert_cases', { specId: other.spec.id, dryRun: false, cases: [{ code: 'A' }] }],
      ['validate_spec', { specId: other.spec.id, environmentId: other.envId, caseIds: [caseId] }], ['run_cases', { specId: other.spec.id, environmentId: other.envId, caseIds: [caseId], dryRun: false, idempotencyKey: 'x'.repeat(8) }],
      ['upsert_conditions', { dryRun: false, conditions: [{ code: 'C', title: 'x', caseIds: [caseId] }] }], ['get_failure_detail', { attemptId: randomUUID() }], ['get_run', { batchId: randomUUID() }],
    ] as const) {
      const r = await ai.call(name, args)
      expect(r, name).toMatchObject({ ok: false, body: { error: { code: 'NOT_FOUND' } } })
    }
    expect((await ai.call('search_assets', { q: '秘密' })).body.items).toEqual([])
    expect((await w.sql('select count(*)::int as n from test_condition where project_id = $1', [mine.p.id]))[0].n).toBe(0)
  })
  it('発行した人の役割が下がると、すぐに使えなくなる', async () => {
    const { as, p, spec } = await world()
    const ai = await as('designer')
    await w.sql(`update project_member set role = 'viewer' where project_id = $1 and user_id = $2`, [p.id, p.designer.userId])
    expect(await ai.names()).not.toContain('upsert_cases')
    expect((await ai.call('upsert_cases', { specId: spec.id, dryRun: false, cases: [{ code: 'A' }] })).ok).toBe(false)
  })
})

describe('資産', () => {
  it('ケースを確かめてから登録し、コードで見つけて変える', async () => {
    const { as, spec, p } = await world()
    const ai = await as('designer')
    const cases = [{ code: 'A-1', name: '標準', values: { customer: 'C001', qty: 10, kind: '新規' } }, { code: 'A-2', values: { customer: "'NULL", qty: null, message: '""' } }]
    const dry = await ai.call('upsert_cases', { specId: spec.id, cases })
    expect(dry.body).toMatchObject({ dryRun: true, created: 2, updated: 0 })
    expect((await ai.call('query_cases', { specId: spec.id })).body.total).toBe(0)
    expect((await w.sql(`select count(*)::int as n from audit_log where project_id = $1 and action like 'case.%'`, [p.id]))[0].n).toBe(0)
    const real = await ai.call('upsert_cases', { specId: spec.id, cases, dryRun: false })
    expect(real.body).toMatchObject({ created: 2, updated: 0 })
    const read = (await ai.call('query_cases', { specId: spec.id })).body
    expect(read.items.map((c: { code: string }) => c.code)).toEqual(['A-1', 'A-2'])
    expect(read.items[0]).toMatchObject({ name: '標準', latest: 'PENDING', values: { customer: 'C001', qty: '10', kind: '新規' } })
    expect(read.items[1].values).toEqual({ customer: "'NULL", qty: 'NULL', message: '""' })

    const edit = await ai.call('upsert_cases', { specId: spec.id, dryRun: false, cases: [{ code: 'A-1', version: read.items[0].version, values: { qty: '20' } }, { code: 'A-3' }] })
    expect(edit.body).toMatchObject({ created: 1, updated: 1 })
    expect((await ai.call('query_cases', { specId: spec.id, q: 'A-1' })).body.items[0]).toMatchObject({ name: '標準', values: { customer: 'C001', qty: '20' } })
    // 読んだ後に変わっていれば、全体を反映しない
    const stale = await ai.call('upsert_cases', { specId: spec.id, dryRun: false, cases: [{ code: 'A-4' }, { code: 'A-1', version: read.items[0].version, values: { qty: '30' } }] })
    expect(stale).toMatchObject({ ok: false, body: { error: { code: 'CONFLICT', current: { code: 'A-1', values: { qty: '20' } } } } })
    expect((await ai.call('query_cases', { specId: spec.id })).body.total).toBe(3)
    const [log] = await w.sql(`select channel, token_id from audit_log where project_id = $1 and action like 'case.%' order by id desc limit 1`, [p.id])
    expect(log).toMatchObject({ channel: 'mcp' })
    expect(log.token_id).not.toBeNull()
  })
  it('誤りは、直して呼び直せる形で返し、1件も反映しない', async () => {
    const { as, spec } = await world()
    const ai = await as('designer')
    const r = await ai.call('upsert_cases', { specId: spec.id, dryRun: false, cases: [{ code: 'OK' }, { code: 'NG', values: { qty: '十個', kind: '廃止', nothing: 1 } }] })
    expect(r).toMatchObject({ ok: false, body: { error: { code: 'VALIDATION_FAILED' } } })
    expect(r.body.error.issues.map((i: { path: string }) => i.path)).toEqual(['cases.1.qty', 'cases.1.kind', 'cases.1.nothing'])
    expect(r.body.error.issues[1].message).toContain('新規、変更')
    expect((await ai.call('query_cases', { specId: spec.id })).body.total).toBe(0)
    expect((await ai.call('upsert_cases', { specId: spec.id, cases: [{ code: 'A' }, { code: 'A' }] })).ok).toBe(false)
    expect((await ai.call('upsert_cases', { specId: spec.id, cases: Array.from({ length: 1001 }, (_, i) => ({ code: `X${i}` })) })).ok).toBe(false)
    expect((await ai.call('upsert_cases', { specId: spec.id, cases: Array.from({ length: 1000 }, (_, i) => ({ code: `X${i}` })), dryRun: false })).body.created).toBe(1000)
    const page = (await ai.call('query_cases', { specId: spec.id, limit: 200, cursor: 800 })).body
    expect([page.items.length, page.nextCursor, page.total]).toEqual([200, null, 1000])
  })
  it('機密の値は、設計者より下の役割に見せない', async () => {
    const { as, spec } = await world()
    await spec.addCase({ customer: text('C1'), password: text('p@ss-secret') })
    for (const who of ['viewer', 'executor'] as const) {
      const r = await (await as(who)).call('query_cases', { specId: spec.id })
      expect(JSON.stringify(r.body)).toContain('C1')
      expect(JSON.stringify(r.body)).not.toContain('p@ss-secret')
    }
    // 権限の強い人が発行しても、トークンの役割で見える範囲が決まる
    expect(JSON.stringify((await (await as('admin', 'viewer')).call('query_cases', { specId: spec.id })).body)).not.toContain('p@ss-secret')
  })
  it('共通データ、要求と観点、生成、網羅性、検索', async () => {
    const { as, spec, p, envId } = await world()
    const ai = await as('designer')
    const set = (await p.designer.post(`${p.base}/shared-data`, { code: 'customers', name: '得意先', })).body.id as string
    expect((await p.designer.patch(`${p.base}/shared-data/${set}`, 1, { columns: [column('code'), column('limit', { type: 'number' })].map(({ role: _, ...c }) => c) })).status).toBe(200)
    const rows = [{ key: 'std', values: { code: 'C001', limit: 100 } }, { key: 'std', environmentId: envId, values: { code: 'C900' } }]
    expect((await ai.call('upsert_shared_data', { setId: set, rows, dryRun: false })).body).toMatchObject({ created: 2, updated: 0 })
    expect((await ai.call('upsert_shared_data', { setId: set, rows: [{ key: 'std', values: { limit: 200 } }], dryRun: false })).body).toMatchObject({ created: 0, updated: 1 })
    expect((await p.designer.get(`${p.base}/shared-data/${set}/rows`)).body.items.find((r: { environmentId: string | null }) => !r.environmentId).values).toEqual({ code: text('C001'), limit: num('200') })

    const made = await ai.call('generate_cases', { specId: spec.id, method: 'pairwise', seed: 1, codePrefix: 'G-', dryRun: false, factors: [{ column: 'kind', levels: [{ value: '新規' }, { value: '変更' }] }, { column: 'qty', levels: [{ value: 0 }, { value: 99 }, { value: 'abc', invalid: true }] }], expectations: [{ when: [{ column: 'qty', values: [99] }], set: { message: '登録しました' } }] })
    expect(made.ok, JSON.stringify(made.body)).toBe(true)
    expect(made.body.created).toBeGreaterThanOrEqual(5)
    expect(made.body.undecided).toBeGreaterThan(0)
    const cases = (await ai.call('query_cases', { specId: spec.id })).body.items
    expect(cases).toHaveLength(made.body.created)
    expect(cases[0].code).toBe('G-0001')

    const link = { requirements: [{ code: 'R-1', title: '受注できる' }, { code: 'R-2', title: '取り消せる' }], conditions: [{ code: 'V-1', title: '数量の境界', requirement: 'R-1', specId: spec.id, caseIds: [cases[0].id] }, { code: 'V-2', title: '帳票', excludedReason: '今回は変更しない' }] }
    expect((await ai.call('upsert_conditions', link)).body).toMatchObject({ dryRun: true, requirements: { created: 2 }, conditions: { created: 2 }, linked: 1 })
    expect((await ai.call('get_coverage')).body.requirements.of).toBe(0)
    expect((await ai.call('upsert_conditions', { ...link, dryRun: false })).body).toMatchObject({ linked: 1 })
    expect((await ai.call('upsert_conditions', { conditions: [{ code: 'V-1', title: '数量の境界値' }], dryRun: false })).body.conditions).toEqual({ created: 0, updated: 1 })
    const coverage = (await ai.call('get_coverage')).body
    expect(coverage.requirements).toMatchObject({ n: 1, of: 2, missing: [{ code: 'R-2' }] })
    expect(coverage.open.items).toMatchObject([{ code: 'V-1', title: '数量の境界値', requirement: 'R-1', cases: 1 }])
    expect((await ai.call('upsert_conditions', { conditions: [{ code: 'V-9', title: 'x', requirement: 'なし' }] })).body.error.message).toContain('なし')

    expect((await ai.call('search_assets', { q: 'V-' })).body.items.map((x: { code: string }) => x.code)).toEqual(['V-1', 'V-2'])
    expect((await ai.call('search_assets', { q: 'G-0001' })).body.items).toMatchObject([{ type: 'case', specId: spec.id }])
    const first = (await ai.call('search_assets', { q: 'G-', types: ['case'], limit: 2 })).body
    expect(first.nextCursor).toBe(2)
    expect((await ai.call('search_assets', { q: 'G-', types: ['case'], limit: 2, cursor: 2 })).body.items[0].id).not.toBe(first.items[0].id)
  })
})

describe('実行', () => {
  const finish = () => w.drain()
  it('確かめるだけなら何も送らず、同じキーの再送で二重に実行しない', async () => {
    const { as, spec, envId } = await world()
    const ai = await as('executor')
    const ids = [await spec.addCase({ customer: text('C1'), qty: num('1'), message: text('違う文言') }), await spec.addCase({ customer: text('C2'), qty: num('2') })]
    const sent = () => w.api.received.filter((r) => r.method === 'POST' && r.path.endsWith('/runs')).length
    const before = sent()
    const args = { specId: spec.id, environmentId: envId, caseIds: ids, idempotencyKey: randomUUID() }
    expect((await ai.call('validate_spec', { specId: spec.id, environmentId: envId })).body.total).toBe(2)
    jobs.length = 0
    expect((await ai.call('run_cases', args)).body).toMatchObject({ dryRun: true, started: 2, batches: [{ batchId: null }] })
    jobs.length = 0 // 試験用のジョブの一覧は取り消しに連動しない。製品のジョブは同じDBにあり、一緒に取り消される
    expect((await w.sql('select count(*)::int as n from execution_attempt a join execution e on e.id = a.execution_id where e.case_id = any($1)', [ids]))[0].n).toBe(0)
    const a = (await ai.call('run_cases', { ...args, dryRun: false })).body.batches[0]
    const b = (await ai.call('run_cases', { ...args, dryRun: false })).body.batches[0]
    expect(a.started).toBe(2)
    expect(b.batchId).toBe(a.batchId)
    await finish()
    expect(sent() - before).toBe(2)

    const run = (await ai.call('get_run', { batchId: a.batchId })).body
    expect(run).toMatchObject({ total: 2, finished: 2, attempts: { total: 2 } })
    const failed = (await ai.call('get_run', { batchId: a.batchId, verdicts: ['FAIL'] })).body.attempts.items
    expect(failed.map((x: { caseId: string }) => x.caseId)).toContain(ids[0])
    const detail = (await ai.call('get_failure_detail', { attemptId: failed[0].id })).body
    expect(JSON.stringify(detail)).toContain('違う文言')
    expect((await ai.call('get_run')).body.items[0].id).toBe(a.batchId)

    const again = (await ai.call('control_run', { action: 'rerun_failed', batchId: a.batchId, idempotencyKey: randomUUID(), dryRun: false })).body
    expect(again.started).toBe(failed.length)
    await finish()
    // 終わった実行は取り消せない、または対象がないことを、そのまま伝える
    expect((await ai.call('control_run', { action: 'cancel', batchId: randomUUID(), dryRun: false })).body.error.code).toBe('NOT_FOUND')
    expect((await ai.call('control_run', { action: 'pause', dryRun: false })).body.error.code).toBe('VALIDATION_FAILED')
  })
  it('失敗の再実行は、その実行の結果で選ぶ。ほかの環境の結果に左右されない', async () => {
    const { as, p, spec, systemId, envId } = await world()
    const ai = await as('executor')
    const [a, b] = [await spec.addCase({ customer: text('C1'), qty: num('1'), message: text('違う') }), await spec.addCase({ customer: text('C2'), qty: num('1'), message: text('違う') })]
    const run = async (ids: string[]) => { const r = (await ai.call('run_cases', { specId: spec.id, environmentId: envId, caseIds: ids, idempotencyKey: randomUUID(), dryRun: false })).body.batches[0].batchId; await finish(); return r as string }
    const batch = await run([a, b])
    // 別の環境で a が合格した
    const env2 = (await p.admin.post(`${p.base}/environments`, { name: '別の環境' })).body.id
    await w.sql(`insert into execution (id, project_id, case_id, environment_id, attempt_count, latest_verdict, first_verdict) select $1, project_id, case_id, $2, 1, 'PASS', 'PASS' from execution where case_id = $3`, [randomUUID(), env2, a])
    await w.sql(`insert into execution_attempt (id, project_id, execution_id, batch_id, attempt_no, requested_by, spec_revision_id, case_revision_id, status, verdict, finished_at)
      select $1, t.project_id, n.id, t.batch_id, 1, t.requested_by, t.spec_revision_id, t.case_revision_id, 'COMPLETED', 'PASS', now() from execution_attempt t join execution e on e.id = t.execution_id join execution n on n.case_id = e.case_id and n.environment_id = $2 where e.case_id = $3 and e.environment_id = $4`, [randomUUID(), env2, a, envId])
    void systemId
    const again = () => ai.call('control_run', { action: 'rerun_failed', batchId: batch, idempotencyKey: randomUUID() })
    expect((await again()).body.started).toBe(2)
    // 同じ環境で後から実行し直したケースは、もう含めない
    await run([b])
    expect((await again()).body.started).toBe(1)
    // 新しい実行として数え直したケースも、後から実行し直したものとして扱う
    await spec.run([a], { fresh: true })
    await finish()
    expect((await again()).body.started).toBe(0)
  })
  it('確かめるだけの実行が業務日付を取得し直しても、同じ時のほかの人の実行は、新しい日付で始まる', async () => {
    const x = await w.setup(); await x.withDates()
    const sp = await x.spec('scenario', [column('customer')], [x.order('a', ref('input.customer')), x.order('b', ref('input.customer'), { day: 1 })])
    const [c1, c2] = [await sp.addCase({ customer: text('C') }), await sp.addCase({ customer: text('C') })]
    const ai = await connect(await issue(x.p.executor, x.p.base, 'executor'))
    const before = w.target.businessDate
    await w.sql('alter table environment_observation disable trigger user')
    try {
      w.target.businessDate = '20261001'
      await x.p.executor.post(`${sp.base}/check`, { environmentId: x.envId, caseIds: [c1] })
      await w.sql(`update environment_observation set observed_at = now() - interval '5 minutes' where environment_id = $1`, [x.envId])
      w.target.businessDate = '20261002'
      w.api.hooks.handle = async (r: { path: string }) => { if (r.path.includes('business-date')) await new Promise((ok) => setTimeout(ok, 600)); return false }
      const dry = ai.call('run_cases', { specId: sp.id, environmentId: x.envId, caseIds: [c1], idempotencyKey: randomUUID() })
      await new Promise((ok) => setTimeout(ok, 250))
      // 照会を待つ間、DBのトランザクションを開いたままにしない
      expect((await w.sql(`select count(*)::int as n from pg_stat_activity where datname = current_database() and state = 'idle in transaction'`))[0].n).toBe(0)
      expect((await sp.run([c2])).status).toBe(200)
      expect((await dry).body).toMatchObject({ dryRun: true, started: 1 })
      expect((await sp.attempt(c2)).businessDays[0]).toBe('2026-10-02')
      expect(await sp.state(c1)).toMatchObject({ running: false })
    } finally {
      w.api.hooks.handle = undefined
      w.target.businessDate = before
      await w.sql('alter table environment_observation enable trigger user')
    }
    await finish()
  })
  it('実行中の取消は、確かめるだけでは行わない', async () => {
    const { as, spec, envId } = await world()
    const ai = await as('executor')
    const id = await spec.addCase({ customer: text('C1'), qty: num('1') })
    const { batchId } = (await ai.call('run_cases', { specId: spec.id, environmentId: envId, caseIds: [id], idempotencyKey: randomUUID(), dryRun: false })).body.batches[0]
    expect((await ai.call('control_run', { action: 'cancel', batchId })).body.dryRun).toBe(true)
    expect((await spec.state(id)).running).toBe(true)
    expect((await ai.call('control_run', { action: 'cancel', batchId, dryRun: false })).ok).toBe(true)
    await finish()
    expect((await spec.attempt(id)).status).toBe('CANCELLED')
  })
  it('計画を作り、固定して実行する', async () => {
    const { as, spec, envId } = await world()
    const ai = await as('designer')
    await spec.addCase({ customer: text('C1'), qty: num('1'), message: text('違う') })
    const input = { code: 'ST-1', name: '総合', environmentId: envId, addSpecIds: [spec.id], freeze: true }
    expect((await ai.call('upsert_plan', input)).body).toMatchObject({ dryRun: true, status: 'active', items: 1 })
    expect((await ai.call('get_plan')).body.total).toBe(0)
    const plan = (await ai.call('upsert_plan', { ...input, dryRun: false })).body
    expect((await ai.call('upsert_plan', { code: 'ST-1', targetBuild: '2.0', dryRun: false })).body).toMatchObject({ id: plan.id, name: '総合', targetBuild: '2.0' })
    const run = (await ai.call('run_cases', { planId: plan.id, dryRun: false, idempotencyKey: randomUUID() })).body
    expect(run.started).toBe(1)
    await finish()
    expect((await ai.call('get_plan', { planId: plan.id })).body).toMatchObject({ progress: { totals: { total: 1 } }, targets: { total: 1 } })
    // 計画の実行のやり直しは、計画の版で行う
    const again = (await ai.call('control_run', { action: 'rerun_failed', batchId: run.batches[0].batchId, idempotencyKey: randomUUID(), dryRun: false })).body
    expect(again.started).toBe(1)
    await finish()
    expect((await w.sql('select plan_id from run_batch where id = $1', [again.batches[0].batchId]))[0].plan_id).toBe(plan.id)
  })
})

describe('トークンでできない操作', () => {
  it('REST の全ての入口について、管理と人の操作を拒む', async () => {
    const { p, envId, systemId } = await w.setup()
    const token = await issue(p.admin, p.base, 'designer')
    const doc = (await p.admin.get('/api/openapi.json')).body as { paths: Record<string, Record<string, { requestBody?: unknown }>> }
    const reached: string[] = []
    for (const [path, methods] of Object.entries(doc.paths)) {
      for (const method of Object.keys(methods)) {
        const url = (path.startsWith('/api') ? path : `/api/v1${path}`).replace('{pid}', p.id).replace('{name}', 'x1').replace('{key}', 'x1').replace(/\{[^}]+\}/g, randomUUID())
        const res = await w.h.app.request(url, { method: method.toUpperCase(), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'if-match': '"1"' }, ...(method !== 'get' && { body: '{}' }) })
        await res.body?.cancel()
        if (res.status !== 403 && res.status !== 401) reached.push(`${method.toUpperCase()} ${path.replace('/api/v1', '').replace('/projects/{pid}', '')}`)
      }
    }
    const forbidden = reached.filter((r) => /members|tokens|audit|group-mappings|reconcile|review|accept-date|confirm|\/users|identities|password/.test(r))
    expect(forbidden).toEqual([])
    // 管理者の操作は、正しい入力でも役割の上限で拒む
    const ai = (method: string, path: string, body?: object) => w.h.app.request(`${p.base}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'if-match': '"1"' }, ...(body && { body: JSON.stringify(body) }) })
    for (const [method, path, body] of [
      ['PUT', `/environments/${envId}/endpoints/${systemId}`, { apiBaseUrl: 'http://127.0.0.1:1', maxConcurrency: 1, allowSensitive: true, enabled: true }], ['PUT', '/secrets/key', { value: 'x' }], ['DELETE', '/secrets/key', undefined],
      ['POST', '/systems', { code: 'x', name: 'x' }], ['POST', '/environments', { name: 'x' }], ['PATCH', `/environments/${envId}`, { name: 'x' }], ['POST', '/calendars', { name: 'x', closedWeekdays: [], exceptions: [] }],
    ] as const) expect((await ai(method, path, body)).status, `${method} ${path}`).toBe(403)
    // 入口を増やしたとき、トークンに許すかを必ず決める
    expect(reached.sort()).toMatchSnapshot()
  })
})
