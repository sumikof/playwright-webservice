import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { jobs } from './harness.js'
import { column, constant, createScenarioWorld, eq, ref, type ScenarioWorld, text } from './scenario-fixture.js'

/** Phase 2 の独立レビューで見つかった誤りが、再び起きないことを確かめる */
let w: ScenarioWorld
beforeAll(async () => { w = await createScenarioWorld() })
afterAll(() => w.close())
beforeEach(() => { jobs.length = 0; w.api.received.length = 0; w.api.hooks.handle = undefined; w.target.businessDate = '20261001'; w.target.batches.clear() })
type Setup = Awaited<ReturnType<ScenarioWorld['setup']>>
const sent = (): { customer: string }[] => w.api.received.filter((r) => r.method === 'POST' && r.path.endsWith('/runs')).map((r) => r.body)
const wait = (key: string, condition: object, more = {}) => ({ key, name: key, kind: 'wait', assertions: [], condition, ...more })
const call = (key: string, procedureId: string, inputs: object = {}) => ({ key, name: key, kind: 'procedure', procedureId, inputs, assertions: [] })
const again = async () => { await w.poke(); await w.drain() }
/** 共通データ who の行 A、列 v */
const shared = async ({ p }: Setup, value: object) => {
  const id = (await p.designer.post(`${p.base}/shared-data`, { code: 'who', name: '得意先' })).body.id as string
  await p.designer.patch(`${p.base}/shared-data/${id}`, 1, { columns: [{ key: 'v', title: '値', type: 'text', required: false, sensitive: false }] })
  expect((await p.designer.batch(`${p.base}/shared-data/${id}/rows/batchUpdate`, { creates: [{ id: randomUUID(), key: 'A', environmentId: null, values: { v: value } }], updates: [], deletes: [] })).status).toBe(200)
}

describe('待機のジョブ', () => {
  it('日付を待つ工程と待機のジョブは、確認と起こす知らせを繰り返しても増えない', async () => {
    const s = await w.setup()
    await s.withDates({ manual: true })
    const spec = await s.spec('scenario', [], [s.order('b', constant(text('B')), { day: 1 }), wait('sig', { kind: 'signal', key: constant(text('go')) }, { after: [] })])
    const c = await spec.addCase({})
    await spec.run([c], { businessDate: '2026-10-01' })
    await w.drain()
    for (let i = 0; i < 4; i++) await again()
    expect(jobs).toHaveLength(2)
    // 状態が変わるたびに起こしても、後から届く元のジョブは次を登録しない
    for (const day of ['2026-09-28', '2026-09-29', '2026-09-30']) {
      await s.p.executor.post(`${s.p.base}/environments/${s.envId}/state`, { kind: 'business_date', date: day })
      await w.drain()
    }
    expect(jobs.length).toBeGreaterThan(2)
    await again()
    await again()
    expect(jobs).toHaveLength(2)
    expect(await spec.statuses(c)).toEqual({ b: 'READY', sig: 'WAITING' })
    expect(sent()).toEqual([])
  })

  it('前の待機が使った通知では、後の同じ名前の待機を進めない。同時に待つ工程は1つの通知で進む', async () => {
    const s = await w.setup()
    const go = { kind: 'signal', key: constant(text('nightly')) }
    const spec = await s.spec('scenario', [], [wait('d0', go), wait('d0b', go, { after: [] }), wait('d1', go, { after: [{ key: 'd0' }, { key: 'd0b' }] })])
    expect(spec.first.status, JSON.stringify(spec.first.body)).toBe(200)
    const c = await spec.addCase({})
    await spec.run([c])
    await w.drain()
    const signal = (dedupeKey: string) => s.p.executor.post(`${s.p.base}/environments/${s.envId}/signals/nightly`, { dedupeKey })
    await signal('1')
    await w.drain()
    expect(await spec.statuses(c)).toEqual({ d0: 'COMPLETED', d0b: 'COMPLETED', d1: 'WAITING' })
    await again()
    expect((await spec.statuses(c)).d1).toBe('WAITING')
    await signal('2')
    await w.drain()
    expect((await spec.statuses(c)).d1).toBe('COMPLETED')
  })

  it('利用者が無効になったら、待機の照会も止める', async () => {
    const s = await w.setup()
    const spec = await s.spec('scenario', [], [wait('look', { kind: 'query', operationId: s.op('orders'), inputs: { orderId: constant(text('O-NONE')) }, until: { op: 'gte', actual: ref('steps.look.rowCount'), expected: constant({ k: 'number', v: '1' }) } })])
    const c = await spec.addCase({})
    await spec.run([c])
    await w.drain()
    const [{ id }] = await w.sql('select requested_by as id from execution_attempt where id = $1', [(await spec.state(c)).attemptId]) as [{ id: string }]
    await w.sql('update app_user set disabled_at = now() where id = $1', [id])
    w.api.received.length = 0
    await again()
    expect((await spec.attempt(c)).steps[0]).toMatchObject({ status: 'ERROR', error: { message: expect.stringContaining('利用者が無効') } })
    expect(w.api.received.filter((r) => r.path.startsWith('/queries/orders'))).toEqual([])
  })
})

