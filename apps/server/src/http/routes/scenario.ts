import { createRoute, z } from '@hono/zod-openapi'
import { PROJECT_ROLES } from '@pws/shared'
import * as calendars from '../../service/calendars.js'
import * as plans from '../../service/plans.js'
import * as runs from '../../service/runs.js'
import * as signals from '../../service/signals.js'
import * as state from '../../service/state.js'
import * as suites from '../../service/suites.js'
import * as tokens from '../../service/tokens.js'
import { type App, body, ctxOf, idempotencyKey, ifMatch, listOf, name, noContent, ok, projectParam, timestamp, uuid, versionOf } from '../kit.js'
import { binding } from '../schemas.js'

const P = '/api/v1/projects/{pid}'
const param = projectParam.extend({ id: uuid })
const day = z.iso.date()
const exception = z.object({ day, isBusinessDay: z.boolean(), note: z.string().max(200) })
const calendarInput = z.object({ name, closedWeekdays: z.array(z.number().int().min(0).max(6)).max(7), exceptions: z.array(exception).max(5000) })
const calendar = calendarInput.extend({ id: uuid, version: z.number() }).openapi('Calendar')

const stateKind = z.enum(['business_date', 'batch'])
const batchKey = z.string().regex(/^[\p{L}\p{N}_.-]{0,100}$/u, '文字、数字と _ . - を使ってください')
const sourceInput = z.object({ operationId: uuid.nullable(), inputs: z.record(z.string().max(300), binding), valuePath: z.string().max(300).regex(/^([\w-]+(\.[\w-]+)*)?$/, '値の場所は rows.0.列名 の形で指定してください'), successValue: z.string().max(200) })
const observed = z.object({ date: z.string(), status: z.string().optional(), done: z.boolean().optional() })
const observation = z.object({ kind: stateKind, key: z.string(), value: observed.nullable(), error: z.string().nullable(), source: z.enum(['api', 'query', 'screen', 'manual', 'notification']), observedAt: timestamp, recordedBy: z.string().nullable(), outdated: z.boolean() })
const stateView = z.object({ sources: z.array(sourceInput.extend({ kind: stateKind, key: z.string(), version: z.number() })), observations: z.array(observation) }).openapi('EnvironmentState')
const sourceQuery = z.object({ kind: stateKind, key: batchKey.default('') })
const reading = z.object({ state: z.enum(['known', 'unknown', 'pending', 'stale']), value: observed.optional(), reason: z.string().optional() })
const signalKey = z.string().min(1).max(200)
const changed = z.object({ changed: z.number() })
const attention = z.object({
  kind: z.enum(['reconcile', 'manual', 'overdue', 'date_passed']), attemptId: uuid, stepId: uuid, caseId: uuid, specId: uuid, specKind: z.string(), specName: z.string(), caseCode: z.string(), caseName: z.string(),
  environmentName: z.string(), stepPath: z.string(), stepName: z.string(), message: z.string().nullable(), since: timestamp, requestedBy: z.string(),
}).openapi('Attention')
const openScenario = z.object({
  attemptId: uuid, stepId: uuid, caseId: uuid, specId: uuid, specName: z.string(), caseCode: z.string(), caseName: z.string(), environmentName: z.string(), status: z.string(),
  stepName: z.string(), stepStatus: z.string(), message: z.string().nullable(), businessDate: z.string().nullable(), plannedAt: timestamp.nullable(), requestedBy: z.string(),
}).openapi('OpenScenario')
/** 再帰で処理する前に、深さを確かめる */
function isDeep(v: unknown): boolean {
  let level = [v]
  for (let depth = 0; level.length > 0; depth++) {
    if (depth > 20) return true
    level = level.flatMap((x) => (typeof x === 'object' && x !== null ? Object.values(x) : []))
  }
  return false
}
const planInput = z.object({ code: z.string().trim().regex(/^[\p{L}\p{N}_.-]{1,60}$/u, '文字、数字と _ . - を使い、60文字以内で入力してください'), name, environmentId: uuid, targetBuild: z.string().trim().max(200).nullable(), maxConcurrency: z.number().int().min(1).max(100).nullable().optional(), startsOn: day.nullable(), endsOn: day.nullable() })
const plan = planInput.extend({ id: uuid, maxConcurrency: z.number().nullable(), environmentName: z.string(), status: z.enum(['draft', 'active', 'closed']), version: z.number(), items: z.number(), unfrozen: z.number(), outdated: z.number() }).openapi('Plan')
const verdict = z.enum(['PASS', 'FAIL', 'ERROR', 'SKIP', 'PENDING', 'REVIEW'])
const ratio = z.object({ n: z.number(), of: z.number() })
const totals = z.object({
  total: z.number(), cases: z.object({ pass: z.number(), fail: z.number(), review: z.number(), skip: z.number(), none: z.number() }), running: z.number(), attempts: z.number(), manual: z.number(), stale: z.number(),
  executed: ratio, passed: ratio, firstPassed: ratio, late: z.number(), unassigned: z.number(), unplanned: z.number(),
})
const planProgress = z.object({
  today: z.string(), totals, days: z.array(z.object({ day: z.string(), planned: z.number(), actual: z.number(), plannedTotal: z.number(), actualTotal: z.number() })),
  assignees: z.array(totals.extend({ id: uuid.nullable(), name: z.string() })), specs: z.array(totals.extend({ id: uuid, name: z.string(), kind: z.string() })),
  scenarios: z.array(z.object({ specId: uuid, specName: z.string(), days: z.array(z.object({ day: z.number(), done: z.number(), of: z.number() })), steps: z.array(z.object({ key: z.string(), name: z.string(), day: z.number(), done: z.number(), open: z.number(), of: z.number() })) })),
}).openapi('PlanProgress')
const planItem = z.object({
  caseId: uuid, specId: uuid, specCode: z.string(), specName: z.string(), version: z.number(), specKind: z.string(), caseCode: z.string(), caseName: z.string(), frozen: z.boolean(), outdated: z.boolean(), deleted: z.boolean(),
  latest: z.enum(['PASS', 'FAIL', 'ERROR', 'SKIP', 'PENDING', 'REVIEW']), attemptId: uuid.nullable(), status: z.string().nullable(), finishedAt: timestamp.nullable(), manual: z.boolean(), stale: z.boolean(),
  first: verdict, judgedOn: z.string().nullable(), attempts: z.number(), assigneeId: uuid.nullable(), assignee: z.string().nullable(), assigneeActive: z.boolean(), plannedOn: z.string().nullable(),
}).openapi('PlanItem')
const token = z.object({ id: uuid, name: z.string(), tokenPrefix: z.string(), role: z.enum(PROJECT_ROLES), scope: z.enum(tokens.TOKEN_SCOPES), mine: z.boolean(), owner: z.string(), expiresAt: timestamp, revokedAt: timestamp.nullable(), lastUsedAt: timestamp.nullable(), createdAt: timestamp }).openapi('ApiToken')

