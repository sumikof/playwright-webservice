import { type AttemptStatus, type Binding, conditionOf, type ControlIntent, type Definition, type Edge, edgesOf, hasRole, type ProjectRole, type StepDef, type StepStatus, todayInTokyo, tokyoTime, type Values, type Verdict, waitMet } from '@pws/shared'
import { and, asc, desc, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { appUser, artifact, assertionResult, assetRevision, attemptAsset, environment, execution, executionAttempt, operationContract, runBatch, runVariable, secret, specColumn, stepExecution, stepSubmission, testCase, testSpec, waitCondition } from '../db/schema/index.js'
import { contentHash } from '../engine/contract.js'
import { Attempt, nest, notify, seconds, wake } from '../run/attempt.js'
import { masker, plainOf } from '../run/mask.js'
import { type Evidence, finishWait, loadWaits } from '../run/wait.js'
import { held, rouse } from '../run/wake.js'
import { MASK } from '../verify/evaluate.js'
import { inputFields } from '../verify/input.js'
import { referencedAssets } from '../verify/scope.js'
import { type CaseFilter, selectCaseStates } from './cases.js'
import { evidenceExpiry } from './retention.js'
import { audit, type Ctx, requireRole, type Tx } from './context.js'
import { requireEnvironment } from './environments.js'
import { AppError, invalid, notFound } from './errors.js'
import { once } from './idempotency.js'
import { type Assets, checkCase, checkSetup, type Finding, loadAssets, loadTargets, pickEnv, restoredCases } from './preflight.js'
import { freeze, lockRevisions } from './revisions.js'
import { type FailureView, loadRecords, recordReview, type ReviewView } from './reviews.js'
import { definitionHash, loadExpanded, lockProcedures } from './specs.js'
import { planDates, refreshBusinessDate } from './dates.js'
import { operationsIn, rulesIn, rulesOf } from './steps.js'
import type { Builds } from './target-health.js'

export interface StartInput {
  specId: string
  environmentId: string
  caseIds?: string[] | undefined
  /** 条件で選ぶときは、画面に示した件数を添える。違っていれば実行しない */
  filter?: (CaseFilter & { expectedCount: number }) | undefined
  /** true なら新しい実行として数え直す。false は同じ実行の再実行とし、初回の結果を残す */
  fresh: boolean
  /** 開始日（D0）の業務日付。省略時は環境の現在の業務日付 */
  businessDate?: string | undefined
  /** バックアップから復元した後に登録されたデータがないことを、業務画面で確かめた */
  confirmedRestored?: boolean | undefined
}
export type StartResult = { batchId: string; started: number; skipped: { id: string; reason: string }[] }

export async function startRun(ctx: Ctx, projectId: string, key: string, input: StartInput): Promise<StartResult> {
  const role = await requireRole(ctx.db, ctx.actor, projectId, 'executor')
  await requireEnvironment(ctx.db, projectId, input.environmentId)
  if (!input.businessDate) {
    const values = await ctx.db.select({ values: testCase.values }).from(testCase).where(and(eq(testCase.projectId, projectId), eq(testCase.specId, input.specId), input.caseIds ? sql`${testCase.id} = any(${sql.param(input.caseIds)}::uuid[])` : undefined))
    await refreshBusinessDate(ctx, input.environmentId, (await loadExpanded(ctx.db, projectId, input.specId)).definition, values, await loadAssets(ctx.db, projectId, input.environmentId))
  }
  return ctx.db.transaction((tx) => once(tx, ctx.actor, key, { run: projectId, ...input }, () => start(tx, ctx, role, projectId, key, input)))
}

/** 計画で固定した内容。現在の内容の代わりに使う */
export interface Planned {
  planId: string; def: Definition; specRevisionId: string; assets: Assets; assetRevisions: { id: string; type: string; code?: string }[]
  cases: { id: string; itemId: string; revisionId: string; values: Values }[]
}

export async function start(tx: Tx, { actor, settings }: Ctx, role: ProjectRole, projectId: string, key: string, input: StartInput, planned?: Planned): Promise<StartResult> {
  const { specId, environmentId } = input
  // 定義の保存と同じ順にロックする
  await lockRevisions(tx, projectId)
  await lockProcedures(tx, projectId)
  const [env] = await tx.select({ id: environment.id }).from(environment).where(and(eq(environment.projectId, projectId), eq(environment.id, environmentId), isNull(environment.archivedAt)))
  // 固定する途中で定義やケースが変わらないようにする
  const [spec] = await tx.select().from(testSpec).where(and(eq(testSpec.projectId, projectId), eq(testSpec.id, specId))).for('share')
  if (!env || !spec) throw notFound()
  if (spec.archivedAt && !planned) throw new AppError('INVALID_STATE', '保管済みのテスト仕様は実行できません')

  let ids = input.caseIds
  if (input.filter) {
    ids = (await selectCaseStates(tx, specId, input.filter, role)).map((c) => c.id)
    if (ids.length !== input.filter.expectedCount) throw new AppError('CONFLICT', `条件に合うケースが${input.filter.expectedCount.toLocaleString()}件から${ids.length.toLocaleString()}件に変わりました。対象を確かめてください`)
  }
  if (!ids || ids.length === 0) throw invalid('caseIds', '実行するケースがありません')
  const wanted = new Set(ids)
  const cases = planned ? planned.cases.filter((c) => wanted.has(c.id)).map((c) => ({ id: c.id, values: c.values, hash: '' })) : await tx
    .select({ id: testCase.id, values: testCase.values, hash: testCase.contentHash })
    .from(testCase)
    .where(and(eq(testCase.projectId, projectId), eq(testCase.specId, specId), isNull(testCase.deletedAt), sql`${testCase.id} = any(${sql.param(ids)}::uuid[])`))
    .orderBy(asc(testCase.position), asc(testCase.id))
    .for('share')
  if (cases.length !== new Set(ids).size) throw notFound()

  const { definition: def, issues } = planned ? { definition: planned.def, issues: [] } : await loadExpanded(tx, projectId, specId)
  const [targets, assets] = [await loadTargets(tx, projectId, environmentId, operationsIn(def)), planned?.assets ?? (await loadAssets(tx, projectId, environmentId))]
  const errors = (list: Finding[]): string[] => list.filter((f) => f.level === 'error').map((f) => f.message)
  const { plan, findings } = await planDates(tx, environmentId, def, cases.map((c) => c.values), assets, input.businessDate)
  const setup = errors([...checkSetup(def, targets, issues), ...findings])
  if (setup.length > 0) throw new AppError('VALIDATION_FAILED', `実行できません。${setup.join('。')}`)

  // 工程のやり直しと同時に始めて、同じケースを二重に動かさないようにする
  await tx.execute(sql`select id from execution where environment_id = ${environmentId} and case_id = any(${sql.param(ids)}::uuid[]) order by id for update`)
  // 環境や計画が違う結果は、別の実行として扱う。計画の結果に、計画で固定していない内容の結果を混ぜない
  const items = new Map(planned?.cases.map((c) => [c.id, c]))
  const active = new Set((await tx.execute<{ case_id: string }>(sql`
    select e.case_id from execution e join execution_attempt a on a.execution_id = e.id where a.finished_at is null and e.environment_id = ${environmentId} and e.case_id = any(${sql.param(ids)}::uuid[])`)).rows.map((r) => r.case_id))
  const previous = new Map((await tx.execute<{ case_id: string; id: string; attempt_count: number }>(sql`
    select distinct on (e.case_id) e.case_id, e.id, e.attempt_count
    from execution e where e.environment_id = ${environmentId} and e.case_id = any(${sql.param(ids)}::uuid[])
      and ${planned ? sql`e.plan_item_id = any(${sql.param(planned.cases.map((c) => c.itemId))}::uuid[])` : sql`e.plan_item_id is null`} order by e.case_id, e.created_at desc`)).rows.map((r) => [r.case_id, r]))
  const skipped: StartResult['skipped'] = []
  const runnable = cases.filter((c) => {
    const reason = active.has(c.id) ? '実行中です' : errors(checkCase(def, targets, assets, c.values)).join('。')
    if (reason) skipped.push({ id: c.id, reason })
    return !reason
  })
  if (runnable.length === 0) throw new AppError('VALIDATION_FAILED', `実行できるケースがありません。${skipped[0]!.reason}`, { issues: skipped.slice(0, 100).map((s) => ({ path: s.id, message: s.reason })) })

  const restored = await restoredCases(tx, environmentId, runnable.map((c) => c.id))
  if (restored.length > 0) {
    if (actor.token) throw new AppError('FORBIDDEN', `バックアップから復元した後、まだ確かめていないケースが${restored.length.toLocaleString()}件あります。人が業務画面を確かめて、画面から実行してください`)
    if (!input.confirmedRestored) throw new AppError('INVALID_STATE', `バックアップから復元した後、まだ確かめていないケースが${restored.length.toLocaleString()}件あります。復元した時点の後に登録されたデータがないことを、業務画面で確かめてください`)
    await tx.execute(sql`update execution_attempt a set restored_at = null from execution e where e.id = a.execution_id and a.restored_at is not null and e.environment_id = ${environmentId} and e.case_id = any(${sql.param(restored)}::uuid[])`)
  }

  const { userId } = actor
  const specRevisionId = planned?.specRevisionId ?? (await freeze(tx, projectId, userId, 'spec', [{ assetId: specId, hash: definitionHash(def), content: def }])).get(specId)!
  const caseRevisions = planned ? new Map(planned.cases.map((c) => [c.id, c.revisionId])) : await freeze(tx, projectId, userId, 'case', runnable.map((c) => ({ assetId: c.id, hash: c.hash, content: { values: c.values } })))
  const used = referencedAssets([def, ...runnable.map((c) => c.values)], assets)
  const frozenAssets = planned
    ? planned.assetRevisions.filter((r) => (r.type === 'environment' ? used.env.size > 0 : used.shared.has(r.code!))).map((r) => r.id)
    : await freezeAssets(tx, projectId, userId, environmentId, assets, used)

  const [batch] = await tx.insert(runBatch).values({ projectId, planId: planned?.planId, environmentId, requestedBy: userId, idempotencyKey: `${userId}:${key}` }).returning({ id: runBatch.id })
  const batchId = batch!.id
  const rerun = input.fresh ? [] : runnable.filter((c) => previous.has(c.id))
  const executions = new Map(rerun.map((c) => { const p = previous.get(c.id)!; return [c.id, { id: p.id, no: p.attempt_count + 1 }] }))
  for (const chunk of chunks(runnable.filter((c) => !executions.has(c.id)))) {
    const rows = await tx.insert(execution).values(chunk.map((c) => ({ projectId, caseId: c.id, planItemId: items.get(c.id)?.itemId, environmentId, attemptCount: 1 }))).returning({ id: execution.id, caseId: execution.caseId })
    for (const r of rows) executions.set(r.caseId, { id: r.id, no: 1 })
  }
  // 前の結果は履歴に残す。「いまの結果」のままにすると、終わるまで前の合格を数えてしまう
  if (rerun.length > 0) await tx.update(execution).set({ latestVerdict: 'PENDING', attemptCount: sql`${execution.attemptCount} + 1`, version: sql`${execution.version} + 1` }).where(sql`${execution.id} = any(${sql.param(rerun.map((c) => executions.get(c.id)!.id))}::uuid[])`)

  // 前工程のない工程だけを起動可能にする。自システム内で終わる工程も、件数が多いと時間がかかるため Worker が進める
  const edges = edgesOf(def.steps)
  const entries = new Set(def.steps.filter((s) => edges.get(s.key)!.length === 0).map((s) => s.key))
  const local = new Set(def.steps.filter((s) => entries.has(s.key) && (plan || s.kind !== 'operation')).map((s) => s.key))
  for (const chunk of chunks(runnable)) {
    const attempts = await tx.insert(executionAttempt).values(chunk.map((c) => {
      const e = executions.get(c.id)!
      return { projectId, batchId, executionId: e.id, attemptNo: e.no, requestedBy: userId, specRevisionId, caseRevisionId: caseRevisions.get(c.id)!, plannedDays: [todayInTokyo()], ...plan }
    })).returning({ id: executionAttempt.id })
    const steps = attempts.flatMap((a) => def.steps.map((s) => {
      const target = s.kind === 'operation' ? targets.get(s.operationId)! : undefined
      return {
        projectId, attemptId: a.id, stepPath: s.key, kind: s.kind, endpointId: target?.endpoint!.id, sideEffect: target?.sideEffect ?? 'read',
        ...(plan && { expectedBusinessDate: plan.businessDays[s.day ?? 0]!, plannedAt: tokyoTime(plan.plannedDays[s.day ?? 0]!) }),
        status: entries.has(s.key) ? 'READY' as const : 'BLOCKED' as const,
        // 操作の工程は wake が渡す。それ以外はジョブが失われても掃引が拾えるよう、期限を付ける
        nextCheckAt: local.has(s.key) ? new Date() : null,
      }
    }))
    for (const part of chunks(steps)) {
      const saved = await tx.insert(stepExecution).values(part).returning({ id: stepExecution.id, path: stepExecution.stepPath })
      if (local.size > 0) await settings.enqueue(tx, saved.filter((s) => local.has(s.path)).map((s) => s.id))
    }
    const links = attempts.flatMap((a) => frozenAssets.map((revisionId) => ({ projectId, attemptId: a.id, revisionId })))
    for (const part of chunks(links)) await tx.insert(attemptAsset).values(part)
  }
  for (const id of new Set(def.steps.flatMap((s) => (entries.has(s.key) && !local.has(s.key) && s.kind === 'operation' ? [targets.get(s.operationId)!.endpoint!.id] : [])))) await wake(tx, settings, id)
  await audit(tx, actor, { action: 'run.start', projectId, targetType: 'batch', targetId: batchId, detail: { specId, environmentId, cases: runnable.length, skipped: skipped.length, ...(restored.length > 0 && { confirmedRestored: restored.length }) } })
  // 秘密値そのものは残さず、どの実行がどれを使うかだけを残す
  const secretIds = [...new Set([...Object.values(pickEnv(assets.env, used.env)).flatMap((v) => ('secretId' in v ? [v.secretId] : [])), ...[...targets.values()].flatMap((t) => (t.endpoint?.authSecretId ? [t.endpoint.authSecretId] : []))])]
  if (secretIds.length > 0) {
    const names = await tx.select({ name: secret.name }).from(secret).where(inArray(secret.id, secretIds)).orderBy(asc(secret.name))
    await audit(tx, actor, { action: 'secret.use', projectId, targetType: 'batch', targetId: batchId, detail: { secrets: names.map((n) => n.name), environmentId } })
  }
  await notify(tx, projectId)
  return { batchId, started: runnable.length, skipped }
}

/** 使う共通データと環境別の値を、変更不可の版にする */
export async function freezeAssets(tx: Tx, projectId: string, userId: string, environmentId: string, assets: Assets, used: { shared: ReadonlySet<string>; env: ReadonlySet<string> }): Promise<string[]> {
  const usedEnv = pickEnv(assets.env, used.env)
  const setIds = await tx.execute<{ id: string; code: string }>(sql`select id, code from shared_data_set where project_id = ${projectId} and archived_at is null and code = any(${sql.param([...used.shared])}::text[])`)
  return [
    ...(await freeze(tx, projectId, userId, 'shared_data', setIds.rows.map((s) => ({ assetId: s.id, content: { code: s.code, ...assets.shared[s.code]! }, hash: contentHash({ code: s.code, ...assets.shared[s.code]! }) })))).values(),
    ...(used.env.size > 0 ? (await freeze(tx, projectId, userId, 'environment', [{ assetId: environmentId, content: usedEnv, hash: contentHash(usedEnv) }])).values() : []),
  ]
}

const chunks = <T>(list: readonly T[], size = 2000): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size))

