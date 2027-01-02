import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as s from '../src/db/schema/index.js'
import { updateUser } from '../src/service/users.js'
import { Client, createHarness, createTestDb, type Harness, settings, type TestDb } from './harness.js'

let t: TestDb
let h: Harness
beforeAll(async () => {
  t = await createTestDb()
  h = createHarness(t)
})
afterAll(() => t.drop())

describe('利用者の管理', () => {
  it('作成した利用者は、最初にパスワードを変えるまで他の操作ができない', async () => {
    const admin = await h.user({ systemAdmin: true })
    const created = await admin.post('/api/v1/users', { loginName: 'suzuki', displayName: '鈴木', password: 'initial password' })
    expect(created).toMatchObject({ status: 200, body: { loginName: 'suzuki', version: 1, disabledAt: null } })
    expect(JSON.stringify(created.body)).not.toMatch(/argon2|initial/)
    const u = new Client(h.app, created.body.id, 'suzuki')
    await u.login('initial password')
    expect((await u.get('/api/v1/me')).body.mustChangePassword).toBe(true)
    expect((await u.put('/api/v1/me/preferences/x', { value: 1 })).body.error.code).toBe('PASSWORD_CHANGE_REQUIRED')
    expect((await u.post('/api/v1/auth/password', { current: 'initial password', next: 'my own password' })).status).toBe(204)
    expect((await u.put('/api/v1/me/preferences/x', { value: 1 })).status).toBe(204)
    expect((await admin.post('/api/v1/users', { loginName: 'suzuki', displayName: '別人', password: 'initial password' })).body.error.issues).toEqual([
      { path: 'loginName', message: '同じ利用者名がすでに使われています' },
    ])
  })
  it('無効化すると、使用中のセッションも次の要求から使えない', async () => {
    const admin = await h.user({ systemAdmin: true })
    const u = await h.user()
    expect((await admin.patch(`/api/v1/users/${u.userId}`, 1, { disabled: true })).status).toBe(200)
    expect((await u.get('/api/v1/me')).status).toBe(401)
    expect((await u.login()).status).toBe(401)
    await admin.patch(`/api/v1/users/${u.userId}`, 2, { disabled: false })
    expect((await u.login()).status).toBe(204)
  })
  it('版が違う更新は、現在の内容を添えて409にする', async () => {
    const admin = await h.user({ systemAdmin: true })
    const u = await h.user()
    await admin.patch(`/api/v1/users/${u.userId}`, 1, { displayName: '先の変更' })
    expect(await admin.patch(`/api/v1/users/${u.userId}`, 1, { displayName: '後の変更' })).toMatchObject({
      status: 409, body: { error: { code: 'CONFLICT', current: { displayName: '先の変更', version: 2 } } },
    })
    expect((await admin.raw('PATCH', `/api/v1/users/${u.userId}`, { displayName: 'x' })).status).toBe(400)
  })
  it('最後のシステム管理者は外せない。2人が同時に互いを外しても1人は残る', async () => {
    await t.db.update(s.appUser).set({ isSystemAdmin: false })
    const [a, b] = [await h.user({ systemAdmin: true }), await h.user({ systemAdmin: true })]
    // 認証を終えた2つの要求が重なった場合を再現するため、サービスを直接呼ぶ
    const as = (c: Client) => ({ db: t.db, settings, actor: { userId: c.userId, isSystemAdmin: true, channel: 'web' as const } })
    const results = await Promise.allSettled([updateUser(as(a), b.userId, 1, { isSystemAdmin: false }), updateUser(as(b), a.userId, 1, { disabled: true })])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.find((r) => r.status === 'rejected')?.reason).toMatchObject({ code: 'INVALID_STATE' })
    expect(await t.db.select().from(s.appUser).where(eq(s.appUser.isSystemAdmin, true))).not.toHaveLength(0)
  })
  it('一般の利用者は、利用者と全プロジェクトの管理ができない', async () => {
    const u = await h.user()
    const id = u.userId
    for (const res of [
      await u.get('/api/v1/users'), await u.post('/api/v1/users', { loginName: 'x', displayName: 'x', password: 'initial password' }),
      await u.patch(`/api/v1/users/${id}`, 1, { isSystemAdmin: true }), await u.post(`/api/v1/users/${id}/password`, { password: 'initial password' }),
      await u.get('/api/v1/projects'), await u.post('/api/v1/projects', { code: 'x', name: 'x' }), await u.patch(`/api/v1/projects/${id}`, 1, { name: 'x' }),
    ]) expect(res).toMatchObject({ status: 403, body: { error: { code: 'FORBIDDEN' } } })
  })
})

