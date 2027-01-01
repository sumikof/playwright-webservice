import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import * as s from '../src/db/schema/index.js'
import type { AuthSettings, External } from '../src/service/external-auth.js'
import { accountKey, accountOf } from '../src/service/ldap.js'
import { CALLBACK, Oidc } from '../src/service/oidc.js'
import { startIdp } from './fake-idp.js'
import { importLinks } from '../src/service/identities.js'
import { Client, createHarness, createTestDb, settings, type Harness, PASSWORD, type TestDb } from './harness.js'

const ISSUER = 'ldap:corp.example'
const people = new Map<string, { password: string; who: External }>()
const ldap = { down: false, calls: 0, issuer: ISSUER, label: 'AD', keyOf: (name: string) => { const a = accountOf(name, 'corp.example'); return a && accountKey(a) }, async authenticate(name: string, password: string) {
  ldap.calls++
  if (ldap.down) throw new Error('connect ECONNREFUSED')
  const p = people.get(accountOf(name, 'corp.example')!)
  return p?.password === password ? p.who : undefined
} }
const person = (name: string, more: Partial<External> = {}): External => {
  const who: External = { provider: 'ldap', issuer: ISSUER, subject: crypto.randomUUID(), name, displayName: `社員 ${name}`, email: `${name}@corp.example`, groups: [], ...more }
  people.set(name, { password: 'ad password', who })
  return who
}

let t: TestDb
let h: Harness
let idp: Awaited<ReturnType<typeof startIdp>>
const auth: AuthSettings = { local: 'all', unknownUser: 'reject', ldap }
beforeAll(async () => {
  idp = await startIdp(`https://pws.example${CALLBACK}`)
  auth.oidc = new Oidc({ issuer: idp.issuer, clientId: 'pws', clientSecret: 'test-only', publicUrl: 'https://pws.example', scope: 'openid profile email', groupsClaim: 'groups', label: 'SSO' })
  t = await createTestDb()
  h = createHarness(t, undefined, { auth })
})
afterAll(async () => { await t.drop(); await idp.close() })
beforeEach(() => { Object.assign(auth, { local: 'all', unknownUser: 'reject' }); ldap.down = false; ldap.calls = 0 })

const ldapLogin = async (name: string, password = 'ad password') => {
  const c = new Client(h.app, '', name)
  const res = await c.raw('POST', '/api/v1/auth/login', { loginName: name, password, method: 'ldap' })
  c.cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!
  const me = res.status === 204 ? (await c.get('/api/v1/me')).body : undefined
  if (me) c.csrf = me.csrfToken
  return { c, res, me }
}
const jarOf = (r: Response): string => r.headers.getSetCookie().filter((c) => !/Max-Age=0/.test(c)).map((c) => c.split(';')[0]).join('; ')
/** ブラウザーの代わりに、認証画面を通って戻る */
const oidcLogin = async (sub: string) => {
  const start = await h.app.request('/api/v1/auth/oidc/start')
  const back = await idp.pass(start.headers.get('location')!, sub)
  const done = await h.app.request(back.slice('https://pws.example'.length), { headers: { cookie: jarOf(start) } })
  const c = new Client(h.app, '', sub)
  c.cookie = jarOf(done)
  const me = c.cookie ? (await c.get('/api/v1/me')).body : undefined
  if (me) c.csrf = me.csrfToken
  return { c, me, location: done.headers.get('location'), start, back }
}
const pendingOf = async (admin: Client, name: string) => (await admin.get('/api/v1/pending-identities')).body.items.find((p: { name: string }) => p.name === name)

