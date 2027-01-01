import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { jobs } from './harness.js'
import { check, column, constant, createScenarioWorld, eq, num, ref, type ScenarioWorld, text } from './scenario-fixture.js'

let w: ScenarioWorld
beforeAll(async () => { w = await createScenarioWorld() })
afterAll(() => w.close())
beforeEach(() => { jobs.length = 0; w.api.received.length = 0; w.api.hooks.handle = undefined; w.target.businessDate = '20261001'; w.target.batches.clear() })
afterEach(() => { vi.useRealTimers() })
const submitted = (): string[] => w.api.received.filter((r) => r.method === 'POST' && r.path.endsWith('/runs')).map((r) => r.body.customer)
const wait = (key: string, condition: object, more = {}) => ({ key, name: key, kind: 'wait', assertions: [], condition, ...more })
const manual = (key: string, more = {}) => ({ key, name: key, kind: 'manual', assertions: [], instruction: '帳票を見る', requireComment: false, ...more })
const again = async () => { if (vi.isFakeTimers()) vi.setSystemTime(Date.now() + 1000); await w.poke(); await w.drain() }
type Setup = Awaited<ReturnType<ScenarioWorld['setup']>>
/** D0 受注 → D1 のバッチを待って出荷 → D2 売上 */
const threeDays = (s: Setup) => [
  s.order('entry', ref('input.who')),
  wait('night', { all: [{ kind: 'business_date', day: 1 }, { kind: 'batch', key: 'ACC010', day: 0 }] }, { day: 1, deadline: { day: 1, time: '12:00' } }),
  s.order('ship', ref('steps.entry.orderId'), { day: 1 }),
  s.order('sales', ref('steps.ship.orderId'), { day: 2, assertions: [check('引継ぎ', eq('steps.sales.orderId', constant(text('O-O-O-Z'))))] }),
]

