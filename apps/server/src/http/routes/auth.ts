import { createRoute, z } from '@hono/zod-openapi'
import { PROJECT_ROLES } from '@pws/shared'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { createMiddleware } from 'hono/factory'
import { timingSafeEqual } from 'node:crypto'
import { changePassword, login, logout, resolveSession, SESSION_HOURS } from '../../service/auth.js'
import { AppError } from '../../service/errors.js'
import { resolveToken } from '../../service/tokens.js'
import { getMe, setPreference } from '../../service/projects.js'
import { type App, body, ctxOf, type Env, noContent, ok } from '../kit.js'

const COOKIE = 'pws_session'
const TOKEN_PATHS = /^\/api\/v1\/projects\/[^/]+\/environments\/[^/]+\/(signals\/[^/]+|state)$/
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
  const bearer = /^Bearer (\S+)$/i.exec(c.req.header('authorization') ?? '')?.[1]
  if (bearer) {
    const actor = await resolveToken(c.get('db'), c.get('requestId'), bearer)
    if (!actor) throw new AppError('UNAUTHENTICATED', 'APIトークンが正しくないか、失効しています')
    // 外部通知のためのトークン。ほかのAPIは、公開する範囲を決める Phase 4 まで使わせない
    if (c.req.method !== 'POST' || !TOKEN_PATHS.test(c.req.path)) throw new AppError('FORBIDDEN', 'APIトークンで使えるのは、通知と環境の状態の登録だけです')
    c.set('session', { actor, tokenHash: '', csrfToken: '', mustChangePassword: false })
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
    projects: z.array(z.object({ id: z.uuid(), code: z.string(), name: z.string(), role: z.enum(PROJECT_ROLES) })),
    preferences: z.record(z.string(), z.unknown()),
  })
  .openapi('Me')

/** 認証の前に登録する */
export function loginRoute(app: App): void {
  app.openapi(
    createRoute({
      method: 'post', path: '/api/v1/auth/login', summary: 'ローカルログイン',
      request: { body: body(z.object({ loginName: z.string().min(1).max(200), password: z.string().min(1).max(1000) })) },
      responses: noContent,
    }),
    async (c) => {
      rejectCrossSite(c.req.header('sec-fetch-site'))
      const { token } = await login(c.get('db'), { channel: 'web', requestId: c.get('requestId') }, c.req.valid('json'))
      setCookie(c, COOKIE, token, { ...cookieOptions, prefix: 'host', maxAge: SESSION_HOURS * 3600 })
      return c.body(null, 204)
    },
  )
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
    const { csrfToken, mustChangePassword } = c.get('session')
    return c.json({ ...(await getMe(ctxOf(c))), csrfToken, mustChangePassword }, 200)
  })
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
