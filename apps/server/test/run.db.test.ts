import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileArtifactStore } from '../src/artifact-store.js'
import { createLogger } from '../src/logger.js'
import { fetchArtifacts } from '../src/run/artifacts.js'
import { Engine } from '../src/run/engine.js'
import { afterRestore, checkArtifacts } from '../src/service/recovery.js'
import { addOrderOperations, type FakeEngine, startFakeEngine } from './fake-engine.js'
import { createHarness, createTestDb, type Harness, jobs, settings, type TestDb } from './harness.js'

let t: TestDb
let h: Harness
let api: FakeEngine
let engine: Engine
const FAST = { pollMin: 0.01, pollMax: 0.02, readRetryDelay: 0.01, backoffMin: 0.01, backoffMax: 0.02 }
beforeAll(async () => {
  t = await createTestDb()
  h = createHarness(t)
})
afterAll(() => t.drop())
beforeEach(async () => {
  api = await startFakeEngine()
  addOrderOperations(api)
  engine = new Engine({ db: t.db, settings, timing: FAST })
  jobs.length = 0
  // 前の試験が残した工程を掃引が拾うと、止めた接続先への再試行を待ち続ける
  await sql(`update step_execution set status = 'CANCELLED', next_check_at = null where status not in ('COMPLETED', 'ERROR', 'SKIPPED', 'CANCELLED')`)
  await sql(`update execution_attempt set status = 'CANCELLED', finished_at = now() where finished_at is null`)
  return () => api.close()
})

/** 登録されたジョブを、なくなるか max 件に達するまで処理する */
const drain = async (max = 500, using = engine): Promise<void> => {
  for (let n = 0; jobs.length > 0 && n < max; n++) {
    jobs.sort((a, b) => a.at - b.at)
    const job = jobs.shift()!
    await new Promise((ok) => setTimeout(ok, Math.max(0, job.at - Date.now())))
    await using.handle(job.id, job.force)
  }
}
const sql = async (text: string, values: unknown[] = []): Promise<any[]> => (await t.pool.query(text, values)).rows // eslint-disable-line @typescript-eslint/no-explicit-any
const submits = () => api.received.filter((r) => r.method === 'POST' && r.path.endsWith('/runs'))

const text = (v: string) => ({ k: 'text', v })
const ref = (path: string) => ({ from: 'ref', path })
const eq = (name: string, actual: string, expected: object) => ({ name, enabled: true, rule: { op: 'eq', actual: ref(actual), expected } })
const column = (key: string, o = {}) => ({ key, title: key, role: 'input', type: 'text', required: false, sensitive: false, ...o })
const columns = [column('customer'), column('qty', { type: 'number' }), column('password', { sensitive: true }), column('message', { role: 'expected' })]

const setup = async (o: { maxConcurrency?: number; allowSensitive?: boolean; steps?: (op: (id: string) => string) => object[] } = {}) => {
  const p = await h.project()
  const systemId = (await p.admin.post(`${p.base}/systems`, { code: 'sales', name: '販売管理' })).body.id as string
  const envId = (await p.admin.post(`${p.base}/environments`, { name: 'ST' })).body.id as string
  const endpoint = `${p.base}/environments/${envId}/endpoints/${systemId}`
  await p.admin.put(endpoint, { apiBaseUrl: api.url, maxConcurrency: o.maxConcurrency ?? 2, allowSensitive: o.allowSensitive ?? false, enabled: true }, 0)
  await p.designer.post(`${endpoint}/sync`)
  const ops = (await p.viewer.get(`${p.base}/operations`)).body.items as { id: string; externalId: string }[]
  const op = (id: string): string => ops.find((x) => x.externalId === id)!.id
  const specId = (await p.designer.post(`${p.base}/specs`, { kind: 'integration', folderId: null, code: 'IT', name: '受注' })).body.id as string
  const base = `${p.base}/specs/${specId}`
  const steps = o.steps?.(op) ?? [
    { key: 'order', name: '受注登録', kind: 'operation', operationId: op('order-create'), inputs: { customer: ref('input.customer'), qty: ref('input.qty') }, assertions: [eq('文言', 'steps.order.message', ref('expected.message'))] },
    { key: 'db', name: 'DB確認', kind: 'operation', operationId: op('orders'), inputs: { orderId: ref('steps.order.orderId') }, assertions: [eq('数量', 'steps.db.rows.0.qty', ref('input.qty'))] },
  ]
  let version = 1
  const define = async (next: object[]) => { const r = await p.designer.put(`${base}/definition`, { columns, steps: next }, version++); expect(r.status, JSON.stringify(r.body)).toBe(200) }
  await define(steps)
  const addCases = async (...list: object[]): Promise<string[]> => {
    const ids = list.map(() => randomUUID())
    expect((await p.designer.batch(`${base}/cases/batchUpdate`, { creates: list.map((values, i) => ({ id: ids[i], afterId: ids[i - 1] ?? null, values })) })).status).toBe(200)
    return ids
  }
  const run = (caseIds: string[], more = {}) => p.executor.batch(`${p.base}/batches`, { specId, environmentId: envId, caseIds, ...more })
  const states = async () => new Map((await p.viewer.post(`${base}/cases/query`, {})).body.items.map((c: { id: string }) => [c.id, c])) as Map<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
  const attempt = async (caseId: string) => (await p.viewer.get(`${p.base}/attempts/${(await states()).get(caseId).attemptId}`)).body
  const act = (stepId: string, action: 'retry' | 'reconcile', body: object = {}) => p.executor.post(`${p.base}/step-executions/${stepId}/${action}`, body)
  return { p, envId, systemId, endpoint, op, base, specId, steps, define, addCases, run, states, attempt, act }
}
const ok = (customer: string, qty = '3', message = '登録しました') => ({ customer: text(customer), qty: { k: 'number', v: qty }, message: text(message) })

