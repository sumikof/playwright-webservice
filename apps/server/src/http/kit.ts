import { OpenAPIHono, z } from '@hono/zod-openapi'
import type { Context } from 'hono'
import { ja } from 'zod/locales'
import type { Db } from '../db/client.js'
import type { Logger } from '../logger.js'
import type { Ctx, Refresh, Settings } from '../service/context.js'
import type { Session } from '../service/auth.js'
import { AppError } from '../service/errors.js'

// 個別に文を決めていない誤りも、日本語で示す
z.config(ja())

/** MCP から内部で呼ぶときに、認証済みの操作者を渡すキー。Symbol なので、要求の内容からは作れない */
export const MCP_ACTOR = Symbol('mcp actor')
/** 内部の要求を1つのトランザクションにまとめるための接続 */
export const MCP_DB = Symbol('mcp db')
export const MCP_REFRESH = Symbol('mcp refresh')

export type Env = { Variables: { requestId: string; logger: Logger; session: Session; db: Db; settings: Settings; refresh: Refresh | undefined } }
export type App = OpenAPIHono<Env>

/** エラー応答の共通形式。docs/design/api.md を参照 */
export const errorSchema = z
  .object({
    error: z.object({
      code: z.string().openapi({ example: 'VALIDATION_FAILED' }),
      message: z.string(),
      requestId: z.string(),
      issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
      current: z.unknown().optional().openapi({ description: '409 のとき、現在の内容' }),
    }),
  })
  .openapi('Error')

export const newRouter = (): App =>
  new OpenAPIHono<Env>({
    defaultHook: (result) => {
      if (result.success) return
      throw new AppError('VALIDATION_FAILED', '入力内容に誤りがあります', {
        issues: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      })
    },
  })

export const ctxOf = (c: Context<Env>): Ctx => ({ db: c.get('db'), settings: c.get('settings'), actor: c.get('session').actor, refresh: c.get('refresh') })

export const ok = <T extends z.ZodType>(schema: T, description = '成功') => ({ 200: { description, content: { 'application/json': { schema } } } })
export const noContent = { 204: { description: '成功' } }
export const body = <T extends z.ZodType>(schema: T) => ({ required: true, content: { 'application/json': { schema } } })
export const listOf = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item) })

export const uuid = z.uuid()
export const projectParam = z.object({ pid: uuid })
export const idParam = z.object({ id: uuid })
/** 読み取った時点の版。違っていれば409になる */
export const ifMatch = z.object({
  'if-match': z.string().regex(/^"\d+"$/, 'If-Match に、取得した版("1" の形)を指定してください').openapi({ example: '"1"' }),
})
export const versionOf = (h: { 'if-match': string }): number => Number(h['if-match'].slice(1, -1))
/** 再送を見分けるためのキー。要求ごとに新しい値を使う */
export const idempotencyKey = z.object({ 'idempotency-key': z.string().min(8).max(200) })
export const name = z.string().trim().min(1, '入力してください').max(200)
export const timestamp = z.date().openapi({ type: 'string', format: 'date-time' })
