import { createRoute, z } from '@hono/zod-openapi'
import { type Generation, GENERATION_METHODS } from '@pws/shared'
import * as generations from '../../service/generations.js'
import { getCoverage } from '../../service/coverage.js'
import * as quality from '../../service/quality.js'
import { ASSET_TYPES, searchAssets } from '../../service/search.js'
import { type App, body, ctxOf, idempotencyKey, listOf, name, ok, projectParam, timestamp, uuid } from '../kit.js'
import { cellValue } from '../schemas.js'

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

const column = z.string().min(1, '列を選んでください').max(100)
const values = z.record(z.string().max(100), cellValue)
const when = z.array(z.object({ column, values: z.array(cellValue).min(1, '値を選んでください').max(200) })).max(30)
const common = { base: values, expectations: z.array(z.object({ when, set: values })).max(500), ignored: z.array(column).max(200) }
const definition = z.discriminatedUnion('method', [
  z.object({
    ...common, method: z.enum(['boundary', 'equivalence', 'decision_table', 'all_combinations', 'pairwise']), gaps: z.boolean().optional(),
    factors: z.array(z.object({ column, levels: z.array(z.object({ value: cellValue, label: z.string().max(100).optional(), invalid: z.boolean().optional() })).max(200) })).max(30),
    exclusions: z.array(z.object({ when, reason: z.string().trim().min(1, '除外する理由を入力してください').max(500) })).max(200),
  }),
  z.object({
    ...common, method: z.literal('state_transition'), length: z.union([z.literal(1), z.literal(2)]), undefined: z.boolean().optional(),
    transitions: z.array(z.object({ from: z.string().trim().min(1).max(100), event: z.string().trim().min(1).max(100), to: z.string().trim().min(1).max(100) })).max(500), columns: z.object({ from: column, event: column, next: column.optional(), to: column }),
  }),
]).openapi('Generation')
const seed = z.number().int().min(0).max(2_147_483_647)

export function qualityRoutes(app: App): void {
  const types = z.string().optional().transform((v) => v?.split(',')).pipe(z.array(z.enum(ASSET_TYPES)).optional()).openapi({ type: 'string', description: `コンマ区切り。${ASSET_TYPES.join('、')}` })
  app.openapi(createRoute({
    method: 'get', path: `${P}/search`, summary: 'コードと名前で、資産を横断して探す',
    request: { params: projectParam, query: z.object({ q: z.string().trim().min(1).max(200), types, limit: z.coerce.number().int().min(1).max(200).default(50), cursor: z.coerce.number().int().min(0).max(1_000_000).default(0) }) },
    responses: ok(z.object({ items: z.array(z.object({ type: z.enum(ASSET_TYPES), id: uuid, code: z.string(), name: z.string(), specId: uuid.nullable() })), nextCursor: z.number().nullable() })),
  }), async (c) => { const { cursor, ...q } = c.req.valid('query'); return c.json(await searchAssets(ctxOf(c), c.req.valid('param').pid, { ...q, offset: cursor }), 200) })
  const spec = projectParam.extend({ id: uuid })
  app.openapi(createRoute({
    method: 'post', path: `${P}/specs/{id}/generations`, summary: '条件からケースを作る。条件と除外を記録し、ケースは保存しない', request: { params: spec, body: body(z.object({ definition, seed })) },
    responses: ok(z.object({
      id: uuid, cases: z.array(z.object({ name: z.string(), values, undecided: z.boolean() })), excluded: z.array(z.object({ reason: z.string(), count: z.number() })), infeasible: z.array(z.string()), notes: z.array(z.string()),
    })),
  }), async (c) => { const { pid, id } = c.req.valid('param'); const input = c.req.valid('json'); return c.json(await generations.createGeneration(ctxOf(c), pid, id, { seed: input.seed, definition: input.definition as Generation }), 200) })
  app.openapi(createRoute({
    method: 'get', path: `${P}/specs/{id}/generations`, summary: 'これまでの生成の条件（新しい順に50件）。設計者以上', request: { params: spec },
    responses: ok(listOf(z.object({ id: uuid, method: z.enum(GENERATION_METHODS), seed: z.number(), algorithmVersion: z.number(), definition, createdAt: timestamp, actor: z.string().nullable(), cases: z.number() }))),
  }), async (c) => { const { pid, id } = c.req.valid('param'); return c.json({ items: await generations.listGenerations(ctxOf(c), pid, id) }, 200) })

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

  const ratio = z.object({ n: z.number(), of: z.number() })
  const counts = <K extends string>(keys: readonly K[]) => z.object(Object.fromEntries(keys.map((k) => [k, z.number()])) as Record<K, z.ZodNumber>)
  const states = ['excluded', 'undesigned', 'failed', 'review', 'open', 'verified'] as const
  app.openapi(createRoute({
    method: 'get', path: `${P}/coverage`, summary: '網羅性。率は件数の組 { n, of } で返す。何度実行しても1ケースは1件と数える。specId か planId で絞れる',
    request: { params: projectParam, query: z.object({ specId: uuid, planId: uuid }).partial() },
    responses: ok(z.object({
      summary: z.object({ designed: ratio, executed: ratio, passed: ratio, verified: ratio, excluded: z.number(), conditions: counts(states), cases: counts(['pass', 'fail', 'review', 'skip', 'stale', 'none'] as const), manual: z.number() }),
      requirements: ratio.extend({ excluded: z.array(z.object({ code: z.string(), title: z.string(), reason: z.string() })), missing: z.array(z.object({ id: uuid, code: z.string(), title: z.string() })) }),
      conditions: z.array(z.object({ id: uuid, code: z.string(), title: z.string(), requirement: z.string().nullable(), excluded: z.string().nullable(), state: z.enum(states), cases: z.array(z.number()).openapi({ description: 'cases の位置' }) })),
      cases: z.array(z.object({ id: uuid, specId: uuid, code: z.string(), name: z.string(), latest: verdict, stale: z.boolean(), manual: z.boolean(), outside: z.boolean() })),
      generations: z.array(z.object({ id: uuid, specId: uuid, method: z.enum(GENERATION_METHODS), createdAt: timestamp, kept: ratio, excluded: z.number(), infeasible: z.number() })),
      flows: z.array(z.object({ specId: uuid, code: z.string(), name: z.string(), steps: ratio, missing: z.array(z.string()) })),
    }).openapi('Coverage')),
  }), async (c) => c.json(await getCoverage(ctxOf(c), c.req.valid('param').pid, c.req.valid('query')), 200))
}