describe('実行', () => {
  it('工程を順に実行し、前の出力を使い、検証結果を残す', async () => {
    const { run, addCases, states, attempt } = await setup()
    const [a, b, c] = await addCases(ok('A'), ok('X', '1', '得意先が登録されていません'), ok('B', '3', '違う文言')) as [string, string, string]
    expect((await run([a, b, c])).body).toMatchObject({ started: 3, skipped: [] })
    await drain()
    const s = await states()
    expect(s.get(a)).toMatchObject({ latest: 'PASS', first: 'PASS', attempts: 1, running: false, status: 'COMPLETED', stale: false })
    expect(s.get(c)).toMatchObject({ latest: 'FAIL', status: 'COMPLETED' })
    // 期待どおりの業務エラーは PASS。ただし orderId が NULL なので、照会は送る前にエラーになる
    expect(s.get(b)).toMatchObject({ latest: 'ERROR', status: 'ERROR' })
    const view = await attempt(a)
    expect(view.steps.map((x: any) => [x.status, x.verdict, x.input, x.output])).toEqual([ // eslint-disable-line @typescript-eslint/no-explicit-any
      ['COMPLETED', 'PASS', { customer: 'A', qty: '3' }, { status: 'OK', orderId: 'O-A', message: '登録しました' }],
      ['COMPLETED', 'PASS', { orderId: 'O-A' }, { rows: [{ customer: 'A', qty: 3 }], rowCount: 1 }],
    ])
    expect(view.steps[0].externalSteps).toEqual([{ name: '登録', status: 'passed', durationMs: 34 }])
    expect((await attempt(c)).steps[0].assertions).toMatchObject([{ name: '文言', verdict: 'FAIL', expected: '違う文言', actual: '登録しました' }])
    expect((await attempt(b)).steps.map((x: any) => [x.status, x.verdict, x.outcomeUncertain])).toEqual([['COMPLETED', 'PASS', false], ['ERROR', 'ERROR', false]]) // eslint-disable-line @typescript-eslint/no-explicit-any
  })
  it('入力に問題のあるケースだけを除いて実行し、全件が実行できなければ始めない', async () => {
    const { run, addCases } = await setup()
    const [a, bad] = await addCases(ok('A'), { qty: { k: 'number', v: '1' } }) as [string, string]
    expect((await run([a, bad])).body).toMatchObject({ started: 1, skipped: [{ id: bad, reason: expect.stringContaining('必須') }] })
    const none = await run([bad])
    expect(none.status).toBe(400)
    expect(none.body.error.issues[0].path).toBe(bad)
    expect((await run([a])).body.error.issues[0].message).toBe('実行中です')
  })
  it('同じ要求の再送では、二重に実行しない', async () => {
    const { p, addCases, specId, envId } = await setup()
    const [a] = await addCases(ok('A'))
    const send = () => p.executor.batch(`${p.base}/batches`, { specId, environmentId: envId, caseIds: [a] }, 'same-key-1')
    const [first, second] = [await send(), await send()]
    expect(second.body).toEqual(first.body)
    await drain()
    expect(submits()).toHaveLength(1)
  })
  it('閲覧者は実行・取消できず、他プロジェクトの実行は見えない', async () => {
    const { p, addCases, specId, envId, run, states } = await setup()
    const [a] = await addCases(ok('A')) as [string]
    expect((await p.viewer.batch(`${p.base}/batches`, { specId, environmentId: envId, caseIds: [a] })).status).toBe(403)
    const { batchId } = (await run([a])).body
    expect((await p.viewer.post(`${p.base}/batches/${batchId}/cancel`)).status).toBe(403)
    const other = await h.project()
    const id = (await states()).get(a).attemptId
    expect((await other.admin.get(`${other.base}/attempts/${id}`)).status).toBe(404)
    expect((await other.admin.post(`${other.base}/batches/${batchId}/cancel`)).status).toBe(404)
    expect((await other.admin.post(`${other.base}/step-executions/${randomUUID()}/retry`)).status).toBe(404)
  })
  it('条件で選ぶとき、件数が画面と違えば実行しない', async () => {
    const { run, addCases } = await setup()
    await addCases(ok('A'), ok('B'))
    const body = (expectedCount: number) => run([], { caseIds: undefined, filter: { expectedCount } })
    expect((await body(1)).status).toBe(409)
    expect((await body(2)).body.started).toBe(2)
  })
  it('実行を始めた後の編集は、実行中の試行に影響せず、結果は「編集前」になる', async () => {
    const { run, addCases, states, attempt, p, base, define, steps } = await setup()
    const [a] = await addCases(ok('A')) as [string]
    await run([a])
    await p.designer.batch(`${base}/cases/batchUpdate`, { updates: [{ id: a, version: 1, values: { customer: text('Z') } }] })
    await define([steps[0]!])
    await drain()
    expect(submits()[0]!.body.customer).toBe('A')
    expect((await attempt(a)).steps).toHaveLength(2)
    expect((await states()).get(a)).toMatchObject({ latest: 'PASS', stale: true })
  })
  it('再実行は初回の結果を残し、新しい実行は数え直す', async () => {
    const { run, addCases, states, p } = await setup()
    const [a] = await addCases(ok('CRASH')) as [string]
    await run([a])
    await drain()
    addOrderOperations(api)
    api.behaviour.run = () => ({ status: 'passed', data: { status: 'OK', orderId: 'O-1', message: '登録しました' } })
    api.behaviour.query = () => [{ qty: 3 }]
    await run([a])
    await drain()
    expect((await states()).get(a)).toMatchObject({ first: 'ERROR', latest: 'PASS', attempts: 2 })
    expect((await p.viewer.get(`${p.base}/cases/${a}/attempts`)).body.items.map((x: { verdict: string }) => x.verdict)).toEqual(['PASS', 'ERROR'])
    await run([a], { fresh: true })
    await drain()
    expect((await states()).get(a)).toMatchObject({ first: 'PASS', latest: 'PASS', attempts: 1 })
  })
  it('値の設定と検証だけの工程は、自システム内で終わる', async () => {
    const { run, addCases, attempt, states } = await setup({ steps: (op) => [
      { key: 'v', name: '値', kind: 'set_variable', assertions: [], set: [{ name: 'code', value: ref('run.id') }] },
      { key: 'order', name: '登録', kind: 'operation', operationId: op('order-create'), inputs: { customer: ref('run.code') }, assertions: [] },
      { key: 'last', name: '確認', kind: 'verify', assertions: [eq('ID', 'run.code', ref('run.id'))] },
    ] })
    const [a] = await addCases({}) as [string]
    await run([a])
    await drain()
    const view = await attempt(a)
    expect(view.variables).toEqual([{ name: 'code', value: text(view.id.slice(0, 8)) }])
    expect(submits()[0]!.body.customer).toBe(view.id.slice(0, 8))
    expect(view.steps.map((s: { verdict: string }) => s.verdict)).toEqual(['SKIP', 'SKIP', 'PASS'])
    expect((await states()).get(a).latest).toBe('PASS')
  })
  it('検証が1件もなければ「要確認」になる', async () => {
    const { run, addCases, states } = await setup({ steps: (op) => [{ key: 'order', name: '登録', kind: 'operation', operationId: op('order-create'), inputs: { customer: ref('input.customer') }, assertions: [] }] })
    const [a] = await addCases(ok('A')) as [string]
    await run([a])
    await drain()
    expect((await states()).get(a)).toMatchObject({ latest: 'REVIEW', status: 'COMPLETED' })
  })
})

describe('機密', () => {
  const withPassword = (op: (id: string) => string) => [{
    key: 'order', name: '登録', kind: 'operation', operationId: op('order-create'), inputs: { customer: ref('input.customer'), password: ref('input.password') },
    assertions: [eq('文言', 'steps.order.message', ref('input.password'))],
  }]
  it('送った機密は、DBのどこにも平文で残さない', async () => {
    const { run, addCases, attempt } = await setup({ allowSensitive: true, steps: withPassword })
    const secret = 'himitsu-no-atai'
    api.behaviour.run = (_id, p) => p.customer === 'A' ? { status: 'passed', data: { message: `入力 ${p.password}`, orderId: p.password } } : { status: 'failed', error: { message: `失敗 ${p.password}`, stack: p.password }, steps: [{ name: p.password, status: 'failed', durationMs: 1, error: { message: p.password } }] }
    const ids = await addCases({ customer: text('A'), password: text(secret) }, { customer: text('B'), password: text(secret) })
    await run(ids)
    await drain()
    expect(submits().map((r) => r.body.password)).toEqual([secret, secret])
    for (const table of ['step_execution', 'step_submission', 'assertion_result', 'run_variable', 'execution_attempt', 'audit_log', 'run_batch', 'idempotency_record']) {
      expect(JSON.stringify(await sql(`select * from ${table}`)), table).not.toContain(secret)
    }
    for (const id of ids) expect(JSON.stringify(await attempt(id))).not.toContain(secret)
    expect((await attempt(ids[0]!)).steps[0].output).toEqual({ message: '入力 ＊＊＊', orderId: '＊＊＊' })
  })
  it('実行した後に列を機密に変えると、設計者より下の役割には、過去の結果の値も見せない', async () => {
    const shown = (op: (id: string) => string) => [{ key: 'order', name: '登録', kind: 'operation', operationId: op('order-create'), inputs: { customer: ref('input.customer'), qty: ref('input.qty') }, assertions: [eq('文言', 'steps.order.message', ref('input.customer'))] }]
    const s = await setup({ steps: shown })
    api.behaviour.run = (_id, p) => ({ status: 'passed', data: { message: `受付 ${p.customer}`, orderId: 'O-1' } })
    const [a] = await s.addCases({ customer: text('himitsu-777'), qty: { k: 'number', v: '3' } }) as [string]
    await s.run([a])
    await drain()
    const id = (await s.attempt(a)).id as string
    const see = async (who: typeof s.p.viewer) => (await who.get(`${s.p.base}/attempts/${id}`)).body
    expect(JSON.stringify(await see(s.p.viewer))).toContain('himitsu-777')
    const spec = (await s.p.designer.get(`${s.p.base}/specs/${s.specId}`)).body
    const next = [column('customer', { sensitive: true }), column('qty', { type: 'number', sensitive: true }), ...columns.slice(2)]
    expect((await s.p.designer.put(`${s.p.base}/specs/${s.specId}/definition`, { columns: next, steps: shown((x) => spec.steps.length && x === 'order-create' ? spec.steps[0].operationId : x) }, spec.version)).status).toBe(200)
    for (const who of [s.p.viewer, s.p.executor]) {
      const body = await see(who)
      expect(JSON.stringify(body)).not.toContain('himitsu-777')
      // 短い値も、項目の単位で伏せる
      expect(body).toMatchObject({ values: { qty: { v: '＊＊＊' } }, steps: [{ input: { customer: '＊＊＊', qty: '＊＊＊' }, output: { message: '受付 ＊＊＊', orderId: 'O-1' } }] })
    }
    expect(JSON.stringify(await see(s.p.designer))).toContain('himitsu-777')
  })
  it('環境の秘密値も送る直前に復号し、伏せて残す。許可のない接続先へは送らない', async () => {
    const steps = (op: (id: string) => string) => [{ key: 'order', name: '登録', kind: 'operation', operationId: op('order-create'), inputs: { customer: ref('input.customer'), password: ref('env.pw') }, assertions: [] }]
    const s = await setup({ allowSensitive: true, steps })
    await s.p.admin.put(`${s.p.base}/secrets/pw`, { value: 'kankyo-himitsu' })
    await s.p.admin.put(`${s.p.base}/environments/${s.envId}/values/pw`, { secretName: 'pw' }, 0)
    const [a] = await s.addCases(ok('A')) as [string]
    expect((await s.run([a])).status).toBe(200)
    await drain()
    expect(submits()[0]!.body.password).toBe('kankyo-himitsu')
    expect((await s.attempt(a)).steps[0].input).toEqual({ customer: 'A', password: '＊＊＊' })
    expect(JSON.stringify(await sql('select * from asset_revision'))).not.toContain('kankyo-himitsu')
    // 開始した後に許可が取り消されても、送る直前に止める
    await s.run([a])
    await s.p.admin.put(s.endpoint, { apiBaseUrl: api.url, maxConcurrency: 1, allowSensitive: false, enabled: true }, 1)
    await drain()
    expect(submits()).toHaveLength(1)
    expect((await s.attempt(a)).steps[0]).toMatchObject({ status: 'ERROR', outcomeUncertain: false, error: { message: expect.stringContaining('許可') } })
  })
  it('機密を含むため伏せた出力は、後の工程へ送らない', async () => {
    const s = await setup({ allowSensitive: true, steps: (op) => [...withPassword(op), { key: 'db', name: '照会', kind: 'operation', operationId: op('orders'), inputs: { orderId: ref('steps.order.orderId') }, assertions: [] }] })
    api.behaviour.run = (_id, p) => ({ status: 'passed', data: { orderId: `ID-${p.password}`, message: '' } })
    const [a] = await s.addCases({ customer: text('A'), password: text('himitsu1') }) as [string]
    await s.run([a])
    await drain()
    expect((await s.attempt(a)).steps[1]).toMatchObject({ status: 'ERROR', error: { message: expect.stringContaining('機密') } })
    expect(api.received.some((r) => r.path === '/queries/orders')).toBe(false)
  })
})

