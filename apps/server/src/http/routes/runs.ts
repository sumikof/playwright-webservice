import { createRoute, z } from '@hono/zod-openapi'
import { streamSSE } from 'hono/streaming'
import type { Events } from '../../run/events.js'
import { BUILD_KINDS } from '../../service/target-health.js'
import { requireRole } from '../../service/context.js'
import { AppError } from '../../service/errors.js'
import { failureCause } from '../../db/schema/index.js'
import * as reviews from '../../service/reviews.js'
import * as runs from '../../service/runs.js'
import { type App, body, ctxOf, idempotencyKey, listOf, noContent, ok, projectParam, timestamp, uuid } from '../kit.js'

const P = '/api/v1/projects/{pid}'
const param = projectParam.extend({ id: uuid })
const verdict = z.enum(['PASS', 'FAIL', 'ERROR', 'SKIP', 'PENDING', 'REVIEW'])
const attemptStatus = z.enum(['READY', 'RUNNING', 'WAITING', 'RECONCILE', 'PAUSING', 'PAUSED', 'CANCELLING', 'CANCELLED', 'COMPLETED', 'ERROR'])
const stepStatus = z.enum(['BLOCKED', 'READY', 'SUBMITTING', 'RUNNING', 'WAITING', 'RECONCILE', 'COMPLETED', 'ERROR', 'SKIPPED', 'CANCELLED'])
const time = timestamp.nullable()

const start = z.object({
  specId: uuid, environmentId: uuid, caseIds: z.array(uuid).min(1).max(20_000).optional(),
  filter: z.object({ q: z.string().max(200).optional(), verdicts: z.array(verdict).optional(), expectedCount: z.number().int().min(1) }).optional()
    .openapi({ description: '条件で選ぶ場合。expectedCount が実際の件数と違えば 409' }),
  businessDate: z.iso.date().optional().openapi({ description: '開始日（D0）の業務日付。省略時は環境の現在の業務日付' }),
  fresh: z.boolean().default(false).openapi({ description: 'true は新しい実行。false は再実行とし、初回の結果を残す' }),
  confirmedRestored: z.boolean().optional().openapi({ description: 'バックアップから復元したケースについて、復元した時点の後に登録されたデータがないことを確かめた' }),
}).refine((v) => (v.caseIds === undefined) !== (v.filter === undefined), { message: 'caseIds か filter のどちらか一方を指定してください', path: ['caseIds'] }).openapi('RunStart')
const batch = z.object({
  id: uuid, planId: uuid.nullable(), specId: uuid, specKind: z.string(), specName: z.string(), environmentName: z.string(), requestedBy: z.string(), createdAt: timestamp, total: z.number(), finished: z.number(), needsAttention: z.number(), paused: z.number(), restored: z.number(), verdicts: z.partialRecord(verdict, z.number()), manual: z.number(),
}).openapi('RunBatch')
const summary = z.object({ id: uuid, attemptNo: z.number(), status: attemptStatus, verdict, manualVerdict: verdict.nullable(), startedAt: time, finishedAt: time, requestedBy: z.string(), environmentName: z.string() }).openapi('AttemptSummary')
const batchAttempt = z.object({ id: uuid, caseId: uuid, caseCode: z.string(), caseName: z.string(), attemptNo: z.number(), status: attemptStatus, verdict, manualVerdict: verdict.nullable(), startedAt: time, finishedAt: time, isLatest: z.boolean() }).openapi('BatchAttempt')
const json = z.unknown().openapi({ type: 'object' })
const step = z.object({
  id: uuid, key: z.string(), name: z.string(), kind: z.string(), status: stepStatus, verdict, reason: z.string().nullable(), outcomeUncertain: z.boolean(), sideEffect: z.string(),
  input: json, output: json, builds: z.partialRecord(z.enum(BUILD_KINDS), z.string()).nullable(), error: z.object({ message: z.string(), at: z.string().optional() }).nullable(), startedAt: time, finishedAt: time,
  submissions: z.array(z.object({ requestId: uuid, externalRunId: z.string().nullable(), outcome: z.string(), submittedAt: timestamp, settledAt: time, apiBaseUrl: z.string(), reconciliation: json, reconciledBy: z.string().nullable() })),
  externalSteps: json, assertions: z.array(z.object({ name: z.string(), rule: json, expected: json, actual: json, verdict, reason: z.string() })), neededOutputs: z.array(z.string()),
  after: z.array(z.object({ key: z.string(), branch: z.string().optional() })), day: z.number(), plannedAt: time, expectedBusinessDate: z.string().nullable(), observedBusinessDate: z.string().nullable(), deadlineAt: time, requireComment: z.boolean(),
  waits: z.array(z.object({ id: uuid, kind: z.string(), config: json, satisfiedAt: time, satisfiedBy: z.string().nullable(), lastEvaluatedAt: time, evidence: z.object({ message: z.string(), output: z.unknown().optional(), result: z.enum(['ok', 'ng']).optional(), comment: z.string().optional() }).nullable() })),
  artifacts: z.array(z.object({ id: uuid, kind: z.string(), name: z.string(), status: z.string(), statusReason: z.string().nullable(), contentType: z.string().nullable(), sizeBytes: z.number().nullable(), restricted: z.boolean() })),
}).openapi('StepResult')
const cause = z.enum(failureCause.enumValues)
const ticketId = z.string().trim().min(1).max(100).nullable()
const url = z.string().trim().max(2000).regex(/^https?:\/\/[^\s]+$/, 'http:// か https:// で始まるURLを入力してください').nullable()
const attempt = z.object({
  reviews: z.array(z.object({ verdict: verdict.nullable(), comment: z.string(), by: z.string(), at: timestamp })), failures: z.array(z.object({ cause, ticketId, ticketUrl: z.string().nullable(), comment: z.string(), by: z.string(), at: timestamp })),
  id: uuid, caseId: uuid, restored: z.boolean(), keepEvidence: z.boolean(), evidenceExpiresAt: time, attemptNo: z.number(), status: attemptStatus, verdict, manualVerdict: verdict.nullable(), startedAt: time, finishedAt: time, environmentName: z.string(), requestedBy: z.string(), isLatest: z.boolean(),
  caseRevision: z.number(), specRevision: z.number(), intent: z.enum(['RUN', 'PAUSE', 'CANCEL']), businessDays: z.array(z.string()).nullable(), plannedDays: z.array(z.string()).nullable(), values: json, columns: z.array(z.any()), steps: z.array(step), variables: z.array(z.object({ name: z.string(), value: json })),
}).openapi('Attempt')

