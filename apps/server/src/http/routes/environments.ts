import { createRoute, z } from '@hono/zod-openapi'
import type { CellValue } from '@pws/shared'
import * as service from '../../service/environments.js'
import { type App, body, ctxOf, idParam, ifMatch, listOf, name, noContent, ok, projectParam, timestamp, uuid, versionOf } from '../kit.js'

/** 値の種類を保った1セル。表記規則は docs/design/value-rules.md */
export const cellValue = z
  .discriminatedUnion('k', [
    z.strictObject({ k: z.literal('unset') }),
    z.strictObject({ k: z.literal('null') }),
    z.strictObject({ k: z.literal('text'), v: z.string().max(100_000) }),
    z.strictObject({ k: z.literal('number'), v: z.string().max(400).regex(/^-?(0|[1-9]\d*)(\.\d+)?$/) }),
    z.strictObject({ k: z.literal('boolean'), v: z.boolean() }),
    z.strictObject({ k: z.literal('date'), v: z.iso.date() }),
    z.strictObject({ k: z.literal('ref'), path: z.string().max(400).regex(/^[A-Za-z][\w-]*(\.[\w-]+)+$/) }),
    z.strictObject({ k: z.literal('invalid'), raw: z.string().max(100_000), reason: z.enum(['number', 'boolean', 'date', 'select', 'ref', 'undecided']) }),
  ])
  .openapi('CellValue') satisfies z.ZodType<CellValue>

const code = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, '英数字と _ - を使い、40文字以内で入力してください')
const system = z.object({ id: uuid, code: z.string(), name: z.string(), version: z.number() }).openapi('System')
const endpointFields = { apiBaseUrl: z.string().max(500), maxConcurrency: z.number().int().min(1).max(100), allowSensitive: z.boolean(), enabled: z.boolean() }
const endpoint = z.object({ systemId: uuid, ...endpointFields, authSecret: z.string().nullable(), version: z.number(), lastSyncedAt: timestamp.nullable() })
const environment = z.object({ id: uuid, name: z.string(), calendarId: uuid.nullable(), version: z.number(), endpoints: z.array(endpoint) }).openapi('Environment')
const operationRef = z.object({ kind: z.enum(['scenario', 'query']), externalId: z.string(), summary: z.string() })
const syncResult = z
  .object({
    added: z.array(operationRef), missing: z.array(operationRef), restored: z.array(operationRef), unchanged: z.number(),
    changed: z.array(operationRef.extend({ changes: z.array(z.object({ side: z.enum(['input', 'output']), path: z.string(), before: z.string().nullable(), after: z.string().nullable() })) })),
    affectedSpecs: z.array(z.object({ id: uuid, code: z.string(), name: z.string() })),
    issues: z.array(z.object({ path: z.string(), message: z.string() })),
  })
  .openapi('SyncResult')
const sideEffect = z.enum(['read', 'write', 'unclassified'])
const operation = z
  .object({
    id: uuid, systemId: uuid, kind: z.enum(['scenario', 'query']), externalId: z.string(), summary: z.string(), category: z.string().nullable(), tags: z.array(z.string()),
    sideEffect, enabled: z.boolean(), version: z.number(), environments: z.array(z.object({ environmentId: uuid, contractId: uuid, missing: z.boolean() })),
  })
  .openapi('Operation')

const P = '/api/v1/projects/{pid}'
const envParam = projectParam.extend({ id: uuid })
const endpointParam = envParam.extend({ systemId: uuid })
const keyParam = envParam.extend({ key: z.string().regex(/^[A-Za-z][\w-]{0,99}$/, '英字で始まる英数字と _ - で指定してください') })
const secretParam = projectParam.extend({ name: z.string().regex(/^[A-Za-z][\w.-]{0,99}$/, '英字で始まる英数字と _ . - で指定してください') })