describe('同時実行', () => {
  it('接続先の上限を超えて送らず、空いたら次を送る。先に始めた試行を先に進める', async () => {
    const { run, addCases, states } = await setup({ maxConcurrency: 3 })
    let active = 0
    let peak = 0
    const running = new Map<string, number>()
    api.hooks.handle = (r) => {
      if (r.method === 'POST' && r.path.endsWith('/runs')) peak = Math.max(peak, ++active)
      return false
    }
    api.behaviour.run = (_id, p) => {
      const polls = (running.get(p.customer) ?? 0) + 1
      running.set(p.customer, polls)
      if (polls < 3) return undefined
      if (polls === 3) active--
      return { status: 'passed', data: { status: 'OK', orderId: 'O', message: '登録しました' } }
    }
    api.behaviour.query = () => [{ qty: 3 }]
    const ids = await addCases(...Array.from({ length: 20 }, (_, i) => ok(`C${i}`)))
    await run(ids)
    // 重複して配信されたジョブが混ざっても、上限と回数を守る
    const pump = async () => { while ([...(await states()).values()].some((s) => s.running)) { const j = jobs.shift(); if (!j) { await new Promise((r) => setTimeout(r, 5)); continue } if (j.at > Date.now()) await new Promise((r) => setTimeout(r, j.at - Date.now())); await Promise.all([engine.handle(j.id), engine.handle(j.id)]) } }
    await Promise.all([pump(), pump(), pump()])
    expect(peak).toBeLessThanOrEqual(3)
    expect(peak).toBeGreaterThan(1)
    expect(submits()).toHaveLength(20)
    expect([...(await states()).values()].every((s) => s.latest === 'PASS')).toBe(true)
    expect(submits().slice(0, 3).map((r) => r.body.customer).sort()).toEqual(['C0', 'C1', 'C2'])
  }, 30_000)
  it('ジョブがすべて失われても、掃引が正本から回復する', async () => {
    const { run, addCases, states } = await setup({ maxConcurrency: 1 })
    const [a, b] = await addCases(ok('A'), ok('B')) as [string, string]
    await run([a, b])
    jobs.length = 0
    await engine.sweep()
    await drain(1)
    jobs.length = 0
    await sql(`update step_execution set next_check_at = now() - interval '10 seconds' where next_check_at is not null`)
    expect(await engine.sweep()).toBe(1)
    await drain()
    const s = await states()
    expect([s.get(a).latest, s.get(b).latest]).toEqual(['PASS', 'PASS'])
    expect(submits()).toHaveLength(2)
  })
})

describe('障害', () => {
  const lose = (when: (r: { method: string; path: string }) => boolean, after = false) => {
    api.hooks.handle = (r, res) => {
      if (!when(r)) return false
      if (after) { api.runs.set('lost', { id: 'order-create', params: r.body }) }
      res.destroy()
      return true
    }
  }
  const isSubmit = (r: { method: string; path: string }) => r.method === 'POST' && r.path.endsWith('/runs')

  it('更新操作の応答が消えたら再送せず、確認を求める。登録済みなら出力を補って続ける(AT-07)', async () => {
    const { run, addCases, states, attempt, act, p } = await setup()
    const [a] = await addCases(ok('A')) as [string]
    lose(isSubmit, true)
    await run([a])
    await drain()
    await engine.sweep()
    await drain()
    expect(submits()).toHaveLength(1)
    expect((await states()).get(a)).toMatchObject({ running: true, status: 'RECONCILE' })
    const step = (await attempt(a)).steps[0]
    expect(step).toMatchObject({ status: 'RECONCILE', outcomeUncertain: true, neededOutputs: ['message', 'orderId'] })
    const missing = await act(step.id, 'reconcile', { result: 'done', output: {}, comment: '確認' })
    expect(missing.body.error.issues.map((i: { path: string }) => i.path)).toEqual(['output.message', 'output.orderId'])
    expect((await act(step.id, 'reconcile', { result: 'done', output: { orderId: 'O-A', message: 'x', other: '1' }, comment: '確認' })).status).toBe(400)
    expect((await p.viewer.post(`${p.base}/step-executions/${step.id}/reconcile`, { result: 'notExecuted', comment: 'x' })).status).toBe(403)
    api.behaviour.query = () => [{ qty: 3 }]
    expect((await act(step.id, 'reconcile', { result: 'done', output: { orderId: 'O-A', message: '登録しました' }, comment: '受注一覧で確認' })).status).toBe(204)
    await drain()
    expect(submits()).toHaveLength(1)
    const after = await attempt(a)
    expect(after).toMatchObject({ verdict: 'PASS', status: 'COMPLETED' })
    expect(after.steps[0].submissions[0]).toMatchObject({ outcome: 'reconciled_done', reconciliation: { comment: '受注一覧で確認' }, reconciledBy: expect.any(String) })
    expect((await act(step.id, 'reconcile', { result: 'notExecuted', comment: 'x' })).status).toBe(409)
  })
  it('未登録と確認したら、送り直す。確認できなければエラーで終える', async () => {
    const { run, addCases, attempt, act, states } = await setup()
    const [a, b] = await addCases(ok('A'), ok('B')) as [string, string]
    lose(isSubmit)
    await run([a, b])
    await drain()
    api.hooks.handle = undefined
    await act((await attempt(a)).steps[0].id, 'reconcile', { result: 'notExecuted', comment: '一覧になかった' })
    await act((await attempt(b)).steps[0].id, 'reconcile', { result: 'unknown', comment: '照会できない' })
    await drain()
    expect((await states()).get(a)).toMatchObject({ latest: 'PASS' })
    expect((await attempt(a)).steps[0].submissions.map((s: { outcome: string }) => s.outcome)).toEqual(['reconciled_not_executed', 'accepted'])
    expect((await attempt(b)).steps[0]).toMatchObject({ status: 'ERROR', outcomeUncertain: true })
  })
  it('送信中にWorkerが止まったら、期限の後に確認を求める。期限の前の重複配信では何もしない', async () => {
    const { run, addCases, attempt, states } = await setup()
    const [a] = await addCases(ok('A')) as [string]
    let release = (): void => {}
    api.hooks.handle = (r) => (isSubmit(r) ? new Promise((done) => { release = () => done(false) }) : false)
    await run([a])
    const id = jobs[0]!.id
    const hanging = drain(1)
    while (submits().length === 0) await new Promise((r) => setTimeout(r, 5))
    await engine.handle(id)
    expect((await attempt(a)).steps[0].status).toBe('SUBMITTING')
    await sql(`update step_submission set deadline_at = now() - interval '1 second'`)
    await engine.handle(id)
    expect((await attempt(a)).steps[0].status).toBe('RECONCILE')
    // 止まっていたWorkerが動き出し、受付の応答を記録できた場合は、確認が不要になる
    release()
    await hanging
    await drain()
    expect((await states()).get(a).latest).toBe('PASS')
    expect(submits()).toHaveLength(1)
  })
  it('混雑や接続不能では、間隔を空けて送り直す', async () => {
    const { run, addCases, attempt, states } = await setup()
    const [a] = await addCases(ok('A')) as [string]
    let refused = 0
    api.hooks.handle = (r, res) => {
      if (!isSubmit(r) || refused >= 2) return false
      refused++
      res.writeHead(503).end('{"error":{"message":"Queue is full"}}')
      return true
    }
    await run([a])
    await drain(1)
    expect((await attempt(a)).steps[0]).toMatchObject({ status: 'READY', reason: expect.stringContaining('満杯') })
    await drain()
    expect((await states()).get(a).latest).toBe('PASS')
    expect((await attempt(a)).steps[0].submissions.map((s: { outcome: string }) => s.outcome)).toEqual(['not_accepted', 'not_accepted', 'accepted'])
  })
  it.each([['interrupted', '再起動'], ['404', '記録がありません']])('実行中に接続先が %s を返したら、更新操作は確認を求める', async (kind, reason) => {
    const { run, addCases, attempt } = await setup()
    const [a] = await addCases(ok('A')) as [string]
    api.behaviour.run = () => ({ status: 'interrupted' })
    if (kind === '404') api.hooks.handle = (r) => { if (r.method === 'GET') api.runs.clear(); return false }
    await run([a])
    await drain()
    expect((await attempt(a)).steps[0]).toMatchObject({ status: 'RECONCILE', reason: expect.stringContaining(reason) })
    expect(submits()).toHaveLength(1)
  })
  it('照会できない間は結果不明とせず、照会を続ける', async () => {
    const { run, addCases, states, attempt } = await setup()
    const [a] = await addCases(ok('A')) as [string]
    lose((r) => r.path.includes('/runs/'))
    await run([a])
    await drain(5)
    expect((await attempt(a)).steps[0]).toMatchObject({ status: 'RUNNING', reason: expect.stringContaining('照会を続けています') })
    api.hooks.handle = undefined
    await drain()
    expect((await states()).get(a).latest).toBe('PASS')
  })
  it('外部の実行が上限時間を過ぎても終わらなければ、確認を求める', async () => {
    const { run, addCases, attempt } = await setup()
    const [a] = await addCases(ok('A')) as [string]
    api.behaviour.run = () => undefined
    await run([a])
    await drain(500, new Engine({ db: t.db, settings, timing: { ...FAST, externalLimit: 0.1 } }))
    expect((await attempt(a)).steps[0]).toMatchObject({ status: 'RECONCILE' })
  })
  it('照会の一時的な失敗は回数を限ってやり直し、だめならエラーにする', async () => {
    const { run, addCases, attempt, states } = await setup()
    const [a, b] = await addCases(ok('A'), ok('B')) as [string, string]
    let failures = 1
    api.hooks.handle = (r, res) => {
      if (!r.path.startsWith('/queries/orders') || failures-- <= 0) return false
      res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":{"message":"DB未設定"}}')
      return true
    }
    await run([a])
    await drain()
    expect((await states()).get(a).latest).toBe('PASS')
    failures = 99
    await run([b])
    await drain()
    expect((await attempt(b)).steps[1]).toMatchObject({ status: 'ERROR', outcomeUncertain: false, error: { message: 'DB未設定（3回試しました）' } })
  })
  it('失敗した更新工程のやり直しは、未登録の確認を求める', async () => {
    const { run, addCases, attempt, act, states } = await setup()
    const [a] = await addCases(ok('CRASH')) as [string]
    await run([a])
    await drain()
    const step = (await attempt(a)).steps[0]
    expect(step).toMatchObject({ status: 'ERROR', outcomeUncertain: true, error: { at: '受注画面を開く' } })
    expect((await act(step.id, 'retry')).status).toBe(400)
    api.behaviour.run = () => ({ status: 'passed', data: { status: 'OK', orderId: 'O', message: '登録しました' } })
    api.behaviour.query = () => [{ qty: 3 }]
    expect((await act(step.id, 'retry', { confirmedNotExecuted: true })).status).toBe(204)
    await drain()
    expect((await states()).get(a)).toMatchObject({ first: 'ERROR', latest: 'PASS', attempts: 1 })
    // 新しい試行を始めた後は、古い試行を動かせない
    api.behaviour.run = () => ({ status: 'failed', error: { message: 'x' } })
    await run([a]); await drain()
    const old = (await attempt(a)).steps[0]
    await run([a]); await drain()
    expect((await act(old.id, 'retry', { confirmedNotExecuted: true })).status).toBe(409)
  })
})

