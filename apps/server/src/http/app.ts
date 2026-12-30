import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi'
import { HTTPException } from 'hono/http-exception'
import { requestId } from 'hono/request-id'
import { secureHeaders } from 'hono/secure-headers'
import type { Logger } from '../logger.js'

export interface AppDeps {
  logger: Logger
  /** DB疎通とスキーマ版の確認。問題があれば例外 */
  checkReady: () => Promise<void>
}

type Env = { Variables: { requestId: string } }

/** エラー応答の共通形式。docs/design/api.md を参照 */
export const errorSchema = z
  .object({
    error: z.object({
      code: z.string().openapi({ example: 'VALIDATION_FAILED' }),
      message: z.string(),
      requestId: z.string(),
      issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
    }),
  })
  .openapi('Error')

const statusSchema = z.object({ status: z.literal('ok') }).openapi('Status')

export function createApp({ logger, checkReady }: AppDeps): OpenAPIHono<Env> {
  const app = new OpenAPIHono<Env>({
    defaultHook: (result, c) => {
      if (result.success) return
      return c.json(
        {
          error: {
            code: 'VALIDATION_FAILED',
            message: '入力内容に誤りがあります',
            requestId: c.get('requestId'),
            issues: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
          },
        },
        400,
      )
    },
  })

  app.use(requestId())
  app.use(
    secureHeaders({
      contentSecurityPolicy: { defaultSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'blob:'], frameAncestors: ["'none'"] },
    }),
  )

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

  app.notFound((c) =>
    c.json({ error: { code: 'NOT_FOUND', message: '対象が見つかりません', requestId: c.get('requestId') } }, 404),
  )
  app.onError((err, c) => {
    const rid = c.get('requestId')
    if (err instanceof HTTPException) {
      return c.json({ error: { code: 'HTTP_ERROR', message: err.message, requestId: rid } }, err.status)
    }
    logger.error({ err, requestId: rid }, 'unhandled error')
    return c.json({ error: { code: 'INTERNAL', message: '処理中にエラーが発生しました', requestId: rid } }, 500)
  })
  return app
}