// ---- 進捗と一覧 ----

export type BatchView = {
  id: string; /** 計画からの実行 */ planId: string | null; /** 1回の実行操作の対象は、1つのテスト仕様のケース */ specId: string; specKind: string; specName: string; environmentName: string; requestedBy: string; createdAt: Date
  total: number; finished: number; needsAttention: number; /** 中断中で、終わっていない件数 */ paused: number; /** そのうち、復元した後に人の確認を待つ件数 */ restored: number
  /** 手動判定があれば、それを使う */ verdicts: Partial<Record<Verdict, number>>; /** 手動で判定した件数 */ manual: number
}
export async function listBatches({ db, actor }: Ctx, projectId: string, q: { specId?: string | undefined; id?: string | undefined; open?: boolean | undefined; /** この実行より前のもの */ before?: string | undefined; environmentId?: string | undefined; mine?: boolean | undefined; failed?: boolean | undefined; from?: string | undefined; to?: string | undefined; q?: string | undefined; limit: number }): Promise<BatchView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  const { rows } = await db.execute<Omit<BatchView, 'createdAt'> & { createdAt: string }>(sql`
    select b.id, b.plan_id as "planId", s.id as "specId", s.kind as "specKind", s.name as "specName", e.name as "environmentName", u.display_name as "requestedBy", b.created_at as "createdAt", t.total, t.finished, t.attention as "needsAttention", t.paused, t.restored, t.verdicts, t.manual
    from run_batch b join environment e on e.id = b.environment_id join app_user u on u.id = b.requested_by
    join lateral (select c.spec_id from execution_attempt a join execution x on x.id = a.execution_id join test_case c on c.id = x.case_id where a.batch_id = b.id limit 1) k on true
    join test_spec s on s.id = k.spec_id
    cross join lateral (
      select coalesce(sum(n), 0)::int as total, coalesce(sum(n) filter (where done), 0)::int as finished, coalesce(sum(n) filter (where attention), 0)::int as attention, coalesce(sum(n) filter (where paused and not done), 0)::int as paused, coalesce(sum(n) filter (where restored and not done), 0)::int as restored,
        coalesce((select jsonb_object_agg(v.verdict, v.n) from (select coalesce(f.manual_verdict, f.verdict) as verdict, count(*)::int as n from execution_attempt f where f.batch_id = b.id and f.finished_at is not null group by 1) v), '{}') as verdicts, (select count(*)::int from execution_attempt m where m.batch_id = b.id and m.manual_verdict is not null) as manual
      from (select a.finished_at is not null as done, a.status = 'RECONCILE' as attention, a.intent = 'PAUSE' as paused, a.restored_at is not null as restored, count(*)::int as n from execution_attempt a where a.batch_id = b.id group by 1, 2, 3, 4) g) t
    where b.project_id = ${projectId}
      ${q.id ? sql`and b.id = ${q.id}` : sql``}
      ${q.open ? sql`and exists (select 1 from execution_attempt o where o.batch_id = b.id and o.finished_at is null)` : sql``}
      ${q.specId ? sql`and k.spec_id = ${q.specId}` : sql``}
      ${q.before ? sql`and (b.created_at, b.id) < (select x.created_at, x.id from run_batch x where x.id = ${q.before})` : sql``}
      ${q.environmentId ? sql`and b.environment_id = ${q.environmentId}` : sql``}
      ${q.mine ? sql`and b.requested_by = ${actor.userId}` : sql``}
      ${q.from ? sql`and b.created_at >= ${tokyoTime(q.from)}` : sql``}
      ${q.to ? sql`and b.created_at < ${tokyoTime(q.to)}::timestamptz + interval '1 day'` : sql``}
      ${q.q ? sql`and position(lower(${q.q}) in lower(s.code || ' ' || s.name)) > 0` : sql``}
      ${q.failed ? sql`and exists (select 1 from execution_attempt o where o.batch_id = b.id and coalesce(o.manual_verdict, o.verdict) in ('FAIL', 'ERROR'))` : sql``}
    order by b.created_at desc, b.id desc limit ${q.limit}`)
  return rows.map((r) => ({ ...r, createdAt: new Date(r.createdAt) }))
}

