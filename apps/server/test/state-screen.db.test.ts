import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { observe, SCREEN_WAIT } from '../src/service/state.js'
import { jobs, settings } from './harness.js'
import { column, constant, createScenarioWorld, ref, type ScenarioWorld, text } from './scenario-fixture.js'

/** 業務日付とバッチの状態を、画面の操作で知る */
let w: ScenarioWorld
/** 画面の操作の結果。undefined の間は操作中 */
let screen: (id: string, params: any) => object | undefined // eslint-disable-line @typescript-eslint/no-explicit-any
beforeAll(async () => {
  w = await createScenarioWorld()
  const data = (properties: object) => ({ type: 'object', nullable: true, properties })
  w.api.scenarios.set('date-screen', { summary: '業務日付を画面で見る', input: { type: 'object', properties: { user: { type: 'string' }, password: { type: 'string', format: 'password' } } }, data: data({ header: { type: 'object', properties: { date: { type: 'string' } } } }) })
  w.api.scenarios.set('batch-screen', { summary: 'バッチの一覧を画面で見る', input: { type: 'object', properties: { batch: { type: 'string' }, date: { type: 'string' } }, required: ['batch', 'date'] }, data: data({ status: { type: 'string', nullable: true } }) })
  const orders = w.api.behaviour.run
  w.api.behaviour.run = (id, p) => (id.endsWith('-screen') ? (screen(id, p) ?? { status: 'running' }) : orders(id, p))
})
afterAll(() => w.close())
const day = (date: string) => ({ status: 'passed', data: { header: { date } } })
beforeEach(() => { jobs.length = 0; w.api.received.length = 0; w.api.hooks.handle = undefined; SCREEN_WAIT.seconds = 60; SCREEN_WAIT.interval = 0.05; screen = (id) => (id === 'date-screen' ? day('2026/10/01') : { status: 'passed', data: { status: '処理中' } }) })

const sent = (id: string) => w.api.received.filter((r) => r.method === 'POST' && r.path === `/scenarios/${id}/runs`)
/** 時間がたったことにする。観測は追記しかできないため、この試験用のDBでだけ制限を外して書き換える */
const age = async (seconds: number): Promise<void> => {
  await w.sql(`alter table environment_observation disable trigger user; update environment_observation set observed_at = observed_at - make_interval(secs => ${seconds}); alter table environment_observation enable trigger user`)
  await w.sql(`update environment_state_source set configured_at = configured_at - make_interval(secs => ${seconds})`)
  await w.sql(`update environment_state_check set touched_at = touched_at - make_interval(secs => ${seconds}), submitted_at = submitted_at - make_interval(secs => ${seconds}), started_at = started_at - make_interval(secs => ${seconds})`)
}
const next = async (seconds = 5): Promise<void> => { await age(seconds); await w.poke(); await w.drain() }
type Setup = Awaited<ReturnType<ScenarioWorld['setup']>>
const world = async (o: { maxConcurrency?: number; inputs?: object } = {}) => {
  const s = await w.setup(o)
  for (const id of ['date-screen', 'batch-screen']) expect((await s.p.admin.patch(`${s.p.base}/operations/${s.op(id)}`, 1, { sideEffect: 'read' })).status).toBe(204)
  const put = (kind: string, key: string, body: object, version = 0) => s.p.admin.put(`${s.p.base}/environments/${s.envId}/state/source?kind=${kind}&key=${key}`, { operationId: null, inputs: {}, valuePath: '', successValue: '', ...body }, version)
  for (const r of [
    await put('business_date', '', { operationId: s.op('date-screen'), inputs: o.inputs ?? {}, valuePath: 'header.date' }),
    await put('batch', 'EOD', { operationId: s.op('batch-screen'), inputs: { batch: constant(text('EOD')), date: ref('target.ymd') }, valuePath: 'status', successValue: '終了' }),
  ]) expect(r.status, JSON.stringify(r.body)).toBe(200)
  const url = `${s.p.base}/environments/${s.envId}/state`
  const refresh = (body: object = { kind: 'business_date' }) => s.p.executor.post(`${url}/refresh`, body)
  const settled = async (body?: object) => { for (;;) { const r = await refresh(body); if (r.body.state !== 'pending') return r; await age(5) } }
  return { ...s, put, url, refresh, settled }
}
const night = { key: 'night', name: '夜間処理', kind: 'wait', assertions: [], condition: { all: [{ kind: 'batch', key: 'EOD', day: 0 }] } }
const nightSpec = (s: Setup) => s.spec('scenario', [column('who')], [s.order('entry', ref('input.who')), night])
const reason = async (spec: Awaited<ReturnType<Setup['spec']>>, c: string, key: string): Promise<string> => (await spec.attempt(c)).steps.find((x: { key: string }) => x.key === key).reason