describe('送る内容', () => {
  it('共通データを通して業務日付を使う場合も、日付を決めてから送る', async () => {
    const s = await w.setup()
    await shared(s, { k: 'ref', path: 'day.1' })
    const spec = await s.spec('integration', [], [s.order('a', ref('shared.who.A.v'))])
    const c = await spec.addCase({})
    const refused = await spec.run([c])
    expect(refused.status).toBe(400)
    expect(JSON.stringify(refused.body)).toContain('業務日付')
    await s.withDates()
    expect((await spec.run([c])).status).toBe(200)
    await w.drain()
    expect(sent().map((b) => b.customer)).toEqual(['2026-10-02'])
  })

  it('待っている間に読取から更新へ直した操作は、応答を失っても送り直さない', async () => {
    const s = await w.setup()
    await s.withDates()
    const spec = await s.spec('scenario', [], [s.order('b', constant(text('B')), { day: 1 })])
    const c = await spec.addCase({})
    await spec.run([c])
    await w.drain()
    await w.sql(`update step_execution set side_effect = 'read' where attempt_id = $1`, [(await spec.state(c)).attemptId])
    w.target.businessDate = '20261002'
    w.api.hooks.handle = (r, res) => { if (r.method !== 'POST' || !r.path.endsWith('/runs')) return false; res.destroy(); return true }
    await again()
    await again()
    expect((await spec.statuses(c)).b).toBe('RECONCILE')
    expect(sent()).toHaveLength(1)
  })

  it('接続先が受け付けられない間は、日付を確かめた工程も続けて送らない', async () => {
    const s = await w.setup()
    await s.withDates()
    const spec = await s.spec('scenario', [], [s.order('b', constant(text('B')), { day: 1 })])
    const cases = [await spec.addCase({}), await spec.addCase({}), await spec.addCase({})]
    await spec.run(cases)
    await w.drain()
    w.target.businessDate = '20261002'
    w.api.hooks.handle = (r, res) => { if (r.method !== 'POST' || !r.path.endsWith('/runs')) return false; res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":{"message":"Queue is full"}}'); return true }
    await w.poke()
    const slow = w.engineWith({ backoffMin: 60, backoffMax: 60 })
    for (let n = 0; n < 20 && jobs.some((j) => j.at <= Date.now()); n++) { const i = jobs.findIndex((j) => j.at <= Date.now()); await slow.handle(jobs.splice(i, 1)[0]!.id) }
    expect(sent()).toHaveLength(1)
  })

  it('選んだ枝の名前が機密の値と同じでも、枝を見失わない', async () => {
    const s = await w.setup()
    const spec = await s.spec('integration', [column('pin', { sensitive: true })], [
      { key: 'q', name: 'q', kind: 'branch', assertions: [], cases: [{ branch: 'approved', when: eq('input.pin', constant(text('approved'))) }], otherwise: 'other' },
      s.order('yes', constant(text('YES')), { after: [{ key: 'q', branch: 'approved' }] }),
    ])
    expect(spec.first.status, JSON.stringify(spec.first.body)).toBe(200)
    const c = await spec.addCase({ pin: text('approved') })
    await spec.run([c])
    await w.drain()
    expect(await spec.statuses(c)).toEqual({ q: 'COMPLETED', yes: 'COMPLETED' })
    expect((await spec.attempt(c)).steps[0].output.reason).not.toContain('approved')
  })
})

describe('中断・やり直し・取消', () => {
  it('中断の途中で最後の工程がエラーになっても、やり直せる', async () => {
    const s = await w.setup()
    const spec = await s.spec('scenario', [], [s.order('a', constant(text('A')))])
    const c = await spec.addCase({})
    w.api.hooks.handle = (r, res) => { if (r.method !== 'POST' || !r.path.endsWith('/runs')) return false; res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"だめ"}}'); return true }
    await spec.run([c])
    const { attemptId } = await spec.state(c)
    await w.sql(`update execution_attempt set intent = 'PAUSE' where id = $1`, [attemptId])
    await w.sql(`update step_execution set status = 'ERROR', verdict = 'ERROR' where attempt_id = $1`, [attemptId])
    await w.sql(`update execution_attempt set status = 'ERROR', verdict = 'ERROR', finished_at = now() where id = $1`, [attemptId])
    w.api.hooks.handle = undefined
    expect((await s.act((await spec.attempt(c)).steps[0].id, 'retry')).status).toBe(204)
    await w.drain()
    expect((await spec.state(c)).status).toBe('COMPLETED')
  })

  it('動いている途中のケースをまとめて中断・再開・取消でき、確定した不合格は取消の後も残る', async () => {
    const s = await w.setup()
    const spec = await s.spec('scenario', [], [s.order('a', constant(text('A')), { assertions: [{ id: 'x', name: 'x', severity: 'major', enabled: true, rule: eq('steps.a.orderId', constant(text('違う'))) }] }), wait('sig', { kind: 'signal', key: constant(text('go')) }), s.order('b', constant(text('B')))])
    expect(spec.first.status, JSON.stringify(spec.first.body)).toBe(200)
    const cases = [await spec.addCase({}), await spec.addCase({})]
    const url = `${s.p.base}/batches/${(await spec.run(cases)).body.batchId}`
    await w.drain()
    expect((await s.p.executor.post(`${url}/pause`, {})).body).toEqual({ changed: 2 })
    await s.p.executor.post(`${s.p.base}/environments/${s.envId}/signals/go`, { dedupeKey: '1' })
    await w.drain()
    expect(await spec.statuses(cases[0]!)).toEqual({ a: 'COMPLETED', sig: 'COMPLETED', b: 'BLOCKED' })
    await s.p.executor.post(`${url}/resume`, {})
    // 再開した直後に取り消しても、送らずに終わる
    expect((await s.p.executor.post(`${url}/cancel`, {})).body).toEqual({ cancelled: 2 })
    await w.drain()
    expect(sent()).toHaveLength(2)
    expect(await spec.state(cases[0]!)).toMatchObject({ status: 'CANCELLED', latest: 'FAIL' })
  })

  it('1万件の待機中のケースを、まとめて短時間で中断・再開・取消できる', async () => {
    const s = await w.setup()
    await s.withDates({ manual: true })
    const spec = await s.spec('scenario', [], [wait('b', { kind: 'batch', key: 'ACC010', day: 0 }), s.order('o', constant(text('B')))])
    const ids = [...new Array(10_000)].map(() => randomUUID())
    for (let i = 0; i < ids.length; i += 2000) expect((await s.p.designer.batch(`${spec.base}/cases/batchUpdate`, { creates: ids.slice(i, i + 2000).map((id) => ({ id, afterId: null, values: {} })) })).status).toBe(200)
    const url = `${s.p.base}/batches/${(await spec.run(ids, { businessDate: '2026-10-01' })).body.batchId}`
    jobs.length = 0
    await w.sql(`insert into wait_condition (step_execution_id, position, kind, config) select id, 0, 'batch', '{"key":"ACC010","date":"2026-10-01"}' from step_execution where step_path = 'b' and project_id = $1`, [s.p.id])
    await w.sql(`update step_execution set status = 'WAITING', started_at = now(), next_check_at = now() + interval '1 minute' where step_path = 'b' and project_id = $1`, [s.p.id])
    await w.sql(`update execution_attempt set status = 'WAITING', started_at = now() where project_id = $1`, [s.p.id])
    const took: Record<string, number> = {}
    const timed = async (name: string, work: () => Promise<{ status: number }>): Promise<void> => { const t = performance.now(); expect((await work()).status).toBeLessThan(300); took[name] = Math.round(performance.now() - t) }
    await timed('中断', () => s.p.executor.post(`${url}/pause`, {}))
    await timed('再開', () => s.p.executor.post(`${url}/resume`, {}))
    await timed('状態の登録', () => s.p.executor.post(`${s.p.base}/environments/${s.envId}/state`, { kind: 'batch', key: 'ACC010', date: '2026-09-30', done: true }))
    await timed('取消', () => s.p.executor.post(`${url}/cancel`, {}))
    jobs.length = 0
    if (process.env.PERF) console.log(took)
    expect(Object.entries(took).filter(([, ms]) => ms > 5000)).toEqual([])
  }, 60_000)

  it('再開のジョブが失われても、掃引が続きを進める', async () => {
    const s = await w.setup()
    const spec = await s.spec('scenario', [], [wait('sig', { kind: 'signal', key: constant(text('go')) }), s.order('b', constant(text('B')))])
    const c = await spec.addCase({})
    await spec.run([c])
    await w.drain()
    const url = `${s.p.base}/attempts/${(await spec.state(c)).attemptId}`
    await s.p.executor.post(`${url}/pause`, {})
    await s.p.executor.post(`${s.p.base}/environments/${s.envId}/signals/go`, { dedupeKey: '1' })
    await w.drain()
    await s.p.executor.post(`${url}/resume`, {})
    jobs.length = 0
    await w.sql(`update step_execution set next_check_at = next_check_at - interval '2 minutes' where next_check_at is not null`)
    await w.engine.sweep()
    await w.drain()
    expect(sent().map((b) => b.customer)).toEqual(['B'])
    expect(await w.sql('select 1 from step_execution where next_check_at is not null and attempt_id = $1', [(await spec.state(c)).attemptId])).toEqual([])
  })
})

