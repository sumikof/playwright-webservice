import { createRoute, z } from '@hono/zod-openapi'
import * as quality from '../../service/quality.js'
import { type App, body, ctxOf, idempotencyKey, listOf, name, ok, projectParam, uuid } from '../kit.js'

const P = '/api/v1/projects/{pid}'
const code = z.string().trim().regex(/^[\p{L}\p{N}_.-]{1,60}$/u, 'コードは、文字、数字と _ . - を使い、60文字以内で入力してください')
const reason = z.string().trim().min(1, '対象外にする理由を入力してください').max(500).nullable()
const versioned = z.object({ id: uuid, version: z.number().int().min(1) })
const versions = z.object({ versions: z.record(z.string(), z.number()) })
const MAX = 5000

/** 表の差分。creates の省略した項目には既定値を入れる */
const batchOf = <S extends z.ZodRawShape>(fields: z.ZodObject<S>) => z.object({
  creates: z.array(z.object({ id: uuid }).extend(fields.shape)).max(MAX).default([]),
  updates: z.array(versioned.extend(fields.partial().shape)).max(MAX).default([]),
  deletes: z.array(versioned).max(MAX).default([]),
})
const requirementFields = z.object({ code, title: name, body: z.string().max(10_000), parentId: uuid.nullable(), excludedReason: reason })
const conditionFields = z.object({ code, title: name, technique: z.string().trim().min(1).max(100).nullable(), requirementId: uuid.nullable(), specId: uuid.nullable(), excludedReason: reason })
const verdict = z.enum(['PASS', 'FAIL', 'ERROR', 'SKIP', 'PENDING', 'REVIEW'])

export function qualityRoutes(app: App): void {
  app.openapi(createRoute({ method: 'get', path: `${P}/requirements`, summary: '要求の一覧', request: { params: projectParam }, responses: ok(listOf(versioned.extend(requirementFields.shape))) }), async (c) =>
    c.json({ items: await quality.listRequirements(ctxOf(c), c.req.valid('param').pid) }, 200),
  )
  app.openapi(createRoute({ method: 'get', path: `${P}/conditions`, summary: '観点の一覧。cases は結び付いたケースの数', request: { params: projectParam }, responses: ok(listOf(versioned.extend(conditionFields.shape).extend({ cases: z.number() }))) }), async (c) =>
    c.json({ items: await quality.listConditions(ctxOf(c), c.req.valid('param').pid) }, 200),
  )
  app.openapi(createRoute({ method: 'post', path: `${P}/requirements/batchUpdate`, summary: '要求の追加・変更・削除。全件を反映するか、何も変えないか', request: { params: projectParam, headers: idempotencyKey, body: body(batchOf(requirementFields)) }, responses: ok(versions) }), async (c) =>
    c.json(await quality.saveRequirements(ctxOf(c), c.req.valid('param').pid, c.req.valid('header')['idempotency-key'], c.req.valid('json') as quality.Batch<quality.RequirementFields>), 200),
  )
  app.openapi(createRoute({ method: 'post', path: `${P}/conditions/batchUpdate`, summary: '観点の追加・変更・削除。全件を反映するか、何も変えないか', request: { params: projectParam, headers: idempotencyKey, body: body(batchOf(conditionFields)) }, responses: ok(versions) }), async (c) =>
    c.json(await quality.saveConditions(ctxOf(c), c.req.valid('param').pid, c.req.valid('header')['idempotency-key'], c.req.valid('json') as quality.Batch<quality.ConditionFields>), 200),
  )
  app.openapi(createRoute({
    method: 'post', path: `${P}/conditions/links`, summary: '観点とケースを結び付ける（linked=false で外す）',
    request: { params: projectParam, body: body(z.object({ conditionIds: z.array(uuid).min(1).max(500), caseIds: z.array(uuid).min(1).max(10_000), linked: z.boolean() })) }, responses: ok(z.object({ changed: z.number() })),
  }), async (c) => c.json(await quality.linkCases(ctxOf(c), c.req.valid('param').pid, c.req.valid('json')), 200))
  app.openapi(createRoute({
    method: 'get', path: `${P}/conditions/links`, summary: '観点とケースの結び付き',
    request: { params: projectParam, query: z.object({ conditionId: uuid, specId: uuid }).partial() }, responses: ok(listOf(z.object({ conditionId: uuid, caseId: uuid, specId: uuid, code: z.string(), name: z.string(), latest: verdict }))),
  }), async (c) => c.json({ items: await quality.listLinks(ctxOf(c), c.req.valid('param').pid, c.req.valid('query')) }, 200))
}