const comment = z.string().trim().min(1, '確認した内容を入力してください').max(2000)
const reconcile = z.discriminatedUnion('result', [
  z.object({ result: z.literal('done'), output: z.record(z.string().max(300), z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()])), comment }),
  z.object({ result: z.literal('notExecuted'), comment }), z.object({ result: z.literal('unknown'), comment }),
]).openapi('Reconcile')

const started = z.object({ batchId: uuid, started: z.number(), skipped: z.array(z.object({ id: uuid, reason: z.string() })) })
const cancelled = z.object({ cancelled: z.number() })

/** 利用者ごとの、つないだままの通知の数。見えていないタブは画面が閉じる */
const MAX_STREAMS = 30
const streams = new Map<string, number>()

export function runRoutes(app: App, events: Events): void {
  const attemptIds = z.array(uuid).min(1).max(10_000)
  const recorded = ok(z.object({ recorded: z.number() }))
  app.openapi(createRoute({
    method: 'post', path: `${P}/attempts/reviews`, summary: '手動判定を記録する。自動の判定は残り、集計には手動判定を使う。verdict=null で取り消す',
    request: { params: projectParam, body: body(z.object({ attemptIds, verdict: z.enum(['PASS', 'FAIL', 'SKIP']).nullable(), comment })) }, responses: recorded,
  }), async (c) => c.json(await reviews.reviewAttempts(ctxOf(c), c.req.valid('param').pid, c.req.valid('json')), 200))
  app.openapi(createRoute({
    method: 'post', path: `${P}/attempts/failure-notes`, summary: '失敗の原因と外部の障害票を記録する。最新の記録が現在の値',
    request: { params: projectParam, body: body(z.object({ attemptIds, cause, ticketId: ticketId.default(null), ticketUrl: url.default(null), comment: z.string().trim().max(2000).default('') })) }, responses: recorded,
  }), async (c) => c.json(await reviews.noteFailure(ctxOf(c), c.req.valid('param').pid, c.req.valid('json')), 200))
  app.openapi(createRoute({ method: 'post', path: `${P}/batches`, summary: 'ケースを実行する。入力に問題があるケースは除き、理由を返す', request: { params: projectParam, headers: idempotencyKey, body: body(start) }, responses: ok(started) }), async (c) =>
    c.json(await runs.startRun(ctxOf(c), c.req.valid('param').pid, c.req.valid('header')['idempotency-key'], c.req.valid('json')), 200))
  app.openapi(createRoute({
    method: 'get', path: `${P}/batches`, summary: '実行の一覧と進捗', request: { params: projectParam, query: z.object({ specId: uuid.optional(), id: uuid.optional(), open: z.stringbool().optional().openapi({ type: 'boolean', description: 'true なら、終わっていないものだけ' }), before: uuid.optional().openapi({ description: '続きを読むときの、前のページの最後の id' }), environmentId: uuid.optional(), mine: z.stringbool().optional().openapi({ type: 'boolean', description: 'true なら、自分が実行したものだけ' }), failed: z.stringbool().optional().openapi({ type: 'boolean', description: 'true なら、不合格・エラーのあるものだけ' }), from: z.iso.date().optional(), to: z.iso.date().optional(), q: z.string().trim().max(200).optional().openapi({ description: '仕様のコードか名称の一部' }), limit: z.coerce.number().int().min(1).max(100).default(20) }) }, responses: ok(listOf(batch)),
  }), async (c) => c.json({ items: await runs.listBatches(ctxOf(c), c.req.valid('param').pid, c.req.valid('query')) }, 200))
  app.openapi(createRoute({ method: 'get', path: `${P}/batches/{id}/attempts`, summary: '実行したケースと結果', request: { params: param }, responses: ok(listOf(batchAttempt)) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json({ items: await runs.listBatchAttempts(ctxOf(c), pid, id) }, 200)
  })
  app.openapi(createRoute({ method: 'post', path: `${P}/batches/{id}/cancel`, summary: '実行全体を取り消す', request: { params: param }, responses: ok(cancelled) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await runs.cancel(ctxOf(c), pid, { batchId: id }), 200)
  })
  app.openapi(createRoute({ method: 'get', path: `${P}/cases/{id}/attempts`, summary: 'ケースの試行の履歴', request: { params: param }, responses: ok(listOf(summary)) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json({ items: await runs.listAttempts(ctxOf(c), pid, id) }, 200)
  })
  app.openapi(createRoute({ method: 'get', path: `${P}/attempts/{id}`, summary: '工程・検証結果・証跡', request: { params: param }, responses: ok(attempt) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await runs.getAttempt(ctxOf(c), pid, id), 200)
  })
  app.openapi(createRoute({ method: 'post', path: `${P}/attempts/{id}/cancel`, summary: '1つの試行を取り消す', request: { params: param }, responses: ok(cancelled) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await runs.cancel(ctxOf(c), pid, { attemptId: id }), 200)
  })
  app.openapi(createRoute({ method: 'post', path: `${P}/step-executions/{id}/reconcile`, summary: '結果が不明な工程を確定する', request: { params: param, body: body(reconcile) }, responses: noContent }), async (c) => {
    const { pid, id } = c.req.valid('param')
    await runs.reconcile(ctxOf(c), pid, id, c.req.valid('json'))
    return c.body(null, 204)
  })
  app.openapi(createRoute({ method: 'post', path: `${P}/step-executions/{id}/retry`, summary: 'エラーになった工程をやり直す', request: { params: param, body: body(z.object({ confirmedNotExecuted: z.boolean().default(false) })) }, responses: noContent }), async (c) => {
    const { pid, id } = c.req.valid('param')
    await runs.retryStep(ctxOf(c), pid, id, c.req.valid('json'))
    return c.body(null, 204)
  })

  app.openapi(createRoute({
    method: 'get', path: `${P}/artifacts/{id}/content`, summary: '証跡の本文。制限付き(Trace)は設計者以上', request: { params: param },
    responses: { 200: { description: '画像、または保存用のファイル', content: { 'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) } } } },
  }), async (c) => {
    const { pid, id } = c.req.valid('param')
    const f = await runs.openArtifact(ctxOf(c), pid, id)
    return c.body(f.body, 200, {
      'content-type': f.contentType, 'content-length': String(f.sizeBytes), 'cache-control': 'private, no-store',
      'content-disposition': `${f.contentType.startsWith('image/') ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    }) as never
  })
  app.openapi(createRoute({ method: 'get', path: `${P}/events`, summary: '実行の変化の通知(SSE)。内容は含まず、画面は各APIで取り直す', request: { params: projectParam }, responses: { 200: { description: 'change イベント', content: { 'text/event-stream': { schema: z.string() } } } } }), async (c) => {
    const { pid } = c.req.valid('param')
    const ctx = ctxOf(c)
    await requireRole(ctx.db, ctx.actor, pid, 'viewer')
    const userId = ctx.actor.userId
    const count = (n: number): void => { const next = (streams.get(userId) ?? 0) + n; if (next > 0) streams.set(userId, next); else streams.delete(userId) }
    if ((streams.get(userId) ?? 0) >= MAX_STREAMS) throw new AppError('RATE_LIMITED', '同時に開いている画面が多すぎます')
    count(1)
    c.header('X-Accel-Buffering', 'no')
    return streamSSE(c, async (stream) => {
      let dirty = true
      let notify = (): void => {}
      const stop = events.subscribe(pid, () => { dirty = true; notify() })
      stream.onAbort(() => { stop(); notify() })
      // 権限の変更を反映するため、一定時間で閉じる。ブラウザーが自動でつなぎ直す
      const until = Date.now() + 10 * 60_000
      try {
        while (!stream.aborted && Date.now() < until) {
          if (dirty) {
            dirty = false
            await stream.writeSSE({ event: 'change', data: '{}' })
            await stream.sleep(300)
          } else {
            await Promise.race([new Promise<void>((done) => { notify = done }), stream.sleep(20_000)])
            if (!dirty && !stream.aborted) await stream.write(': keep-alive\n\n')
          }
        }
      } finally {
        count(-1)
        stop()
      }
    }) as never
  })
}