export type BatchAttempt = { id: string; caseId: string; caseCode: string; caseName: string; attemptNo: number; status: AttemptStatus; verdict: Verdict; manualVerdict: Verdict | null; startedAt: Date | null; finishedAt: Date | null; /** 同じ環境・計画で、後の試行がない */ isLatest: boolean }
/** 1回の実行操作で動かした試行 */
export async function listBatchAttempts({ db, actor }: Ctx, projectId: string, batchId: string): Promise<BatchAttempt[]> {
  await requireRole(db, actor, projectId, 'viewer')
  const [batch] = await db.select({ id: runBatch.id }).from(runBatch).where(and(eq(runBatch.projectId, projectId), eq(runBatch.id, batchId)))
  if (!batch) throw notFound()
  return db
    .select({ id: executionAttempt.id, caseId: execution.caseId, caseCode: testCase.code, caseName: testCase.name, attemptNo: executionAttempt.attemptNo, status: executionAttempt.status, verdict: executionAttempt.verdict, manualVerdict: executionAttempt.manualVerdict, startedAt: executionAttempt.startedAt, finishedAt: executionAttempt.finishedAt, isLatest: sql<boolean>`${executionAttempt.attemptNo} = ${execution.attemptCount} and not exists (
        select 1 from execution n where n.case_id = ${execution.caseId} and n.environment_id = ${execution.environmentId} and n.created_at > ${execution.createdAt} and n.plan_item_id is not distinct from ${execution.planItemId})` })
    .from(executionAttempt)
    .innerJoin(execution, eq(execution.id, executionAttempt.executionId))
    .innerJoin(testCase, eq(testCase.id, execution.caseId))
    .where(eq(executionAttempt.batchId, batchId))
    .orderBy(asc(executionAttempt.queueNo))
}