describe('取消', () => {
  it('送信前は止め、送信済みは結果を回収してから止める。後の工程は始めない', async () => {
    const { p, run, addCases, states, attempt } = await setup({ maxConcurrency: 1 })
    const [a, b] = await addCases(ok('A'), ok('B')) as [string, string]
    let done = false
    api.behaviour.run = () => (done ? { status: 'passed', data: { status: 'OK', orderId: 'O', message: '登録しました' } } : undefined)
    const { batchId } = (await run([a, b])).body
    await drain(2)
    expect((await p.executor.post(`${p.base}/batches/${batchId}/cancel`)).body).toEqual({ cancelled: 2 })
    let s = await states()
    expect([s.get(a).status, s.get(b).status]).toEqual(['CANCELLING', 'CANCELLED'])
    done = true
    await drain()
    s = await states()
    expect(s.get(a)).toMatchObject({ status: 'CANCELLED', running: false })
    expect((await attempt(a)).steps.map((x: { status: string }) => x.status)).toEqual(['COMPLETED', 'CANCELLED'])
    expect(submits()).toHaveLength(1)
    expect((await p.viewer.get(`${p.base}/batches?id=${batchId}`)).body.items[0]).toMatchObject({ total: 2, finished: 2 })
    expect((await p.executor.post(`${p.base}/batches/${batchId}/cancel`)).status).toBe(409)
    expect((await run([b])).status).toBe(200)
  })
  it('結果不明の工程を取り消すと、更新された可能性を残して終わる', async () => {
    const { p, run, addCases, states, attempt } = await setup()
    const [a] = await addCases(ok('A')) as [string]
    api.behaviour.run = () => ({ status: 'interrupted' })
    await run([a])
    await drain()
    await p.executor.post(`${p.base}/attempts/${(await states()).get(a).attemptId}/cancel`)
    expect((await attempt(a)).steps[0]).toMatchObject({ status: 'CANCELLED', outcomeUncertain: true })
    expect((await states()).get(a).status).toBe('CANCELLED')
  })
})