describe('シナリオの待機', () => {
  it('業務日付とバッチを画面の操作で確かめて進む。待つケースが多くても、操作は1回で済む', async () => {
    const s = await world()
    const spec = await nightSpec(s)
    const cases = await Promise.all(['A', 'B', 'C'].map((v) => spec.addCase({ who: text(v) })))
    let status: string | undefined
    screen = (id) => (id === 'date-screen' ? day('2026/10/01') : status ? { status: 'passed', data: { status } } : undefined)
    const started = await spec.run(cases)
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    await w.drain()
    expect(sent('date-screen')).toHaveLength(1)
    expect(sent('batch-screen').map((r) => r.body)).toEqual([{ batch: 'EOD', date: '20261001' }])
    expect(await spec.statuses(cases[0]!)).toEqual({ entry: 'COMPLETED', night: 'WAITING' })
    await next()
    expect(await Promise.all(cases.map((c) => reason(spec, c, 'night')))).toEqual(Array(3).fill('バッチを画面の操作で確認しています（操作中）'))

    status = '処理中'
    await next()
    expect(await Promise.all(cases.map((c) => reason(spec, c, 'night')))).toEqual(Array(3).fill(expect.stringContaining('2026-10-01 の「EOD」は 処理中（画面')))
    // 取得したばかりの結果は使い回す
    await next(60)
    expect(sent('batch-screen')).toHaveLength(1)
    status = '終了'
    await next(180)
    expect(sent('batch-screen')).toHaveLength(2)
    await next()
    expect(await Promise.all(cases.map(async (c) => (await spec.state(c)).status))).toEqual(['COMPLETED', 'COMPLETED', 'COMPLETED'])
    expect(await w.sql('select 1 from environment_state_check')).toEqual([])
  })

  it('確認が終わるまで、業務日付を指定した工程を送らない。前に見た日付を、現在の日付とみなさない', async () => {
    const s = await world()
    const calendarId = (await s.p.admin.post(`${s.p.base}/calendars`, { name: '営業日', closedWeekdays: [0, 6], exceptions: [] })).body.id as string
    await s.p.admin.patch(`${s.p.base}/environments/${s.envId}`, 1, { calendarId })
    const spec = await s.spec('scenario', [], [s.order('a', constant(text('G0'))), s.order('b', constant(text('G1')), { day: 1 })])
    const c = await spec.addCase({})
    const started = await spec.run([c])
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    let now: string | undefined
    screen = () => (now ? day(now) : undefined)
    await w.drain()
    expect(await reason(spec, c, 'b')).toContain('業務日付 2026-10-02 になるまで送信しません')
    await next(200)
    await next()
    expect(await spec.statuses(c)).toEqual({ a: 'COMPLETED', b: 'READY' })
    expect(await reason(spec, c, 'b')).toBe('業務日付を画面の操作で確認しています（操作中）。終わるまで送信しません')
    now = '2026/10/03'
    await next()
    expect(await reason(spec, c, 'b')).toContain('業務日付が予定の 2026-10-02 を過ぎています')
    expect(sent('order-create')).toHaveLength(1)
    now = '2026/10/02'
    await next(200)
    await next()
    expect(await spec.statuses(c)).toEqual({ a: 'COMPLETED', b: 'COMPLETED' })
  })

  it('接続先の同時実行数を守る。空きを待つ確認は、後から来る工程に先を越されない', async () => {
    const s = await world({ maxConcurrency: 1 })
    let busy = true
    const spec = await s.spec('scenario', [column('who')], [s.order('entry', ref('input.who'))])
    const run = w.api.behaviour.run
    w.api.behaviour.run = (id, p) => (id === 'order-create' && busy ? { status: 'running' } : run(id, p))
    try {
      const cases = [await spec.addCase({ who: text('S1') }), await spec.addCase({ who: text('S2') })]
      await spec.run(cases)
      await w.drain(() => sent('order-create').length > 0)
      expect((await s.refresh()).body).toMatchObject({ state: 'pending', reason: '業務日付を画面の操作で確認しています（接続先の空きを待っています）' })
      expect(sent('date-screen')).toHaveLength(0)
      busy = false
      await w.drain()
      // 枠は空いたが、先に待っていた確認のために空けてある
      expect(sent('order-create')).toHaveLength(1)
      await w.sql(`update environment_state_check set touched_at = now() - interval '5 seconds'`)
      expect((await s.settled()).body).toMatchObject({ state: 'known', value: { date: '2026-10-01' } })
      await w.engine.sweep()
      await w.drain()
      expect(sent('order-create')).toHaveLength(2)
    } finally { w.api.behaviour.run = run }
  })
})