export function scenarioRoutes(app: App): void {
  // ---- 営業日カレンダー ----
  app.openapi(createRoute({ method: 'get', path: `${P}/calendars`, summary: '営業日カレンダーの一覧', request: { params: projectParam }, responses: ok(listOf(calendar)) }), async (c) =>
    c.json({ items: await calendars.listCalendars(ctxOf(c), c.req.valid('param').pid) }, 200))
  app.openapi(createRoute({ method: 'post', path: `${P}/calendars`, summary: '営業日カレンダーの追加', request: { params: projectParam, body: body(calendarInput) }, responses: ok(z.object({ id: uuid })) }), async (c) =>
    c.json(await calendars.createCalendar(ctxOf(c), c.req.valid('param').pid, c.req.valid('json')), 200))
  app.openapi(createRoute({ method: 'put', path: `${P}/calendars/{id}`, summary: '営業日カレンダーの変更。動いている実行の日付は変わらない', request: { params: param, headers: ifMatch, body: body(calendarInput) }, responses: ok(z.object({ version: z.number() })) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await calendars.updateCalendar(ctxOf(c), pid, id, versionOf(c.req.valid('header')), c.req.valid('json')), 200)
  })
  app.openapi(createRoute({ method: 'delete', path: `${P}/calendars/{id}`, summary: '使っていない営業日カレンダーの削除', request: { params: param, headers: ifMatch }, responses: noContent }), async (c) => {
    const { pid, id } = c.req.valid('param')
    await calendars.deleteCalendar(ctxOf(c), pid, id, versionOf(c.req.valid('header')))
    return c.body(null, 204)
  })

  // ---- 環境の状態 ----
  app.openapi(createRoute({ method: 'get', path: `${P}/environments/{id}/state`, summary: '業務日付とバッチの状態、取得の方法', request: { params: param }, responses: ok(stateView) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await state.getState(ctxOf(c), pid, id), 200)
  })
  app.openapi(createRoute({ method: 'put', path: `${P}/environments/{id}/state/source`, summary: '状態の取得方法の設定（新規は If-Match: "0"）。operationId が null なら、手動登録か通知で知る', request: { params: param, query: sourceQuery, headers: ifMatch, body: body(sourceInput) }, responses: ok(z.object({ version: z.number() })) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    const q = c.req.valid('query')
    return c.json(await state.putSource(ctxOf(c), pid, id, q.kind, q.key, versionOf(c.req.valid('header')), c.req.valid('json')), 200)
  })
  app.openapi(createRoute({ method: 'delete', path: `${P}/environments/{id}/state/source`, summary: '状態の取得方法の削除', request: { params: param, query: sourceQuery, headers: ifMatch }, responses: noContent }), async (c) => {
    const { pid, id } = c.req.valid('param')
    const q = c.req.valid('query')
    await state.deleteSource(ctxOf(c), pid, id, q.kind, q.key, versionOf(c.req.valid('header')))
    return c.body(null, 204)
  })
  app.openapi(createRoute({
    method: 'post', path: `${P}/environments/{id}/state`, summary: '業務日付・バッチの完了を登録する。APIトークンでも使える',
    request: { params: param, body: body(z.object({ kind: stateKind, key: batchKey.default(''), date: day, done: z.boolean().optional(), note: z.string().max(1000).default('') })) }, responses: noContent,
  }), async (c) => {
    const { pid, id } = c.req.valid('param')
    await state.recordState(ctxOf(c), pid, id, c.req.valid('json'))
    return c.body(null, 204)
  })
  app.openapi(createRoute({ method: 'post', path: `${P}/environments/{id}/state/refresh`, summary: '照会か画面の操作で取得し直す。画面の操作では pending を返すことがあり、結果が出るまで数秒おきに呼ぶ', request: { params: param, body: body(z.object({ kind: stateKind, key: batchKey.default(''), date: day.optional() }).refine((v) => v.kind !== 'batch' || v.date, { path: ['date'], message: 'バッチは、業務日付を指定してください' })) }, responses: ok(reading) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await state.refreshState(ctxOf(c), pid, id, c.req.valid('json')), 200)
  })

  // ---- 外部通知 ----
  app.openapi(createRoute({
    method: 'post', path: `${P}/environments/{id}/signals/{key}`, summary: '外部からの完了通知。待機より先に届いてもよい。同じ dedupeKey の二度目は無視する',
    request: { params: param.extend({ key: signalKey }), body: body(z.object({ dedupeKey: z.string().min(1).max(200), payload: z.record(z.string(), z.unknown()).default({}).refine((v) => !isDeep(v), '入れ子は20段までです').refine((v) => isDeep(v) || JSON.stringify(v).length <= 10_000, '内容は1万文字までです') })) },
    responses: ok(z.object({ duplicate: z.boolean() })),
  }), async (c) => {
    const { pid, id, key } = c.req.valid('param')
    return c.json(await signals.receiveSignal(ctxOf(c), pid, id, key, c.req.valid('json')), 200)
  })
  app.openapi(createRoute({ method: 'get', path: `${P}/environments/{id}/signals`, summary: '最近の通知', request: { params: param }, responses: ok(listOf(z.object({ id: uuid, key: z.string(), dedupeKey: z.string(), payload: z.unknown().openapi({ type: 'object' }), receivedAt: timestamp }))) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json({ items: await signals.listSignals(ctxOf(c), pid, id) }, 200)
  })

  // ---- APIトークン ----
  app.openapi(createRoute({ method: 'get', path: `${P}/tokens`, summary: 'APIトークンの一覧', request: { params: projectParam }, responses: ok(listOf(token)) }), async (c) =>
    c.json({ items: await tokens.listTokens(ctxOf(c), c.req.valid('param').pid) }, 200))
  app.openapi(createRoute({
    method: 'post', path: `${P}/tokens`, summary: 'APIトークンの発行。本文はこの応答でだけ返す',
    request: { params: projectParam, body: body(z.object({ name, role: z.enum(['designer', 'executor', 'viewer']).default('executor'), scope: z.enum(tokens.TOKEN_SCOPES).default('notify'), days: z.number().int().min(1).max(tokens.TOKEN_MAX_DAYS) })) }, responses: ok(z.object({ id: uuid, token: z.string() })),
  }), async (c) => c.json(await tokens.createToken(ctxOf(c), c.req.valid('param').pid, c.req.valid('json')), 200))
  app.openapi(createRoute({ method: 'post', path: `${P}/tokens/{id}/revoke`, summary: 'APIトークンの失効', request: { params: param }, responses: noContent }), async (c) => {
    const { pid, id } = c.req.valid('param')
    await tokens.revokeToken(ctxOf(c), pid, id)
    return c.body(null, 204)
  })

  // ---- テスト計画 ----
  app.openapi(createRoute({ method: 'get', path: `${P}/plans`, summary: 'テスト計画の一覧', request: { params: projectParam }, responses: ok(listOf(plan)) }), async (c) =>
    c.json({ items: await plans.listPlans(ctxOf(c), c.req.valid('param').pid) }, 200))
  app.openapi(createRoute({ method: 'post', path: `${P}/plans`, summary: 'テスト計画の作成', request: { params: projectParam, body: body(planInput) }, responses: ok(z.object({ id: uuid })) }), async (c) =>
    c.json(await plans.createPlan(ctxOf(c), c.req.valid('param').pid, c.req.valid('json')), 200))
  app.openapi(createRoute({ method: 'get', path: `${P}/plans/{id}`, summary: 'テスト計画', request: { params: param }, responses: ok(plan) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await plans.getPlan(ctxOf(c), pid, id), 200)
  })
  app.openapi(createRoute({ method: 'patch', path: `${P}/plans/{id}`, summary: 'テスト計画の変更・終了。環境は開始の前だけ変えられる', request: { params: param, headers: ifMatch, body: body(planInput.extend({ closed: z.boolean() }).partial()) }, responses: ok(z.object({ version: z.number() })) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await plans.updatePlan(ctxOf(c), pid, id, versionOf(c.req.valid('header')), c.req.valid('json') as Parameters<typeof plans.updatePlan>[4]), 200)
  })
  app.openapi(createRoute({ method: 'get', path: `${P}/plans/{id}/items`, summary: '計画の対象と最新の結果', request: { params: param }, responses: ok(listOf(planItem)) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json({ items: await plans.listPlanItems(ctxOf(c), pid, id) }, 200)
  })
  const ids = z.array(uuid).max(20_000).default([])
  app.openapi(createRoute({ method: 'post', path: `${P}/plans/{id}/items/batchUpdate`, summary: '対象の追加と除外。addSpecIds は、その仕様の全ケースを加える', request: { params: param, body: body(z.object({ addSpecIds: ids, addCaseIds: ids, addSuiteIds: ids, removeCaseIds: ids })) }, responses: ok(z.object({ added: z.number(), removed: z.number() })) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await plans.changePlanItems(ctxOf(c), pid, id, c.req.valid('json')), 200)
  })
  app.openapi(createRoute({
    method: 'get', path: `${P}/schedule`, summary: '今日までの予定で、まだ判定の出ていない計画の対象', request: { params: projectParam, query: z.object({ mine: z.stringbool().optional().openapi({ type: 'boolean', description: 'true なら、自分の担当だけ' }), limit: z.coerce.number().int().min(1).max(1000).default(200) }) },
    responses: ok(z.object({ items: z.array(z.object({ planId: uuid, planName: z.string(), environmentName: z.string(), caseId: uuid, caseCode: z.string(), caseName: z.string(), specName: z.string(), specKind: z.string(), plannedOn: z.string(), assignee: z.string().nullable(), mine: z.boolean(), running: z.boolean() })), total: z.number(), mine: z.number() })),
  }), async (c) => c.json(await plans.listScheduled(ctxOf(c), c.req.valid('param').pid, c.req.valid('query')), 200))
  app.openapi(createRoute({ method: 'get', path: `${P}/assignees`, summary: '担当にできる人', request: { params: projectParam }, responses: ok(listOf(z.object({ id: uuid, name: z.string() }))) }), async (c) =>
    c.json({ items: await plans.listAssignees(ctxOf(c), c.req.valid('param').pid) }, 200))
  app.openapi(createRoute({
    method: 'post', path: `${P}/plans/{id}/items/schedule`, summary: '担当と予定日を決める。省いた項目は変えず、null は消す。spread は期間の営業日に均等に割り振る',
    request: { params: param, body: body(z.object({ caseIds: z.array(uuid).min(1).max(20_000), assigneeId: uuid.nullable().optional(), plannedOn: day.nullable().optional(), spread: z.object({ from: day, to: day }).optional() }).refine((v) => v.plannedOn === undefined || v.spread === undefined, { message: '予定日と割り振る期間は、どちらか一方を指定してください', path: ['plannedOn'] })) },
    responses: ok(z.object({ changed: z.number(), days: z.number() })),
  }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await plans.schedulePlanItems(ctxOf(c), pid, id, c.req.valid('json')), 200)
  })
  app.openapi(createRoute({ method: 'get', path: `${P}/plans/{id}/progress`, summary: '計画の進捗。担当・仕様・日別。何度実行しても1ケースは1件と数える', request: { params: param }, responses: ok(planProgress) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await plans.getPlanProgress(ctxOf(c), pid, id), 200)
  })

  // ---- スイート ----
  const suiteInput = z.object({ code: planInput.shape.code, name })
  app.openapi(createRoute({ method: 'get', path: `${P}/suites`, summary: 'スイートの一覧', request: { params: projectParam }, responses: ok(listOf(suiteInput.extend({ id: uuid, version: z.number(), cases: z.number() }))) }), async (c) =>
    c.json({ items: await suites.listSuites(ctxOf(c), c.req.valid('param').pid) }, 200))
  app.openapi(createRoute({ method: 'post', path: `${P}/suites`, summary: 'スイートの作成', request: { params: projectParam, body: body(suiteInput) }, responses: ok(z.object({ id: uuid })) }), async (c) =>
    c.json(await suites.createSuite(ctxOf(c), c.req.valid('param').pid, c.req.valid('json')), 200))
  app.openapi(createRoute({ method: 'patch', path: `${P}/suites/{id}`, summary: 'スイートの変更と保管', request: { params: param, headers: ifMatch, body: body(suiteInput.extend({ archived: z.literal(true) }).partial()) }, responses: ok(z.object({ version: z.number() })) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await suites.updateSuite(ctxOf(c), pid, id, versionOf(c.req.valid('header')), c.req.valid('json')), 200)
  })
  app.openapi(createRoute({
    method: 'get', path: `${P}/suites/{id}/items`, summary: 'スイートに含むもの。caseId が null なら、その仕様の全ケース', request: { params: param },
    responses: ok(listOf(z.object({ id: uuid, specId: uuid, specKind: z.string(), specCode: z.string(), specName: z.string(), archived: z.boolean(), caseId: uuid.nullable(), caseCode: z.string(), caseName: z.string(), cases: z.number() }))),
  }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json({ items: await suites.listSuiteItems(ctxOf(c), pid, id) }, 200)
  })
  app.openapi(createRoute({ method: 'post', path: `${P}/suites/{id}/items/batchUpdate`, summary: '含むものの追加と除外', request: { params: param, body: body(z.object({ addSpecIds: ids, addCaseIds: ids, removeIds: ids })) }, responses: ok(z.object({ added: z.number(), removed: z.number() })) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await suites.changeSuiteItems(ctxOf(c), pid, id, c.req.valid('json')), 200)
  })

  app.openapi(createRoute({ method: 'post', path: `${P}/plans/{id}/freeze`, summary: '現在の内容を計画の版として固定する。最初の1回で計画を開始し、その後は改訂の取り込みになる', request: { params: param, headers: ifMatch }, responses: ok(z.object({ version: z.number(), changed: z.number() })) }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await plans.freezePlan(ctxOf(c), pid, id, versionOf(c.req.valid('header'))), 200)
  })
  app.openapi(createRoute({
    method: 'post', path: `${P}/plans/{id}/check`, summary: '実行する前に、固定した版と環境を調べる', request: { params: param, body: body(z.object({ caseIds: z.array(uuid).min(1).max(20_000).optional(), businessDate: day.optional() })) },
    responses: ok(z.object({
      total: z.number(), executed: z.number().openapi({ description: 'この計画で、すでに実行したことのある件数' }), writes: z.array(z.object({ name: z.string(), unclassified: z.boolean() })), setup: z.array(z.object({ specId: uuid, level: z.enum(['error', 'warning']), message: z.string() })),
      dates: z.object({ businessDays: z.array(z.string()), plannedDays: z.array(z.string()) }).nullable(), presets: z.array(z.object({ label: z.string(), day: z.string() })), dated: z.boolean(), restored: z.number(),
    })),
  }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await plans.checkPlan(ctxOf(c), pid, id, c.req.valid('json')), 200)
  })
  app.openapi(createRoute({
    method: 'post', path: `${P}/plans/{id}/run`, summary: '固定した版で実行する', request: { params: param, headers: idempotencyKey, body: body(z.object({ caseIds: z.array(uuid).min(1).max(20_000).optional(), fresh: z.boolean().default(false), businessDate: day.optional(), confirmedRestored: z.boolean().optional().openapi({ description: 'バックアップから復元したケースについて、復元した時点の後に登録されたデータがないことを確かめた' }) })) },
    responses: ok(z.object({ batches: z.array(z.object({ specId: uuid, batchId: uuid, started: z.number(), skipped: z.array(z.object({ id: uuid, reason: z.string() })) })), failed: z.array(z.object({ specId: uuid, reason: z.string() })) })),
  }), async (c) => {
    const { pid, id } = c.req.valid('param')
    return c.json(await plans.runPlan(ctxOf(c), pid, id, c.req.valid('header')['idempotency-key'], c.req.valid('json')), 200)
  })

  // ---- 実行中のシナリオ ----
  for (const [target, key] of [['attempts', 'attemptId'], ['batches', 'batchId']] as const) {
    const resumeBody = { required: false, content: { 'application/json': { schema: z.object({ confirmedRestored: z.boolean().default(false).openapi({ description: 'バックアップから復元した実行で、復元した時点の後に送られた操作がないことを確かめた。APIトークンでは指定できない' }) }) } } }
    for (const [action, paused, summary] of [['pause', true, '中断する。送信済みの操作は結果を回収してから止まる'], ['resume', false, '再開する']] as const) {
      app.openapi(createRoute({ method: 'post', path: `${P}/${target}/{id}/${action}`, summary: `${target === 'batches' ? '実行全体を' : '1つの試行を'}${summary}`, request: { params: param, ...(!paused && { body: resumeBody }) }, responses: ok(changed) }), async (c) => {
        const { pid, id } = c.req.valid('param')
        const confirmed = (c.req.valid('json' as never) as { confirmedRestored?: boolean } | undefined)?.confirmedRestored
        return c.json(await runs.setPaused(ctxOf(c), pid, (key === 'attemptId' ? { attemptId: id } : { batchId: id }), paused, confirmed), 200)
      })
    }
  }
  app.openapi(createRoute({ method: 'post', path: `${P}/wait-conditions/{id}/confirm`, summary: '人が確かめる条件を確定する', request: { params: param, body: body(z.object({ result: z.enum(['ok', 'ng']), comment: z.string().trim().max(5000).default('') })) }, responses: noContent }), async (c) => {
    const { pid, id } = c.req.valid('param')
    await runs.confirmWait(ctxOf(c), pid, id, c.req.valid('json'))
    return c.body(null, 204)
  })
  app.openapi(createRoute({ method: 'post', path: `${P}/step-executions/{id}/accept-date`, summary: '予定を過ぎた業務日付のまま続ける', request: { params: param, body: body(z.object({ comment: z.string().trim().min(1, '理由を入力してください').max(2000) })) }, responses: noContent }), async (c) => {
    const { pid, id } = c.req.valid('param')
    await runs.acceptDate(ctxOf(c), pid, id, c.req.valid('json'))
    return c.body(null, 204)
  })
  app.openapi(createRoute({ method: 'get', path: `${P}/open-scenarios`, summary: '終わっていないシナリオと、いまの工程', request: { params: projectParam, query: z.object({ limit: z.coerce.number().int().min(1).max(500).default(200) }) }, responses: ok(z.object({ items: z.array(openScenario), total: z.number() })) }), async (c) =>
    c.json(await runs.listOpenScenarios(ctxOf(c), c.req.valid('param').pid, c.req.valid('query').limit), 200))
  app.openapi(createRoute({ method: 'get', path: `${P}/attention`, summary: '人の対応を待っている工程', request: { params: projectParam, query: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }) }, responses: ok(z.object({ items: z.array(attention), total: z.number() })) }), async (c) =>
    c.json(await runs.listAttention(ctxOf(c), c.req.valid('param').pid, c.req.valid('query').limit), 200))
}