describe('証跡', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('image')])
  const ZIP = Buffer.from('PK\u0003\u0004trace', 'latin1')
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pws-artifact-'))
    settings.artifacts = new FileArtifactStore(dir)
    return async () => { settings.artifacts = undefined; await rm(dir, { recursive: true }) }
  })
  const collect = () => fetchArtifacts({ db: t.db, settings }, createLogger('silent', 'test'))
  const setupCrash = async (o = {}) => {
    const s = await setup(o)
    const [a] = await s.addCases({ customer: text('CRASH'), password: text('himitsu-pw') }) as [string]
    await s.run([a])
    await drain()
    const artifacts = async () => (await s.attempt(a)).steps[0].artifacts as { id: string; kind: string; status: string; statusReason: string; contentType: string; sizeBytes: number }[]
    return { ...s, artifacts, url: async (i: number) => `${s.p.base}/artifacts/${(await artifacts())[i]!.id}/content` }
  }

  it('取り込んだ画像は閲覧者も、Trace は設計者以上だけが開け、監査に残る', async () => {
    api.files.set('failure.png', PNG).set('trace.zip', ZIP)
    const s = await setupCrash()
    expect((await s.artifacts()).map((x) => x.status)).toEqual(['pending', 'pending'])
    expect((await s.p.viewer.get(await s.url(0))).status).toBe(409)
    await collect()
    expect(await s.artifacts()).toMatchObject([{ kind: 'screenshot', status: 'available', contentType: 'image/png', sizeBytes: PNG.length }, { kind: 'trace', status: 'available', contentType: 'application/zip' }])
    const image = await s.p.viewer.get(await s.url(0))
    expect(image.status).toBe(200)
    expect(image.headers.get('content-disposition')).toMatch(/^inline/)
    expect(image.headers.get('content-security-policy')).toContain('sandbox')
    expect(image.headers.get('x-content-type-options')).toBe('nosniff')
    expect((await s.p.executor.get(await s.url(1))).status).toBe(403)
    const trace = await s.p.designer.get(await s.url(1))
    expect(trace.status).toBe(200)
    expect(trace.headers.get('content-disposition')).toMatch(/^attachment/)
    expect(await sql(`select actor_id from audit_log where action = 'artifact.view_restricted' and project_id = $1`, [s.p.id])).toEqual([{ actor_id: s.p.designer.userId }])
    expect((await s.p.outsider.get(await s.url(0))).status).toBe(404)
    const other = await h.project()
    expect((await other.admin.get((await s.url(0)).replace(s.p.id, other.id))).status).toBe(404)
  })
  it('機密を送った操作の Trace は取り込まない', async () => {
    api.files.set('failure.png', PNG).set('trace.zip', ZIP)
    const s = await setupCrash({ allowSensitive: true, steps: (op: (id: string) => string) => [{ key: 'order', name: '登録', kind: 'operation', operationId: op('order-create'), inputs: { customer: ref('input.customer'), password: ref('input.password') }, assertions: [] }] })
    await collect()
    expect(await s.artifacts()).toMatchObject([{ status: 'available' }, { status: 'withheld', statusReason: expect.stringContaining('機密') }])
    expect(api.received.some((r) => r.path.endsWith('trace.zip'))).toBe(false)
  })
  it('保存先が満杯のあいだは待ち、空きができたら取り込む。24時間だめなら理由を残す', async () => {
    api.files.set('failure.png', PNG).set('trace.zip', ZIP)
    const s = await setupCrash()
    const put = vi.spyOn(FileArtifactStore.prototype, 'put').mockRejectedValue(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC', syscall: 'write' }))
    onTestFinished(() => void put.mockRestore())
    const retry = async () => { await sql(`update artifact set fetch_after = now() where fetch_after is not null and project_id = $1`, [s.p.id]); await collect() }
    for (let i = 0; i < 5; i++) await retry()
    expect(await s.artifacts()).toMatchObject(Array(2).fill({ status: 'pending', statusReason: expect.stringContaining('保存先に書き込めない') }))
    put.mockRestore()
    await retry()
    expect(await s.artifacts()).toMatchObject(Array(2).fill({ status: 'available', statusReason: null }))

    const late = await setupCrash()
    await sql(`update artifact set created_at = now() - interval '25 hours', fetch_attempts = 2 where project_id = $1`, [late.p.id])
    vi.spyOn(FileArtifactStore.prototype, 'put').mockRejectedValue(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC', syscall: 'write' }))
    onTestFinished(() => void vi.restoreAllMocks())
    await collect()
    expect((await late.artifacts())[0]!.status).toBe('unavailable')
  })
  it('取り込めなければ間隔を空けて試し、3回だめなら理由を残す。途中のファイルは残さない', async () => {
    api.files.set('trace.zip', Buffer.from('<script>alert(1)</script>'))
    const s = await setupCrash()
    for (let i = 0; i < 3; i++) {
      await collect()
      expect((await s.artifacts())[0]!.status).toBe(i < 2 ? 'pending' : 'unavailable')
      await sql(`update artifact set fetch_after = now() where fetch_after is not null and project_id = $1`, [s.p.id])
    }
    // 接続先が HTML と名乗っても、表示できる種類としては扱わない
    expect(await s.artifacts()).toMatchObject([{ statusReason: '接続先から取り込めませんでした' }, { status: 'available', contentType: 'application/octet-stream' }])
    expect(await readdir(join(dir, s.p.id))).toHaveLength(1)
    // 判定は証跡の有無に左右されない
    expect([...(await s.states()).values()][0]).toMatchObject({ latest: 'ERROR' })
  })
  it('保存先のファイルが失われていれば、その旨を示す', async () => {
    api.files.set('failure.png', PNG).set('trace.zip', ZIP)
    const s = await setupCrash()
    await collect()
    await rm(join(dir, s.p.id), { recursive: true })
    const r = await s.p.viewer.get(await s.url(0))
    expect(r.status).toBe(409)
    expect(r.body.error.message).toContain('見つかりません')
  })
  it('保存先の設定がなければ、取り込まない理由を残す', async () => {
    settings.artifacts = undefined
    expect(await (await setupCrash()).artifacts()).toMatchObject([{ status: 'unavailable', statusReason: '証跡の保存先が設定されていません' }, { status: 'unavailable' }])
  })
  it('実行のまとまりごとに、対象のケースと結果を返す', async () => {
    const s = await setup()
    const ids = await s.addCases(ok('A'), ok('B', '3', '違う文言'))
    const { batchId } = (await s.run(ids)).body
    await drain()
    const { items } = (await s.p.viewer.get(`${s.p.base}/batches/${batchId}/attempts`)).body
    expect(items.map((i: { caseId: string; verdict: string }) => [i.caseId, i.verdict])).toEqual([[ids[0], 'PASS'], [ids[1], 'FAIL']])
    expect((await s.p.viewer.get(`${s.p.base}/batches`)).body.items).toMatchObject([{ id: batchId, specId: s.specId, specName: '受注' }])
    expect((await s.p.outsider.get(`${s.p.base}/batches/${batchId}/attempts`)).status).toBe(404)
  })
})

