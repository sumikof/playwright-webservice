import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createLogger } from '../src/logger.js'
import { cleanRecords } from '../src/service/retention.js'
import { probeAll } from '../src/service/target-health.js'
import { jobs, settings } from './harness.js'
import { column, createScenarioWorld, ref, type ScenarioWorld, text } from './scenario-fixture.js'

const quiet = createLogger('silent', 'test')
let w: ScenarioWorld
beforeAll(async () => { w = await createScenarioWorld() })
afterAll(() => w.close())
beforeEach(() => { jobs.length = 0; w.api.received.length = 0; w.api.hooks.handle = undefined })
const world = async () => {
  const s = await w.setup()
  const spec = await s.spec('integration', [column('who')], [s.order('a', ref('input.who'))])
  return { ...s, spec }
}

describe('入っている版と稼働', () => {
  it('送った時点の版を結果に残し、後から変えても書き換わらない。空にすると不明に戻る', async () => {
    const { p, endpoint, spec } = await world()
    const builds = `${endpoint}/builds`
    expect((await p.viewer.put(builds, { system: '1.0' })).status).toBe(403)
    expect((await p.executor.put(builds, { system: '1.0', db: 'V12' })).status).toBe(204)
    const a = await spec.addCase({ who: text('A') })
    await spec.run([a]); await w.drain()
    await p.executor.put(builds, { system: '1.1' })
    await p.executor.put(builds, { system: '1.1' })
    const b = await spec.addCase({ who: text('B') })
    await spec.run([b]); await w.drain()
    expect((await spec.attempt(a)).steps[0].builds).toEqual({ system: '1.0', db: 'V12' })
    expect((await spec.attempt(b)).steps[0].builds).toEqual({ system: '1.1', db: 'V12' })
    await p.executor.put(builds, { system: '', db: '' })
    const c = await spec.addCase({ who: text('C') })
    await spec.run([c]); await w.drain()
    expect((await spec.attempt(c)).steps[0].builds).toBeNull()
    expect((await p.viewer.get(builds)).body.items.filter((x: { kind: string }) => x.kind === 'system').map((x: { value: string }) => x.value)).toEqual(['', '1.1', '1.0'])
  })
  it('定期の確認が稼働を残し、変わったときだけ履歴に加える。版を返す接続先は、版も記録する', async () => {
    const { p, envId } = await world()
    const view = async () => (await p.viewer.get(`${p.base}/environments`)).body.items[0].endpoints[0]
    let down = false
    w.api.hooks.handle = (r, res) => {
      if (r.path !== '/health') return false
      res.writeHead(down ? 503 : 200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', version: '2.3.4' }))
      return true
    }
    const deps = { db: w.t.db, settings }
    await probeAll(deps, quiet); await probeAll(deps, quiet)
    expect(await view()).toMatchObject({ health: { ok: true, message: null }, builds: { api: { value: '2.3.4' } } })
    down = true
    await probeAll(deps, quiet)
    expect(await view()).toMatchObject({ health: { ok: false, message: expect.any(String) } })
    expect(await w.sql(`select kind, count(*)::int as n from environment_observation where environment_id = $1 group by 1 order by kind::text`, [envId])).toEqual([{ kind: 'build', n: 1 }, { kind: 'health', n: 2 }])
  })
  it('対象システムは、管理者が改名・保管でき、古い版の変更は拒む', async () => {
    const { p, systemId } = await world()
    const url = `${p.base}/systems/${systemId}`
    const { version } = (await p.viewer.get(`${p.base}/systems`)).body.items[0]
    expect((await p.designer.patch(url, version, { name: '新販売' })).status).toBe(403)
    expect((await p.admin.patch(url, version, { name: '新販売' })).status).toBeLessThan(300)
    expect((await p.admin.patch(url, version, { name: '別名' })).status).toBe(409)
    expect((await p.viewer.get(`${p.base}/systems`)).body.items).toMatchObject([{ name: '新販売' }])
  })
})

describe('計画の同時実行数', () => {
  const plan = async (maxConcurrency: number | null, n = 6) => {
    const s = await world()
    const cases: string[] = []
    for (let i = 0; i < n; i++) cases.push(await s.spec.addCase({ who: text(`P${i}`) }))
    const id = (await s.p.designer.post(`${s.p.base}/plans`, { code: 'PL', name: '計画', environmentId: s.envId, targetBuild: null, maxConcurrency, startsOn: null, endsOn: null })).body.id as string
    const url = `${s.p.base}/plans/${id}`
    await s.p.designer.post(`${url}/items/batchUpdate`, { addCaseIds: cases })
    const version = async () => (await s.p.viewer.get(url)).body.version
    expect((await s.p.designer.raw('POST', `${url}/freeze`, undefined, { 'if-match': `"${await version()}"` })).status).toBe(200)
    return { ...s, url, version, cases }
  }
  const live = async (projectId: string) => (await w.sql(`select count(*)::int as n from step_execution where project_id = $1 and status in ('SUBMITTING', 'RUNNING')`, [projectId]))[0].n as number
  it('上限まで送り、空くたびに次を送って、最後まで終わる。計画の外の実行は妨げない', async () => {
    const { p, url, spec } = await plan(2)
    const finish = w.api.behaviour.run
    let hold = true
    w.api.behaviour.run = (id, params) => (hold ? undefined : finish(id, params))
    try {
      await p.executor.batch(`${url}/run`, {})
      for (let i = 0; i < 40 && jobs.length > 0; i++) await w.engine.handle(jobs.shift()!.id)
      expect(w.api.received.filter((r) => r.method === 'POST' && r.path.endsWith('/runs'))).toHaveLength(2)
      expect(await live(p.id)).toBe(2)
      // 計画を途中で終了しても、同じ接続先のほかの実行は止まらない
      const now = (await p.viewer.get(url)).body
      expect((await p.designer.patch(url, now.version, { status: 'closed' })).status).toBe(200)
      // 接続先の上限は5なので、計画の外の1件はすぐに送れる
      const other = await spec.addCase({ who: text('OTHER') })
      await spec.run([other])
      let n = 0
      while (jobs.length > 0 && n++ < 60 && (await live(p.id)) < 3) await w.engine.handle(jobs.shift()!.id)
      expect(w.api.received.some((r) => r.body?.customer === 'OTHER')).toBe(true)
      hold = false
      await w.poke(); await w.drain()
      expect((await p.viewer.get(`${url}/items`)).body.items.map((i: { latest: string }) => i.latest)).toEqual(Array(6).fill('REVIEW'))
    } finally { w.api.behaviour.run = finish }
  })
  it('上限を上げると、待っていたものをすぐに送る。範囲の外は断る', async () => {
    const { p, url, version } = await plan(1, 4)
    const finish = w.api.behaviour.run
    w.api.behaviour.run = () => undefined
    try {
      await p.executor.batch(`${url}/run`, {})
      for (let i = 0; i < 20 && jobs.length > 0; i++) await w.engine.handle(jobs.shift()!.id)
      expect(await live(p.id)).toBe(1)
      expect((await p.designer.patch(url, await version(), { maxConcurrency: 0 })).status).toBe(400)
      jobs.length = 0
      expect((await p.designer.patch(url, await version(), { maxConcurrency: 3 })).status).toBe(200)
      expect(jobs.length).toBeGreaterThan(0)
      for (let i = 0; i < 20 && jobs.length > 0; i++) await w.engine.handle(jobs.shift()!.id)
      expect(await live(p.id)).toBe(3)
    } finally { w.api.behaviour.run = finish }
    await w.sql(`update step_execution set status = 'CANCELLED', next_check_at = null where status not in ('COMPLETED', 'ERROR', 'SKIPPED', 'CANCELLED')`)
    await w.sql(`update execution_attempt set status = 'CANCELLED', finished_at = now() where finished_at is null`)
  })
})

describe('実行の一覧と本日の予定', () => {
  it('絞り込みと、続きの読み出しで、漏れも重なりもない', async () => {
    const { p, spec, envId } = await world()
    const ids: string[] = []
    for (let i = 0; i < 5; i++) {
      const c = await spec.addCase({ who: text(i === 2 ? 'CRASH' : `L${i}`) })
      ids.unshift((await spec.run([c])).body.batchId)
    }
    await w.drain()
    const list = async (q: string) => (await p.viewer.get(`${p.base}/batches?${q}`)).body.items.map((b: { id: string }) => b.id) as string[]
    const all = await list('limit=100')
    expect([...all].sort()).toEqual([...ids].sort())
    const pages = [...await list('limit=2')]
    for (let i = 0; i < 2; i++) pages.push(...await list(`limit=2&before=${pages.at(-1)}`))
    expect(pages).toEqual(all)
    expect(await list('failed=true')).toHaveLength(1)
    expect(await list('mine=true')).toEqual([])
    expect(await list(`environmentId=${envId}&q=INTEGRATION`)).toHaveLength(5)
    expect(await list('q=ほかの仕様')).toEqual([])
    expect(await list('to=2020-01-01')).toEqual([])
    expect(await list('from=2020-01-01')).toHaveLength(5)
  })
  it('今日までに予定していて、判定の出ていない対象だけを示し、自分の担当で絞り込める', async () => {
    const { p, spec, envId } = await world()
    const cases = [await spec.addCase({ who: text('1') }), await spec.addCase({ who: text('2') }), await spec.addCase({ who: text('3') })]
    const url = `${p.base}/plans/${(await p.designer.post(`${p.base}/plans`, { code: 'PL', name: '計画', environmentId: envId, targetBuild: null, startsOn: null, endsOn: null })).body.id}`
    await p.designer.post(`${url}/items/batchUpdate`, { addCaseIds: cases })
    const plan = (caseId: string, plannedOn: string, assigneeId: string | null) => p.designer.post(`${url}/items/schedule`, { caseIds: [caseId], plannedOn, assigneeId })
    await plan(cases[0]!, '2020-01-06', p.executor.userId)
    await plan(cases[1]!, '2020-01-07', null)
    await plan(cases[2]!, '2999-01-01', p.executor.userId)
    const schedule = async (q = '') => (await p.executor.get(`${p.base}/schedule${q}`)).body
    expect(await schedule()).toMatchObject({ items: [], total: 0 })
    await p.designer.raw('POST', `${url}/freeze`, undefined, { 'if-match': `"${(await p.viewer.get(url)).body.version}"` })
    expect(await schedule()).toMatchObject({ total: 2, mine: 1, items: [{ caseId: cases[0], mine: true }, { caseId: cases[1], mine: false, assignee: null }] })
    expect((await schedule('?mine=true')).items).toHaveLength(1)
    expect((await p.viewer.get(`${p.base}/schedule?mine=true`)).body).toMatchObject({ items: [], total: 2, mine: 0 })
    expect((await p.outsider.get(`${p.base}/schedule`)).status).toBe(404)
  })
})

describe('保護と整理', () => {
  it('秘密値を使う実行を、名前だけ監査に残す', async () => {
    const { p, endpoint, spec } = await world()
    await p.admin.put(`${p.base}/secrets/api.token`, { value: 'nakami-wo-nokosanai' })
    const { version } = (await p.viewer.get(`${p.base}/environments`)).body.items[0].endpoints[0]
    expect((await p.admin.put(endpoint, { apiBaseUrl: w.api.url, maxConcurrency: 5, allowSensitive: true, enabled: true, authSecret: 'api.token' }, version)).status).toBe(200)
    await spec.run([await spec.addCase({ who: text('S') })]); await w.drain()
    const { items } = (await p.admin.get(`${p.base}/audit?action=secret.use`)).body
    expect(items).toMatchObject([{ detail: { secrets: ['api.token'] } }])
    expect(JSON.stringify(items)).not.toContain('nakami')
  })
  it('外部からの通知は、1分あたりの上限を超えると断り、ほかのプロジェクトには影響しない', async () => {
    const [a, b] = [await world(), await world()]
    const send = (x: typeof a) => x.p.executor.post(`${x.p.base}/environments/${x.envId}/signals/done`, { dedupeKey: randomUUID() })
    expect((await send(a)).status).toBe(200)
    await w.sql(`insert into external_signal (project_id, environment_id, key, dedupe_key, payload) select $1, $2, 'x', g::text, '{}' from generate_series(1, 600) g`, [a.p.id, a.envId])
    expect(await send(a)).toMatchObject({ status: 429, body: { error: { code: 'RATE_LIMITED' } } })
    expect((await send(b)).status).toBe(200)
  })
  it('古い観測と通知を整理し、いまの値・版の履歴・最近のものは残す。記録の書き換えは拒む', async () => {
    const { p, envId } = await world()
    const add = (kind: string, key: string, value: object, days: number) => w.sql(`insert into environment_observation (project_id, environment_id, kind, key, value, source, observed_at) values ($1, $2, $3, $4, $5, 'manual', now() - make_interval(days => $6))`, [p.id, envId, kind, key, JSON.stringify(value), days])
    await add('business_date', '', { date: '2026-01-01' }, 90)
    await add('business_date', '', { date: '2026-01-02' }, 80)
    await add('business_date', '', { date: '2026-02-01' }, 10)
    await add('batch', 'B', { date: '2026-01-01', ok: false }, 90)
    await add('batch', 'B', { date: '2026-01-01', ok: true }, 89)
    await add('batch', 'B', { date: '2026-01-02', ok: true }, 88)
    await add('build', 'system', { text: '1' }, 100)
    await add('build', 'system', { text: '2' }, 90)
    await w.sql(`insert into external_signal (project_id, environment_id, key, dedupe_key, payload, received_at) values ($1, $2, 'x', 'old', '{}', now() - interval '200 days'), ($1, $2, 'x', 'new', '{}', now())`, [p.id, envId])
    await cleanRecords(w.t.db)
    expect((await w.sql(`select kind || ' ' || (value::text) as v from environment_observation where environment_id = $1 order by observed_at`, [envId])).map((r) => r.v)).toEqual(['build {"text": "1"}', 'build {"text": "2"}', 'batch {"ok": true, "date": "2026-01-01"}', 'batch {"ok": true, "date": "2026-01-02"}', 'business_date {"date": "2026-02-01"}'])
    expect(await w.sql('select dedupe_key from external_signal where environment_id = $1', [envId])).toEqual([{ dedupe_key: 'new' }])
    await expect(w.sql(`update environment_observation set value = '{}' where environment_id = $1`, [envId])).rejects.toThrow()
    await expect(w.sql(`delete from environment_observation where environment_id = $1 and kind = 'business_date'`, [envId])).rejects.toThrow()
  })
})