describe('画面の操作の失敗', () => {
  it('失敗した工程と理由を示し、前の値を使わない', async () => {
    const s = await world()
    expect((await s.settled()).body.state).toBe('known')
    const fail = async (result: object): Promise<string> => { screen = () => result; await age(200); return (await s.settled()).body.reason }
    expect(await fail({ status: 'failed', error: { message: '\u001b[31m要素が見つかりません\u001b[39m' }, steps: [{ name: 'メニューを開く', status: 'failed', durationMs: 1 }] })).toBe('業務日付を取得できません。画面の操作が失敗しました（メニューを開く）: 要素が見つかりません')
    expect(await fail({ status: 'interrupted' })).toContain('中断しました')
    expect(await fail(day('あした'))).toContain('日付として読めません')
    expect(await fail({ status: 'passed', data: {} })).toContain('header.date がありません')
    expect((await s.p.viewer.get(s.url)).body.observations[0]).toMatchObject({ source: 'screen', value: null })
  })

  it('終わらない操作は打ち切る。応答を失った操作と、誰も確かめなくなった操作は、初めからやり直す', async () => {
    const s = await world()
    screen = () => undefined
    await s.refresh()
    await w.sql(`update environment_state_check set submitted_at = now() - interval '11 minutes', touched_at = now() - interval '5 seconds'`)
    expect((await s.refresh()).body.reason).toContain('10分を過ぎても終わりません')

    await age(200)
    await s.refresh()
    expect(sent('date-screen')).toHaveLength(2)
    // 前に頼んだ操作がその後に終わっていても、古い結果は使わない
    screen = () => day('2020/01/01')
    await age(90)
    expect((await s.refresh()).body.state).toBe('pending')
    expect(sent('date-screen')).toHaveLength(3)

    await w.sql(`update environment_state_check set run_id = null, submitted_at = now() - interval '31 seconds', touched_at = now() - interval '5 seconds'`)
    await s.refresh()
    expect(sent('date-screen')).toHaveLength(4)

    await w.sql('delete from environment_state_check')
    w.api.hooks.handle = (r, res) => { if (r.method !== 'POST') return false; res.writeHead(503).end('{}'); return true }
    expect((await s.refresh()).body.reason).toContain('業務日付を取得できません')
  })

  it('設定を変えたら、前の設定で頼んだ操作の結果を記録しない', async () => {
    const s = await world()
    screen = () => undefined
    await s.refresh()
    const [{ id }] = await w.sql(`select id from environment_state_source where environment_id = $1 and kind = 'business_date'`, [s.envId])
    await age(5)
    // 結果を取りに行っている間に、手動登録へ変える
    w.api.hooks.handle = async (r) => {
      if (r.method === 'GET' && r.path.includes('/date-screen/runs/')) { w.api.hooks.handle = undefined; expect((await s.put('business_date', '', {}, 1)).status).toBe(200); screen = () => day('2026/12/31') }
      return false
    }
    await observe({ db: w.t.db, settings }, id, undefined)
    expect((await s.p.viewer.get(s.url)).body.observations).toEqual([])
  })
})

