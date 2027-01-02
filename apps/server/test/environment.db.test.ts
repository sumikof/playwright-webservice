import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as s from '../src/db/schema/index.js'
import { openSecret } from '../src/service/environments.js'
import { type FakeEngine, startFakeEngine } from './fake-engine.js'
import { createHarness, createTestDb, type Harness, settings, type TestDb, type TestProject } from './harness.js'

let t: TestDb
let h: Harness
let engine: FakeEngine
beforeAll(async () => {
  t = await createTestDb()
  h = createHarness(t)
  engine = await startFakeEngine()
})
afterAll(async () => { await engine.close(); await t.drop() })

const fields = (o = {}) => ({ apiBaseUrl: engine.url, maxConcurrency: 2, allowSensitive: false, enabled: true, ...o })
const setup = async () => {
  const p = await h.project()
  const systemId = (await p.admin.post(`${p.base}/systems`, { code: 'crm', name: '顧客管理' })).body.id as string
  const envId = (await p.admin.post(`${p.base}/environments`, { name: 'ST' })).body.id as string
  const endpoint = `${p.base}/environments/${envId}/endpoints/${systemId}`
  expect((await p.admin.put(endpoint, fields(), 0)).status).toBe(200)
  return { p, systemId, envId, endpoint }
}
const operations = async (p: TestProject) => (await p.viewer.get(`${p.base}/operations`)).body.items as any[] // eslint-disable-line @typescript-eslint/no-explicit-any

describe('環境と接続先', () => {
  it('版が違う更新を拒否し、現在の内容を返す', async () => {
    const { p, endpoint, envId } = await setup()
    expect((await p.admin.put(endpoint, fields({ maxConcurrency: 5 }), 1)).body).toEqual({ version: 2 })
    expect((await p.admin.put(endpoint, fields(), 1)).body.error).toMatchObject({ code: 'CONFLICT', current: { maxConcurrency: 5, version: 2 } })
    expect((await p.admin.put(endpoint, fields(), 0)).status).toBe(409)
    expect((await p.admin.patch(`${p.base}/environments/${envId}`, 1, { name: 'IT' })).status).toBe(204)
    expect((await p.admin.patch(`${p.base}/environments/${envId}`, 1, { name: 'UT' })).status).toBe(409)
    expect((await p.admin.post(`${p.base}/environments`, { name: 'IT' })).body.error.issues[0].path).toBe('name')
  })
  it('許可していないホストは登録できない', async () => {
    const { p, endpoint } = await setup()
    for (const apiBaseUrl of ['http://169.254.169.254', 'http://user:pw@localhost', 'file:///etc/passwd']) {
      expect((await p.admin.put(endpoint, fields({ apiBaseUrl }), 1)).body.error.issues[0].path).toBe('apiBaseUrl')
    }
  })
  it('疎通確認は、つながらない理由を返す', async () => {
    const { p, endpoint } = await setup()
    expect((await p.admin.post(`${endpoint}/check`)).body).toMatchObject({ ok: true })
    await p.admin.put(endpoint, fields({ apiBaseUrl: 'http://127.0.0.1:59999' }), 1)
    expect((await p.admin.post(`${endpoint}/check`)).body).toMatchObject({ ok: false, message: expect.stringContaining('ECONNREFUSED') })
  })
})

describe('秘密値', () => {
  it('値を応答・監査・DBに平文で残さず、接続先の認証に使える', async () => {
    const { p, endpoint, envId } = await setup()
    expect((await p.admin.put(`${p.base}/secrets/crm.token`, { value: 'hyper-secret-1' })).status).toBe(204)
    expect((await p.admin.put(`${p.base}/secrets/crm.token`, { value: 'hyper-secret-2' })).status).toBe(204)
    expect((await p.admin.get(`${p.base}/secrets`)).body.items).toEqual([{ name: 'crm.token', updatedAt: expect.any(String) }])
    expect((await p.admin.put(endpoint, fields({ authSecret: 'none' }), 1)).body.error.issues[0].path).toBe('authSecret')
    await p.admin.put(endpoint, fields({ authSecret: 'crm.token' }), 1)
    await p.admin.post(`${endpoint}/check`)
    expect(engine.received.at(-1)!.headers.authorization).toBe('Bearer hyper-secret-2')
    await p.admin.put(`${p.base}/environments/${envId}/values/password`, { secretName: 'crm.token' }, 0)
    const values = (await p.viewer.get(`${p.base}/environments/${envId}/values`)).body.items
    expect(values).toEqual([{ key: 'password', value: null, secretName: 'crm.token', version: 1 }])
    const dump = JSON.stringify([await t.db.select().from(s.secret), await t.db.select().from(s.auditLog)])
    expect(dump).not.toContain('hyper-secret')
    expect((await p.admin.delete(`${p.base}/secrets/crm.token`)).body.error.message).toContain('接続先 1件、環境別の値 1件')
  })
  it('暗号文を別のプロジェクトの行へ移しても復号できない', async () => {
    const [a, b] = [await h.project(), await h.project()]
    await a.admin.put(`${a.base}/secrets/x`, { value: 'v' })
    await b.admin.put(`${b.base}/secrets/x`, { value: 'w' })
    const [from] = await t.db.select().from(s.secret).where(eq(s.secret.projectId, a.id))
    const [to] = await t.db.update(s.secret).set({ ciphertext: from!.ciphertext }).where(eq(s.secret.projectId, b.id)).returning()
    expect(await openSecret({ db: t.db, settings }, a.id, from!.id)).toBe('v')
    await expect(openSecret({ db: t.db, settings }, b.id, to!.id)).rejects.toThrow()
    await expect(openSecret({ db: t.db, settings }, b.id, from!.id)).rejects.toThrow('見つかりません')
  })
})