export type AttemptSummary = { id: string; attemptNo: number; status: AttemptStatus; verdict: Verdict; manualVerdict: Verdict | null; startedAt: Date | null; finishedAt: Date | null; requestedBy: string; environmentName: string }
/** ケースの試行の履歴。新しい順 */
export async function listAttempts({ db, actor }: Ctx, projectId: string, caseId: string): Promise<AttemptSummary[]> {
  await requireRole(db, actor, projectId, 'viewer')
  return db
    .select({
      id: executionAttempt.id, attemptNo: executionAttempt.attemptNo, status: executionAttempt.status, verdict: executionAttempt.verdict, manualVerdict: executionAttempt.manualVerdict, startedAt: executionAttempt.startedAt,
      finishedAt: executionAttempt.finishedAt, requestedBy: appUser.displayName, environmentName: environment.name,
    })
    .from(executionAttempt)
    .innerJoin(execution, eq(execution.id, executionAttempt.executionId))
    .innerJoin(environment, eq(environment.id, execution.environmentId))
    .innerJoin(appUser, eq(appUser.id, executionAttempt.requestedBy))
    .where(and(eq(execution.projectId, projectId), eq(execution.caseId, caseId)))
    .orderBy(desc(executionAttempt.queueNo))
    .limit(100)
}

export interface StepView {
  id: string; key: string; name: string; kind: string; status: StepStatus; verdict: Verdict; reason: string | null; outcomeUncertain: boolean; sideEffect: string
  input: unknown; output: unknown; /** 送った時点の、対象システム・DB構成・playwright-api の版 */ builds: Builds | null; error: { message: string; at?: string } | null; startedAt: Date | null; finishedAt: Date | null
  submissions: { requestId: string; externalRunId: string | null; outcome: string; submittedAt: Date; settledAt: Date | null; apiBaseUrl: string; reconciliation: unknown; reconciledBy: string | null }[]
  externalSteps: unknown
  assertions: { name: string; rule: unknown; expected: unknown; actual: unknown; verdict: Verdict; reason: string }[]
  after: Edge[]; /** D0 からの営業日数 */ day: number; plannedAt: Date | null; expectedBusinessDate: string | null; observedBusinessDate: string | null
  /** 待つ条件と、最後に調べた結果 */
  waits: { id: string; kind: string; config: unknown; satisfiedAt: Date | null; satisfiedBy: string | null; lastEvaluatedAt: Date | null; evidence: Evidence | null }[]
  deadlineAt: Date | null; requireComment: boolean
  /** 結果を確定するとき、後の工程と検証のために入力が必要な項目 */
  neededOutputs: string[]
  artifacts: { id: string; kind: string; name: string; status: string; statusReason: string | null; contentType: string | null; sizeBytes: number | null; restricted: boolean }[]
}
export interface AttemptView {
  id: string; caseId: string; attemptNo: number; status: AttemptStatus; verdict: Verdict; manualVerdict: Verdict | null; reviews: ReviewView[]; failures: FailureView[]; startedAt: Date | null; finishedAt: Date | null; environmentName: string; requestedBy: string
  /** バックアップから復元し、送信済みの操作がないことの確認を待っている */ restored: boolean
  /** 期限が来ても証跡を残す */ keepEvidence: boolean; /** 証跡を消す予定の日時。消さないときは null */ evidenceExpiresAt: Date | null
  isLatest: boolean; caseRevision: number; specRevision: number; intent: ControlIntent; businessDays: string[] | null; plannedDays: string[] | null; values: Values; columns: Definition['columns']; steps: StepView[]; variables: { name: string; value: unknown }[]
}

export async function getAttempt({ db, actor }: Ctx, projectId: string, id: string): Promise<AttemptView> {
  const role = await requireRole(db, actor, projectId, 'viewer')
  const [specRev, caseRev] = [alias(assetRevision, 'spec_rev'), alias(assetRevision, 'case_rev')]
  const [row] = await db
    .select({ a: executionAttempt, e: execution, env: environment.name, by: appUser.displayName, spec: { id: specRev.assetId, no: specRev.revision, content: specRev.content }, case: { no: caseRev.revision, content: caseRev.content } })
    .from(executionAttempt)
    .innerJoin(execution, eq(execution.id, executionAttempt.executionId))
    .innerJoin(environment, eq(environment.id, execution.environmentId))
    .innerJoin(appUser, eq(appUser.id, executionAttempt.requestedBy))
    .innerJoin(specRev, eq(specRev.id, executionAttempt.specRevisionId))
    .innerJoin(caseRev, eq(caseRev.id, executionAttempt.caseRevisionId))
    .where(and(eq(executionAttempt.projectId, projectId), eq(executionAttempt.id, id)))
  if (!row) throw notFound()
  const def = row.spec.content as Definition
  const steps = await db.select().from(stepExecution).where(eq(stepExecution.attemptId, id))
  const stepIds = steps.map((s) => s.id)
  const edges = edgesOf(def.steps)
  const records = await loadRecords(db, id)
  const [submissions, assertions, artifacts, variables, waits] = await Promise.all([
    db.select({ s: stepSubmission, by: appUser.displayName }).from(stepSubmission).leftJoin(appUser, eq(appUser.id, stepSubmission.reconciledBy)).where(inArray(stepSubmission.stepExecutionId, stepIds)).orderBy(asc(stepSubmission.submissionNo)),
    db.select().from(assertionResult).where(inArray(assertionResult.stepExecutionId, stepIds)),
    db.select().from(artifact).where(inArray(artifact.stepExecutionId, stepIds)).orderBy(asc(artifact.kind), asc(artifact.name)),
    db.select().from(runVariable).where(eq(runVariable.attemptId, id)),
    db.select({ w: waitCondition, by: appUser.displayName }).from(waitCondition).leftJoin(appUser, eq(appUser.id, waitCondition.satisfiedBy)).where(inArray(waitCondition.stepExecutionId, stepIds)).orderBy(asc(waitCondition.position)),
  ])
  const caseValues = (row.case.content as { values: Values }).values
  // 実行した後に機密へ変えた列の値も、設計者より下の役割には見せない
  const late = hasRole(role, 'designer') ? [] : (await db.select({ key: specColumn.key }).from(specColumn).where(and(eq(specColumn.specId, row.spec.id), eq(specColumn.sensitive, true)))).map((c) => c.key).filter((k) => !def.columns.find((c) => c.key === k)?.sensitive)
  const sent = new Set<string>(late.flatMap((k) => plainOf(caseValues[k])))
  const inputs = new Map(steps.map((s) => [s.stepPath, s.input]))
  for (const d of late.length > 0 ? def.steps : []) {
    if (!('inputs' in d)) continue
    for (const [path, b] of Object.entries(d.inputs)) if (b.from === 'ref' && late.some((k) => b.path === `input.${k}`)) inputs.set(d.key, conceal(inputs.get(d.key), path.split('.'), (v) => sent.add(String(v))))
  }
  const hide = late.length > 0 ? masker(sent) : <T>(v: T): T => v
  return {
    id, caseId: row.e.caseId, attemptNo: row.a.attemptNo, status: row.a.status, verdict: row.a.verdict, manualVerdict: row.a.manualVerdict, ...records, startedAt: row.a.startedAt, finishedAt: row.a.finishedAt, environmentName: row.env, requestedBy: row.by,
    restored: row.a.restoredAt !== null, keepEvidence: row.a.keepEvidence, evidenceExpiresAt: await evidenceExpiry(db, projectId, row.a),
    isLatest: row.a.attemptNo === row.e.attemptCount, caseRevision: row.case.no, specRevision: row.spec.no, intent: row.a.intent, businessDays: row.a.businessDays, plannedDays: row.a.plannedDays, columns: def.columns, values: Object.fromEntries(Object.entries(caseValues).map(([k, v]) => [k, late.includes(k) || def.columns.find((c) => c.key === k)?.sensitive ? { k: 'text', v: MASK } : v])),
    variables: variables.map((v) => ({ name: v.name, value: hide(v.value) })),
    steps: def.steps.map((d) => {
      const s = steps.find((x) => x.stepPath === d.key)!
      const subs = submissions.filter((x) => x.s.stepExecutionId === s.id)
      const names = d.assertions.map((a) => a.name)
      return {
        id: s.id, key: d.key, name: d.name, kind: d.kind, status: s.status, verdict: s.verdict, reason: hide(s.reason), outcomeUncertain: s.outcomeUncertain, sideEffect: s.sideEffect,
        input: hide(inputs.get(d.key)), output: hide(s.output), builds: s.builds as Builds | null, error: hide(s.error) as StepView['error'], startedAt: s.startedAt, finishedAt: s.finishedAt, externalSteps: hide(subs.at(-1)?.s.externalSteps ?? null),
        submissions: subs.map(({ s: x, by }) => ({ requestId: x.requestId, externalRunId: x.externalRunId, outcome: x.outcome, submittedAt: x.submittedAt, settledAt: x.settledAt, apiBaseUrl: x.apiBaseUrl, reconciliation: hide(x.reconciliation), reconciledBy: by })),
        assertions: assertions.filter((a) => a.stepExecutionId === s.id).sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name)).map(({ name, rule, expected, actual, verdict, reason }) => ({ name, rule: hide(rule), expected: hide(expected), actual: hide(actual), verdict, reason: hide(reason) })),
        after: edges.get(d.key)!, day: d.day ?? 0, plannedAt: s.plannedAt, expectedBusinessDate: s.expectedBusinessDate, observedBusinessDate: s.observedBusinessDate, deadlineAt: waits.find((x) => x.w.stepExecutionId === s.id)?.w.deadlineAt ?? null, requireComment: d.kind === 'manual' && d.requireComment,
        waits: waits.filter((x) => x.w.stepExecutionId === s.id).map(({ w, by }) => ({ id: w.id, kind: w.kind, config: hide(w.config), satisfiedAt: w.satisfiedAt, satisfiedBy: by, lastEvaluatedAt: w.lastEvaluatedAt, evidence: hide(w.lastEvidence) as Evidence | null })),
        neededOutputs: s.status === 'RECONCILE' ? neededOutputs(def, d.key) : [],
        artifacts: artifacts.filter((a) => a.stepExecutionId === s.id).map(({ id, kind, name, status, statusReason, contentType, sizeBytes, restricted }) => ({ id, kind, name, status, statusReason, contentType, sizeBytes, restricted })),
      }
    }),
  }
}