describe('取得の方法の切り替え', () => {
  it('手動登録や別の操作から切り替えた直後に、前の方法で得た値を使わない', async () => {
    const s = await world()
    expect((await s.put('business_date', '', {}, 1)).status).toBe(200)
    expect((await s.p.executor.post(s.url, { kind: 'business_date', date: '2026-12-01' })).status).toBe(204)
    expect((await s.put('business_date', '', { operationId: s.op('date-screen'), valuePath: 'header.date' }, 2)).status).toBe(200)
    expect((await s.refresh()).body.state).toBe('pending')
    await age(5)
    expect((await s.refresh()).body).toMatchObject({ state: 'known', source: 'screen', value: { date: '2026-10-01' } })
    screen = () => day('2026/10/09')
    expect((await s.put('business_date', '', { operationId: s.op('date-screen'), valuePath: 'header.date' }, 3)).status).toBe(200)
    expect((await s.settled()).body.value).toEqual({ date: '2026-10-09' })
  })
})

describe('同時の確認と、接続先の変更', () => {
  const batches = async (s: Awaited<ReturnType<typeof world>>, n: number) => {
    const keys = Array.from({ length: n }, (_, i) => `B${i}`)
    for (const key of keys) expect((await s.put('batch', key, { operationId: s.op('batch-screen'), inputs: { batch: constant(text(key)), date: ref('target.ymd') }, valuePath: 'status', successValue: '終了' })).status).toBe(200)
    return keys
  }

  it('違う状態の確認を同時に始めても、互いに待ち合って失敗しない', async () => {
    const s = await world()
    const keys = await batches(s, 6)
    for (let n = 0; n < 5; n++) {
      const r = await Promise.all([s.refresh(), ...keys.map((key) => s.refresh({ kind: 'batch', key, date: `2026-10-${10 + n}` }))])
      expect(r.map((x) => x.status)).toEqual(Array(7).fill(200))
    }
  })

  it('確かめる状態が多くても、確認と工程が交互に枠を使う', async () => {
    const s = await world({ maxConcurrency: 1 })
    const keys = await batches(s, 3)
    const spec = await s.spec('scenario', [column('who')], [s.order('entry', ref('input.who'))])
    const cases = [await spec.addCase({ who: text('T1') }), await spec.addCase({ who: text('T2') }), await spec.addCase({ who: text('T3') })]
    screen = () => undefined
    const ask = (key: string) => s.refresh({ kind: 'batch', key, date: '2026-10-01' })
    for (const key of keys) await ask(key)
    expect(sent('batch-screen')).toHaveLength(1)
    await spec.run(cases)
    await w.drain()
    expect(sent('order-create')).toHaveLength(0)
    // 1つ目の確認が終わると、残りの確認より先に工程が動く
    screen = () => ({ status: 'passed', data: { status: '終了' } })
    await w.sql(`update environment_state_check set touched_at = touched_at - interval '2 seconds'`)
    expect((await ask(keys[0]!)).body.state).toBe('known')
    expect((await ask(keys[1]!)).body).toMatchObject({ state: 'pending', reason: expect.stringContaining('空きを待って') })
    await w.engine.sweep()
    await w.drain(() => sent('order-create').length > 0)
    expect([sent('order-create').length, sent('batch-screen').length]).toEqual([1, 1])
    // 次は確認の番
    await w.drain()
    expect(sent('order-create')).toHaveLength(1)
    await w.sql(`update environment_state_check set touched_at = touched_at - interval '2 seconds'`)
    // 番は1つずつ。最も長く待っている確認だけが動く
    await ask(keys[2]!)
    expect(sent('batch-screen')).toHaveLength(1)
    await ask(keys[1]!)
    expect(sent('batch-screen')).toHaveLength(2)
    await w.sql(`update environment_state_check set touched_at = touched_at - interval '2 seconds'`)
    expect((await ask(keys[1]!)).body.state).toBe('known')
    // 3つ目の確認は、2つ目の工程に先を譲る
    await ask(keys[2]!)
    await w.engine.sweep()
    await w.drain(() => sent('order-create').length > 1)
    expect([sent('order-create').length, sent('batch-screen').length]).toEqual([2, 2])
  })

  it('接続先を変えたら、前の接続先で調べた値も、調べている途中の結果も使わない', async () => {
    const s = await world()
    expect((await s.settled()).body.state).toBe('known')
    const other = w.api.url.replace('127.0.0.1', 'localhost')
    expect((await s.p.admin.put(s.endpoint, { apiBaseUrl: other, maxConcurrency: 5, allowSensitive: true, enabled: true }, 1)).status).toBe(200)
    expect((await s.p.viewer.get(s.url)).body.observations[0]).toMatchObject({ outdated: true })
    screen = () => undefined
    expect((await s.refresh()).body.state).toBe('pending')
    expect((await s.p.admin.put(s.endpoint, { apiBaseUrl: w.api.url, maxConcurrency: 5, allowSensitive: true, enabled: true }, 2)).status).toBe(200)
    expect(await w.sql('select 1 from environment_state_check c join environment_state_source s on s.id = c.source_id where s.environment_id = $1', [s.envId])).toEqual([])
  })

  it('設定を変えている最中は、その確定を待ってから確認を始める', async () => {
    const s = await world()
    const client = await w.t.pool.connect()
    try {
      await client.query('begin')
      await client.query(`update environment_state_source set configured_at = now(), version = version + 1 where environment_id = $1`, [s.envId])
      const asked = s.refresh()
      await new Promise((ok) => setTimeout(ok, 300))
      await client.query('commit')
      expect((await asked).body.state).toBe('unknown')
    } finally {
      client.release()
    }
    // 古い設定で組み立てた操作は送っていない
    expect(sent('date-screen')).toHaveLength(0)
  })

  it('遅い照会の途中で設定を変えたら、前の設定の結果を残さない', async () => {
    const s = await world()
    expect((await s.put('business_date', '', { operationId: s.op('business-date'), valuePath: 'rows.0.business_date' }, 1)).status).toBe(200)
    w.api.hooks.handle = async (r) => {
      if (r.path === '/queries/business-date') { w.api.hooks.handle = undefined; await s.put('business_date', '', { operationId: s.op('business-date'), valuePath: 'rowCount' }, 2) }
      return false
    }
    await s.refresh()
    expect((await s.p.viewer.get(s.url)).body.observations).toEqual([])
  })
})