describe('操作の同期', () => {
  it('追加・変更・消失・復活を示し、確認だけなら保存しない', async () => {
    const { p, endpoint } = await setup()
    const dry = await p.designer.post(`${endpoint}/sync?dryRun=true`)
    expect(dry.body).toMatchObject({ added: [{ externalId: 'login' }, { externalId: 'products' }], unchanged: 0 })
    expect(await operations(p)).toEqual([])
    await p.designer.post(`${endpoint}/sync`)
    const [q, login] = (await operations(p)).sort((x, y) => (x.kind < y.kind ? -1 : 1))
    expect([q.sideEffect, login.sideEffect]).toEqual(['read', 'unclassified'])
    expect((await p.designer.post(`${endpoint}/sync`)).body).toMatchObject({ added: [], changed: [], unchanged: 2 })

    // 使っている仕様があるときは、変更の影響として示す
    const [spec] = await t.db.insert(s.testSpec).values({ projectId: p.id, kind: 'integration', code: 'IT-1', name: 'ログイン' }).returning()
    await t.db.insert(s.testStep).values({ projectId: p.id, specId: spec!.id, key: 'login', name: 'ログイン', kind: 'operation', operationId: login.id, position: 1 })
    const original = engine.scenarios.get('login')!
    engine.scenarios.set('login', { ...original, input: { type: 'object', properties: { email: { type: 'string', format: 'email' }, pin: { type: 'string' } }, required: ['email', 'pin'] } })
    const changed = (await p.designer.post(`${endpoint}/sync`)).body
    expect(changed.changed[0].changes.map((c: { path: string }) => c.path)).toEqual(['password', 'pin'])
    expect(changed.affectedSpecs).toEqual([{ id: spec!.id, code: 'IT-1', name: 'ログイン' }])

    engine.scenarios.delete('login')
    expect((await p.designer.post(`${endpoint}/sync`)).body).toMatchObject({ missing: [{ externalId: 'login' }], affectedSpecs: [{ code: 'IT-1' }] })
    expect((await operations(p)).find((o) => o.externalId === 'login').environments[0].missing).toBe(true)
    expect((await p.designer.post(`${endpoint}/sync`)).body.missing).toEqual([])
    engine.scenarios.set('login', original)
    expect((await p.designer.post(`${endpoint}/sync`)).body.changed).toHaveLength(1)
    expect((await operations(p)).find((o) => o.externalId === 'login').environments[0].missing).toBe(false)
  })
  it('環境ごとに違う契約を持てる', async () => {
    const { p, systemId, endpoint } = await setup()
    await p.designer.post(`${endpoint}/sync`)
    const original = engine.queries.get('products')!
    engine.queries.set('products', { ...original, input: { type: 'object', properties: {} } })
    const env2 = (await p.admin.post(`${p.base}/environments`, { name: 'UAT' })).body.id
    const second = `${p.base}/environments/${env2}/endpoints/${systemId}`
    await p.admin.put(second, fields(), 0)
    expect((await p.designer.post(`${second}/sync`)).body.added).toHaveLength(2)
    engine.queries.set('products', original)
    const ops = await operations(p)
    expect(ops).toHaveLength(2)
    const contracts = async (id: string) => (await p.viewer.get(`${p.base}/operations/${id}/contracts`)).body.items
    expect(await contracts(ops.find((o) => o.externalId === 'products').id)).toHaveLength(2)
    expect(await contracts(ops.find((o) => o.externalId === 'login').id)).toMatchObject([{ environmentIds: [expect.any(String), expect.any(String)] }])
  })
  it('同時に同期しても操作を重複して作らない', async () => {
    const { p, endpoint } = await setup()
    const results = await Promise.all([1, 2, 3].map(() => p.designer.post(`${endpoint}/sync`)))
    expect(results.map((r) => r.status)).toEqual([200, 200, 200])
    expect(await operations(p)).toHaveLength(2)
  })
  it('接続できないときは目録を変えず、理由を返す', async () => {
    const { p, endpoint } = await setup()
    await p.designer.post(`${endpoint}/sync`)
    engine.hooks.handle = (_r, res) => { res.writeHead(503).end(); return true }
    const r = await p.designer.post(`${endpoint}/sync`)
    engine.hooks.handle = undefined
    expect(r).toMatchObject({ status: 409, body: { error: { message: expect.stringContaining('HTTP 503') } } })
    expect((await operations(p)).every((o) => !o.environments[0].missing)).toBe(true)
  })
  it('副作用の分類は管理者だけが変えられ、監査に残る', async () => {
    const { p, endpoint } = await setup()
    await p.designer.post(`${endpoint}/sync`)
    const op = (await operations(p)).find((o) => o.externalId === 'login')
    const path = `${p.base}/operations/${op.id}`
    expect((await p.designer.patch(path, 1, { sideEffect: 'read' })).status).toBe(403)
    expect((await p.designer.patch(path, 1, { category: '認証' })).status).toBe(204)
    expect((await p.admin.patch(path, 2, { sideEffect: 'write' })).status).toBe(204)
    expect((await t.db.select().from(s.auditLog).where(eq(s.auditLog.targetId, op.id))).map((a) => a.detail)).toContainEqual({ sideEffect: 'write' })
  })
})