/** 独立レビュー(Phase 1)で見つかった誤りが、戻らないことを確かめる */
describe('レビューで見つかった誤り', () => {
  const one = (op: (id: string) => string) => ({ key: 'order', name: '登録', kind: 'operation', operationId: op('order-create'), inputs: { customer: ref('input.customer') }, assertions: [eq('文言', 'steps.order.message', ref('expected.message'))] })
  const addEnvironment = async (s: Awaited<ReturnType<typeof setup>>, name: string): Promise<string> => {
    const id = (await s.p.admin.post(`${s.p.base}/environments`, { name })).body.id as string
    const e = `${s.p.base}/environments/${id}/endpoints/${s.systemId}`
    await s.p.admin.put(e, { apiBaseUrl: api.url, maxConcurrency: 2, allowSensitive: true, enabled: true }, 0)
    expect((await s.p.designer.post(`${e}/sync`)).status).toBe(200)
    return id
  }
  /** Worker と同じく、想定外の例外では postpone する */
  const drainLikeWorker = async (using: Engine, max = 60): Promise<void> => {
    for (let n = 0; n < max; n++) {
      if (jobs.length === 0) { await new Promise((r) => setTimeout(r, 15)); await using.sweep(); if (jobs.length === 0) continue }
      const j = jobs.shift()!
      await new Promise((r) => setTimeout(r, Math.max(0, j.at - Date.now())))
      await using.handle(j.id).catch(() => using.postpone(j.id))
    }
  }
  const impatient = (more = {}) => new Engine({ db: t.db, settings, timing: { ...FAST, sweepGrace: 0, postponeDelay: 0.01, ...more } })

  it('環境を替えて実行しても、最後に始めた試行の結果を表に示す', async () => {
    const s = await setup({ steps: (op) => [one(op)] })
    const [a] = await s.addCases(ok('A')) as [string]
    const other = await addEnvironment(s, 'IT環境')
    await s.run([a])
    await drain()
    await s.run([a], { environmentId: other })
    await drain()
    expect((await s.states()).get(a)).toMatchObject({ latest: 'PASS', environment: 'IT環境' })
    api.behaviour.run = () => ({ status: 'passed', data: { message: '違う文言' } })
    await s.run([a])
    await drain()
    expect((await s.states()).get(a)).toMatchObject({ latest: 'FAIL', environment: 'ST', attempts: 2 })
  })
  it('結果の確定で、入力していない項目を空文字とみなさない。配列の中の項目も入力できる', async () => {
    const s = await setup({ steps: (op) => [{ ...one(op), assertions: [{ name: 'a', enabled: true, rule: { op: 'isBlank', actual: ref('steps.order.message') } }, { name: '候補', enabled: true, rule: { op: 'in', actual: ref('input.customer'), list: [ref('steps.order.message'), ref('steps.order.codes')] } }, eq('明細', 'steps.order.items.0.code', { from: 'const', value: text('X1') })] }] })
    const [a] = await s.addCases(ok('A')) as [string]
    api.behaviour.run = () => ({ status: 'interrupted' })
    await s.run([a])
    await drain()
    const step = (await s.attempt(a)).steps[0]
    expect(step).toMatchObject({ status: 'RECONCILE', neededOutputs: ['message', 'items.0.code'] })
    const refused = await s.act(step.id, 'reconcile', { result: 'done', comment: '確認', output: { 'items.0.code': 'X1' } })
    expect(refused.body.error.issues).toEqual([{ path: 'output.message', message: expect.stringContaining('入力してください') }])
    expect((await s.act(step.id, 'reconcile', { result: 'done', comment: '確認', output: { message: '登録', 'items.0.code': 'X1' } })).status).toBe(204)
    expect((await s.attempt(a)).steps[0].assertions.map((x: { verdict: string }) => x.verdict)).toEqual(['FAIL', 'ERROR', 'PASS'])
  })
  it('途中で切れた文字を含む結果も保存し、接続先を占有し続けない', async () => {
    const s = await setup({ maxConcurrency: 1, steps: (op) => [one(op)] })
    const [a, b] = await s.addCases(ok('A'), ok('B')) as [string, string]
    api.behaviour.run = () => ({ status: 'passed', data: { message: '登録\ud83d', '\ud83d': 1 } })
    await s.run([a, b])
    await drain()
    for (const id of [a, b]) expect((await s.attempt(id)).steps[0]).toMatchObject({ status: 'COMPLETED', output: { message: '登録\ufffd' } })
  })
  it('鍵を失っても、照会は期限で終わり、送る前の工程はエラーになって後続を止めない', async () => {
    const s = await setup({ maxConcurrency: 1, allowSensitive: true, steps: (op) => [{ ...one(op), inputs: { customer: ref('input.customer'), password: ref('input.password') } }] })
    await s.p.admin.put(`${s.p.base}/secrets/pw`, { value: 'himitsu-1' })
    expect((await s.p.admin.put(`${s.p.base}/environments/${s.envId}/values/pw`, { secretName: 'pw' }, 0)).status).toBe(204)
    const usesSecret = { ...ok('A'), password: { k: 'ref', path: 'env.pw' } }
    const [a, b, c] = await s.addCases(usesSecret, usesSecret, ok('C')) as [string, string, string]
    api.behaviour.run = (_id, input) => (input.customer === 'A' ? undefined : { status: 'passed', data: { message: '登録しました' } })
    await s.run([a, b, c])
    await drain(1)
    expect((await s.attempt(a)).steps[0].status).toBe('RUNNING')
    await sql(`update secret set key_id = 'lost' where project_id = $1`, [s.p.id])
    await drainLikeWorker(impatient({ externalLimit: 0.2 }), 40)
    expect((await s.attempt(a)).steps[0].status).toBe('RECONCILE')
    expect((await s.attempt(b)).steps[0]).toMatchObject({ status: 'ERROR', error: { message: expect.stringContaining('復号できません') } })
    expect((await s.states()).get(c).latest).toBe('PASS')
  })
  it('環境別の値から参照した秘密値と共通データも、正しく送る', async () => {
    const s = await setup({ allowSensitive: true, steps: (op) => [{ ...one(op), inputs: { customer: ref('env.who'), password: ref('env.pw2') } }] })
    const put = (key: string, body: object) => s.p.admin.put(`${s.p.base}/environments/${s.envId}/values/${key}`, body, 0)
    await s.p.admin.put(`${s.p.base}/secrets/pw`, { value: 'himitsu-1' })
    const id = (await s.p.designer.post(`${s.p.base}/shared-data`, { code: 'cust', name: '得意先' })).body.id
    const { role: _r, ...code } = column('code')
    await s.p.designer.patch(`${s.p.base}/shared-data/${id}`, 1, { columns: [code] })
    const row = randomUUID()
    expect((await s.p.designer.batch(`${s.p.base}/shared-data/${id}/rows/batchUpdate`, { creates: [{ id: row, key: 'A', environmentId: null, values: { code: text('001') } }] })).status).toBe(200)
    for (const [k, v] of [['pw', { secretName: 'pw' }], ['pw2', { value: { k: 'ref', path: 'env.pw' } }], ['who', { value: { k: 'ref', path: 'shared.cust.A.code' } }], ['other', { value: text('1') }]] as const) expect((await put(k, v)).status).toBe(204)
    const [a] = await s.addCases(ok('A')) as [string]
    await s.run([a])
    await drain()
    expect(submits()[0]!.body).toMatchObject({ customer: '001', password: 'himitsu-1' })
    // 使っていない値を変えても編集前にせず、使った共通データを変えたら編集前にする
    expect((await s.p.admin.put(`${s.p.base}/environments/${s.envId}/values/other`, { value: text('2') }, 1)).status).toBe(204)
    expect((await s.states()).get(a)).toMatchObject({ latest: 'PASS', stale: false })
    expect((await s.p.designer.batch(`${s.p.base}/shared-data/${id}/rows/batchUpdate`, { updates: [{ id: row, version: 1, values: { code: text('002') } }] })).status).toBe(200)
    expect((await s.states()).get(a)).toMatchObject({ latest: 'PASS', stale: true })
  })
  it('空文字の期待値で「含む」などを使うと、実行前に知らせる', async () => {
    const s = await setup({ steps: (op) => [{ ...one(op), assertions: [{ name: 'a', enabled: true, rule: { op: 'contains', actual: ref('steps.order.message'), expected: ref('expected.message') } }] }] })
    const [a, b] = await s.addCases(ok('A', '1', ''), { customer: text('B') }) as [string, string]
    const checked = (await s.p.viewer.post(`${s.base}/check`, { environmentId: s.envId, caseIds: [a, b] })).body
    expect(checked).toMatchObject({ runnable: 1, cases: [{ id: a, findings: [{ level: 'error', message: expect.stringContaining('空文字') }] }] })
  })
  it('値の設定が途中で失敗しても、やり直せる', async () => {
    const s = await setup({ steps: (op) => [one(op), { key: 'v', name: '値', kind: 'set_variable', assertions: [], set: [{ name: 'x', value: ref('run.id') }, { name: 'y', value: ref('steps.order.nothing') }] }] })
    const [a] = await s.addCases(ok('A')) as [string]
    await s.run([a])
    await drain()
    const step = (await s.attempt(a)).steps[1]
    expect(step.status).toBe('ERROR')
    expect((await s.act(step.id, 'retry', { confirmedNotExecuted: false })).status).toBe(204)
    expect((await s.attempt(a))).toMatchObject({ status: 'ERROR', variables: [] })
  })
  it('新しい実行があるケースでは、古い実行の工程をやり直せない', async () => {
    const s = await setup({ steps: (op) => [one(op)] })
    const [a] = await s.addCases(ok('CRASH')) as [string]
    await s.run([a])
    await drain()
    const old = (await s.attempt(a)).steps[0]
    expect(old.status).toBe('ERROR')
    expect((await s.run([a], { fresh: true })).body.started).toBe(1)
    expect((await s.act(old.id, 'retry', { confirmedNotExecuted: true })).body.error.message).toContain('より新しい実行')
  })
  it('自システム内の工程から始まる実行は Worker が進め、ジョブが失われても回復する', async () => {
    const s = await setup({ steps: (op) => [{ key: 'v', name: '値', kind: 'set_variable', assertions: [], set: [{ name: 'x', value: ref('run.id') }] }, one(op)] })
    const ids = await s.addCases(...Array.from({ length: 1000 }, (_, i) => ok(`C${i}`)))
    const started = performance.now()
    const { batchId } = (await s.run(ids)).body
    expect(performance.now() - started).toBeLessThan(3000)
    expect(jobs).toHaveLength(1000)
    expect((await s.p.executor.post(`${s.p.base}/batches/${batchId}/cancel`)).status).toBe(200)
    await s.run([ids[0]!])
    jobs.length = 0
    await sql(`update step_execution set next_check_at = now() - interval '2 minutes' where status = 'READY' and project_id = $1`, [s.p.id])
    await engine.sweep()
    await drain()
    expect((await s.states()).get(ids[0]!).latest).toBe('PASS')
  })
})

describe('拡張した検証', () => {
  const check = (name: string, rule: object) => ({ name, enabled: true, rule })
  const value = (v: string) => ({ from: 'const', value: { k: 'number', v } })
  const lines = [{ customer: 'A', qty: 2 }, { customer: 'B', qty: 5 }]
  const verified = async (rules: object[], rows: object[] = lines, shared?: (s: Awaited<ReturnType<typeof setup>>) => Promise<unknown>) => {
    const others = api.behaviour.query
    api.behaviour.query = (id, p) => (id === 'orders' ? rows : others(id, p))
    const s = await setup()
    await shared?.(s)
    const steps = [s.steps[0], { ...s.steps[1], assertions: rules }] as object[]
    const saved = await s.p.designer.put(`${s.base}/definition`, { columns, steps }, 2)
    if (saved.status !== 200) return { s, issues: saved.body.error.issues as { path: string; message: string }[] }
    const [id] = await s.addCases(ok('A', '7')) as [string]
    expect((await s.run([id])).status).toBe(200)
    await drain()
    return { s, id, results: (await s.attempt(id)).steps[1].assertions }
  }
  const match = (customer: object) => ({ rows: 'equal', actual: ref('steps.db.rows'), columns: [{ actual: 'customer', expected: 'customer', key: true }, { actual: 'qty', expected: 'qty' }], expected: { from: 'shared', path: 'shared.lines', match: { column: 'case', value: customer } } })
  const addLines = async ({ p }: Awaited<ReturnType<typeof setup>>): Promise<void> => {
    const set = `${p.base}/shared-data/${(await p.designer.post(`${p.base}/shared-data`, { code: 'lines', name: '期待する明細' })).body.id}`
    await p.designer.patch(set, 1, { columns: [['case', 'text'], ['customer', 'text'], ['qty', 'number']].map(([key, type]) => ({ key, title: key, type, required: false, sensitive: false })) })
    const row = (key: string, c: string, qty: string) => ({ id: randomUUID(), key, environmentId: null, values: { case: text('A'), customer: text(c), qty: { k: 'number', v: qty } } })
    expect((await p.designer.batch(`${set}/rows/batchUpdate`, { creates: [row('1', 'B', '4'), row('2', 'A', '2')], updates: [], deletes: [] })).status).toBe(200)
  }
  it('明細・集計・各行・登録済みの検証を、照会の結果に使える', async () => {
    const { s, results } = await verified([
      check('合計', { op: 'eq', actual: { from: 'calc', fn: 'sum', args: [ref('steps.db.rows.*.qty')] }, expected: ref('input.qty') }),
      check('各行', { each: 'every', of: ref('steps.db.rows'), rule: { all: [{ op: 'gte', actual: ref('row.qty'), expected: value('1') }, { op: 'in', actual: ref('row.customer'), list: [{ from: 'const', value: text('A') }, { from: 'const', value: text('B') }] }] } }),
      check('得意先', { set: 'equal', actual: ref('steps.db.rows.*.customer'), list: [{ from: 'const', value: text('B') }] }),
      check('税額', { registered: 'consumptionTax', args: { net: value('1005'), rate: value('10'), rounding: { from: 'const', value: text('切捨て') }, tax: value('100') } }),
      check('明細', match(ref('input.customer'))),
    ], lines, addLines)
    expect(results.map((r: { name: string; verdict: string }) => [r.name, r.verdict])).toEqual([['合計', 'PASS'], ['各行', 'PASS'], ['得意先', 'FAIL'], ['税額', 'PASS'], ['明細', 'FAIL']])
    expect(results[2].reason).toBe('余分な値: 「A」')
    expect(results[4].actual).toEqual({ rows: 2, missing: [], extra: [], different: [{ row: 'customer=B', column: 'qty', expected: '4', actual: '5' }] })
    // 行を指定しない参照でも、使った共通データの版を固定し、利用箇所に示す
    const set = (await s.p.viewer.get(`${s.p.base}/shared-data`)).body.items[0].id
    expect((await s.p.viewer.get(`${s.p.base}/shared-data/${set}/usages`)).body.items).toMatchObject([{ inSteps: true }])
    const frozen = await sql('select r.content from attempt_asset a join asset_revision r on r.id = a.revision_id where r.asset_type = $1 and r.asset_id = $2', ['shared_data', set])
    expect(frozen).toHaveLength(1)
  })
  it('誤った条件は、保存のときに場所を示して拒否する', async () => {
    const at = async (rule: object): Promise<string[] | undefined> => (await verified([check('x', rule)])).issues?.map((i) => i.message)
    expect(await at({ op: 'in', actual: ref('input.customer'), list: [] })).toEqual(['候補の値を追加してください'])
    expect(await at({ ...match(ref('input.customer')), columns: [{ actual: 'qty', expected: 'qty' }] })).toEqual([expect.stringContaining('行を対応付ける列')])
    expect(await at({ op: 'eq', actual: ref('row.qty'), expected: value('1') })).toEqual(['row.qty は参照できません'])
    expect(await at({ op: 'eq', actual: { from: 'calc', fn: 'div', args: [value('1')] }, expected: value('1') })).toEqual(['計算に使う値の数が正しくありません'])
    expect(await at({ registered: 'nothing', args: {} })).toEqual(['検証 nothing は登録されていません'])
  })
  it('共通データがなければ、送る前に示す', async () => {
    const s = await setup()
    await s.p.designer.put(`${s.base}/definition`, { columns, steps: [s.steps[0], { ...s.steps[1], assertions: [check('明細', match(ref('input.customer')))] }] }, 2)
    const [id] = await s.addCases(ok('A')) as [string]
    expect((await s.run([id])).body.error.issues[0].message).toContain('共通データ lines がありません')
    expect(submits()).toHaveLength(0)
  })
})

