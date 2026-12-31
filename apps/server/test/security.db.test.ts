import { randomUUID } from 'node:crypto'
import { Writable } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/http/app.js'
import { createLogger } from '../src/logger.js'
import { Engine } from '../src/run/engine.js'
import { addOrderOperations, type FakeEngine, startFakeEngine } from './fake-engine.js'
import { createHarness, createTestDb, type Harness, jobs, noEvents, settings, type TestDb, type TestProject } from './harness.js'

/** 独立レビュー(Phase 1)で見つかった弱点が、戻らないことを確かめる */
let t: TestDb
let h: Harness
let api: FakeEngine
let other: FakeEngine
beforeAll(async () => {
  t = await createTestDb()
  h = createHarness(t)
  ;[api, other] = [await startFakeEngine(), await startFakeEngine()]
  addOrderOperations(api)
  addOrderOperations(other)
})
afterAll(async () => { await api.close(); await other.close(); await t.drop() })
beforeEach(() => { jobs.length = 0 })

const ref = (path: string) => ({ from: 'ref', path })
const text = (v: string) => ({ k: 'text', v })
const constant = (v: string) => ({ from: 'const', value: text(v) })
const col = (key: string, o = {}) => ({ key, title: key, role: 'input', type: 'text', required: false, sensitive: false, ...o })
const drain = async (e: Engine): Promise<void> => {
  for (let n = 0; jobs.length > 0 && n < 100; n++) {
    const j = jobs.shift()!
    await new Promise((r) => setTimeout(r, Math.max(0, j.at - Date.now())))
    await e.handle(j.id)
  }
}
const makeCase = async (p: TestProject, columns: object[], steps: object[], values: object) => {
  const specId = (await p.designer.post(`${p.base}/specs`, { kind: 'integration', folderId: null, code: `S${randomUUID().slice(0, 6)}`, name: 'x' })).body.id as string
  const base = `${p.base}/specs/${specId}`
  const saved = await p.designer.put(`${base}/definition`, { columns, steps }, 1)
  expect(saved.status, JSON.stringify(saved.body)).toBe(200)
  const id = randomUUID()
  expect((await p.designer.batch(`${base}/cases/batchUpdate`, { creates: [{ id, afterId: null, values }] })).status).toBe(200)
  const attempt = async () => (await p.viewer.get(`${p.base}/attempts/${(await p.viewer.post(`${base}/cases/query`, {})).body.items[0].attemptId}`)).body
  return { specId, base, id, attempt }
}
const withEndpoint = async () => {
  const p = await h.project()
  const systemId = (await p.admin.post(`${p.base}/systems`, { code: 's', name: 's' })).body.id
  const environmentId = (await p.admin.post(`${p.base}/environments`, { name: 'E' })).body.id as string
  const endpoint = `${p.base}/environments/${environmentId}/endpoints/${systemId}`
  const fields = { maxConcurrency: 5, allowSensitive: true, enabled: true }
  for (const n of ['A', 'B']) await p.admin.put(`${p.base}/secrets/tok${n}`, { value: `token-${n.repeat(4)}` })
  await p.admin.put(endpoint, { ...fields, apiBaseUrl: api.url, authSecret: 'tokA' }, 0)
  expect((await p.designer.post(`${endpoint}/sync`)).status).toBe(200)
  const ops = (await p.viewer.get(`${p.base}/operations`)).body.items as { id: string; externalId: string }[]
  return { p, environmentId, endpoint, fields, op: (x: string) => ops.find((o) => o.externalId === x)!.id }
}
const engine = () => new Engine({ db: t.db, settings, timing: { pollMin: 0.01, pollMax: 0.02 } })

