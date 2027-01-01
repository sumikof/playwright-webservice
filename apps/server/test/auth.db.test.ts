import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as s from '../src/db/schema/index.js'
import { Client, createHarness, createTestDb, type Harness, PASSWORD, type TestDb } from './harness.js'

let t: TestDb
let h: Harness
beforeAll(async () => {
  t = await createTestDb()
  h = createHarness(t)
})
afterAll(() => t.drop())

const auditOf = (actorId: string) => t.db.select().from(s.auditLog).where(eq(s.auditLog.actorId, actorId))

describe('ログイン', () => {
  it('Cookieを安全な属性で発行し、DBには値を残さない', async () => {
    const u = await h.user({ login: false })
    const res = await u.login()
    expect(res.status).toBe(204)
    expect(res.headers.get('set-cookie')).toMatch(/^__Host-pws_session=[\w-]{43}; Max-Age=43200; Path=\/; HttpOnly; Secure; SameSite=Lax$/)
    const rows = await t.db.select().from(s.userSession).where(eq(s.userSession.userId, u.userId))
    expect(JSON.stringify(rows)).not.toContain(u.cookie.split('=')[1])
    expect((await u.get('/api/v1/me')).body).toMatchObject({ id: u.userId, projects: [], mustChangePassword: false })
  })
  it('利用者がいない場合とパスワード違いを区別できず、監査に入力値を残さない', async () => {
    const u = await h.user({ login: false })
    const wrong = await u.login('wrong password!')
    const unknown = await new Client(h.app, '', 'typed-password-by-mistake').login()
    expect(wrong.status).toBe(401)
    expect({ ...unknown.body.error, requestId: '' }).toEqual({ ...wrong.body.error, requestId: '' })
    expect(await auditOf(u.userId)).toMatchObject([{ action: 'auth.login', outcome: 'failure' }])
    expect(JSON.stringify(await t.db.select().from(s.auditLog))).not.toContain('typed-password-by-mistake')
  })
  it('5回失敗すると、正しいパスワードでも入れず、期限が過ぎれば入れる', async () => {
    const u = await h.user({ login: false })
    for (let i = 0; i < 5; i++) await u.login('wrong password!')
    expect((await u.login()).status).toBe(401)
    await t.db.update(s.localCredential).set({ lockedUntil: new Date(Date.now() - 1000) }).where(eq(s.localCredential.userId, u.userId))
    expect((await u.login('wrong password!')).status).toBe(401)
    expect((await u.login()).status).toBe(204)
    expect((await t.db.select().from(s.localCredential).where(eq(s.localCredential.userId, u.userId)))[0]).toMatchObject({ failedCount: 0, lockedUntil: null })
  })
  it('同時に試しても、制限回数を超えて照合しない', async () => {
    const u = await h.user({ login: false })
    const wrong = Array.from({ length: 12 }, () => u.login('wrong password!'))
    await Promise.all(wrong)
    expect((await auditOf(u.userId)).filter((a) => a.outcome === 'failure')).toHaveLength(5)
    expect((await u.login()).status).toBe(401)
  })
  it('別サイトからのログイン要求を拒否する', async () => {
    const u = await h.user({ login: false })
    const res = await u.raw('POST', '/api/v1/auth/login', { loginName: u.loginName, password: PASSWORD }, { 'sec-fetch-site': 'cross-site' })
    expect(res).toMatchObject({ status: 403, body: { error: { code: 'CSRF_FAILED' } } })
  })
})

describe('セッション', () => {
  it('ログイン以外のすべてのAPIが、未ログインを401で拒否する', async () => {
    const doc = (await (await h.app.request('/api/openapi.json')).json()) as { paths: Record<string, Record<string, unknown>> }
    const routes = Object.entries(doc.paths).flatMap(([path, ops]) => Object.keys(ops).map((method) => [method.toUpperCase(), path] as const))
      .filter(([, path]) => path.startsWith('/api/v1/') && !/^\/api\/v1\/auth\/(login|methods|oidc\/(start|callback))$/.test(path))
    expect(routes.length).toBeGreaterThan(10)
    const anonymous = new Client(h.app, '', '')
    for (const [method, path] of routes) {
      const url = path.replace(/\{\w+\}/g, '00000000-0000-4000-8000-000000000000')
      expect([method, path, (await anonymous.raw(method, url, method === 'GET' ? undefined : {})).status]).toEqual([method, path, 401])
    }
  })
  it('更新系はCSRFトークンと同一サイトを必須とする', async () => {
    const u = await h.user()
    const url = '/api/v1/me/preferences/density'
    expect((await u.raw('PUT', url, { value: 24 }, { 'x-csrf-token': '' })).body.error.code).toBe('CSRF_FAILED')
    expect((await u.raw('PUT', url, { value: 24 }, { 'sec-fetch-site': 'same-site' })).body.error.code).toBe('CSRF_FAILED')
    expect((await u.raw('PUT', url, { value: 24 }, { 'sec-fetch-site': 'same-origin' })).status).toBe(204)
    expect((await u.get('/api/v1/me')).body.preferences).toEqual({ density: 24 })
  })
  it.each([
    ['無操作60分', { lastSeenAt: new Date(Date.now() - 61 * 60_000) }],
    ['最長12時間', { expiresAt: new Date(Date.now() - 1000) }],
  ])('%sで失効する', async (_, set) => {
    const u = await h.user()
    await t.db.update(s.userSession).set(set).where(eq(s.userSession.userId, u.userId))
    expect((await u.get('/api/v1/me')).status).toBe(401)
  })
  it('ログアウトしたCookieは使えない', async () => {
    const u = await h.user()
    expect((await u.post('/api/v1/auth/logout')).status).toBe(204)
    expect((await u.get('/api/v1/me')).status).toBe(401)
  })
})

describe('パスワードの変更', () => {
  it('ほかの端末のセッションを失効させ、新しいパスワードだけを受け付ける', async () => {
    const u = await h.user()
    const other = new Client(h.app, u.userId, u.loginName)
    await other.login()
    expect((await u.post('/api/v1/auth/password', { current: 'x', next: 'another long password' })).body.error.issues[0].path).toBe('current')
    expect((await u.post('/api/v1/auth/password', { current: PASSWORD, next: 'short' })).body.error.issues[0].path).toBe('next')
    expect((await u.post('/api/v1/auth/password', { current: PASSWORD, next: 'another long password' })).status).toBe(204)
    expect((await u.get('/api/v1/me')).status).toBe(200)
    expect((await other.get('/api/v1/me')).status).toBe(401)
    expect((await other.login()).status).toBe(401)
    expect((await other.login('another long password')).status).toBe(204)
  })
})
