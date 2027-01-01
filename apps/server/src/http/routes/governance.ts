import { createRoute, z } from '@hono/zod-openapi'
import { exportAudit, listAudit, listAuditActors } from '../../service/audit-log.js'
import { getRetention, keepEvidence, previewRetention, setRetention } from '../../service/retention.js'
import { type App, body, ctxOf, ifMatch, listOf, noContent, ok, projectParam, uuid, versionOf } from '../kit.js'

/** DBは西暦0年を扱えない */
const moment = z.iso.datetime({ offset: true }).refine((v) => !v.startsWith('0000'), '日時が正しくありません')
const filter = z.object({ from: moment, to: moment, actorId: uuid, action: z.string().max(100), outcome: z.enum(['success', 'failure']) }).partial()
const pageQuery = filter.extend({ limit: z.coerce.number().int().min(1).max(500).default(100), cursor: z.string().max(100).optional() })
const entry = z.object({
  id: uuid, at: z.string(), action: z.string(), outcome: z.string(), channel: z.string(), actor: z.string().nullable(), loginName: z.string().nullable(), token: z.string().nullable(),
  targetType: z.string().nullable(), targetId: z.string().nullable(), target: z.string().nullable(), project: z.string().nullable(), requestId: z.string().nullable(), detail: z.unknown(),
}).openapi('AuditEntry')
const page = z.object({ items: z.array(entry), nextCursor: z.string().nullable() })
const actors = listOf(z.object({ id: uuid, name: z.string() }))
const csv = { 200: { description: 'CSV', content: { 'text/csv': { schema: z.string() } } } }
const csvHeaders = { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'private, no-store', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent('監査ログ.csv')}` }
const days = z.number().int().min(1).max(3650)
const retention = z.object({ evidenceDays: days.nullable().openapi({ description: '試行が終わってから証跡を残す日数。null は消さない' }), version: z.number(), files: z.number(), bytes: z.number() }).openapi('Retention')

/** 監査の閲覧と、証跡の保持期間 */
export function governanceRoutes(app: App): void {
  const P = '/api/v1/projects/{pid}'
  app.openapi(createRoute({ method: 'get', path: `${P}/audit`, summary: 'プロジェクトの監査ログ（新しい順）', request: { params: projectParam, query: pageQuery }, responses: ok(page) }), async (c) =>
    c.json(await listAudit(ctxOf(c), c.req.valid('param').pid, c.req.valid('query')), 200))
  app.openapi(createRoute({ method: 'get', path: `${P}/audit/actors`, summary: '監査ログに出てくる人', request: { params: projectParam }, responses: ok(actors) }), async (c) =>
    c.json({ items: await listAuditActors(ctxOf(c), c.req.valid('param').pid) }, 200))
  app.openapi(createRoute({ method: 'get', path: `${P}/audit/export`, summary: '監査ログのCSV（10万件まで）', request: { params: projectParam, query: filter }, responses: csv }), async (c) =>
    c.body(await exportAudit(ctxOf(c), c.req.valid('param').pid, c.req.valid('query')), 200, csvHeaders) as never)
  app.openapi(createRoute({ method: 'get', path: '/api/v1/audit', summary: 'システム全体の監査ログ（ログイン、利用者、プロジェクト、所属）', request: { query: pageQuery }, responses: ok(page) }), async (c) =>
    c.json(await listAudit(ctxOf(c), null, c.req.valid('query')), 200))
  app.openapi(createRoute({ method: 'get', path: '/api/v1/audit/actors', summary: 'システム全体の監査ログに出てくる人', responses: ok(actors) }), async (c) =>
    c.json({ items: await listAuditActors(ctxOf(c), null) }, 200))
  app.openapi(createRoute({ method: 'get', path: '/api/v1/audit/export', summary: 'システム全体の監査ログのCSV（10万件まで）', request: { query: filter }, responses: csv }), async (c) =>
    c.body(await exportAudit(ctxOf(c), null, c.req.valid('query')), 200, csvHeaders) as never)

  app.openapi(createRoute({ method: 'get', path: `${P}/retention`, summary: '証跡の保持期間と、保存している量', request: { params: projectParam }, responses: ok(retention) }), async (c) =>
    c.json(await getRetention(ctxOf(c), c.req.valid('param').pid), 200))
  app.openapi(createRoute({
    method: 'get', path: `${P}/retention/preview`, summary: 'その日数にすると消える証跡', request: { params: projectParam, query: z.object({ days: z.coerce.number().int().min(1).max(3650) }) },
    responses: ok(z.object({ files: z.number(), bytes: z.number(), attempts: z.number() })),
  }), async (c) => c.json(await previewRetention(ctxOf(c), c.req.valid('param').pid, c.req.valid('query').days), 200))
  app.openapi(createRoute({ method: 'put', path: `${P}/retention`, summary: '証跡の保持期間の設定', request: { params: projectParam, headers: ifMatch, body: body(z.object({ evidenceDays: days.nullable() })) }, responses: ok(retention) }), async (c) =>
    c.json(await setRetention(ctxOf(c), c.req.valid('param').pid, versionOf(c.req.valid('header')), c.req.valid('json').evidenceDays), 200))
  app.openapi(createRoute({
    method: 'put', path: `${P}/attempts/{id}/keep-evidence`, summary: '期限が来ても証跡を残す（keep=false で戻す）', request: { params: projectParam.extend({ id: uuid }), body: body(z.object({ keep: z.boolean() })) }, responses: noContent,
  }), async (c) => {
    const { pid, id } = c.req.valid('param')
    await keepEvidence(ctxOf(c), pid, id, c.req.valid('json').keep)
    return c.body(null, 204)
  })
}