/** 入力のうち、決まった場所の値を伏せた写しを返す */
function conceal(v: unknown, [key, ...rest]: string[], found: (v: unknown) => void): unknown {
  if (key === undefined) { if (v !== null && v !== undefined && typeof v !== 'object') found(v); return v === undefined ? v : MASK }
  return typeof v === 'object' && v !== null && key in v ? { ...v, [key]: conceal((v as Record<string, unknown>)[key], rest, found) } : v
}
const neededOutputs = (def: Definition, key: string): string[] => {
  const found = [...JSON.stringify(def.steps).matchAll(/"path":"steps\.([\w/-]+)\.([^"]+)"/g)]
  // 明細は人が入力できないため求めない。使う検証は「取得できない」としてエラーになる
  const rules = def.steps.flatMap(rulesOf).flatMap(rulesIn)
  const pathsOf = (list: readonly Binding[]): string[] => list.flatMap((b) => (b.from === 'ref' ? [b.path] : []))
  const tables = pathsOf(rules.flatMap((r) => ('each' in r ? [r.of] : 'rows' in r ? [r.actual, ...(r.expected.from === 'ref' ? [r.expected] : [])] : 'set' in r ? [r.actual] : [])))
  // 候補には、明細も1つの値も書ける。候補だけに使うものは求めず、ほかでも使うものは求める
  const listed = pathsOf(rules.flatMap((r) => ('set' in r ? r.list : 'op' in r ? r.list ?? [] : [])))
  const uses = (path: string): number => found.filter((m) => `steps.${m[1]}.${m[2]}` === path).length
  const entered = (path: string): boolean => !path.includes('*') && !tables.includes(path) && uses(path) > listed.filter((x) => x === path).length
  return [...new Set(found.filter((m) => m[1] === key && entered(`steps.${m[1]}.${m[2]}`)).map((m) => m[2]!))]
}

export interface ArtifactFile { name: string; contentType: string; sizeBytes: number; sha256: string; body: ReadableStream<Uint8Array> }
/** 証跡の本文。制限付きの証跡は設計者以上だけが開け、開いたことを監査に残す */
export async function openArtifact(ctx: Ctx, projectId: string, id: string): Promise<ArtifactFile> {
  await requireRole(ctx.db, ctx.actor, projectId, 'viewer')
  const [row] = await ctx.db.select().from(artifact).where(and(eq(artifact.projectId, projectId), eq(artifact.id, id)))
  if (!row) throw notFound()
  if (row.restricted) {
    await requireRole(ctx.db, ctx.actor, projectId, 'designer')
    await audit(ctx.db, ctx.actor, { action: 'artifact.view_restricted', projectId, targetType: 'artifact', targetId: id, detail: { name: row.name } })
  }
  if (row.status !== 'available') throw new AppError('INVALID_STATE', `この証跡は開けません。${row.statusReason}`)
  const body = await ctx.settings.artifacts?.open(row.storageKey!)
  if (!body) throw new AppError('INVALID_STATE', '証跡のファイルが保存先に見つかりません。管理者に連絡してください')
  return { name: row.name, contentType: row.contentType!, sizeBytes: row.sizeBytes!, sha256: row.sha256!, body }
}

// ---- 利用者の操作 ----

/** 工程が属する、最新の試行をロックする */
async function lockStep(tx: Tx, { settings }: Ctx, projectId: string, stepId: string): Promise<{ a: Attempt; step: Attempt['steps'][number] }> {
  const [found] = await tx.select({ attemptId: stepExecution.attemptId }).from(stepExecution).where(and(eq(stepExecution.projectId, projectId), eq(stepExecution.id, stepId)))
  const a = found && (await Attempt.lock(tx, settings, found.attemptId))
  if (!a) throw notFound()
  const [latest] = await tx.select({ no: execution.attemptCount }).from(execution).where(eq(execution.id, a.row.executionId)).for('update')
  if (latest!.no !== a.row.attemptNo) throw new AppError('INVALID_STATE', 'この試行より新しい試行があります。最新の試行で操作してください')
  return { a, step: a.steps.find((s) => s.id === stepId)! }
}

export type Reconcile =
  /** 接続先で実行済み。後の工程が使う出力を人が補う */
  | { result: 'done'; output: Record<string, string | number | boolean | null>; comment: string }
  | { result: 'notExecuted'; comment: string }
  /** 確かめられないまま終える */
  | { result: 'unknown'; comment: string }

/** 画面は文字で送るため、契約の型に読み替える。読めないものは文字のまま残し、検証で違いを示す */
const typeAt = (schema: unknown, path: string): unknown => {
  let at = schema as { type?: unknown; properties?: Record<string, unknown>; items?: unknown } | undefined
  for (const k of path.split('.')) at = (at?.properties && Object.hasOwn(at.properties, k) ? at.properties[k] : /^\d+$/.test(k) ? at?.items : undefined) as typeof at
  return at?.type
}
const typed = (v: string | number | boolean | null, type: unknown): string | number | boolean | null => {
  if (typeof v !== 'string') return v
  // 桁が多いと倍精度では値が変わる。文字のままでも、検証では数値として正確に比べられる
  if ((type === 'number' || type === 'integer') && /^[+-]?\d+(\.\d+)?$/.test(v.trim()) && v.replace(/\D/g, '').length <= 15) return Number(v)
  return type === 'boolean' && (v === 'true' || v === 'false') ? v === 'true' : v
}