describe('版と定義', () => {
  it('計画から外したケースを戻したら、固定し直すまで実行できない。古い版とも混ざらない', async () => {
    const s = await w.setup()
    const { p } = s
    const spec = await s.spec('integration', [], [s.order('a', constant(text('V1')))])
    const [a, b] = [await spec.addCase({}), await spec.addCase({})]
    const url = `${p.base}/plans/${(await p.designer.post(`${p.base}/plans`, { code: 'P', name: 'P', environmentId: s.envId, targetBuild: null, startsOn: null, endsOn: null })).body.id}`
    const freeze = async () => p.designer.raw('POST', `${url}/freeze`, undefined, { 'if-match': `"${(await p.viewer.get(url)).body.version}"` })
    const items = (body: object) => p.designer.post(`${url}/items/batchUpdate`, body)
    await items({ addCaseIds: [a, b] })
    await freeze()
    await items({ removeCaseIds: [a] })
    await spec.save({ steps: [s.order('a', constant(text('V2')))] })
    await freeze()
    await items({ addCaseIds: [a] })
    expect((await p.viewer.get(url)).body).toMatchObject({ items: 2, unfrozen: 1 })
    expect((await p.executor.post(`${url}/check`, {})).body).toMatchObject({ total: 1, executed: 0, dated: false, writes: [{ name: expect.any(String) }] })
    expect((await p.executor.batch(`${url}/run`, {})).body).toMatchObject({ batches: [{ started: 1 }] })
    await w.drain()
    expect(sent().map((x) => x.customer)).toEqual(['V2'])
    expect((await p.executor.post(`${url}/check`, {})).body).toMatchObject({ executed: 1 })
    expect((await p.viewer.post(`${url}/check`, {})).status).toBe(403)
  })

  it('保管していた仕様を戻すと、その間に変わった共通手順を反映する', async () => {
    const s = await w.setup()
    const proc = await s.spec('procedure', [], [s.order('in', constant(text('P1')))])
    const spec = await s.spec('integration', [], [call('p', proc.id)])
    const c = await spec.addCase({})
    const patch = async (body: object) => s.p.designer.patch(spec.base, (await s.p.viewer.get(spec.base)).body.version, body)
    expect((await patch({ archived: true })).status).toBe(200)
    await proc.save({ steps: [s.order('in', constant(text('P2')))] })
    expect((await patch({ archived: false })).status).toBe(200)
    await spec.run([c])
    await w.drain()
    expect(await spec.state(c)).toMatchObject({ latest: 'REVIEW', stale: false })
  })

  it('定義の保存と実行の開始が重なっても、互いに待ち合って失敗しない', async () => {
    const s = await w.setup()
    const spec = await s.spec('integration', [], [s.order('a', constant(text('A')))])
    const cases = [...new Array(12)].map(() => randomUUID())
    await s.p.designer.batch(`${spec.base}/cases/batchUpdate`, { creates: cases.map((id) => ({ id, afterId: null, values: {} })) })
    const results = await Promise.all(cases.flatMap((c, i) => [spec.run([c]), ...(i % 3 === 0 ? [spec.save({ steps: [s.order('a', constant(text(`A${i}`)))] })] : [])]))
    expect(results.filter((r) => r.status >= 500)).toEqual([])
  })

  it('履歴の印と同じ名前の列は作れない', async () => {
    const s = await w.setup()
    for (const key of ['created', 'deleted', 'restored']) expect((await s.spec('integration', [column(key)], [s.order('a', constant(text('A')))])).first.status).toBe(400)
  })

  it('呼び出す側が大きくなりすぎる共通手順は保存させず、機密の入力への固定値も断る', async () => {
    const s = await w.setup()
    const many = (n: number) => [...new Array(n)].map((_, i) => s.order(`s${i}`, constant(text('x'))))
    const proc = await s.spec('procedure', [], many(2))
    const top = await s.spec('integration', [], [...new Array(10)].map((_, i) => call(`c${i}`, proc.id)))
    expect(top.first.status, JSON.stringify(top.first.body)).toBe(200)
    const refused = await proc.save({ steps: many(60) })
    expect(refused.status).toBe(400)
    expect(JSON.stringify(refused.body)).toContain('500件を超えます')
    const secret = await s.spec('procedure', [column('pin', { sensitive: true })], many(1))
    const leak = await s.spec('integration', [], [call('c', secret.id, { pin: constant(text('hunter2')) })])
    expect(leak.first.status).toBe(400)
    expect(JSON.stringify(leak.first.body)).toContain('機密の入力')
  })
})