export function environmentRoutes(app: App): void {
  app.openapi(createRoute({ method: 'get', path: `${P}/systems`, summary: '対象システムの一覧', request: { params: projectParam }, responses: ok(listOf(system)) }), async (c) =>
    c.json({ items: await service.listSystems(ctxOf(c), c.req.valid('param').pid) }, 200),
  )
  app.openapi(
    createRoute({ method: 'post', path: `${P}/systems`, summary: '対象システムの追加', request: { params: projectParam, body: body(z.object({ code, name })) }, responses: ok(system) }),
    async (c) => c.json(await service.createSystem(ctxOf(c), c.req.valid('param').pid, c.req.valid('json')), 200),
  )

  app.openapi(createRoute({ method: 'get', path: `${P}/environments`, summary: '環境と接続先の一覧', request: { params: projectParam }, responses: ok(listOf(environment)) }), async (c) =>
    c.json({ items: await service.listEnvironments(ctxOf(c), c.req.valid('param').pid) }, 200),
  )
  app.openapi(
    createRoute({ method: 'post', path: `${P}/environments`, summary: '環境の追加', request: { params: projectParam, body: body(z.object({ name })) }, responses: ok(z.object({ id: uuid })) }),
    async (c) => c.json(await service.createEnvironment(ctxOf(c), c.req.valid('param').pid, c.req.valid('json')), 200),
  )
  app.openapi(
    createRoute({
      method: 'patch', path: `${P}/environments/{id}`, summary: '環境の変更・保管',
      request: { params: envParam, headers: ifMatch, body: body(z.object({ name, archived: z.boolean(), calendarId: uuid.nullable() }).partial()) }, responses: noContent,
    }),
    async (c) => {
      const { pid, id } = c.req.valid('param')
      await service.updateEnvironment(ctxOf(c), pid, id, versionOf(c.req.valid('header')), c.req.valid('json'))
      return c.body(null, 204)
    },
  )

  app.openapi(
    createRoute({
      method: 'put', path: `${P}/environments/{id}/endpoints/{systemId}`, summary: '接続先の設定（新規は If-Match: "0"）',
      request: { params: endpointParam, headers: ifMatch, body: body(z.object({ ...endpointFields, authSecret: z.string().nullable().optional() })) }, responses: ok(z.object({ version: z.number() })),
    }),
    async (c) => {
      const { pid, id, systemId } = c.req.valid('param')
      return c.json(await service.putEndpoint(ctxOf(c), pid, id, systemId, versionOf(c.req.valid('header')), c.req.valid('json')), 200)
    },
  )
  app.openapi(
    createRoute({
      method: 'post', path: `${P}/environments/{id}/endpoints/{systemId}/check`, summary: '疎通確認', request: { params: endpointParam },
      responses: ok(z.object({ ok: z.boolean(), message: z.string(), elapsedMs: z.number() })),
    }),
    async (c) => {
      const { pid, id, systemId } = c.req.valid('param')
      return c.json(await service.checkEndpoint(ctxOf(c), pid, id, systemId), 200)
    },
  )
  app.openapi(
    createRoute({
      method: 'post', path: `${P}/environments/{id}/endpoints/{systemId}/sync`, summary: '操作の同期',
      request: { params: endpointParam, query: z.object({ dryRun: z.stringbool().default(false).openapi({ type: 'boolean' }) }) }, responses: ok(syncResult),
    }),
    async (c) => {
      const { pid, id, systemId } = c.req.valid('param')
      return c.json(await service.syncEndpoint(ctxOf(c), pid, id, systemId, c.req.valid('query').dryRun), 200)
    },
  )

  app.openapi(
    createRoute({
      method: 'get', path: `${P}/environments/{id}/values`, summary: '環境別の値の一覧', request: { params: envParam },
      responses: ok(listOf(z.object({ key: z.string(), value: cellValue.nullable(), secretName: z.string().nullable(), version: z.number() }))),
    }),
    async (c) => {
      const { pid, id } = c.req.valid('param')
      return c.json({ items: await service.listValues(ctxOf(c), pid, id) }, 200)
    },
  )
  app.openapi(
    createRoute({
      method: 'put', path: `${P}/environments/{id}/values/{key}`, summary: '環境別の値の設定（新規は If-Match: "0"）',
      request: { params: keyParam, headers: ifMatch, body: body(z.union([z.strictObject({ value: cellValue }), z.strictObject({ secretName: z.string() })])) }, responses: noContent,
    }),
    async (c) => {
      const { pid, id, key } = c.req.valid('param')
      await service.putValue(ctxOf(c), pid, id, key, versionOf(c.req.valid('header')), c.req.valid('json'))
      return c.body(null, 204)
    },
  )
  app.openapi(createRoute({ method: 'delete', path: `${P}/environments/{id}/values/{key}`, summary: '環境別の値の削除', request: { params: keyParam }, responses: noContent }), async (c) => {
    const { pid, id, key } = c.req.valid('param')
    await service.deleteValue(ctxOf(c), pid, id, key)
    return c.body(null, 204)
  })

  app.openapi(
    createRoute({ method: 'get', path: `${P}/secrets`, summary: '秘密値の一覧（値は返さない）', request: { params: projectParam }, responses: ok(listOf(z.object({ name: z.string(), updatedAt: timestamp }))) }),
    async (c) => c.json({ items: await service.listSecrets(ctxOf(c), c.req.valid('param').pid) }, 200),
  )
  app.openapi(
    createRoute({ method: 'put', path: `${P}/secrets/{name}`, summary: '秘密値の設定', request: { params: secretParam, body: body(z.object({ value: z.string().min(1).max(10_000) })) }, responses: noContent }),
    async (c) => {
      const { pid, name: secretName } = c.req.valid('param')
      await service.putSecret(ctxOf(c), pid, secretName, c.req.valid('json').value)
      return c.body(null, 204)
    },
  )
  app.openapi(createRoute({ method: 'delete', path: `${P}/secrets/{name}`, summary: '秘密値の削除', request: { params: secretParam }, responses: noContent }), async (c) => {
    const { pid, name: secretName } = c.req.valid('param')
    await service.deleteSecret(ctxOf(c), pid, secretName)
    return c.body(null, 204)
  })

  app.openapi(createRoute({ method: 'get', path: `${P}/operations`, summary: '操作の目録', request: { params: projectParam }, responses: ok(listOf(operation)) }), async (c) =>
    c.json({ items: await service.listOperations(ctxOf(c), c.req.valid('param').pid) }, 200),
  )
  app.openapi(
    createRoute({
      method: 'get', path: `${P}/operations/{id}/contracts`, summary: '環境ごとの入出力の契約', request: { params: projectParam.extend(idParam.shape) },
      responses: ok(listOf(z.object({ id: uuid, environmentIds: z.array(uuid), inputSchema: z.unknown(), outputSchema: z.unknown() }))),
    }),
    async (c) => {
      const { pid, id } = c.req.valid('param')
      return c.json({ items: await service.getContracts(ctxOf(c), pid, id) }, 200)
    },
  )
  app.openapi(
    createRoute({
      method: 'patch', path: `${P}/operations/{id}`, summary: '副作用の分類・業務分類・使用可否',
      request: { params: projectParam.extend(idParam.shape), headers: ifMatch, body: body(z.object({ sideEffect, category: z.string().max(200).nullable(), enabled: z.boolean() }).partial()) }, responses: noContent,
    }),
    async (c) => {
      const { pid, id } = c.req.valid('param')
      await service.updateOperation(ctxOf(c), pid, id, versionOf(c.req.valid('header')), c.req.valid('json'))
      return c.body(null, 204)
    },
  )
}