describe('外部の認証', () => {
  it('未知の人は入れず、管理者が新しい利用者にすると入れる', async () => {
    const admin = await h.user({ systemAdmin: true })
    person('sato')
    const first = await ldapLogin('sato')
    expect(first.res).toMatchObject({ status: 403, body: { error: { code: 'IDENTITY_UNLINKED' } } })
    expect(first.c.cookie).toBe('')
    const p = await pendingOf(admin, 'sato')
    expect(p).toMatchObject({ displayName: '社員 sato', provider: 'ldap' })
    const { userId } = (await admin.post(`/api/v1/pending-identities/${p.id}/accept`)).body
    expect(await pendingOf(admin, 'sato')).toBeUndefined()
    expect((await ldapLogin('sato')).me).toMatchObject({ id: userId, displayName: '社員 sato', provider: 'ldap', mustChangePassword: false })
  })
  it('メールが同じでも、既存の利用者に結び付けない', async () => {
    const admin = await h.user({ systemAdmin: true })
    const local = (await admin.post('/api/v1/users', { loginName: 'ito', displayName: '伊藤', password: 'initial password', email: 'ito@corp.example' })).body
    person('ito')
    expect((await ldapLogin('ito')).res.status).toBe(403)
    auth.unknownUser = 'create'
    const { me } = await ldapLogin('ito')
    expect(me.id).not.toBe(local.id)
    expect(me.projects).toEqual([])
  })
  it('LDAPからOIDCへ移っても、内部ID・所属・役割・履歴が同じ（AT-11）', async () => {
    auth.unknownUser = 'create'
    person('mori')
    const before = await ldapLogin('mori')
    const p = await h.project()
    await h.join(p.id, before.me.id, 'designer')
    expect((await before.c.post(`${p.base}/suites`, { code: 'S-1', name: '移行前に作ったもの' })).status).toBe(200)
    auth.unknownUser = 'reject'
    idp.people.set('mori-sub', { name: '森', preferred_username: 'mori', email: 'mori@corp.example' })
    // 本人がログイン中に加える
    const link = await before.c.post('/api/v1/auth/oidc/link')
    const back = await idp.pass(link.body.url, 'mori-sub')
    const cookie = `${before.c.cookie}; ${link.headers.get('set-cookie')!.split(';')[0]}`
    const linked = await h.app.request(back.slice('https://pws.example'.length), { headers: { cookie } })
    expect(linked.headers.get('location')).toBe('/?login=linked')
    const after = await oidcLogin('mori-sub')
    expect(after.location).toBe('/?login=ok')
    expect(after.me).toMatchObject({ id: before.me.id, projects: [{ id: p.id, role: 'designer' }], provider: 'oidc' })
    expect((await after.c.get(`${p.base}/suites`)).body.items).toMatchObject([{ name: '移行前に作ったもの' }])
    expect((await ldapLogin('mori')).me.id).toBe(before.me.id)
    const log = await t.db.select().from(s.auditLog).where(and(eq(s.auditLog.actorId, before.me.id), eq(s.auditLog.action, 'identity.link')))
    expect(log).toHaveLength(1)
  })
  it('OIDCは、別のブラウザーや作り替えた state で戻っても受け付けない', async () => {
    idp.people.set('kato', { name: '加藤' })
    const start = await h.app.request('/api/v1/auth/oidc/start')
    expect(start.headers.get('set-cookie')).toMatch(/^__Host-pws_oidc=.*HttpOnly; Secure; SameSite=Lax$/)
    const url = new URL(start.headers.get('location')!)
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ code_challenge_method: 'S256', response_type: 'code', redirect_uri: `https://pws.example${CALLBACK}` })
    const back = new URL(await idp.pass(url.href, 'kato'))
    const visit = (search: string, cookie: string) => h.app.request(`${CALLBACK}${search}`, { headers: { cookie } })
    expect((await visit(back.search, '')).headers.get('location')).toBe('/?login=expired')
    const other = await h.app.request('/api/v1/auth/oidc/start')
    expect((await visit(back.search, jarOf(other))).headers.get('location')).toBe('/?login=failed')
    expect((await visit(back.search.replace(/state=[^&]+/, 'state=x'), jarOf(start))).headers.get('location')).toBe('/?login=failed')
    expect((await visit(back.search, jarOf(start))).headers.get('location')).toBe('/?login=unlinked')
  })
  it('結び付けの途中で別の人に入れ替わっていたら、どちらにも加えない', async () => {
    const [a, b] = [await h.user(), await h.user()]
    const link = await a.post('/api/v1/auth/oidc/link')
    const back = await idp.pass(link.body.url, 'swap')
    const res = await h.app.request(back.slice('https://pws.example'.length), { headers: { cookie: `${b.cookie}; ${link.headers.get('set-cookie')!.split(';')[0]}` } })
    expect(res.headers.get('location')).toBe('/?login=expired')
    expect(await t.db.select().from(s.userIdentity).where(eq(s.userIdentity.subject, 'swap'))).toEqual([])
  })
  it('すでに別の人のものであるアカウントは、加えられない', async () => {
    auth.unknownUser = 'create'
    person('abe'); person('ueda')
    const [abe, admin] = [await ldapLogin('abe'), await h.user({ systemAdmin: true })]
    auth.unknownUser = 'reject'
    await ldapLogin('ueda')
    // 同じ認証先の2つ目
    const p = await pendingOf(admin, 'ueda')
    expect((await admin.post(`/api/v1/pending-identities/${p.id}/accept`, { userId: abe.me.id })).body.error.message).toContain('別のアカウントがすでに')
    expect(await pendingOf(admin, 'ueda')).toBeDefined()
  })
  it('無効にした利用者は、外部の認証でも入れない', async () => {
    auth.unknownUser = 'create'
    person('ono')
    const { me, c } = await ldapLogin('ono')
    const admin = await h.user({ systemAdmin: true })
    await admin.patch(`/api/v1/users/${me.id}`, 1, { disabled: true })
    expect((await c.get('/api/v1/me')).status).toBe(401)
    expect((await ldapLogin('ono')).res.status).toBe(403)
  })
  it('失敗の回数を制限し、正しいパスワードでも止める。サーバーの障害は数えない', async () => {
    auth.unknownUser = 'create'
    person('ota')
    ldap.down = true
    for (let i = 0; i < 8; i++) expect((await ldapLogin('ota')).res.status).toBe(503)
    ldap.down = false
    expect((await ldapLogin('ota')).res.status).toBe(204)
    ldap.calls = 0
    await Promise.all(Array.from({ length: 12 }, () => ldapLogin('ota', 'wrong')))
    expect(ldap.calls).toBe(5)
    expect((await ldapLogin(' OTA ')).res.status).toBe(401)
    expect(ldap.calls).toBe(5)
    expect(JSON.stringify(await t.db.select().from(s.loginThrottle))).not.toContain('ota')
  })
  it('名前の書き方を変えても、同じ人への試行として数える。扱えない名前は問い合わせない', async () => {
    for (let i = 0; i < 10; i++) await ldapLogin(`D${i}\\ueda`, 'wrong')
    for (const n of ['ueda@corp.example', 'UEDA', 'ｕｅｄａ', 'uéda']) await ldapLogin(n, 'wrong')
    expect(ldap.calls).toBe(5)
    for (const n of ['a\\b\\ueda', 'ueda@other.example', 'ue*a']) expect((await ldapLogin(n, 'wrong')).res.status).toBe(401)
    expect(ldap.calls).toBe(5)
  })
  it('登録を待つ間に自動で利用者になった人は、待ちの一覧から消える。残っていても、新しい利用者を重ねて作らない', async () => {
    const admin = await h.user({ systemAdmin: true })
    const who = person('endo')
    await ldapLogin('endo')
    const pending = async () => (await admin.get('/api/v1/pending-identities')).body.items.find((x: { name: string }) => x.name === 'endo')
    expect(await pending()).toBeDefined()
    auth.unknownUser = 'create'
    const { me } = await ldapLogin('endo')
    expect(await pending()).toBeUndefined()
    await t.db.insert(s.pendingIdentity).values({ provider: 'ldap', issuer: ISSUER, subject: who.subject, name: 'endo', displayName: 'endo', groups: [] })
    expect((await admin.post(`/api/v1/pending-identities/${(await pending()).id}/accept`, {})).body).toEqual({ userId: me.id })
    expect(await pending()).toBeUndefined()
  })
  it('登録と本人のログインが重なっても、互いに待ち合わない。同時の正しいログインを拒まない', async () => {
    const admin = await h.user({ systemAdmin: true })
    for (let n = 0; n < 15; n++) {
      auth.unknownUser = 'reject'
      const name = `race${n}`
      person(name)
      await ldapLogin(name)
      const { id } = await pendingOf(admin, name)
      auth.unknownUser = n % 2 ? 'create' : 'reject'
      const [accepted, ...logins] = await Promise.all([admin.post(`/api/v1/pending-identities/${id}/accept`), ldapLogin(name), ldapLogin(name)])
      expect([200, 404]).toContain(accepted.status)
      for (const l of logins) expect([204, 403]).toContain(l.res.status)
      expect((await Promise.all([1, 2, 3, 4].map(() => ldapLogin(name)))).map((l) => l.res.status)).toEqual([204, 204, 204, 204])
    }
  })
  it('一括の結び付けの間も、ほかの人はログインできる', async () => {
    auth.unknownUser = 'create'
    person('kato')
    const admin = await h.user({ systemAdmin: true })
    const ctx = { db: t.db, settings: { ...settings, auth }, actor: { userId: admin.userId, isSystemAdmin: true, channel: 'web' as const } }
    const target = await h.user()
    // 結び付けのトランザクションを、利用者の行で待たせておく
    let release!: () => void
    const held = new Promise<void>((ok) => { release = ok })
    const second = await h.user()
    const holding = t.db.transaction(async (tx) => { await tx.update(s.appUser).set({ email: 'x' }).where(eq(s.appUser.id, second.userId)); await held })
    await new Promise((ok) => setTimeout(ok, 100))
    const work = importLinks(ctx, { provider: 'oidc', dryRun: true, rows: [target, second].map((u) => ({ user: u.loginName, subject: crypto.randomUUID() })) })
    await new Promise((ok) => setTimeout(ok, 200))
    const done = await Promise.race([ldapLogin('kato').then((r) => r.res.status), new Promise((ok) => setTimeout(ok, 3000, 'blocked'))])
    release()
    await holding
    expect(done).toBe(204)
    expect((await work).rows.map((r) => r.status)).toEqual(['link', 'link'])
  })
  it('ローカルを管理者だけにすると、ほかの人は入れない', async () => {
    const [u, admin] = [await h.user({ login: false }), await h.user({ systemAdmin: true, login: false })]
    auth.local = 'admin'
    expect((await u.login()).status).toBe(401)
    expect((await admin.login()).status).toBe(204)
    auth.local = 'off'
    expect((await admin.login(PASSWORD)).status).toBe(403)
    expect(await (await h.app.request('/api/v1/auth/methods')).json()).toEqual({ local: 'off', ldap: 'AD', oidc: 'SSO' })
  })
  it('設定していない方式は使えない', async () => {
    const plain = createHarness(t)
    expect((await new Client(plain.app, '', 'x').raw('POST', '/api/v1/auth/login', { loginName: 'x', password: 'x', method: 'ldap' })).status).toBe(403)
    expect((await plain.app.request('/api/v1/auth/oidc/start')).headers.get('location')).toBe('/?login=unavailable')
  })
})

