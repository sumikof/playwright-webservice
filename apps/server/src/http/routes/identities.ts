import { createRoute, z } from '@hono/zod-openapi'
import { PROJECT_ROLES } from '@pws/shared'
import * as identities from '../../service/identities.js'
import { requireMemberAdmin } from '../../service/projects.js'
import { type App, body, ctxOf, idParam, listOf, noContent, ok, projectParam, timestamp, uuid } from '../kit.js'

const provider = z.enum(['ldap', 'oidc'])
const pending = z.object({
  id: uuid, provider: z.enum(['local', 'ldap', 'oidc']), issuer: z.string(), name: z.string().nullable(), displayName: z.string(), email: z.string().nullable(), groups: z.array(z.string()), createdAt: timestamp, lastSeenAt: timestamp,
}).openapi('PendingIdentity')
const mapping = z.object({ id: uuid, issuer: z.string(), externalGroup: z.string(), role: z.enum(PROJECT_ROLES) }).openapi('GroupMapping')
const P = '/api/v1/projects/{pid}/group-mappings'

export function identityRoutes(app: App): void {
  app.openapi(createRoute({ method: 'get', path: '/api/v1/pending-identities', summary: '認証に成功したが、利用者に結び付いていない人', responses: ok(listOf(pending)) }), async (c) =>
    c.json({ items: await identities.listPending(ctxOf(c)) }, 200))
  app.openapi(createRoute({
    method: 'post', path: '/api/v1/pending-identities/{id}/accept', summary: '既存の利用者に結び付けるか、新しい利用者にする',
    request: { params: idParam, body: body(z.object({ userId: uuid.optional().openapi({ description: '省略すると新しい利用者を作る' }) })) }, responses: ok(z.object({ userId: uuid })),
  }), async (c) => c.json(await identities.acceptPending(ctxOf(c), c.req.valid('param').id, c.req.valid('json').userId), 200))
  app.openapi(createRoute({ method: 'delete', path: '/api/v1/pending-identities/{id}', summary: '一覧から除く。次にログインを試すと、また現れる', request: { params: idParam }, responses: noContent }), async (c) => {
    await identities.dismissPending(ctxOf(c), c.req.valid('param').id)
    return c.body(null, 204)
  })
  app.openapi(createRoute({ method: 'delete', path: '/api/v1/users/{id}/identities/{identityId}', summary: '外部のアカウントを利用者から外す', request: { params: idParam.extend({ identityId: uuid }) }, responses: noContent }), async (c) => {
    const { id, identityId } = c.req.valid('param')
    await identities.unlink(ctxOf(c), id, identityId)
    return c.body(null, 204)
  })
  app.openapi(createRoute({
    method: 'post', path: '/api/v1/identities/import', summary: '外部のアカウントを一括で結び付ける。1件でも誤りがあれば何も変えない',
    request: { body: body(z.object({ provider, dryRun: z.boolean().default(true), rows: z.array(z.object({ user: z.string().max(200), subject: z.string().max(500) })).min(1) })) },
    responses: ok(z.object({ applied: z.boolean(), rows: z.array(z.object({ line: z.number(), user: z.string(), displayName: z.string().nullable(), status: z.enum(['link', 'same', 'error']), message: z.string().nullable() })) })),
  }), async (c) => c.json(await identities.importLinks(ctxOf(c), c.req.valid('json')), 200))

  app.openapi(createRoute({ method: 'get', path: P, summary: 'グループと役割の対応', request: { params: projectParam }, responses: ok(listOf(mapping)) }), async (c) => {
    const ctx = ctxOf(c)
    const { pid } = c.req.valid('param')
    await requireMemberAdmin(ctx, pid)
    return c.json({ items: await identities.listMappings(ctx.db, pid) }, 200)
  })
  app.openapi(createRoute({
    method: 'post', path: P, summary: 'グループと役割の対応を加える。同じグループなら役割を変える',
    request: { params: projectParam, body: body(z.object({ provider, externalGroup: z.string().trim().min(1).max(200), role: z.enum(PROJECT_ROLES) })) }, responses: noContent,
  }), async (c) => {
    const { pid } = c.req.valid('param')
    await requireMemberAdmin(ctxOf(c), pid)
    await identities.putMapping(ctxOf(c), pid, c.req.valid('json'))
    return c.body(null, 204)
  })
  app.openapi(createRoute({ method: 'delete', path: `${P}/{id}`, summary: 'グループの対応を外す。そのグループによる所属も外れる', request: { params: projectParam.extend({ id: uuid }) }, responses: noContent }), async (c) => {
    const { pid, id } = c.req.valid('param')
    await requireMemberAdmin(ctxOf(c), pid)
    await identities.removeMapping(ctxOf(c), pid, id)
    return c.body(null, 204)
  })
}
