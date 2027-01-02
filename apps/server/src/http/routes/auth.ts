import { createRoute, z } from '@hono/zod-openapi'
import { PROJECT_ROLES } from '@pws/shared'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { timingSafeEqual } from 'node:crypto'
import { changePassword, login, logout, type Origin, resolveSession, SESSION_HOURS } from '../../service/auth.js'
import type { Actor } from '../../service/context.js'
import { AppError } from '../../service/errors.js'
import { LOCAL_ONLY, type OidcCheck } from '../../service/external-auth.js'
import { linkOwn, loginLdap, signIn } from '../../service/identities.js'
import { resolveToken, tokenMayUse } from '../../service/tokens.js'
import { CALLBACK } from '../../service/oidc.js'
import { getMe, setPreference } from '../../service/projects.js'
import { type App, body, ctxOf, type Env, MCP_ACTOR, noContent, ok } from '../kit.js'

const COOKIE = 'pws_session'
const OIDC_COOKIE = 'pws_oidc'
const cookieOptions = { httpOnly: true, secure: true, sameSite: 'Lax', path: '/' } as const

const same = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)]
  return x.length === y.length && timingSafeEqual(x, y)
}

const rejectCrossSite = (site: string | undefined): void => {
  if (site !== undefined && site !== 'same-origin') throw new AppError('CSRF_FAILED', '別のサイトからの要求は受け付けません')
}

/** ログインと、更新系の要求元を確認する。/api/v1 のログイン以外すべてに適用する */
export const authenticate = createMiddleware<Env>(async (c, next) => {
  // MCP の入口で認証を済ませ、内部から呼ばれた要求。外からの要求では、この値を作れない
  const inner = (c.env as { [MCP_ACTOR]?: Actor } | undefined)?.[MCP_ACTOR]
  const bearer = /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1]
  if (inner || bearer) {
    const actor = inner ?? (await resolveToken(c.get('db'), c.get('requestId'), bearer!))
    if (!actor) throw new AppError('UNAUTHENTICATED', 'APIトークンが正しくないか、失効しています')
    tokenMayUse(actor, c.req.method, c.req.path)
    c.set('session', { actor, tokenHash: '', csrfToken: '', mustChangePassword: false, provider: 'local' })
    c.header('Cache-Control', 'no-store')
    return next()
  }
  const token = getCookie(c, COOKIE, 'host')
  const session = token ? await resolveSession(c.get('db'), { channel: 'web', requestId: c.get('requestId') }, token) : undefined
  if (!session) throw new AppError('UNAUTHENTICATED', 'ログインしてください')
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    rejectCrossSite(c.req.header('sec-fetch-site'))
    if (!same(c.req.header('x-csrf-token') ?? '', session.csrfToken)) {
      throw new AppError('CSRF_FAILED', '画面を読み込み直してから、もう一度実行してください')
    }
  }
  if (session.mustChangePassword && !/^\/api\/v1\/(me|auth\/(logout|password))$/.test(c.req.path)) {
    throw new AppError('PASSWORD_CHANGE_REQUIRED', 'パスワードを変更してください')
  }
  c.set('session', session)
  c.header('Cache-Control', 'no-store')
  await next()
})

const me = z
  .object({
    id: z.uuid(), displayName: z.string(), isSystemAdmin: z.boolean(), csrfToken: z.string(), mustChangePassword: z.boolean(),
    provider: z.enum(['local', 'ldap', 'oidc']), identities: z.array(z.object({ provider: z.enum(['local', 'ldap', 'oidc']), name: z.string().nullable() })),
    projects: z.array(z.object({ id: z.uuid(), code: z.string(), name: z.string(), role: z.enum(PROJECT_ROLES) })),
    preferences: z.record(z.string(), z.unknown()),
  })
  .openapi('Me')

const methods = z.object({ local: z.enum(['all', 'admin', 'off']), ldap: z.string().nullable(), oidc: z.string().nullable() }).openapi('LoginMethods')
const originOf = (c: Context<Env>): Origin => ({ channel: 'web', requestId: c.get('requestId') })

/** 認証サーバーの障害を、パスワードの誤りと区別して知らせる。詳しい理由はログだけに残す */
const unavailable = (c: Context<Env>) => (err: unknown): never => {
  if (err instanceof AppError) throw err
  c.get('logger').warn({ err, requestId: c.get('requestId') }, 'authentication failed unexpectedly')
  throw new AppError('UPSTREAM_UNAVAILABLE', '認証サーバーに接続できません。しばらくしてから、もう一度試してください')
}

/** 照合する値は、ブラウザーの Cookie だけに置く。別の人が始めたログインに、戻り先だけを使わせない */
async function beginOidc(c: Context<Env>, link: string | null): Promise<string> {
  const { oidc } = c.get('settings').auth ?? LOCAL_ONLY
  if (!oidc) throw new AppError('FORBIDDEN', 'この方法ではログインできません')
  const { url, check } = await oidc.begin()
  setCookie(c, OIDC_COOKIE, Buffer.from(JSON.stringify({ ...check, link })).toString('base64url'), { ...cookieOptions, prefix: 'host', maxAge: 600 })
  return url
}