describe('権限と機密', () => {
  it('日付の一部が秘密値と同じでも、日付を変えない。長い文の途中で切れる秘密値も残さない', async () => {
    const s = await world({ inputs: { user: ref('env.year'), password: ref('env.pw') } })
    for (const [name, value] of [['year', '2026'], ['pw', 'hyper-secret-77']]) {
      await s.p.admin.put(`${s.p.base}/secrets/${name}`, { value })
      await s.p.admin.put(`${s.p.base}/environments/${s.envId}/values/${name}`, { secretName: name }, 0)
    }
    expect((await s.settled()).body.value).toEqual({ date: '2026-10-01' })
    for (const length of [480, 490, 960, 970, 980]) {
      screen = () => ({ status: 'failed', error: { message: `${'x'.repeat(length)}hyper-secret-77` } })
      await age(200)
      expect((await s.settled()).body.reason).not.toMatch(/hyp/)
    }
  })

  it('「参照だけ」に分類した操作だけを使い、後で分類が変われば実行しない', async () => {
    const s = await world()
    const write = await s.put('batch', 'B2', { operationId: s.op('order-create'), inputs: { customer: ref('target.date') }, valuePath: 'status', successValue: 'OK' })
    expect(write.status).toBe(400)
    expect(JSON.stringify(write.body)).toContain('参照だけ')
    await s.p.admin.patch(`${s.p.base}/operations/${s.op('date-screen')}`, 2, { sideEffect: 'unclassified' })
    expect((await s.refresh()).body).toMatchObject({ state: 'unknown', reason: expect.stringContaining('参照だけ') })
    expect(sent('date-screen')).toHaveLength(0)
    expect((await s.p.viewer.post(`${s.url}/refresh`, { kind: 'business_date' })).status).toBe(403)
  })

  it('秘密値は環境別の値から渡し、接続先がそのまま返しても残さない。送る許可がなければ実行しない', async () => {
    const s = await world({ inputs: { user: constant(text('viewer')), password: ref('env.pw') } })
    expect((await s.refresh()).body.reason).toContain('入力 password')
    expect((await s.p.admin.put(`${s.p.base}/secrets/pw`, { value: 'hyper-secret-77' })).status).toBe(204)
    await s.p.admin.put(`${s.p.base}/environments/${s.envId}/values/pw`, { secretName: 'pw' }, 0)
    screen = (_id, p) => ({ status: 'failed', error: { message: `ログインできません ${p.password}` } })
    await age(200)
    const r = (await s.settled()).body
    expect(sent('date-screen').at(-1)!.body).toEqual({ user: 'viewer', password: 'hyper-secret-77' })
    expect(r.reason).toContain('ログインできません')
    expect(JSON.stringify([r, await w.sql('select * from environment_observation'), await w.sql('select detail from audit_log')])).not.toContain('hyper-secret')

    await s.p.admin.put(s.endpoint, { apiBaseUrl: w.api.url, maxConcurrency: 5, allowSensitive: false, enabled: true }, 1)
    await age(200)
    const before = sent('date-screen').length
    expect((await s.settled()).body.reason).toContain('送る許可が、接続先にありません')
    expect(sent('date-screen')).toHaveLength(before)
  })
})