describe('プロジェクトと所属', () => {
  it('所属と役割の管理は、プロジェクト管理者とシステム管理者だけができる', async () => {
    const p = await h.project()
    const target = await h.user()
    const calls = (c: Client) => [
      () => c.get(`${p.base}/members`), () => c.get(`${p.base}/member-candidates?q=u`),
      () => c.put(`${p.base}/members/${target.userId}`, { role: 'viewer' }), () => c.delete(`${p.base}/members/${target.userId}`),
    ]
    const status = async (c: Client): Promise<number[]> => {
      const out: number[] = []
      for (const call of calls(c)) out.push((await call()).status)
      return out
    }
    expect(await status(p.viewer)).toEqual([403, 403, 403, 403])
    expect(await status(p.executor)).toEqual([403, 403, 403, 403])
    expect(await status(p.designer)).toEqual([403, 403, 403, 403])
    expect(await status(p.outsider)).toEqual([404, 404, 404, 404])
    expect(await status(p.admin)).toEqual([200, 200, 204, 204])
    expect(await status(p.sysadmin)).toEqual([200, 200, 204, 204])
  })
  it('役割の変更は次の要求から有効になり、監査に残る', async () => {
    const p = await h.project()
    expect((await p.admin.put(`${p.base}/members/${p.viewer.userId}`, { role: 'admin' })).status).toBe(204)
    expect((await p.viewer.get(`${p.base}/members`)).status).toBe(200)
    expect((await p.viewer.get('/api/v1/me')).body.projects).toMatchObject([{ id: p.id, role: 'admin' }])
    const log = await t.db.select().from(s.auditLog).where(and(eq(s.auditLog.projectId, p.id), eq(s.auditLog.action, 'member.set')))
    expect(log).toMatchObject([{ actorId: p.admin.userId, targetId: p.viewer.userId, detail: { role: 'admin' }, outcome: 'success' }])
  })
  it('グループ由来の所属と手動の所属は別に扱い、強い方の役割を使う', async () => {
    const p = await h.project()
    await t.db.insert(s.projectMember).values({ projectId: p.id, userId: p.viewer.userId, role: 'designer', viaGroup: true })
    expect((await p.viewer.get('/api/v1/me')).body.projects[0].role).toBe('designer')
    await p.admin.delete(`${p.base}/members/${p.viewer.userId}`)
    expect((await p.viewer.get('/api/v1/me')).body.projects[0].role).toBe('designer')
  })
  it('保管したプロジェクトは所属していても見えない', async () => {
    const p = await h.project()
    expect((await p.sysadmin.patch(`/api/v1/projects/${p.id}`, 1, { archived: true })).status).toBe(200)
    expect((await p.admin.get(`${p.base}/members`)).status).toBe(404)
    expect((await p.admin.get('/api/v1/me')).body.projects).toEqual([])
  })
  it('作成時に自分を管理者にできる。同じコードは使えない', async () => {
    const admin = await h.user({ systemAdmin: true })
    const code = `c${admin.loginName}`
    expect((await admin.post('/api/v1/projects', { code, name: '販売', joinAsAdmin: true })).status).toBe(200)
    expect((await admin.get('/api/v1/me')).body.projects).toMatchObject([{ code, role: 'admin' }])
    expect((await admin.post('/api/v1/projects', { code, name: '販売' })).body.error.issues[0].path).toBe('code')
  })
  it('DBのディスクが満杯なら、理由を示して断る', async () => {
    const admin = await h.user({ systemAdmin: true })
    await t.pool.query(`create function full_disk() returns trigger language plpgsql as $$ begin raise exception 'No space left on device' using errcode = '53100'; end $$; create trigger full_disk before insert on project for each row when (new.name = '満杯') execute function full_disk()`)
    const r = await admin.post('/api/v1/projects', { code: 'FULL', name: '満杯' })
    expect([r.status, r.body.error]).toEqual([503, expect.objectContaining({ code: 'UNAVAILABLE', message: expect.stringContaining('ディスクに空きがない') })])
  })
  it('検索の % や _ を文字として扱う', async () => {
    const p = await h.project()
    expect((await p.admin.get(`${p.base}/member-candidates?q=%25`)).body.items).toEqual([])
    expect((await p.admin.get(`${p.base}/member-candidates?q=${p.outsider.loginName}`)).body.items).toHaveLength(1)
  })
})