describe('グループ連携', () => {
  it('対応表からの所属を、ログインと対応表の変更で反映し、手動の所属には触れない', async () => {
    auth.unknownUser = 'create'
    const p = await h.project()
    const map = (externalGroup: string, role: string, provider = 'ldap') => p.admin.post(`${p.base}/group-mappings`, { provider, externalGroup, role })
    expect((await map('QA-All', 'viewer')).status).toBe(204)
    await map('qa-designers', 'designer')
    const who = person('hara', { groups: ['qa-all', 'qa-designers'] })
    const { me, c } = await ldapLogin('hara')
    // 2つのグループのうち、強い方
    expect(me.projects).toEqual([expect.objectContaining({ id: p.id, role: 'designer' })])
    await h.join(p.id, me.id, 'executor')
    who.groups = ['qa-all']
    const role = async () => (await c.get('/api/v1/me')).body.projects[0]?.role
    expect(await role()).toBe('designer')
    await ldapLogin('hara')
    expect(await role()).toBe('executor')
    // 対応表の変更は、ログインを待たない
    await map('qa-all', 'admin')
    expect(await role()).toBe('admin')
    const rows = (await p.admin.get(`${p.base}/group-mappings`)).body.items
    await p.admin.delete(`${p.base}/group-mappings/${rows.find((r: { externalGroup: string }) => r.externalGroup === 'qa-all').id}`)
    expect(await role()).toBe('executor')
    const log = await t.db.select().from(s.auditLog).where(and(eq(s.auditLog.action, 'member.sync'), eq(s.auditLog.targetId, me.id)))
    expect(log.map((l) => l.detail)).toEqual(expect.arrayContaining([{ from: null, to: 'designer' }, { from: 'viewer', to: 'admin' }, { from: 'admin', to: null }]))
  })
  it('外したアカウントのグループによる所属とセッションは、その場でなくなる', async () => {
    auth.unknownUser = 'create'
    const [p, admin] = [await h.project(), await h.user({ systemAdmin: true })]
    await p.admin.post(`${p.base}/group-mappings`, { provider: 'oidc', externalGroup: 'Team', role: 'viewer' })
    idp.people.set('nagai', { name: '永井', preferred_username: 'nagai', groups: ['Team', 'team'] })
    const { me, c } = await oidcLogin('nagai')
    expect(me).toMatchObject({ displayName: '永井', projects: [{ id: p.id, role: 'viewer' }] })
    const user = (await admin.get('/api/v1/users')).body.items.find((u: { id: string }) => u.id === me.id)
    expect(user).toMatchObject({ loginName: null, identities: [{ provider: 'oidc', subject: 'nagai', name: 'nagai' }] })
    expect((await admin.delete(`/api/v1/users/${me.id}/identities/${user.identities[0].id}`)).status).toBe(204)
    expect((await c.get('/api/v1/me')).status).toBe(401)
    expect((await p.admin.get(`${p.base}/members`)).body.items.some((m: { userId: string }) => m.userId === me.id)).toBe(false)
  })
  it('対応表を変えられるのは、管理者だけ', async () => {
    const [p, q] = [await h.project(), await h.project()]
    expect((await p.designer.get(`${p.base}/group-mappings`)).status).toBe(403)
    expect((await p.designer.post(`${p.base}/group-mappings`, { provider: 'ldap', externalGroup: 'x', role: 'admin' })).status).toBe(403)
    expect((await q.admin.post(`${p.base}/group-mappings`, { provider: 'ldap', externalGroup: 'x', role: 'admin' })).status).toBe(404)
  })
})