describe('権限と分離', () => {
  it('変更は管理者、同期は設計者以上、参照は閲覧者以上', async () => {
    const { p, endpoint, envId } = await setup()
    const calls: [string, (c: TestProject['viewer']) => Promise<{ status: number }>, number][] = [
      ['環境の一覧', (c) => c.get(`${p.base}/environments`), 0],
      ['操作の一覧', (c) => c.get(`${p.base}/operations`), 0],
      ['値の一覧', (c) => c.get(`${p.base}/environments/${envId}/values`), 0],
      ['同期', (c) => c.post(`${endpoint}/sync`), 2],
      ['疎通確認', (c) => c.post(`${endpoint}/check`), 3],
      ['秘密の一覧', (c) => c.get(`${p.base}/secrets`), 3],
      ['秘密の設定', (c) => c.put(`${p.base}/secrets/a`, { value: 'x' }), 3],
      ['値の設定', (c) => c.put(`${p.base}/environments/${envId}/values/k${c.loginName}`, { value: { k: 'null' } }, 0), 3],
      ['環境の追加', (c) => c.post(`${p.base}/environments`, { name: c.loginName }), 3],
      ['対象システムの追加', (c) => c.post(`${p.base}/systems`, { code: c.loginName, name: 'x' }), 3],
    ]
    const roles = [p.viewer, p.executor, p.designer, p.admin]
    for (const [name, call, min] of calls) {
      const got = []
      for (const c of roles) got.push((await call(c)).status < 300)
      expect([name, got]).toEqual([name, roles.map((_, i) => i >= min)])
      expect([name, (await call(p.outsider)).status]).toEqual([name, 404])
    }
  })
  it('他プロジェクトの環境・システム・操作のIDを混ぜても届かない', async () => {
    const [a, b] = [await setup(), await setup()]
    await b.p.designer.post(`${b.endpoint}/sync`)
    const op = (await operations(b.p))[0]
    const { admin, base } = a.p
    expect((await admin.put(`${base}/environments/${a.envId}/endpoints/${b.systemId}`, fields(), 0)).status).toBe(404)
    expect((await admin.put(`${base}/environments/${b.envId}/endpoints/${a.systemId}`, fields(), 0)).status).toBe(404)
    expect((await admin.post(`${base}/environments/${b.envId}/endpoints/${b.systemId}/sync`)).status).toBe(404)
    expect((await admin.get(`${base}/environments/${b.envId}/values`)).status).toBe(404)
    expect((await admin.delete(`${base}/environments/${b.envId}/values/x`)).status).toBe(404)
    expect((await admin.get(`${base}/operations/${op.id}/contracts`)).status).toBe(404)
    expect((await admin.patch(`${base}/operations/${op.id}`, 1, { enabled: false })).status).toBe(404)
  })
})