describe('実行の開始', () => {
  it('業務日付の確認が終わるのを待って始める。長くかかるときは、確認中と示す', async () => {
    const s = await world()
    const spec = await nightSpec(s)
    const c = await spec.addCase({ who: text('P') })
    const check = () => s.p.executor.post(`${spec.base}/check`, { environmentId: s.envId, caseIds: [c] })
    let polls = 0
    screen = () => (++polls > 2 ? day('2026/10/01') : undefined)
    expect((await check()).body).toMatchObject({ runnable: 1, dates: { businessDays: ['2026-10-01'] } })

    await age(200)
    SCREEN_WAIT.seconds = 0.2
    screen = () => undefined
    const late = (await check()).body
    expect(late.runnable).toBe(0)
    expect(JSON.stringify(late.setup)).toContain('少し待ってからもう一度')
    expect((await spec.run([c])).status).toBe(400)
    // 開始日を指定すれば、確認を待たずに始められる
    expect((await spec.run([c], { businessDate: '2026-10-01' })).status).toBe(200)
  })

  it('新しい観測があれば、次の確認が始まっていても始められる。同時に始めても、操作は1回で済む', async () => {
    const s = await world()
    const spec = await nightSpec(s)
    const c = await spec.addCase({ who: text('Q') })
    const check = () => s.p.executor.post(`${spec.base}/check`, { environmentId: s.envId, caseIds: [c] })
    let polls = 0
    screen = () => (++polls > 3 ? day('2026/10/01') : undefined)
    const both = await Promise.all([check(), new Promise((ok) => setTimeout(ok, 30)).then(check), new Promise((ok) => setTimeout(ok, 70)).then(check)])
    expect(both.map((r) => r.body.runnable)).toEqual([1, 1, 1])
    expect(sent('date-screen')).toHaveLength(1)

    await age(20)
    screen = () => undefined
    expect((await s.refresh()).body.state).toBe('pending')
    expect((await check()).body.runnable).toBe(1)
  })

  it('画面を離れても、Workerが続きを確かめて結果を残す', async () => {
    const s = await world()
    await s.refresh()
    await w.engine.follow()
    expect(await w.sql('select 1 from environment_observation where environment_id = $1', [s.envId])).toHaveLength(0)
    await age(15)
    await w.engine.follow()
    expect((await s.p.viewer.get(s.url)).body.observations).toMatchObject([{ source: 'screen', value: { date: '2026-10-01' } }])
    expect(sent('date-screen')).toHaveLength(1)
  })

  it('AIからの実行も、確認が終わってから始まる', async () => {
    const s = await world()
    const spec = await nightSpec(s)
    await spec.addCase({ who: text('M') })
    const token = (await s.p.executor.post(`${s.p.base}/tokens`, { name: 'AI', role: 'executor', scope: 'api', days: 1 })).body.token as string
    const client = new McpClient({ name: 'test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL('http://pws.test/mcp'), { requestInit: { headers: { authorization: `Bearer ${token}` } }, fetch: async (url, init) => w.h.app.request(String(url), init) }) as never)
    let polls = 0
    screen = () => (++polls > 2 ? day('2026/10/01') : undefined)
    const r = await client.callTool({ name: 'run_cases', arguments: { specId: spec.id, environmentId: s.envId, idempotencyKey: 'screen-1', dryRun: false } })
    expect(r.isError, JSON.stringify(r.content)).toBeFalsy()
    expect(polls).toBe(3)
  })
})