describe('一括の結び付け', () => {
  it('確かめてから反映し、誤りが1件でもあれば何も変えない', async () => {
    auth.unknownUser = 'create'
    const admin = await h.user({ systemAdmin: true })
    person('goto'); person('kudo')
    const [goto] = [await ldapLogin('goto'), await ldapLogin('kudo')]
    const send = (rows: object[], dryRun: boolean) => admin.post('/api/v1/identities/import', { provider: 'oidc', rows, dryRun })
    const good = [{ user: 'goto', subject: 'g-1' }, { user: 'KUDO', subject: 'k-1' }]
    const count = async () => (await t.db.select().from(s.userIdentity).where(eq(s.userIdentity.issuer, idp.issuer))).filter((i) => ['g-1', 'k-1'].includes(i.subject)).length
    expect((await send(good, true)).body).toMatchObject({ applied: false, rows: [{ status: 'link', displayName: '社員 goto' }, { status: 'link' }] })
    expect(await count()).toBe(0)
    expect((await send([...good, { user: 'いない人', subject: 'x' }, { user: 'goto', subject: 'g-1' }], false)).body).toMatchObject({ applied: false, rows: [{}, {}, { status: 'error', message: '利用者が見つかりません' }, { status: 'error' }] })
    expect(await count()).toBe(0)
    expect((await send(good, false)).body.applied).toBe(true)
    expect((await send(good, false)).body.rows).toMatchObject([{ status: 'same' }, { status: 'same' }])
    idp.people.set('g-1', { name: '後藤' })
    expect((await oidcLogin('g-1')).me.id).toBe(goto.me.id)
    expect((await (await h.user()).post('/api/v1/identities/import', { provider: 'oidc', rows: good })).status).toBe(403)
  })
})