export async function reconcile(ctx: Ctx, projectId: string, stepId: string, input: Reconcile): Promise<void> {
  await requireRole(ctx.db, ctx.actor, projectId, 'executor')
  await ctx.db.transaction(async (tx) => {
    const { a, step } = await lockStep(tx, ctx, projectId, stepId)
    if (step.status !== 'RECONCILE') throw new AppError('INVALID_STATE', 'この工程は、結果の確認を必要としていません。画面を読み込み直してください')
    const [sub] = await tx.select().from(stepSubmission).where(eq(stepSubmission.stepExecutionId, stepId)).orderBy(desc(stepSubmission.submissionNo)).limit(1)
    if (input.result === 'done') {
      const [contract] = sub?.contractId ? await tx.select({ outputSchema: operationContract.outputSchema }).from(operationContract).where(eq(operationContract.id, sub.contractId)) : []
      const fields = inputFields(contract?.outputSchema)
      // 配列の中の項目（items.0.code）は、契約の一覧に出ない
      const inContract = (p: string): boolean => fields.some((f) => f.path === p || (f.schema.type === 'array' && p.startsWith(`${f.path}.`)))
      const needed = neededOutputs(a.def, step.stepPath)
      const issues = [
        ...Object.keys(input.output).filter((p) => !inContract(p) && !needed.includes(p)).map((p) => ({ path: `output.${p}`, message: 'この操作の出力にない項目です' })),
        ...needed.filter((p) => inContract(p) && !Object.hasOwn(input.output, p)).map((p) => ({ path: `output.${p}`, message: '後の工程か検証で使うため、入力してください' })),
      ]
      if (issues.length > 0) throw new AppError('VALIDATION_FAILED', '確認した結果に不足があります', { issues })
      await a.complete(step, { type: 'reconciledDone' }, nest(Object.fromEntries(Object.entries(input.output).map(([p, v]) => [p, typed(v, typeAt(contract?.outputSchema, p))]))))
    } else if (input.result === 'notExecuted') {
      await a.change(step, { type: 'reconciledNotExecuted' })
    } else {
      await a.change(step, { type: 'reconcileFailed' }, { error: { message: `実行されたか確認できませんでした: ${await a.mask(input.comment)}` }, verdict: 'ERROR' })
    }
    const outcome = { done: 'reconciled_done', notExecuted: 'reconciled_not_executed', unknown: 'unknown' } as const
    await tx.update(stepSubmission).set({ outcome: outcome[input.result], reconciliation: await a.mask(input), reconciledBy: ctx.actor.userId, settledAt: new Date() }).where(eq(stepSubmission.requestId, sub!.requestId))
    await a.commit()
    await audit(tx, ctx.actor, { action: 'run.reconcile', projectId, targetType: 'step_execution', targetId: stepId, detail: { result: input.result } })
  })
}

/** エラーになった工程だけをやり直す。更新された可能性があるときは、未登録だと確かめたことを求める */
export async function retryStep(ctx: Ctx, projectId: string, stepId: string, input: { confirmedNotExecuted: boolean }): Promise<void> {
  await requireRole(ctx.db, ctx.actor, projectId, 'executor')
  if (ctx.actor.token && input.confirmedNotExecuted) throw new AppError('FORBIDDEN', '未登録であることの確認は、人が画面から行ってください')
  await ctx.db.transaction(async (tx) => {
    const { a, step } = await lockStep(tx, ctx, projectId, stepId)
    if (step.status !== 'ERROR' || a.row.intent === 'CANCEL') throw new AppError('INVALID_STATE', 'やり直せるのは、エラーになった工程だけです')
    if (a.row.intent === 'PAUSE' && !a.row.finishedAt) throw new AppError('INVALID_STATE', '中断しています。再開してから、やり直してください')
    // 中断の途中でエラーになって終わった。やり直しは、続きを進める指示でもある
    a.row.intent = 'RUN'
    if (a.row.restoredAt && !input.confirmedNotExecuted) throw invalid('confirmedNotExecuted', 'バックアップから復元した実行です。この実行の全ての工程について、復元した時点の後に登録されたデータがないことを、業務画面で確かめてください')
    a.row.restoredAt = null
    if (step.outcomeUncertain && !input.confirmedNotExecuted) throw invalid('confirmedNotExecuted', '業務データが更新された可能性があります。未登録であることを確かめてください')
    // lockStep が実行をロックした後に調べる。同時に始まった新しい実行も見つかる
    const { rows: newer } = await tx.execute(sql`
      select 1 from execution mine join execution e on e.case_id = mine.case_id and e.environment_id = mine.environment_id and e.id <> mine.id
      where mine.id = ${a.row.executionId} and ((e.created_at > mine.created_at and e.plan_item_id is not distinct from mine.plan_item_id) or exists (select 1 from execution_attempt t where t.execution_id = e.id and t.finished_at is null)) limit 1`)
    if (newer.length > 0) throw new AppError('INVALID_STATE', 'このケースには、同じ環境でのより新しい実行があります。最新の実行で操作してください')
    // 前の結果に対する手動判定を、やり直した結果に残さない
    if (a.row.manualVerdict) { await recordReview(tx, ctx.actor.userId, projectId, [a.row.id], null, '工程をやり直したため、取り消しました'); a.row.manualVerdict = null }
    await a.change(step, { type: 'retry', confirmedNotExecuted: input.confirmedNotExecuted }, { error: null, verdict: 'PENDING' })
    await a.commit()
    await audit(tx, ctx.actor, { action: 'run.retry_step', projectId, targetType: 'step_execution', targetId: stepId, detail: input })
  })
}

/** 実行操作の全体、または1つの試行を取り消す。送信済みの工程は、結果を回収してから止まる */
export async function cancel(ctx: Ctx, projectId: string, target: { batchId: string } | { attemptId: string }): Promise<{ cancelled: number }> {
  await requireRole(ctx.db, ctx.actor, projectId, 'executor')
  return ctx.db.transaction(async (tx) => {
    const one = 'attemptId' in target
    const where = one ? eq(executionAttempt.id, target.attemptId) : eq(executionAttempt.batchId, target.batchId)
    const rows = await tx.select({ id: executionAttempt.id, finishedAt: executionAttempt.finishedAt }).from(executionAttempt).where(and(eq(executionAttempt.projectId, projectId), where)).orderBy(executionAttempt.id).for('update')
    if (rows.length === 0) throw notFound()
    const active = rows.filter((r) => !r.finishedAt)
    if (active.length === 0) throw new AppError('INVALID_STATE', 'すでに終わっています')
    // 接続先で動いていない試行は件数が多いため、まとめて取り消す
    const ids = active.map((r) => r.id)
    const external = new Set((await tx.selectDistinct({ id: stepExecution.attemptId }).from(stepExecution).where(and(sql`${stepExecution.attemptId} = any(${sql.param(ids)}::uuid[])`, inArray(stepExecution.status, ['SUBMITTING', 'RUNNING'])))).map((r) => r.id))
    const idle = sql`any(${sql.param(ids.filter((id) => !external.has(id)))}::uuid[])`
    await tx.execute(sql`update step_execution set status = 'CANCELLED', outcome_uncertain = status = 'RECONCILE', reason = '利用者が取り消しました', next_check_at = null, finished_at = now(), version = version + 1 where attempt_id = ${idle} and status in ('BLOCKED', 'READY', 'WAITING', 'RECONCILE')`)
    await tx.execute(sql`
      update execution_attempt a set intent = 'CANCEL', status = 'CANCELLED', finished_at = now(), version = a.version + 1,
        verdict = coalesce((select s.verdict from step_execution s where s.attempt_id = a.id and s.verdict in ('FAIL', 'ERROR', 'REVIEW') order by array_position(array['FAIL', 'ERROR', 'REVIEW'], s.verdict::text) limit 1), 'PENDING')
      where a.id = ${idle}`)
    await tx.execute(sql`update execution e set latest_verdict = a.verdict, first_verdict = case when e.first_verdict = 'PENDING' then a.verdict else e.first_verdict end, first_judged_at = case when e.first_verdict = 'PENDING' and a.verdict <> 'PENDING' then now() else e.first_judged_at end, version = e.version + 1 from execution_attempt a where a.execution_id = e.id and a.id = ${idle}`)
    for (const id of external) {
      const a = (await Attempt.lock(tx, ctx.settings, id))!
      a.row.intent = 'CANCEL'
      await a.commit()
    }
    await audit(tx, ctx.actor, { action: 'run.cancel', projectId, targetType: one ? 'attempt' : 'batch', targetId: one ? target.attemptId : target.batchId, detail: { attempts: active.length } })
    await notify(tx, projectId)
    return { cancelled: active.length }
  })
}

