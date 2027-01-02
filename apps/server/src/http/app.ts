import { serveStatic } from '@hono/node-server/serve-static'
import { createRoute, z } from '@hono/zod-openapi'
import type { MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import { requestId } from 'hono/request-id'
import { secureHeaders } from 'hono/secure-headers'
import type { Db } from '../db/client.js'
import type { Events } from '../run/events.js'
import type { Logger } from '../logger.js'
import type { Refresh, Settings } from '../service/context.js'
import { AppError, pgCause } from '../service/errors.js'
import { type App, errorSchema, MCP_DB, MCP_REFRESH, newRouter } from './kit.js'
import { mcpRoute } from './mcp.js'
import { governanceRoutes } from './routes/governance.js'
import { adminRoutes } from './routes/admin.js'
import { assetRoutes } from './routes/assets.js'
import { runRoutes } from './routes/runs.js'
import { qualityRoutes } from './routes/quality.js'
import { scenarioRoutes } from './routes/scenario.js'
import { transferRoutes } from './routes/transfer.js'
import { environmentRoutes } from './routes/environments.js'
import { authenticate, authRoutes, loginRoute } from './routes/auth.js'
import { identityRoutes } from './routes/identities.js'

export interface AppDeps {
  logger: Logger
  db: Db
  settings: Settings
  events: Events
  /** DB疎通とスキーマ版の確認。問題があれば例外 */
  checkReady: () => Promise<void>
  /** 画面のビルド結果。指定すると同じオリジンで配信する */
  webRoot?: string | undefined
}

const statusSchema = z.object({ status: z.literal('ok') }).openapi('Status')
const MB = 1024 * 1024

const POLICY = { defaultSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'blob:'], objectSrc: ["'none'"], baseUri: ["'none'"], formAction: ["'self'"] }
const forApp = secureHeaders({ contentSecurityPolicy: { ...POLICY, frameAncestors: ["'none'"] } })
/** 同梱した Trace 表示ツール。画面の中に開くため、自分のサイトからの埋め込みだけを許す */
const forTraceViewer = secureHeaders({ contentSecurityPolicy: { ...POLICY, fontSrc: ["'self'", 'data:'], frameAncestors: ["'self'"] } })
/** 証跡は外部から来た内容なので、直接開かれても何も動かないようにする */
const forArtifact = secureHeaders({ contentSecurityPolicy: { defaultSrc: ["'none'"], sandbox: [], frameAncestors: ["'none'"] } })
const ARTIFACT_PATH = /\/artifacts\/[^/]+\/content$/

/** NUL と、対になっていないサロゲート（途中で切れた絵文字など）は PostgreSQL に保存できない。「\\u0000」という文字の並びは値として使えるため、区別する */
const hasLoneSurrogate = (json: string): boolean => {
  // 対になっていないものだけが、書き出すときに \\udXXX の形になる
  try { return /(?<!\\)(?:\\\\)*\\ud[89a-f]/.test(JSON.stringify(JSON.parse(json))) } catch { return false }
}
const rejectNul: MiddlewareHandler = async (c, next) => {
  if (/%00/.test(c.req.url)) throw new AppError('VALIDATION_FAILED', '使えない文字（NUL）が含まれています')
  if (c.req.header('content-type')?.includes('json')) {
    const text = await c.req.text()
    if (/(?<!\\)(?:\\\\)*\\u0000/.test(text) || (/\\ud[89a-f]/i.test(text) && hasLoneSurrogate(text))) throw new AppError('VALIDATION_FAILED', '保存できない文字（NUL か、途中で切れた文字）が含まれています')
  }
  await next()
}