describe('複数営業日のシナリオ', () => {
  it('D0受注・D1出荷・D2売上を、週末をはさむ別の実日付に実行し、前の工程のIDを引き継ぐ（AT-05）', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-01T01:00:00Z') })
    const s = await w.setup()
    await s.withDates({ exceptions: [{ day: '2026-10-05', isBusinessDay: false, note: '臨時休業' }] })
    const spec = await s.spec('scenario', [column('who')], threeDays(s))
    expect(spec.first.status, JSON.stringify(spec.first.body)).toBe(200)
    const c = await spec.addCase({ who: text('Z') })
    expect((await s.p.executor.post(`${spec.base}/check`, { environmentId: s.envId, caseIds: [c] })).body).toMatchObject({ runnable: 1, dates: { businessDays: ['2026-10-01', '2026-10-02', '2026-10-06'] } })
    await spec.run([c])
    await w.drain()
    expect(await spec.statuses(c)).toEqual({ entry: 'COMPLETED', night: 'WAITING', ship: 'BLOCKED', sales: 'BLOCKED' })
    expect(await spec.attempt(c)).toMatchObject({ status: 'WAITING', businessDays: ['2026-10-01', '2026-10-02', '2026-10-06'] })

    // 翌日になり、日付は進んだが、前日分のバッチがまだ終わっていない
    vi.setSystemTime(new Date('2026-10-02T01:00:00Z'))
    w.target.businessDate = '20261002'
    w.target.batches.set('ACC010:20260930', '9')
    w.target.batches.set('ACC010:20261001', '1')
    await again()
    let at = await spec.attempt(c)
    expect(at.steps[1]).toMatchObject({ status: 'WAITING', waits: [{ satisfiedAt: expect.any(String) }, { satisfiedAt: null, evidence: { message: expect.stringContaining('2026-10-01 の「ACC010」は 1') } }] })

    w.target.batches.set('ACC010:20261001', '9')
    await again()
    expect(await spec.statuses(c)).toEqual({ entry: 'COMPLETED', night: 'COMPLETED', ship: 'COMPLETED', sales: 'READY' })
    at = await spec.attempt(c)
    expect(at.steps[3].reason).toContain('業務日付 2026-10-06 になるまで送信しません（現在 2026-10-02）')
    expect(submitted()).toEqual(['Z', 'O-Z'])

    // 週末と臨時休業の後
    vi.setSystemTime(new Date('2026-10-06T01:00:00Z'))
    w.target.businessDate = '2026-10-06'
    await again()
    expect(submitted()).toEqual(['Z', 'O-Z', 'O-O-Z'])
    at = await spec.attempt(c)
    expect(at).toMatchObject({ status: 'COMPLETED', verdict: 'PASS' })
    expect(new Set(at.steps.filter((x: { kind: string }) => x.kind === 'operation').map((x: { startedAt: string }) => x.startedAt.slice(0, 10))).size).toBe(3)
    vi.useRealTimers()
  })

  it('待機中に Worker とジョブがすべて失われても、条件・理由・変数を保ったまま続ける（AT-06）', async () => {
    const s = await w.setup()
    await s.withDates()
    const steps = [s.order('entry', ref('input.who')), { key: 'keep', name: '変数', kind: 'set_variable', assertions: [], set: [{ name: 'no', value: ref('steps.entry.orderId') }] }, wait('night', { kind: 'batch', key: 'ACC010', day: 0 }), s.order('ship', ref('run.no'))]
    const spec = await s.spec('scenario', [column('who')], steps)
    const c = await spec.addCase({ who: text('Z') })
    await spec.run([c])
    await w.drain()
    const asked = w.api.received.filter((r) => r.path.includes('batch-status')).length
    expect(asked).toBeLessThanOrEqual(2)
    const before = (await spec.attempt(c)).steps[2]
    expect(before.reason).toContain('記録なし')
    jobs.length = 0
    w.target.batches.set('ACC010:20261001', '9')
    await w.sql(`update step_execution set next_check_at = now() - interval '1 minute' where id = $1`, [before.id])
    const restarted = w.engineWith()
    expect(await restarted.sweep()).toBeGreaterThan(0)
    await w.drain()
    expect(submitted()).toEqual(['Z', 'O-Z'])
    expect((await spec.state(c)).status).toBe('COMPLETED')
  })

  it('業務日付を取得できない間は、送信せずに理由を示す', async () => {
    const s = await w.setup()
    await s.withDates()
    const spec = await s.spec('scenario', [], [s.order('a', constant(text('A'))), s.order('b', constant(text('B')), { day: 1 })])
    const c = await spec.addCase({})
    await spec.run([c])
    await w.drain()
    w.api.hooks.handle = (r, res) => { if (!r.path.includes('business-date')) return false; res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":{"message":"DBに接続できません"}}'); return true }
    await again()
    expect((await spec.attempt(c)).steps[1]).toMatchObject({ status: 'READY', reason: expect.stringContaining('取得できません。DBに接続できません') })
    w.target.businessDate = 'おかしな値'
    w.api.hooks.handle = undefined
    await again()
    expect((await spec.attempt(c)).steps[1].reason).toContain('日付として読めません')
    expect(submitted()).toEqual(['A'])
  })

  it('予定の業務日付を過ぎたら止め、人が選んだときだけ、同じ日の残りの工程も続ける', async () => {
    const s = await w.setup()
    await s.withDates()
    const spec = await s.spec('scenario', [], [s.order('a', constant(text('A'))), s.order('b', constant(text('B')), { day: 1 }), s.order('b2', constant(text('B2')), { day: 1 }), s.order('c', constant(text('C')), { day: 3 })])
    const c = await spec.addCase({})
    await spec.run([c])
    await w.drain()
    w.target.businessDate = '20261005'
    await again()
    const step = (await spec.attempt(c)).steps[1]
    expect(step).toMatchObject({ status: 'READY', expectedBusinessDate: '2026-10-02', observedBusinessDate: '2026-10-05', reason: expect.stringContaining('過ぎています') })
    expect((await s.p.viewer.get(`${s.p.base}/attention`)).body).toMatchObject({ total: 1, items: [{ kind: 'date_passed', stepPath: 'b' }] })
    expect((await s.p.viewer.post(`${s.p.base}/step-executions/${step.id}/accept-date`, { comment: 'x' })).status).toBe(403)
    expect((await s.act(step.id, 'accept-date', { comment: '' })).status).toBe(400)
    expect((await s.act(step.id, 'accept-date', { comment: '月曜に続ける' })).status).toBe(204)
    await w.drain()
    expect(submitted()).toEqual(['A', 'B', 'B2'])
    expect((await spec.attempt(c)).steps[3]).toMatchObject({ status: 'READY', expectedBusinessDate: '2026-10-06' })
    expect((await s.act(step.id, 'accept-date', { comment: 'もう一度' })).status).toBe(409)
  })

  it('Worker が条件を調べている最中に届いた出来事も、次の確認時刻を待たずに反映する', async () => {
    const s = await w.setup()
    const spec = await s.spec('scenario', [], [wait('sig', { kind: 'signal', key: constant(text('race')) })])
    const c = await spec.addCase({})
    await spec.run([c])
    await w.drain()
    const [step] = (await spec.attempt(c)).steps
    expect(step.status).toBe('WAITING')
    const worker = await w.t.pool.connect()
    try {
      // 別の Worker が、通知の前の状態で調べ、60秒後にもう一度と記録する
      await worker.query('begin')
      await worker.query('select 1 from execution_attempt where id = $1 for update', [(await spec.attempt(c)).id])
      await worker.query(`update step_execution set next_check_at = now() + interval '60 seconds' where id = $1`, [step.id])
      expect((await s.p.executor.post(`${s.p.base}/environments/${s.envId}/signals/race`, { dedupeKey: '1' })).status).toBeLessThan(300)
      await worker.query('commit')
    } finally {
      worker.release()
    }
    await w.drain()
    expect(await spec.statuses(c)).toEqual({ sig: 'COMPLETED' })
  })
  it('日付を待つ工程が、同じ接続先のほかの工程を止めない', async () => {
    const s = await w.setup({ maxConcurrency: 1 })
    await s.withDates()
    const dated = await s.spec('scenario', [], [s.order('a', constant(text('A'))), s.order('b', constant(text('B')), { day: 1 })])
    const c = await dated.addCase({})
    await dated.run([c])
    await w.drain()
    const plain = await s.spec('integration', [], [s.order('x', constant(text('PLAIN')))])
    const p = await plain.addCase({})
    await plain.run([p])
    await w.drain()
    expect(submitted()).toEqual(['A', 'PLAIN'])
  })

  it('手順と値から、その日の業務日付を参照できる', async () => {
    const s = await w.setup()
    await s.withDates()
    const spec = await s.spec('scenario', [column('due')], [s.order('a', ref('day.1')), { key: 'v', name: 'v', kind: 'verify', assertions: [check('値', eq('input.due', constant({ k: 'date', v: '2026-10-05' })))] }])
    const c = await spec.addCase({ due: { k: 'ref', path: 'day.2' } })
    await spec.run([c])
    await w.drain()
    expect(submitted()).toEqual(['2026-10-02'])
    expect((await spec.state(c)).latest).toBe('PASS')
  })

  it('カレンダー・業務日付・バッチの登録がなければ、始める前に示す。業務日付は指定できる', async () => {
    const s = await w.setup()
    const spec = await s.spec('scenario', [column('who')], threeDays(s))
    const c = await spec.addCase({ who: text('Z') })
    const body = (await s.p.viewer.post(`${spec.base}/check`, { environmentId: s.envId, caseIds: [c] })).body
    expect(JSON.stringify(body.setup)).toMatch(/ACC010.*登録されていません.*業務日付が決まりません/)
    expect(JSON.stringify((await s.p.viewer.post(`${spec.base}/check`, { environmentId: s.envId, caseIds: [c], businessDate: '2026-10-01' })).body.setup)).toContain('営業日カレンダーが設定されていません')
    expect((await spec.run([c])).status).toBe(400)
    await s.withDates({ manual: true })
    expect((await spec.run([c], { businessDate: '2026-10-01' })).status).toBe(200)
    await w.drain()
    // 人が業務日付を登録するまでは、送信しない
    expect(submitted()).toEqual([])
    const record = (o: object) => s.p.executor.post(`${s.p.base}/environments/${s.envId}/state`, o)
    expect((await record({ kind: 'business_date', date: '2026-10-01' })).status).toBe(204)
    await w.drain()
    expect(submitted()).toEqual(['Z'])
    await record({ kind: 'business_date', date: '2026-10-02' })
    await record({ kind: 'batch', key: 'ACC010', date: '2026-10-01', done: true })
    await w.drain()
    expect(await spec.statuses(c)).toMatchObject({ night: 'COMPLETED', ship: 'COMPLETED', sales: 'READY' })
  })
})