describe('手動判定と失敗の原因', () => {
  const failing = async (n = 1) => {
    const s = await setup()
    const ids = await s.addCases(...Array.from({ length: n }, (_, i) => ok(`A${i}`, '3', '違う文言')))
    await s.run(ids); await drain()
    const attemptIds = await Promise.all(ids.map(async (id) => (await s.attempt(id)).id as string))
    const record = (kind: 'reviews' | 'failure-notes', body: object, who = s.p.executor) => who.post(`${s.p.base}/attempts/${kind}`, { attemptIds, ...body })
    return { ...s, ids, attemptIds, record, one: async () => (await s.attempt(ids[0]!)) }
  }

  it('自動の判定を残したまま手動で判定し、集計に反映し、取り消せる(AT-08)', async () => {
    const { p, ids, record, states, one, attemptIds } = await failing(2)
    expect((await record('reviews', { verdict: 'PASS', comment: ' ' })).status).toBe(400)
    expect((await record('reviews', { verdict: null, comment: 'なし' })).status).toBe(409)
    expect((await record('reviews', { verdict: 'PASS', comment: '画面で確認した' })).body).toEqual({ recorded: 2 })
    expect((await states()).get(ids[0]!)).toMatchObject({ latest: 'PASS', first: 'FAIL', manual: true })
    expect(await one()).toMatchObject({ verdict: 'FAIL', manualVerdict: 'PASS', reviews: [{ verdict: 'PASS', comment: '画面で確認した' }] })
    expect((await p.viewer.get(`${p.base}/batches`)).body.items[0]).toMatchObject({ verdicts: { PASS: 2 }, manual: 2 })
    expect((await p.viewer.post(`${p.base}/specs/${(await p.viewer.get(`${p.base}/batches`)).body.items[0].specId}/cases/query`, { verdicts: ['PASS'] })).body.items).toHaveLength(2)

    expect((await record('reviews', { verdict: null, comment: '見間違えた' })).body).toEqual({ recorded: 2 })
    expect((await states()).get(ids[0]!)).toMatchObject({ latest: 'FAIL', manual: false })
    expect((await one()).reviews.map((r: { verdict: string | null }) => r.verdict)).toEqual([null, 'PASS'])
    await expect(sql('update manual_review set comment = $1', ['x'])).rejects.toThrow(/append-only/)
    expect(await sql(`select count(*)::int as n from audit_log where action = 'attempt.review' and project_id = (select project_id from execution_attempt where id = $1)`, [attemptIds[0]])).toEqual([{ n: 2 }])
  })

  it('失敗の原因と障害票を記録し、最新の記録を表に示す', async () => {
    const { ids, record, states, one } = await failing()
    for (const ticketUrl of ['javascript:alert(1)', 'ftp://x/1', 'https://a b']) expect((await record('failure-notes', { cause: 'product_defect', ticketUrl })).status).toBe(400)
    expect((await record('failure-notes', { cause: 'investigating' })).status).toBe(200)
    expect((await record('failure-notes', { cause: 'product_defect', ticketId: 'BUG-1', ticketUrl: 'https://tickets.example/BUG-1', comment: '文言の誤り' })).status).toBe(200)
    expect((await states()).get(ids[0]!)).toMatchObject({ latest: 'FAIL', cause: 'product_defect', ticketId: 'BUG-1' })
    expect((await one()).failures).toMatchObject([{ cause: 'product_defect', ticketUrl: 'https://tickets.example/BUG-1' }, { cause: 'investigating' }])
  })

  it('記録できるのは、実行者以上が、終わった最新の試行にだけ。1件でも当てはまらなければ何も記録しない', async () => {
    const { p, ids, record, run, attempt, addCases, attemptIds } = await failing()
    const body = { verdict: 'PASS', comment: 'x' }
    expect((await record('reviews', body, p.viewer)).status).toBe(403)
    const other = await h.project()
    expect((await other.executor.post(`${other.base}/attempts/reviews`, { attemptIds, ...body })).status).toBe(404)
    const [b] = await addCases(ok('B')) as [string]
    await run([b])
    const mixed = await record('reviews', { ...body, attemptIds: [...attemptIds, (await attempt(b)).id] })
    expect(mixed).toMatchObject({ status: 409, body: { error: { message: expect.stringContaining('1件は、まだ終わっていません') } } })
    expect((await attempt(ids[0]!)).reviews).toEqual([])
    await drain()
    await run([ids[0]!]); await drain()
    expect((await record('reviews', body)).body.error.message).toContain('最新の試行ではありません')
    expect((await attempt(ids[0]!)).manualVerdict).toBeNull()
  })

  it('工程をやり直すと、前の結果への手動判定は取り消され、記録は残る', async () => {
    const s = await setup()
    const [id] = await s.addCases(ok('CRASH')) as [string]
    await s.run([id]); await drain()
    const a = await s.attempt(id)
    await s.p.executor.post(`${s.p.base}/attempts/reviews`, { attemptIds: [a.id], verdict: 'PASS', comment: '手で登録した' })
    expect((await s.act(a.steps[0].id, 'retry', { confirmedNotExecuted: true })).status).toBe(204)
    await drain()
    const after = await s.attempt(id)
    expect(after).toMatchObject({ manualVerdict: null })
    expect(after.reviews.map((r: { verdict: string | null }) => r.verdict)).toEqual([null, 'PASS'])
    expect((await s.states()).get(id)).toMatchObject({ latest: after.verdict, manual: false })
  })
})