/** 中断と再開。送信済みの操作は結果を回収してから止まる。待機の条件は、中断中も調べて記録する */
export async function setPaused(ctx: Ctx, projectId: string, target: { batchId: string } | { attemptId: string }, paused: boolean, confirmedRestored = false): Promise<{ changed: number }> {
  await requireRole(ctx.db, ctx.actor, projectId, 'executor')
  return ctx.db.transaction(async (tx) => {
    const one = 'attemptId' in target
    const t = executionAttempt
    const rows = await tx.select({ id: t.id, finishedAt: t.finishedAt, intent: t.intent, restoredAt: t.restoredAt }).from(t).where(and(eq(t.projectId, projectId), one ? eq(t.id, target.attemptId) : eq(t.batchId, target.batchId))).orderBy(t.id).for('update')
    if (rows.length === 0) throw notFound()
    const wanted = rows.filter((r) => !r.finishedAt && r.intent === (paused ? 'RUN' : 'PAUSE'))
    if (wanted.length === 0) throw new AppError('INVALID_STATE', paused ? '中断できる実行がありません。すでに終わったか、中断しています' : '中断している実行がありません')
    // 復元したDBは、バックアップの後に送った操作を知らない。業務画面を見た人だけが再開できる
    if (!paused && wanted.some((r) => r.restoredAt)) {
      if (ctx.actor.token) throw new AppError('FORBIDDEN', 'バックアップから復元した実行は、人が業務画面を確かめて、画面から再開してください')
      if (!confirmedRestored) throw invalid('confirmedRestored', 'バックアップから復元した実行です。復元した時点の後に送られた操作がないことを、業務画面で確かめてください')
    }
    const ids = wanted.map((r) => r.id)
    const has = (...list: string[]): SQL => sql`exists (select 1 from step_execution s where s.attempt_id = ${t.id} and s.status::text = any(${sql.param(list)}))`
    // deriveAttemptStatus と同じ。中断の間に終わった工程の続きは、再開の後に Worker が進める
    const status = paused ? sql`case when ${has('SUBMITTING', 'RUNNING')} then 'PAUSING' else 'PAUSED' end`
      : sql`case when ${has('RECONCILE')} then 'RECONCILE' when ${has('SUBMITTING', 'RUNNING')} then 'RUNNING'
          when ${has('READY')} then case when ${has('WAITING', 'COMPLETED', 'ERROR', 'SKIPPED')} then 'RUNNING' else 'READY' end when ${has('WAITING')} then 'WAITING' else 'READY' end`
    await tx.update(t).set({ intent: paused ? 'PAUSE' : 'RUN', ...(!paused && { restoredAt: null }), status: sql`(${status})::attempt_status`, version: sql`${t.version} + 1` }).where(sql`${t.id} = any(${sql.param(ids)}::uuid[])`)
    if (!paused) await kick(tx, ctx, ids)
    await audit(tx, ctx.actor, { action: paused ? 'run.pause' : 'run.resume', projectId, targetType: one ? 'attempt' : 'batch', targetId: one ? target.attemptId : target.batchId, detail: { attempts: wanted.length, ...(confirmedRestored && { confirmedRestored }) } })
    await notify(tx, projectId)
    return { changed: wanted.length }
  })
}

/** 再開した試行を、もう一度Workerへ渡す。中断の間に終わった工程の続きを進めるため、起動できる工程がない試行も1つは渡す */
async function kick(tx: Tx, { settings }: Ctx, attemptIds: string[]): Promise<void> {
  const mine = sql`any(${sql.param(attemptIds)}::uuid[])`
  await rouse(tx, settings, sql`s.attempt_id = ${mine} and ((s.status = 'READY' and ${held}) or s.id in (select distinct on (x.attempt_id) x.id from step_execution x where x.attempt_id = ${mine} and x.status in ('BLOCKED', 'WAITING') order by x.attempt_id, x.id))`)
  const endpoints = await tx.selectDistinct({ id: stepExecution.endpointId }).from(stepExecution).where(sql`${stepExecution.attemptId} = ${mine} and ${stepExecution.status} = 'READY' and ${stepExecution.endpointId} is not null`)
  for (const { id } of endpoints) await wake(tx, settings, id!)
}

/** 人が確かめる条件を確定する。ほかの条件が残っていれば、続けて待つ */
export async function confirmWait(ctx: Ctx, projectId: string, conditionId: string, input: { result: 'ok' | 'ng'; comment: string }): Promise<void> {
  await requireRole(ctx.db, ctx.actor, projectId, 'executor')
  await ctx.db.transaction(async (tx) => {
    const [found] = await tx.select({ stepId: waitCondition.stepExecutionId }).from(waitCondition).innerJoin(stepExecution, eq(stepExecution.id, waitCondition.stepExecutionId)).where(and(eq(waitCondition.id, conditionId), eq(stepExecution.projectId, projectId)))
    if (!found) throw notFound()
    const { a, step } = await lockStep(tx, ctx, projectId, found.stepId)
    const rows = await loadWaits(tx, step.id)
    const row = rows.find((r) => r.id === conditionId)
    if (!row) throw notFound()
    if (row.kind !== 'manual' || step.status !== 'WAITING' || row.satisfiedAt) throw new AppError('INVALID_STATE', 'この確認は、すでに終わっているか、取り消されています。画面を読み込み直してください')
    const def = a.definition(step) as StepDef & { kind: 'wait' | 'manual' }
    if (!input.comment && (input.result === 'ng' || (def.kind === 'manual' && def.requireComment))) throw invalid('comment', '確認した内容を入力してください')
    const evidence: Evidence = { message: input.result === 'ok' ? '確認しました' : '問題があります', result: input.result, comment: await a.mask(input.comment) }
    Object.assign(row, { lastEvidence: evidence, satisfiedAt: new Date() })
    if (def.kind === 'wait' && input.result === 'ng') {
      // 条件が成り立たないと人が判断した。待ち続けても進まない
      await tx.update(waitCondition).set({ lastEvidence: evidence, lastEvaluatedAt: new Date() }).where(eq(waitCondition.id, row.id))
      await a.change(step, { type: 'waitFailed' }, { error: { message: `確認の結果、問題がありました: ${evidence.comment}` }, verdict: 'ERROR' })
    } else {
      await tx.update(waitCondition).set({ satisfiedAt: row.satisfiedAt, satisfiedBy: ctx.actor.userId, lastEvidence: evidence, lastEvaluatedAt: row.satisfiedAt }).where(eq(waitCondition.id, row.id))
      if (waitMet(conditionOf(def), rows.map((r) => !!r.satisfiedAt))) await finishWait(a, step, def, rows)
      else a.due.add(step.id)
    }
    await a.commit()
    await audit(tx, ctx.actor, { action: 'run.confirm_wait', projectId, targetType: 'step_execution', targetId: step.id, detail: { result: input.result } })
  })
}