describe('境界と記録', () => {
  it('別のプロジェクトの環境では始められず、照会も送らない。深すぎる通知は受け取らない', async () => {
    const [s, other] = [await w.setup(), await w.setup()]
    await other.withDates()
    const spec = await s.spec('scenario', [], [s.order('a', ref('day.0'))])
    const c = await spec.addCase({})
    w.api.received.length = 0
    expect((await spec.run([c], { environmentId: other.envId })).status).toBe(404)
    expect(w.api.received).toEqual([])
    let deep: object = {}
    for (let i = 0; i < 30; i++) deep = { a: deep }
    expect((await s.p.executor.post(`${s.p.base}/environments/${s.envId}/signals/k`, { dedupeKey: '1', payload: deep })).status).toBe(400)
  })

  it('トークンでの操作は、どのトークンかを監査に残す。入力の誤りは日本語で示す', async () => {
    const s = await w.setup()
    const made = (await s.p.admin.post(`${s.p.base}/tokens`, { name: 'x', days: 1 })).body as { id: string; token: string }
    expect((await w.h.app.request(`${s.p.base}/environments/${s.envId}/signals/k`, { method: 'POST', headers: { authorization: `Bearer ${made.token}`, 'content-type': 'application/json' }, body: '{"dedupeKey":"1"}' })).status).toBe(200)
    expect(await w.sql(`select token_id as id from audit_log where action = 'signal.receive' and target_id = $1`, [s.envId])).toEqual([{ id: made.id }])
    const r = await s.p.designer.put(`${(await s.spec('scenario', [], [s.order('a', constant(text('A')))])).base}/definition`, { columns: [], steps: [wait('x', { kind: 'batch', key: '', day: 0 })] }, 2)
    expect(JSON.stringify(r.body)).toContain('バッチの名前を入力してください')
  })
})