/** 認証の前に登録する */
export function loginRoute(app: App): void {
  app.openapi(
    createRoute({
      method: 'post', path: '/api/v1/auth/login', summary: '利用者名とパスワードによるログイン',
      request: { body: body(z.object({ loginName: z.string().min(1).max(200), password: z.string().min(1).max(1000), method: z.enum(['local', 'ldap']).default('local') })) },
      responses: noContent,
    }),
    async (c) => {
      rejectCrossSite(c.req.header('sec-fetch-site'))
      const { method, ...input } = c.req.valid('json')
      const { token } = await (method === 'ldap' ? loginLdap : login)(c.get('db'), originOf(c), input, c.get('settings').auth).catch(unavailable(c))
      setCookie(c, COOKIE, token, { ...cookieOptions, prefix: 'host', maxAge: SESSION_HOURS * 3600 })
      return c.body(null, 204)
    },
  )
  app.openapi(
    createRoute({ method: 'get', path: '/api/v1/auth/methods', summary: '使えるログインの方法', responses: ok(methods) }),
    (c) => {
      const auth = c.get('settings').auth ?? LOCAL_ONLY
      return c.json({ local: auth.local, ldap: auth.ldap?.label ?? null, oidc: auth.oidc?.label ?? null }, 200)
    },
  )
  app.openapi(createRoute({ method: 'get', path: '/api/v1/auth/oidc/start', summary: 'OIDC の認証画面へ移る', responses: { 302: { description: 'IdP へ' } } }), async (c) => {
    const url = await beginOidc(c, null).catch((err: unknown) => { c.get('logger').warn({ err, requestId: c.get('requestId') }, 'OIDC provider is unavailable'); return '/?login=unavailable' })
    return c.redirect(url, 302)
  })
  // IdP から戻るところ。利用者が直接見るため、失敗は画面に移して知らせる
  app.openapi(createRoute({ method: 'get', path: CALLBACK, summary: 'OIDC の認証画面から戻る', responses: { 302: { description: '画面へ' } } }), async (c) => {
    const { oidc, ...auth } = c.get('settings').auth ?? LOCAL_ONLY
    const raw = getCookie(c, OIDC_COOKIE, 'host')
    deleteCookie(c, OIDC_COOKIE, { ...cookieOptions, prefix: 'host' })
    c.header('Cache-Control', 'no-store')
    if (!oidc || !raw) return c.redirect('/?login=expired', 302)
    try {
      const { link, ...check } = JSON.parse(Buffer.from(raw, 'base64url').toString()) as OidcCheck & { link: string | null }
      const who = await oidc.complete(new URL(c.req.url).search, check)
      if (link === null) {
        const { token } = await signIn(c.get('db'), originOf(c), who, { ...auth, oidc })
        setCookie(c, COOKIE, token, { ...cookieOptions, prefix: 'host', maxAge: SESSION_HOURS * 3600 })
        return c.redirect('/?login=ok', 302)
      }
      // 結び付けを始めた本人が、まだログインしていること
      const own = getCookie(c, COOKIE, 'host')
      const session = own ? await resolveSession(c.get('db'), originOf(c), own) : undefined
      if (session?.actor.userId !== link) return c.redirect('/?login=expired', 302)
      await linkOwn(c.get('db'), originOf(c), link, who)
      return c.redirect('/?login=linked', 302)
    } catch (err) {
      const code = err instanceof AppError ? { IDENTITY_UNLINKED: 'unlinked', FORBIDDEN: 'disabled', CONFLICT: 'conflict' }[err.code as string] : undefined
      if (!code) c.get('logger').warn({ err, requestId: c.get('requestId') }, 'OIDC sign-in failed')
      return c.redirect(`/?login=${code ?? 'failed'}`, 302)
    }
  })
}

export function authRoutes(app: App): void {
  app.openapi(createRoute({ method: 'post', path: '/api/v1/auth/logout', summary: 'ログアウト', responses: noContent }), async (c) => {
    await logout(c.get('db'), c.get('session'))
    deleteCookie(c, COOKIE, { ...cookieOptions, prefix: 'host' })
    return c.body(null, 204)
  })
  app.openapi(
    createRoute({
      method: 'post', path: '/api/v1/auth/password', summary: '自分のパスワードの変更',
      request: { body: body(z.object({ current: z.string().min(1).max(1000), next: z.string().max(1000) })) },
      responses: noContent,
    }),
    async (c) => {
      await changePassword(ctxOf(c), c.get('session'), c.req.valid('json'))
      return c.body(null, 204)
    },
  )
  app.openapi(createRoute({ method: 'get', path: '/api/v1/me', summary: '自分と所属', responses: ok(me) }), async (c) => {
    const { csrfToken, mustChangePassword, provider } = c.get('session')
    return c.json({ ...(await getMe(ctxOf(c))), csrfToken, mustChangePassword, provider }, 200)
  })
  app.openapi(createRoute({ method: 'post', path: '/api/v1/auth/oidc/link', summary: 'OIDC のアカウントを自分に加える。返したURLへ移って認証する', responses: ok(z.object({ url: z.string() })) }), async (c) =>
    c.json({ url: await beginOidc(c, c.get('session').actor.userId).catch(unavailable(c)) }, 200))
  app.openapi(
    createRoute({
      method: 'put', path: '/api/v1/me/preferences/{scope}', summary: '列・配置などの個人設定',
      request: { params: z.object({ scope: z.string().regex(/^[\w.:-]{1,120}$/) }), body: body(z.object({ value: z.unknown() })) },
      responses: noContent,
    }),
    async (c) => {
      const value = c.req.valid('json').value
      if (value === undefined || value === null || JSON.stringify(value).length > 64_000) throw new AppError('VALIDATION_FAILED', '設定の内容が不正です')
      await setPreference(ctxOf(c), c.req.valid('param').scope, value)
      return c.body(null, 204)
    },
  )
}