/** 予定の業務日付を過ぎた工程を、現在の業務日付で続ける。同じ日に予定していた残りの工程も動かす */
export async function acceptDate(ctx: Ctx, projectId: string, stepId: string, input: { comment: string }): Promise<void> {
  await requireRole(ctx.db, ctx.actor, projectId, 'executor')
  await ctx.db.transaction(async (tx) => {
    const { a, step } = await lockStep(tx, ctx, projectId, stepId)
    const [from, to] = [step.expectedBusinessDate, step.observedBusinessDate]
    if (step.status !== 'READY' || !from || !to || to <= from) throw new AppError('INVALID_STATE', 'この工程は、業務日付を過ぎた状態ではありません。画面を読み込み直してください')
    for (const s of a.steps) {
      if ((s.status !== 'READY' && s.status !== 'BLOCKED') || !s.expectedBusinessDate || s.expectedBusinessDate >= to) continue
      await tx.update(stepExecution).set({ expectedBusinessDate: to, observedBusinessDate: null, ...(s.status === 'READY' && { nextCheckAt: seconds(60), reason: null }) }).where(eq(stepExecution.id, s.id))
      s.expectedBusinessDate = to
      s.observedBusinessDate = null
      if (s.status === 'READY') a.due.add(s.id)
    }
    await a.commit()
    await audit(tx, ctx.actor, { action: 'run.accept_date', projectId, targetType: 'step_execution', targetId: stepId, detail: { from, to, comment: input.comment } })
  })
}

// ---- 対応が必要なこと ----

export type Attention = {
  kind: 'reconcile' | 'manual' | 'overdue' | 'date_passed'; attemptId: string; stepId: string; caseId: string; specId: string; specKind: string
  specName: string; caseCode: string; caseName: string; environmentName: string; stepPath: string; stepName: string; message: string | null; since: Date; requestedBy: string
}
/** 固定した手順から、工程の名前を引く。絞り込んだ後の行にだけ使う */
const stepName = sql`coalesce((select x->>'name' from asset_revision r, jsonb_array_elements(r.content->'steps') x where r.id = q."specRevisionId" and x->>'key' = q."stepPath"), q."stepPath") as "stepName"`
/** 人が動かないと進まないもの。最新の試行だけを対象にする */
export async function listAttention({ db, actor }: Ctx, projectId: string, limit: number): Promise<{ items: Attention[]; total: number }> {
  await requireRole(db, actor, projectId, 'viewer')
  const { rows } = await db.execute<Omit<Attention, 'since'> & { since: string; total: number; specRevisionId: string }>(sql`
    select q.*, ${stepName} from (select a.spec_revision_id as "specRevisionId", x.kind, a.id as "attemptId", s.id as "stepId", c.id as "caseId", t.id as "specId", t.kind as "specKind", t.name as "specName", c.code as "caseCode", c.name as "caseName", n.name as "environmentName",
      s.step_path as "stepPath", coalesce(x.message, s.reason) as message, x.since, u.display_name as "requestedBy", count(*) over ()::int as total
    from execution_attempt a join step_execution s on s.attempt_id = a.id join execution e on e.id = a.execution_id and e.attempt_count = a.attempt_no
      join test_case c on c.id = e.case_id join test_spec t on t.id = c.spec_id join environment n on n.id = e.environment_id join app_user u on u.id = a.requested_by
    cross join lateral (
      select 'reconcile' as kind, null::text as message, s.started_at as since where s.status = 'RECONCILE'
      union all select 'date_passed', null, coalesce(s.planned_at, a.created_at) where s.status = 'READY' and s.observed_business_date > s.expected_business_date
      union all (select case when w.deadline_at < now() then 'overdue' else 'manual' end, case when w.kind = 'manual' then w.config->>'label' end, coalesce(s.started_at, a.created_at)
        from wait_condition w where s.status = 'WAITING' and w.step_execution_id = s.id and w.satisfied_at is null and (w.deadline_at < now() or w.kind = 'manual') order by (w.kind = 'manual') desc limit 1)) x
    where a.project_id = ${projectId} and a.finished_at is null and a.intent <> 'CANCEL'
    order by array_position(array['reconcile', 'overdue', 'date_passed', 'manual'], x.kind), x.since limit ${limit}) q`)
  return { items: rows.map(({ total: _, specRevisionId: _r, ...r }) => ({ ...r, since: new Date(r.since) })), total: rows[0]?.total ?? 0 }
}

export type OpenScenario = {
  attemptId: string; stepId: string; caseId: string; specId: string; specName: string; caseCode: string; caseName: string; environmentName: string; status: AttemptStatus
  stepName: string; stepStatus: StepStatus; message: string | null; businessDate: string | null; plannedAt: Date | null; requestedBy: string
}
/** 終わっていないシナリオと、いまの工程。予定の早い順に並べる */
export async function listOpenScenarios({ db, actor }: Ctx, projectId: string, limit: number): Promise<{ items: OpenScenario[]; total: number }> {
  await requireRole(db, actor, projectId, 'viewer')
  const { rows } = await db.execute<Omit<OpenScenario, 'plannedAt'> & { plannedAt: string | null; total: number; specRevisionId: string; stepPath: string }>(sql`
    select q.*, ${stepName} from (
      select a.spec_revision_id as "specRevisionId", a.id as "attemptId", s.id as "stepId", s.step_path as "stepPath", c.id as "caseId", t.id as "specId", t.name as "specName", c.code as "caseCode", c.name as "caseName", n.name as "environmentName", a.status,
        s.status as "stepStatus", s.reason as message, s.expected_business_date::text as "businessDate", s.planned_at as "plannedAt", u.display_name as "requestedBy", count(*) over ()::int as total
      from execution_attempt a join execution e on e.id = a.execution_id join test_case c on c.id = e.case_id join test_spec t on t.id = c.spec_id and t.kind = 'scenario' join environment n on n.id = e.environment_id join app_user u on u.id = a.requested_by
      cross join lateral (
        select * from step_execution x where x.attempt_id = a.id and x.status not in ('COMPLETED', 'SKIPPED', 'CANCELLED')
        order by array_position(array['RECONCILE', 'WAITING', 'SUBMITTING', 'RUNNING', 'READY']::text[], x.status::text) nulls last, x.planned_at nulls last limit 1) s
      where a.project_id = ${projectId} and a.finished_at is null
      order by s.planned_at nulls first, a.queue_no limit ${limit}) q`)
  return { items: rows.map(({ total: _, specRevisionId: _r, stepPath: _p, ...r }) => ({ ...r, plannedAt: r.plannedAt ? new Date(r.plannedAt) : null })), total: rows[0]?.total ?? 0 }
}