describe('条件の種類', () => {
  it('照会の結果が条件を満たすまで待ち、その結果を後の工程で使う', async () => {
    const s = await w.setup()
    const until = { op: 'gte', actual: ref('steps.look.rowCount'), expected: constant(num('1')) }
    const spec = await s.spec('scenario', [], [wait('look', { kind: 'query', operationId: s.op('orders'), inputs: { orderId: constant(text('O-LATE')) }, until }), s.order('next', ref('steps.look.rows.0.customer'))])
    expect(spec.first.status, JSON.stringify(spec.first.body)).toBe(200)
    const c = await spec.addCase({})
    await spec.run([c])
    await w.drain()
    expect((await spec.attempt(c)).steps[0]).toMatchObject({ status: 'WAITING', waits: [{ evidence: { output: { rowCount: 0 } } }] })
    w.api.behaviour.run('order-create', { customer: 'LATE' })
    await again()
    expect(submitted()).toEqual(['LATE'])
  })
  it('照会が入力を拒んだら、待ち続けずにエラーにし、やり直せる', async () => {
    const s = await w.setup()
    const spec = await s.spec('scenario', [], [wait('look', { kind: 'query', operationId: s.op('orders'), inputs: { orderId: constant(text('O-1')) }, until: { op: 'gte', actual: ref('steps.look.rowCount'), expected: constant(num('0')) } })])
    const c = await spec.addCase({})
    w.api.hooks.handle = (r, res) => { if (!r.path.startsWith('/queries/orders')) return false; res.writeHead(400).end('{}'); return true }
    await spec.run([c])
    await w.drain()
    const at = await spec.attempt(c)
    expect(at.steps[0].status).toBe('ERROR')
    w.api.hooks.handle = undefined
    expect((await s.act(at.steps[0].id, 'retry')).status).toBe(204)
    await w.drain()
    expect((await spec.attempt(c)).steps[0].status).toBe('COMPLETED')
  })
  it('いずれか1つで進み、成り立った条件は後で戻っても取り消さない', async () => {
    const s = await w.setup()
    await s.withDates()
    const spec = await s.spec('scenario', [], [wait('x', { any: [{ kind: 'batch', key: 'ACC010', day: 0 }, { all: [{ kind: 'business_date', day: 0 }, { kind: 'manual', label: '完了を見た' }] }] })])
    const c = await spec.addCase({})
    await spec.run([c])
    await w.drain()
    w.target.businessDate = '20260930'
    await again()
    const step = (await spec.attempt(c)).steps[0]
    expect(step.waits.map((x: { satisfiedAt: string | null }) => !!x.satisfiedAt)).toEqual([false, true, false])
    const confirm = (who: keyof Setup['p'], id: string, body: object) => (s.p[who] as Setup['p']['executor']).post(`${s.p.base}/wait-conditions/${id}/confirm`, body)
    expect((await confirm('viewer', step.waits[2].id, { result: 'ok' })).status).toBe(403)
    expect((await confirm('executor', step.waits[0].id, { result: 'ok' })).status).toBe(409)
    expect((await confirm('executor', step.waits[2].id, { result: 'ok' })).status).toBe(204)
    expect((await spec.attempt(c)).steps[0]).toMatchObject({ status: 'COMPLETED', waits: [{}, {}, { satisfiedBy: expect.any(String) }] })
    expect((await confirm('executor', step.waits[2].id, { result: 'ok' })).status).toBe(409)
  })
  it('人の確認で「問題あり」とした結果は不合格とし、コメントを残す。期限を過ぎても待ち続け、対応事項に示す', async () => {
    const s = await w.setup()
    const spec = await s.spec('scenario', [], [manual('look', { deadline: { day: 0, time: '00:00' } }), s.order('next', ref('steps.look.comment'))])
    const c = await spec.addCase({})
    await spec.run([c])
    await w.drain()
    expect((await s.p.viewer.get(`${s.p.base}/attention`)).body.items).toMatchObject([{ kind: 'overdue', stepPath: 'look', message: '帳票を見る' }])
    const step = (await spec.attempt(c)).steps[0]
    expect(step).toMatchObject({ status: 'WAITING', deadlineAt: expect.any(String) })
    const url = `${s.p.base}/wait-conditions/${step.waits[0].id}/confirm`
    expect((await s.p.executor.post(url, { result: 'ng' })).status).toBe(400)
    expect((await s.p.executor.post(url, { result: 'ng', comment: '合計が違う' })).status).toBe(204)
    await w.drain()
    expect(submitted()).toEqual(['合計が違う'])
    expect(await spec.state(c)).toMatchObject({ latest: 'FAIL', status: 'COMPLETED' })
    expect((await s.p.viewer.get(`${s.p.base}/attention`)).body.total).toBe(0)
  })
  it('実日付の時刻まで待つ', async () => {
    const s = await w.setup()
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-01T01:00:00Z') })
    const spec = await s.spec('scenario', [], [wait('t', { kind: 'datetime', day: 0, time: '18:00' })])
    const c = await spec.addCase({})
    await spec.run([c])
    await w.drain()
    expect((await spec.statuses(c)).t).toBe('WAITING')
    vi.setSystemTime(new Date('2026-10-01T09:00:01Z'))
    await again()
    expect((await spec.statuses(c)).t).toBe('COMPLETED')
    vi.useRealTimers()
  })
})