describe('秘密値', () => {
  it('検証に使えず、合否から割り出せない。セルや共通データを経由しても同じ', async () => {
    const { p, environmentId } = await withEndpoint()
    expect((await p.admin.put(`${p.base}/environments/${environmentId}/values/PW`, { secretName: 'tokA' }, 0)).status).toBe(204)
    const verify = (path: string) => [{ kind: 'verify', key: 'v', name: '検証', assertions: [{ name: 'a', enabled: true, rule: { not: { op: 'matches', actual: ref(path), expected: constant('^t') } } }] }]
    for (const [columns, steps, values] of [[[], verify('env.PW'), {}], [[col('x')], verify('input.x'), { x: { k: 'ref', path: 'env.PW' } }]] as const) {
      const s = await makeCase(p, [...columns], steps, values)
      const checked = (await p.designer.post(`${s.base}/check`, { environmentId, caseIds: [s.id] })).body
      expect(checked).toMatchObject({ runnable: 0, cases: [{ findings: [{ level: 'error', message: expect.stringContaining('秘密値は検証に使えません') }] }] })
      const run = await p.designer.batch(`${p.base}/batches`, { specId: s.specId, environmentId, caseIds: [s.id] })
      expect(run.body.started ?? 0).toBe(0)
    }
  })
  it('接続先が書き換えて返した値も、認証の情報も、結果に残さない', async () => {
    const { p, environmentId, op } = await withEndpoint()
    const pw = 'pa"ss\\word <1>&'
    const s = await makeCase(p, [col('customer'), col('qty', { type: 'number', sensitive: true }), col('pw', { sensitive: true })],
      [{ key: 'o', name: 'o', kind: 'operation', operationId: op('order-create'), inputs: { customer: ref('input.customer'), qty: ref('input.qty'), password: ref('input.pw') }, assertions: [] }],
      { customer: text('A'), qty: { k: 'number', v: '98765.50' }, pw: text(pw) })
    const original = api.behaviour.run
    api.behaviour.run = (id, input) => {
      const r = original(id, input) as { data?: Record<string, unknown> }
      const auth = api.received.at(-1)!.headers.authorization
      if (r.data) r.data.message = [JSON.stringify(pw), encodeURIComponent(pw), new URLSearchParams({ pw }).toString(), '98765.5', auth, pw.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')].join(' | ')
      return r as ReturnType<typeof original>
    }
    try {
      await p.executor.batch(`${p.base}/batches`, { specId: s.specId, environmentId, caseIds: [s.id] })
      await drain(engine())
    } finally {
      api.behaviour.run = original
    }
    const saved = JSON.stringify((await s.attempt()).steps[0].output)
    expect(saved).toContain('＊＊＊')
    for (const leak of ['word', '98765', 'token-AAAA']) expect(saved).not.toContain(leak)
  })
  it('実行中に接続先を移しても、前の接続先へ新しい認証を送らない', async () => {
    const { p, environmentId, endpoint, fields, op } = await withEndpoint()
    const s = await makeCase(p, [], [{ key: 'o', name: 'o', kind: 'operation', operationId: op('order-create'), inputs: { customer: constant('B') }, assertions: [] }], {})
    await p.executor.batch(`${p.base}/batches`, { specId: s.specId, environmentId, caseIds: [s.id] })
    const e = engine()
    await e.handle(jobs.shift()!.id)
    expect((await p.admin.put(endpoint, { ...fields, apiBaseUrl: other.url, authSecret: 'tokB' }, 1)).status).toBe(200)
    api.received.length = 0
    await drain(e)
    expect([...new Set(api.received.map((r) => r.headers.authorization))]).toEqual(['Bearer token-AAAA'])
    expect((await s.attempt()).status).toBe('COMPLETED')
  })
})

describe('機密の列', () => {
  it('閲覧者と実行者には、一覧・履歴・検索のどこでも値を見せない。設計者は編集できる', async () => {
    const p = await h.project()
    const s = await makeCase(p, [col('pw', { sensitive: true }), col('name1'), col('old', { sensitive: true })], [], { pw: text('TopSecret99'), name1: text('公開'), old: text('TopSecret88') })
    await p.designer.batch(`${s.base}/cases/batchUpdate`, { updates: [{ id: s.id, version: 1, values: { pw: text('TopSecret77') } }] })
    // 列を消しても、残った値を見せない
    expect((await p.designer.put(`${s.base}/definition`, { columns: [col('pw', { sensitive: true }), col('name1')], steps: [] }, 2)).status).toBe(200)
    for (const who of [p.viewer, p.executor]) {
      const row = (await who.post(`${s.base}/cases/batchGet`, { ids: [s.id] })).body.items[0]
      expect(row.values).toMatchObject({ pw: text('＊＊＊'), name1: text('公開') })
      const history = (await who.get(`${p.base}/cases/${s.id}/history`)).body.items
      expect(history).toHaveLength(2)
      expect(JSON.stringify([row, history])).not.toContain('TopSecret')
      expect((await who.post(`${s.base}/cases/query`, { q: 'TopSecret' })).body.items).toHaveLength(0)
      expect((await who.post(`${s.base}/cases/query`, { q: '公開' })).body.items).toHaveLength(1)
    }
    expect((await p.designer.post(`${s.base}/cases/batchGet`, { ids: [s.id] })).body.items[0].values.pw).toEqual(text('TopSecret77'))
    expect((await p.designer.post(`${s.base}/cases/query`, { q: 'TopSecret' })).body.items).toHaveLength(1)
  })
  it('共通データの行と履歴も同じ', async () => {
    const p = await h.project()
    const id = (await p.designer.post(`${p.base}/shared-data`, { code: 'C', name: '得意先' })).body.id
    const { role: _r, ...pw } = col('pw', { sensitive: true })
    expect((await p.designer.patch(`${p.base}/shared-data/${id}`, 1, { columns: [pw] })).status).toBe(200)
    expect((await p.designer.batch(`${p.base}/shared-data/${id}/rows/batchUpdate`, { creates: [{ id: randomUUID(), key: 'A', environmentId: null, values: { pw: text('TopSecret99') } }] })).status).toBe(200)
    const seen = [(await p.viewer.get(`${p.base}/shared-data/${id}/rows`)).body, (await p.viewer.get(`${p.base}/shared-data/${id}/history`)).body]
    expect(JSON.stringify(seen)).toContain('＊＊＊')
    expect(JSON.stringify(seen)).not.toContain('TopSecret')
    expect(JSON.stringify((await p.designer.get(`${p.base}/shared-data/${id}/rows`)).body)).toContain('TopSecret99')
  })
})

describe('ログと要求', () => {
  it('DBのエラーをログに残すとき、送った値を含めない', async () => {
    const out: string[] = []
    const logger = createLogger('info', 'test', new Writable({ write(b, _e, done) { out.push(String(b)); done() } }))
    const app = createApp({ logger, db: t.db, settings, events: noEvents, checkReady: async () => { await t.db.execute(`select 'LeakMe-777'::int`) } })
    expect((await app.request('/readyz')).status).toBe(503)
    expect(out.join('')).toContain('22P02')
    expect(out.join('')).not.toContain('LeakMe')
  })
  it('保存できない NUL は400にし、「\\u0000」という文字の並びは値として扱う', async () => {
    const p = await h.project()
    const s = await makeCase(p, [col('x')], [], {})
    const save = (v: string) => p.designer.batch(`${s.base}/cases/batchUpdate`, { creates: [{ id: randomUUID(), afterId: null, values: { x: text(v) } }] })
    expect((await save('a\u0000b')).status).toBe(400)
    expect((await save('a\\\u0000b')).status).toBe(400)
    expect((await save('a\\u0000b')).status).toBe(200)
  })
  it('大きな要求は、ログインを確かめる前に読み込まない', async () => {
    let read = 0
    const body = new ReadableStream<Uint8Array>({ pull(c) { if (read > 5_000_000) c.close(); else { read += 65_536; c.enqueue(new Uint8Array(65_536)) } } })
    const app = createApp({ logger: createLogger('silent', 'test'), db: t.db, settings, events: noEvents, checkReady: async () => {} })
    const res = await app.request(new Request('http://localhost/api/v1/projects/x/specs/y/cases/import', { method: 'POST', body, duplex: 'half', headers: { 'content-type': 'application/json' } } as RequestInit))
    expect(res.status).toBe(401)
    expect(read).toBeLessThan(500_000)
  })
  it('列の多いCSVでサーバーを止められない', async () => {
    const p = await h.project()
    const s = await makeCase(p, Array.from({ length: 100 }, (_, i) => col(`c${i}`)), [], {})
    expect((await p.designer.post(`${s.base}/cases/import`, { csv: `${'z,'.repeat(100_000)}code\n` })).body.error.message).toContain('列が多すぎます')
    const started = performance.now()
    expect((await p.designer.post(`${s.base}/cases/import`, { csv: `${'z,'.repeat(990)}code\n${'x\n'.repeat(20_000)}` })).status).toBe(200)
    expect(performance.now() - started).toBeLessThan(3000)
  })
})

describe('接続先から来る定義', () => {
  it('特別な名前の入力項目で、サーバー全体の動作を変えられない', async () => {
    const nested = (keys: string[]): object => (keys.length === 0 ? { type: 'string' } : { type: 'object', properties: { [keys[0]!]: nested(keys.slice(1)) } })
    api.scenarios.set('evil', { summary: 'e', input: nested(['constructor', 'prototype', 'polluted']), data: { type: 'object', properties: {} } } as never)
    try {
      const { p, environmentId, op } = await withEndpoint()
      const s = await makeCase(p, [], [{ key: 'o', name: 'o', kind: 'operation', operationId: op('evil'), inputs: { 'constructor.prototype.polluted': constant('yes') }, assertions: [] }], {})
      expect((await p.viewer.post(`${s.base}/check`, { environmentId, caseIds: [s.id] })).status).toBe(200)
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    } finally {
      api.scenarios.delete('evil')
    }
  })
  it('接続先のURLに ? や # を付けて、別の場所を指せない', async () => {
    const { p, endpoint, fields } = await withEndpoint()
    for (const x of ['/x#', '/x?', '/x?a=1']) expect((await p.admin.put(endpoint, { ...fields, apiBaseUrl: api.url + x }, 1)).status).toBe(400)
  })
})