export function createApp({ logger, db, settings, events, checkReady, webRoot }: AppDeps): App {
  const app = newRouter()

  app.use(requestId())
  app.use((c, next) => (ARTIFACT_PATH.test(c.req.path) ? forArtifact : c.req.path.startsWith('/trace/') ? forTraceViewer : forApp)(c, next))
  app.use(async (c, next) => {
    const inner = c.env as { [MCP_DB]?: Db; [MCP_REFRESH]?: Refresh } | undefined
    c.set('db', inner?.[MCP_DB] ?? db)
    c.set('refresh', inner?.[MCP_REFRESH])
    c.set('settings', settings)
    c.set('logger', logger)
    await next()
  })

  app.openapi(
    createRoute({
      method: 'get', path: '/healthz', summary: 'プロセスの生存確認',
      responses: { 200: { description: '稼働中', content: { 'application/json': { schema: statusSchema } } } },
    }),
    (c) => c.json({ status: 'ok' as const }, 200),
  )
  app.openapi(
    createRoute({
      method: 'get', path: '/readyz', summary: 'リクエスト受付可否の確認',
      responses: {
        200: { description: '受付可能', content: { 'application/json': { schema: statusSchema } } },
        503: { description: 'DBに接続できない、または未移行', content: { 'application/json': { schema: errorSchema } } },
      },
    }),
    async (c) => {
      try {
        await checkReady()
        return c.json({ status: 'ok' as const }, 200)
      } catch (err) {
        logger.warn({ err, requestId: c.get('requestId') }, 'readiness check failed')
        return c.json({ error: { code: 'NOT_READY', message: 'データベースを利用できません', requestId: c.get('requestId') } }, 503)
      }
    },
  )
  app.doc('/api/openapi.json', { openapi: '3.0.3', info: { title: 'playwright-webservice API', version: '1' } })

  const limit = (maxSize: number): MiddlewareHandler => bodyLimit({ maxSize, onError: () => { throw new AppError('VALIDATION_FAILED', `送信する内容が大きすぎます（上限 ${maxSize / MB} MB）`) } })
  const [normal, bulk] = [limit(MB), limit(20 * MB)]
  // 大きな要求は、ログインを確かめてから受け取る
  app.use('/api/v1/auth/login', normal)
  app.use('/api/v1/auth/login', rejectNul)
  loginRoute(app)
  app.use('/api/v1/*', authenticate)
  app.use('/api/v1/*', (c, next) => (/\/imports$|\/cases\/(batchUpdate|import)$|\/rows\/batchUpdate$/.test(c.req.path) ? bulk : normal)(c, next))
  app.use('/api/v1/*', rejectNul)
  authRoutes(app)
  adminRoutes(app)
  identityRoutes(app)
  governanceRoutes(app)
  environmentRoutes(app)
  assetRoutes(app)
  runRoutes(app, events)
  scenarioRoutes(app)
  qualityRoutes(app)
  transferRoutes(app)
  mcpRoute(app, { db, settings, logger, limit: bulk })

  app.all('/api/*', (c) => c.notFound())
  if (webRoot) app.use(serveStatic({ root: webRoot }))

  app.notFound((c) =>
    c.json({ error: { code: 'NOT_FOUND', message: '対象が見つかりません', requestId: c.get('requestId') } }, 404),
  )
  app.onError((err, c) => {
    const rid = c.get('requestId')
    if (err instanceof AppError) return c.json({ error: { code: err.code, message: err.message, requestId: rid, ...err.extra } }, err.status)
    if (err instanceof HTTPException) {
      return c.json({ error: { code: 'HTTP_ERROR', message: err.message, requestId: rid } }, err.status)
    }
    logger.error({ err, requestId: rid }, 'unhandled error')
    // 保存できた分は失われない。利用者に分かるのは、やり直しても直らないこと
    if (pgCause(err).code === '53100') return c.json({ error: { code: 'UNAVAILABLE', message: 'DBのディスクに空きがないため、保存できませんでした。システムの管理者に連絡してください', requestId: rid } }, 503)
    return c.json({ error: { code: 'INTERNAL', message: '処理中にエラーが発生しました', requestId: rid } }, 500)
  })
  return app
}