describe('外部通知とAPIトークン', () => {
  const setup = async () => {
    const s = await w.setup()
    const made = (await s.p.admin.post(`${s.p.base}/tokens`, { name: 'ジョブ管理', days: 30 })).body as { id: string; token: string }
    const call = (path: string, body: object, token = made.token, method = 'POST') => w.h.app.request(`${s.p.base}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(method === 'POST' && { body: JSON.stringify(body) }) })
    const signal = (key: string, dedupeKey: string, token?: string) => call(`/environments/${s.envId}/signals/${key}`, { dedupeKey, payload: { file: 'a.csv' } }, token)
    return { ...s, made, call, signal }
  }
  it('待つ前に届いた通知も使い、重複は無視し、前の実行への通知では進まない', async () => {
    const s = await setup()
    const spec = await s.spec('scenario', [], [s.order('a', constant(text('A'))), wait('sig', { kind: 'signal', key: ref('steps.a.orderId') }), s.order('b', ref('steps.sig.file'))])
    expect((await s.signal('O-A', 'old')).status).toBe(200)
    await new Promise((ok) => setTimeout(ok, 5))
    const c = await spec.addCase({})
    await spec.run([c])
    await w.drain()
    expect(await spec.statuses(c)).toEqual({ a: 'COMPLETED', sig: 'WAITING', b: 'BLOCKED' })
    const sent = await Promise.all([s.signal('O-A', 'n1'), s.signal('O-A', 'n1'), s.signal('O-A', 'n1')])
    expect((await Promise.all(sent.map((r) => r.json()))).filter((r: any) => !r.duplicate)).toHaveLength(1) // eslint-disable-line @typescript-eslint/no-explicit-any
    await w.drain()
    expect(submitted()).toEqual(['A', 'a.csv'])
    await s.signal('O-A', 'n1')
    await w.drain()
    expect(submitted()).toHaveLength(2)

    const d = await spec.addCase({})
    await spec.run([d])
    await s.signal('O-A', 'early')
    await w.drain()
    expect((await spec.state(d)).status).toBe('COMPLETED')
  })
  it('トークンは通知と状態の登録だけに使え、失効・期限切れ・発行者の無効化で使えなくなる', async () => {
    const s = await setup()
    const other = await w.setup()
    expect((await s.call('/specs?kind=scenario', {}, undefined, 'GET')).status).toBe(403)
    expect((await s.call('/tokens', { name: 'x', days: 1 })).status).toBe(403)
    expect((await w.h.app.request(`${other.p.base}/environments/${other.envId}/signals/k`, { method: 'POST', headers: { authorization: `Bearer ${s.made.token}`, 'content-type': 'application/json' }, body: '{"dedupeKey":"1"}' })).status).toBe(404)
    expect((await s.signal('k', '1', 'pws_wrong')).status).toBe(401)
    expect(JSON.stringify((await s.p.admin.get(`${s.p.base}/tokens`)).body)).not.toContain(s.made.token)
    expect(await w.sql('select count(*)::int as n from api_token where token_hash = $1 or token_prefix = $1', [s.made.token])).toEqual([{ n: 0 }])
    // 管理者以外に見えるのは、自分のトークンだけ
    expect((await s.p.designer.get(`${s.p.base}/tokens`)).body.items).toEqual([])
    expect((await s.p.designer.post(`${s.p.base}/tokens/${s.made.id}/revoke`, {})).status).toBe(404)
    const weak = (await s.p.admin.post(`${s.p.base}/tokens`, { name: '閲覧', role: 'viewer', days: 1 })).body.token
    expect((await s.signal('k', '2', weak)).status).toBe(403)
    expect((await s.signal('k', '3')).status).toBe(200)
    expect((await s.p.admin.post(`${s.p.base}/tokens/${s.made.id}/revoke`, {})).status).toBe(204)
    expect((await s.signal('k', '4')).status).toBe(401)
    const expired = (await s.p.admin.post(`${s.p.base}/tokens`, { name: '期限切れ', days: 1 })).body
    await w.sql(`update api_token set created_at = now() - interval '3 days', expires_at = now() - interval '1 second' where id = $1`, [expired.id])
    expect((await s.signal('k', '5', expired.token)).status).toBe(401)
  })
  it('通知でバッチの完了を登録できる。照会で取得する状態は、手動や通知で上書きできない', async () => {
    const s = await setup()
    await s.withDates({ manual: true })
    const spec = await s.spec('scenario', [], [wait('b', { kind: 'batch', key: 'ACC010', day: 0 })])
    const c = await spec.addCase({})
    await spec.run([c], { businessDate: '2026-10-01' })
    await w.drain()
    const done = (date: string) => s.call(`/environments/${s.envId}/state`, { kind: 'batch', key: 'ACC010', date, done: true })
    expect((await done('2026-09-30')).status).toBe(204)
    await w.drain()
    expect((await spec.statuses(c)).b).toBe('WAITING')
    expect((await done('2026-10-01')).status).toBe(204)
    await w.drain()
    expect((await spec.attempt(c)).steps[0]).toMatchObject({ status: 'COMPLETED', waits: [{ evidence: { message: expect.stringContaining('通知') } }] })
    const sourced = await w.setup()
    await sourced.withDates()
    expect((await sourced.p.executor.post(`${sourced.p.base}/environments/${sourced.envId}/state`, { kind: 'business_date', date: '2026-10-01' })).status).toBe(409)
  })
})

describe('中断と再開', () => {
  it('中断中に条件が成り立っても次へ進まず、再開すると続きから動く', async () => {
    const s = await w.setup()
    const spec = await s.spec('scenario', [], [wait('sig', { kind: 'signal', key: constant(text('go')) }), s.order('b', constant(text('B')))])
    const c = await spec.addCase({})
    const batch = (await spec.run([c])).body.batchId
    await w.drain()
    const id = (await spec.state(c)).attemptId
    const control = (target: string, action: string, who: 'executor' | 'viewer' = 'executor') => s.p[who].post(`${s.p.base}/${target}/${action}`, {})
    expect((await control(`attempts/${id}`, 'pause', 'viewer')).status).toBe(403)
    expect((await control(`attempts/${id}`, 'pause')).body).toEqual({ changed: 1 })
    expect((await spec.state(c)).status).toBe('PAUSED')
    expect((await control(`attempts/${id}`, 'pause')).status).toBe(409)
    await s.p.executor.post(`${s.p.base}/environments/${s.envId}/signals/go`, { dedupeKey: '1' })
    await w.drain()
    expect(await spec.statuses(c)).toEqual({ sig: 'COMPLETED', b: 'BLOCKED' })
    expect(submitted()).toEqual([])
    expect((await control(`batches/${batch}`, 'resume')).body).toEqual({ changed: 1 })
    await w.drain()
    expect(submitted()).toEqual(['B'])
    expect((await spec.state(c)).status).toBe('COMPLETED')
  })
  it('送信済みの操作は結果を回収してから止まる。始まる前の中断・再開・取消もできる', async () => {
    const s = await w.setup({ maxConcurrency: 1 })
    const spec = await s.spec('scenario', [], [s.order('a', constant(text('A'))), s.order('b', constant(text('B')))])
    // 追加した行は先頭に入るため、後から追加したものから動く
    const cases = [await spec.addCase({}), await spec.addCase({}), await spec.addCase({})].reverse()
    const batch = (await spec.run(cases)).body.batchId
    const url = `${s.p.base}/batches/${batch}`
    const original = w.api.behaviour.run
    w.api.behaviour.run = () => undefined
    await w.drain(async () => (await spec.statuses(cases[0]!)).a === 'RUNNING')
    expect((await s.p.executor.post(`${url}/pause`, {})).body).toEqual({ changed: 3 })
    expect((await spec.state(cases[0]!)).status).toBe('PAUSING')
    w.api.behaviour.run = original
    await w.drain()
    expect(await Promise.all(cases.map(async (c) => (await spec.state(c)).status))).toEqual(['PAUSED', 'PAUSED', 'PAUSED'])
    expect(submitted()).toEqual(['A'])
    expect((await s.p.executor.post(`${s.p.base}/attempts/${(await spec.state(cases[2]!)).attemptId}/cancel`, {})).body).toEqual({ cancelled: 1 })
    await s.p.executor.post(`${url}/resume`, {})
    await w.drain()
    expect(await Promise.all(cases.map(async (c) => (await spec.state(c)).status))).toEqual(['COMPLETED', 'COMPLETED', 'CANCELLED'])
    expect(submitted()).toHaveLength(4)
  })
})

describe('カレンダーと状態の設定', () => {
  it('例外日を保存し、使用中のカレンダーは消せない。動いている実行の日付は変わらない', async () => {
    const s = await w.setup()
    const id = await s.withDates()
    const spec = await s.spec('scenario', [], [s.order('a', constant(text('A'))), s.order('b', constant(text('B')), { day: 1 })])
    const c = await spec.addCase({})
    await spec.run([c])
    const url = `${s.p.base}/calendars/${id}`
    expect((await s.p.designer.put(url, { name: '営業日', closedWeekdays: [0, 6], exceptions: [] }, 1)).status).toBe(403)
    expect((await s.p.admin.put(url, { name: '営業日', closedWeekdays: [6, 0], exceptions: [{ day: '2026-10-02', isBusinessDay: false, note: '臨時' }] }, 1)).status).toBe(200)
    expect((await s.p.admin.put(url, { name: '営業日', closedWeekdays: [0], exceptions: [] }, 1)).status).toBe(409)
    expect((await s.p.viewer.get(`${s.p.base}/calendars`)).body.items).toMatchObject([{ closedWeekdays: [0, 6], exceptions: [{ day: '2026-10-02', note: '臨時' }], version: 2 }])
    expect((await spec.attempt(c)).businessDays).toEqual(['2026-10-01', '2026-10-02'])
    expect((await s.p.admin.put(url, { name: '営業日', closedWeekdays: [0, 1, 2, 3, 4, 5, 6], exceptions: [] }, 2)).status).toBe(400)
    expect((await s.p.admin.raw('DELETE', url, undefined, { 'if-match': '"2"' })).status).toBe(409)
    expect((await s.p.outsider.get(`${s.p.base}/calendars`)).status).toBe(404)
    const other = await w.setup()
    expect((await other.p.admin.patch(`${other.p.base}/environments/${other.envId}`, 1, { calendarId: id })).status).toBe(400)
  })
  it('バッチの照会に対象の業務日付を割り当てなければ、保存させない。更新系の操作も使わせない', async () => {
    const s = await w.setup()
    const put = (body: object) => s.p.admin.put(`${s.p.base}/environments/${s.envId}/state/source?kind=batch&key=B1`, { operationId: s.op('batch-status'), inputs: {}, valuePath: 'rows.0.status', successValue: '9', ...body }, 0)
    expect(JSON.stringify((await put({})).body)).toContain('前日のバッチ')
    expect((await put({ operationId: s.op('order-create') })).status).toBe(400)
    expect((await put({ inputs: { date: ref('target.date') } })).status).toBe(200)
    expect((await s.p.viewer.get(`${s.p.base}/environments/${s.envId}/state`)).body.sources).toHaveLength(1)
  })
})