describe('バックアップからの復元', () => {
  it('復元した後は、人が確かめて再開するまで、更新操作を送らない。送信中だった工程は結果の確認を求める', async () => {
    const { run, addCases, states, attempt, p } = await setup({ maxConcurrency: 1 })
    const [a, b, done] = await addCases(ok('A'), ok('B'), ok('C')) as [string, string, string]
    await run([done])
    await drain()
    await run([a, b])
    // A は送信の記録だけが残り、B は順番待ち。この状態のバックアップへ戻したとする
    jobs.length = 0
    const [step] = await sql(`select s.id, s.attempt_id from step_execution s join execution_attempt t on t.id = s.attempt_id join execution e on e.id = t.execution_id where e.case_id = $1 and s.status = 'READY'`, [a])
    await sql(`update step_execution set status = 'SUBMITTING', started_at = now(), next_check_at = now() - interval '1 hour' where id = $1`, [step.id])
    await sql(`insert into step_submission (step_execution_id, submission_no, api_base_url, deadline_at) values ($1, 1, $2, now() - interval '1 hour')`, [step.id, api.url])
    const before = submits().length
    const token = (await p.executor.post(`${p.base}/tokens`, { name: 'CI', scope: 'api', role: 'executor', days: 30 })).body.token as string

    const r = await afterRestore(t.db)
    expect(r.paused).toBe(2)
    expect(r.sessions).toBeGreaterThan(0)
    expect(r.tokens).toContainEqual(expect.objectContaining({ name: 'CI', prefix: token.slice(0, r.tokens[0]!.prefix.length) }))
    expect((await p.executor.get(p.base)).status).toBe(401)
    await p.executor.login()
    await p.viewer.login()
    for (let n = 0; n < 3; n++) { await engine.sweep(); await drain() }
    expect(submits()).toHaveLength(before)
    expect((await states()).get(a)).toMatchObject({ status: 'PAUSED' })
    expect((await attempt(a)).steps[0]).toMatchObject({ status: 'RECONCILE', outcomeUncertain: true })
    expect((await attempt(b)).restored).toBe(true)
    expect((await attempt(b)).steps[0].status).toBe('READY')
    expect((await states()).get(done)).toMatchObject({ latest: 'PASS' })

    // 確かめたことを示した人だけが再開できる。APIトークンでは再開できない
    const url = `${p.base}/attempts/${(await attempt(b)).id}/resume`
    const byToken = (body: object) => h.app.request(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    expect(JSON.stringify((await p.executor.post(url)).body.error)).toContain('復元した')
    for (const body of [{}, { confirmedRestored: true }]) expect((await byToken(body)).status).toBe(403)
    const [batch] = (await p.executor.get(`${p.base}/batches?open=true`)).body.items
    expect(batch).toMatchObject({ paused: 2, restored: 2 })
    expect((await p.executor.post(`${p.base}/batches/${batch.id}/resume`, {})).status).toBe(400)
    await engine.sweep(); await drain()
    expect(submits()).toHaveLength(before)
    expect((await p.executor.post(url, { confirmedRestored: true })).status).toBe(200)
    await engine.sweep()
    await drain()
    expect(submits()).toHaveLength(before + 1)
    const after = await attempt(b)
    expect(after).toMatchObject({ status: 'COMPLETED', verdict: 'PASS' })
    expect(after.restored).toBe(false)
  })
  it('エラーで終わっていた試行は、確かめるまで工程をやり直せない。証跡の保持期間は「消さない」に戻す', async () => {
    const s = await setup()
    const [id] = await s.addCases(ok('CRASH')) as [string]
    await s.run([id]); await drain()
    const a = await s.attempt(id)
    expect(a).toMatchObject({ status: 'ERROR', restored: false })
    // 更新の結果が不明でない失敗でも、復元の後は確かめる
    await sql('update step_execution set outcome_uncertain = false where id = $1', [a.steps[0].id])
    await sql('update project set evidence_days = 30 where id = $1', [s.p.id])
    const r = await afterRestore(t.db)
    expect(r.failed).toBeGreaterThan(0)
    expect(r.retention).toEqual([expect.objectContaining({ days: 30 })])
    expect((await sql('select evidence_days from project where id = $1', [s.p.id]))[0].evidence_days).toBeNull()
    await s.p.executor.login(); await s.p.viewer.login()
    expect(await s.attempt(id)).toMatchObject({ restored: true })
    expect(JSON.stringify((await s.act(a.steps[0].id, 'retry', { confirmedNotExecuted: false })).body.error)).toContain('復元した')
    expect((await s.act(a.steps[0].id, 'retry', { confirmedNotExecuted: true })).status).toBe(204)
    await drain()
    expect(await s.attempt(id)).toMatchObject({ restored: false })
  })
  it('取り消して実行し直しても、人が確かめるまで送らない。APIトークンでは実行し直せない', async () => {
    const s = await setup({ maxConcurrency: 1 })
    const [bad, wait, other] = await s.addCases(ok('CRASH'), ok('B'), ok('C')) as [string, string, string]
    await s.run([bad]); await drain()
    await s.run([wait]); jobs.length = 0
    await afterRestore(t.db)
    await s.p.executor.login(); await s.p.viewer.login()
    const token = (await s.p.executor.post(`${s.p.base}/tokens`, { name: 'CI', scope: 'api', role: 'executor', days: 30 })).body.token as string
    expect((await s.p.executor.post(`${s.p.base}/attempts/${(await s.attempt(wait)).id}/cancel`)).status).toBe(200)
    const before = submits().length
    for (const fresh of [false, true]) for (const more of [{}, { confirmedRestored: true }]) {
      const r = await h.app.request(`${s.p.base}/batches`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ specId: s.specId, environmentId: s.envId, caseIds: [bad, wait], fresh, ...more }) })
      expect(r.status).toBe(403)
      if (!('confirmedRestored' in more)) expect((await s.run([bad, wait], { fresh })).body.error.message).toContain('2件')
    }
    expect((await s.p.executor.post(`${s.p.base}/specs/${s.specId}/check`, { environmentId: s.envId, caseIds: [bad, wait, other] })).body.restored).toBe(2)
    expect((await s.run([other])).body.started).toBe(1)
    await drain()
    expect(submits()).toHaveLength(before + 1)
    expect((await s.run([bad, wait], { confirmedRestored: true })).body.started).toBe(2)
    await drain()
    expect((await s.attempt(wait)).verdict).toBe('PASS')
    // 確かめた後は、もう尋ねない
    expect((await s.run([bad, wait])).body.started).toBe(2)
  })
  it('証跡の記録とファイルを照合し、指定したときだけ直す。最近のファイルと、別のものには触らない', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pws-restore-'))
    const store = new FileArtifactStore(dir)
    settings.artifacts = store
    try {
      api.files.set('failure.png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('x')])).set('trace.zip', Buffer.from('PK\u0003\u0004trace', 'latin1'))
      // ほかの試験の証跡は、別の場所にある
      await sql(`update artifact set status = 'expired', status_reason = 'x', storage_key = null where status = 'available'`)
      const s = await setup()
      const [a] = await s.addCases({ customer: text('CRASH') }) as [string]
      await s.run([a])
      await drain()
      await fetchArtifacts({ db: t.db, settings }, createLogger('silent', 'test'))
      const [x, y] = await sql(`select storage_key as key from artifact where project_id = $1 and status = 'available' order by kind`, [s.p.id])
      await rm(join(dir, x.key))
      const put = async (age: number): Promise<string> => {
        const key = `${s.p.id}/${randomUUID()}`
        await writeFile(join(dir, key), 'orphan')
        await utimes(join(dir, key), new Date(), new Date(Date.now() - age))
        return key
      }
      const [old, fresh] = [await put(2 * 86_400_000), await put(0)]
      await writeFile(join(dir, 'README.txt'), 'other')
      const found = await checkArtifacts(t.db, store)
      expect(found).toEqual({ available: 1, missing: 1, found: 0, orphans: 1, orphanBytes: 6 })
      expect(await store.exists(old)).toBe(true)
      expect(await checkArtifacts(t.db, store, { fix: true })).toEqual(found)
      expect([await store.exists(old), await store.exists(fresh), await store.exists(y.key)]).toEqual([false, true, true])
      expect(await checkArtifacts(t.db, store)).toEqual({ available: 1, missing: 0, found: 0, orphans: 0, orphanBytes: 0 })
      expect((await s.attempt(a)).steps[0].artifacts).toContainEqual(expect.objectContaining({ status: 'unavailable', statusReason: expect.stringContaining('見つかりません') }))
      expect(await readdir(dir)).toContain('README.txt')

      // 保存先を間違えても、何も変えない。強いて変えた後でも、正しい保存先でやり直せば戻る
      const wrong = new FileArtifactStore(await mkdtemp(join(dir, 'wrong-')))
      await expect(checkArtifacts(t.db, wrong, { fix: true })).rejects.toThrow('ファイルがなく')
      await expect(checkArtifacts(t.db, new FileArtifactStore(join(dir, 'not-mounted')), { fix: true })).rejects.toThrow('ENOENT')
      expect(await checkArtifacts(t.db, store)).toMatchObject({ available: 1 })
      await checkArtifacts(t.db, wrong, { fix: true, force: true })
      await utimes(join(dir, y.key), new Date(), new Date(Date.now() - 2 * 86_400_000))
      expect(await checkArtifacts(t.db, store, { fix: true })).toMatchObject({ available: 0, found: 1, orphans: 0 })
      expect(await checkArtifacts(t.db, store)).toMatchObject({ available: 1, missing: 0, found: 0 })
      expect(await store.exists(y.key)).toBe(true)
    } finally {
      settings.artifacts = undefined
      await rm(dir, { recursive: true })
    }
  })
})
