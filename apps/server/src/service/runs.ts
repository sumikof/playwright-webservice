import { type AttemptStatus, type Definition, edgesOf, type ProjectRole, type StepStatus, type Values, type Verdict } from '@pws/shared'
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { appUser, artifact, assertionResult, assetRevision, attemptAsset, environment, execution, executionAttempt, operationContract, runBatch, runVariable, stepExecution, stepSubmission, testCase, testSpec } from '../db/schema/index.js'
import { contentHash } from '../engine/contract.js'
import { Attempt, nest, notify, seconds, wake } from '../run/attempt.js'
import { MASK } from '../verify/evaluate.js'
import { inputFields } from '../verify/input.js'
import { referencedAssets } from '../verify/scope.js'
import { type CaseFilter, selectCaseStates } from './cases.js'
import { audit, type Ctx, requireRole, type Tx } from './context.js'
import { AppError, invalid, notFound } from './errors.js'
import { once } from './idempotency.js'
import { checkCase, checkSetup, type Finding, loadAssets, loadTargets, pickEnv } from './preflight.js'
import { freeze, lockRevisions } from './revisions.js'
import { definitionHash, loadExpanded, lockProcedures } from './specs.js'

export interface StartInput {
  specId: string
  environmentId: string
  caseIds?: string[] | undefined
  /** 条件で選ぶときは、画面に示した件数を添える。違っていれば実行しない */
  filter?: (CaseFilter & { expectedCount: number }) | undefined
  /** true なら新しい実行として数え直す。false は同じ実行の再実行とし、初回の結果を残す */
  fresh: boolean
}
export type StartResult = { batchId: string; started: number; skipped: { id: string; reason: string }[] }

export async function startRun(ctx: Ctx, projectId: string, key: string, input: StartInput): Promise<StartResult> {
  const role = await requireRole(ctx.db, ctx.actor, projectId, 'executor')
  return ctx.db.transaction((tx) => once(tx, ctx.actor, key, { run: projectId, ...input }, () => start(tx, ctx, role, projectId, key, input)))
}

async function start(tx: Tx, { actor, settings }: Ctx, role: ProjectRole, projectId: string, key: string, input: StartInput): Promise<StartResult> {
  const { specId, environmentId } = input
  const [env] = await tx.select({ id: environment.id }).from(environment).where(and(eq(environment.projectId, projectId), eq(environment.id, environmentId), isNull(environment.archivedAt)))
  // 固定する途中で定義やケースが変わらないようにする
  const [spec] = await tx.select().from(testSpec).where(and(eq(testSpec.projectId, projectId), eq(testSpec.id, specId))).for('share')
  if (!env || !spec) throw notFound()
  if (spec.archivedAt) throw new AppError('INVALID_STATE', '保管済みのテスト仕様は実行できません')
  await lockRevisions(tx, projectId)
  await lockProcedures(tx, projectId)

  let ids = input.caseIds
  if (input.filter) {
    ids = (await selectCaseStates(tx, specId, input.filter, role)).map((c) => c.id)
    if (ids.length !== input.filter.expectedCount) throw new AppError('CONFLICT', `条件に合うケースが${input.filter.expectedCount.toLocaleString()}件から${ids.length.toLocaleString()}件に変わりました。対象を確かめてください`)
  }
  if (!ids || ids.length === 0) throw invalid('caseIds', '実行するケースがありません')
  const cases = await tx
    .select({ id: testCase.id, values: testCase.values, hash: testCase.contentHash })
    .from(testCase)
    .where(and(eq(testCase.projectId, projectId), eq(testCase.specId, specId), isNull(testCase.deletedAt), sql`${testCase.id} = any(${sql.param(ids)}::uuid[])`))
    .orderBy(asc(testCase.position), asc(testCase.id))
    .for('share')
  if (cases.length !== new Set(ids).size) throw notFound()

  const { definition: def, issues } = await loadExpanded(tx, projectId, specId)
  const [targets, assets] = [await loadTargets(tx, projectId, environmentId, def), await loadAssets(tx, projectId, environmentId)]
  const errors = (list: Finding[]): string[] => list.filter((f) => f.level === 'error').map((f) => f.message)
  const setup = errors(checkSetup(def, targets, issues))
  if (setup.length > 0) throw new AppError('VALIDATION_FAILED', `実行できません。${setup.join('。')}`)

  // 工程のやり直しと同時に始めて、同じケースを二重に動かさないようにする
  await tx.execute(sql`select id from execution where environment_id = ${environmentId} and case_id = any(${sql.param(ids)}::uuid[]) order by id for update`)
  // 環境が違う結果は、別の実行として扱う
  const previous = new Map((await tx.execute<{ case_id: string; id: string; attempt_count: number; active: boolean }>(sql`
    select distinct on (e.case_id) e.case_id, e.id, e.attempt_count, exists (select 1 from execution_attempt a where a.execution_id = e.id and a.finished_at is null) as active
    from execution e where e.environment_id = ${environmentId} and e.case_id = any(${sql.param(ids)}::uuid[]) order by e.case_id, e.created_at desc`)).rows.map((r) => [r.case_id, r]))
  const skipped: StartResult['skipped'] = []
  const runnable = cases.filter((c) => {
    const reason = previous.get(c.id)?.active ? '実行中です' : errors(checkCase(def, targets, assets, c.values)).join('。')
    if (reason) skipped.push({ id: c.id, reason })
    return !reason
  })
  if (runnable.length === 0) throw new AppError('VALIDATION_FAILED', `実行できるケースがありません。${skipped[0]!.reason}`, { issues: skipped.slice(0, 100).map((s) => ({ path: s.id, message: s.reason })) })

  const { userId } = actor
  const specRevisionId = (await freeze(tx, projectId, userId, 'spec', [{ assetId: specId, hash: definitionHash(def), content: def }])).get(specId)!
  const caseRevisions = await freeze(tx, projectId, userId, 'case', runnable.map((c) => ({ assetId: c.id, hash: c.hash, content: { values: c.values } })))
  const used = referencedAssets([def, ...runnable.map((c) => c.values)], assets)
  const usedEnv = pickEnv(assets.env, used.env)
  const setIds = await tx.execute<{ id: string; code: string }>(sql`select id, code from shared_data_set where project_id = ${projectId} and archived_at is null and code = any(${sql.param([...used.shared])}::text[])`)
  const frozenAssets = [
    ...(await freeze(tx, projectId, userId, 'shared_data', setIds.rows.map((s) => ({ assetId: s.id, content: { code: s.code, ...assets.shared[s.code]! }, hash: contentHash({ code: s.code, ...assets.shared[s.code]! }) })))).values(),
    ...(used.env.size > 0 ? (await freeze(tx, projectId, userId, 'environment', [{ assetId: environmentId, content: usedEnv, hash: contentHash(usedEnv) }])).values() : []),
  ]

  const [batch] = await tx.insert(runBatch).values({ projectId, environmentId, requestedBy: userId, idempotencyKey: `${userId}:${key}` }).returning({ id: runBatch.id })
  const batchId = batch!.id
  const rerun = input.fresh ? [] : runnable.filter((c) => previous.has(c.id))
  const executions = new Map(rerun.map((c) => { const p = previous.get(c.id)!; return [c.id, { id: p.id, no: p.attempt_count + 1 }] }))
  for (const chunk of chunks(runnable.filter((c) => !executions.has(c.id)))) {
    const rows = await tx.insert(execution).values(chunk.map((c) => ({ projectId, caseId: c.id, environmentId, attemptCount: 1 }))).returning({ id: execution.id, caseId: execution.caseId })
    for (const r of rows) executions.set(r.caseId, { id: r.id, no: 1 })
  }
  if (rerun.length > 0) await tx.update(execution).set({ attemptCount: sql`${execution.attemptCount} + 1`, version: sql`${execution.version} + 1` }).where(sql`${execution.id} = any(${sql.param(rerun.map((c) => executions.get(c.id)!.id))}::uuid[])`)

  // 前工程のない工程だけを起動可能にする。自システム内で終わる工程も、件数が多いと時間がかかるため Worker が進める
  const edges = edgesOf(def.steps)
  const entries = new Set(def.steps.filter((s) => edges.get(s.key)!.length === 0).map((s) => s.key))
  const local = new Set(def.steps.filter((s) => entries.has(s.key) && s.kind !== 'operation').map((s) => s.key))
  for (const chunk of chunks(runnable)) {
    const attempts = await tx.insert(executionAttempt).values(chunk.map((c) => {
      const e = executions.get(c.id)!
      return { projectId, batchId, executionId: e.id, attemptNo: e.no, requestedBy: userId, specRevisionId, caseRevisionId: caseRevisions.get(c.id)! }
    })).returning({ id: executionAttempt.id })
    const steps = attempts.flatMap((a) => def.steps.map((s) => {
      const target = s.kind === 'operation' ? targets.get(s.operationId)! : undefined
      return {
        projectId, attemptId: a.id, stepPath: s.key, kind: s.kind, endpointId: target?.endpoint!.id, sideEffect: target?.sideEffect ?? 'read',
        status: entries.has(s.key) ? 'READY' as const : 'BLOCKED' as const,
        // 操作の工程は wake が渡す。それ以外はジョブが失われても掃引が拾えるよう、期限を付ける
        nextCheckAt: local.has(s.key) ? seconds(60) : null,
      }
    }))
    for (const part of chunks(steps)) {
      const saved = await tx.insert(stepExecution).values(part).returning({ id: stepExecution.id, path: stepExecution.stepPath })
      if (local.size > 0) await settings.enqueue(tx, saved.filter((s) => local.has(s.path)).map((s) => s.id))
    }
    const links = attempts.flatMap((a) => frozenAssets.map((revisionId) => ({ projectId, attemptId: a.id, revisionId })))
    for (const part of chunks(links)) await tx.insert(attemptAsset).values(part)
  }
  for (const id of new Set(def.steps.flatMap((s) => (entries.has(s.key) && s.kind === 'operation' ? [targets.get(s.operationId)!.endpoint!.id] : [])))) await wake(tx, settings, id)
  await audit(tx, actor, { action: 'run.start', projectId, targetType: 'batch', targetId: batchId, detail: { specId, environmentId, cases: runnable.length, skipped: skipped.length } })
  await notify(tx, projectId)
  return { batchId, started: runnable.length, skipped }
}

const chunks = <T>(list: readonly T[], size = 2000): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size))

// ---- 進捗と一覧 ----

export type BatchView = {
  id: string; /** 1回の実行操作の対象は、1つのテスト仕様のケース */ specId: string; specName: string; environmentName: string; requestedBy: string; createdAt: Date
  total: number; finished: number; needsAttention: number; verdicts: Partial<Record<Verdict, number>>
}
export async function listBatches({ db, actor }: Ctx, projectId: string, q: { specId?: string | undefined; id?: string | undefined; limit: number }): Promise<BatchView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  const { rows } = await db.execute<Omit<BatchView, 'createdAt'> & { createdAt: string }>(sql`
    select b.id, s.id as "specId", s.name as "specName", e.name as "environmentName", u.display_name as "requestedBy", b.created_at as "createdAt", t.total, t.finished, t.attention as "needsAttention", t.verdicts
    from run_batch b join environment e on e.id = b.environment_id join app_user u on u.id = b.requested_by
    join lateral (select c.spec_id from execution_attempt a join execution x on x.id = a.execution_id join test_case c on c.id = x.case_id where a.batch_id = b.id limit 1) k on true
    join test_spec s on s.id = k.spec_id
    cross join lateral (
      select coalesce(sum(n), 0)::int as total, coalesce(sum(n) filter (where done), 0)::int as finished, coalesce(sum(n) filter (where attention), 0)::int as attention,
        coalesce(jsonb_object_agg(verdict, n) filter (where done), '{}') as verdicts
      from (select a.verdict, a.finished_at is not null as done, a.status = 'RECONCILE' as attention, count(*)::int as n from execution_attempt a where a.batch_id = b.id group by 1, 2, 3) g) t
    where b.project_id = ${projectId}
      ${q.id ? sql`and b.id = ${q.id}` : sql``}
      ${q.specId ? sql`and k.spec_id = ${q.specId}` : sql``}
    order by b.created_at desc limit ${q.limit}`)
  return rows.map((r) => ({ ...r, createdAt: new Date(r.createdAt) }))
}

export type BatchAttempt = { id: string; caseId: string; caseCode: string; caseName: string; attemptNo: number; status: AttemptStatus; verdict: Verdict; startedAt: Date | null; finishedAt: Date | null }
/** 1回の実行操作で動かした試行 */
export async function listBatchAttempts({ db, actor }: Ctx, projectId: string, batchId: string): Promise<BatchAttempt[]> {
  await requireRole(db, actor, projectId, 'viewer')
  const [batch] = await db.select({ id: runBatch.id }).from(runBatch).where(and(eq(runBatch.projectId, projectId), eq(runBatch.id, batchId)))
  if (!batch) throw notFound()
  return db
    .select({ id: executionAttempt.id, caseId: execution.caseId, caseCode: testCase.code, caseName: testCase.name, attemptNo: executionAttempt.attemptNo, status: executionAttempt.status, verdict: executionAttempt.verdict, startedAt: executionAttempt.startedAt, finishedAt: executionAttempt.finishedAt })
    .from(executionAttempt)
    .innerJoin(execution, eq(execution.id, executionAttempt.executionId))
    .innerJoin(testCase, eq(testCase.id, execution.caseId))
    .where(eq(executionAttempt.batchId, batchId))
    .orderBy(asc(executionAttempt.queueNo))
}

export type AttemptSummary = { id: string; attemptNo: number; status: AttemptStatus; verdict: Verdict; startedAt: Date | null; finishedAt: Date | null; requestedBy: string; environmentName: string }
/** ケースの試行の履歴。新しい順 */
export async function listAttempts({ db, actor }: Ctx, projectId: string, caseId: string): Promise<AttemptSummary[]> {
  await requireRole(db, actor, projectId, 'viewer')
  return db
    .select({
      id: executionAttempt.id, attemptNo: executionAttempt.attemptNo, status: executionAttempt.status, verdict: executionAttempt.verdict, startedAt: executionAttempt.startedAt,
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
  input: unknown; output: unknown; error: { message: string; at?: string } | null; startedAt: Date | null; finishedAt: Date | null
  submissions: { requestId: string; externalRunId: string | null; outcome: string; submittedAt: Date; settledAt: Date | null; apiBaseUrl: string; reconciliation: unknown; reconciledBy: string | null }[]
  externalSteps: unknown
  assertions: { name: string; rule: unknown; expected: unknown; actual: unknown; verdict: Verdict; reason: string }[]
  /** 結果を確定するとき、後の工程と検証のために入力が必要な項目 */
  neededOutputs: string[]
  artifacts: { id: string; kind: string; name: string; status: string; statusReason: string | null; contentType: string | null; sizeBytes: number | null; restricted: boolean }[]
}
export interface AttemptView {
  id: string; caseId: string; attemptNo: number; status: AttemptStatus; verdict: Verdict; startedAt: Date | null; finishedAt: Date | null; environmentName: string; requestedBy: string
  isLatest: boolean; caseRevision: number; specRevision: number; values: Values; columns: Definition['columns']; steps: StepView[]; variables: { name: string; value: unknown }[]
}

export async function getAttempt({ db, actor }: Ctx, projectId: string, id: string): Promise<AttemptView> {
  await requireRole(db, actor, projectId, 'viewer')
  const [specRev, caseRev] = [alias(assetRevision, 'spec_rev'), alias(assetRevision, 'case_rev')]
  const [row] = await db
    .select({ a: executionAttempt, e: execution, env: environment.name, by: appUser.displayName, spec: { no: specRev.revision, content: specRev.content }, case: { no: caseRev.revision, content: caseRev.content } })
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
  const [submissions, assertions, artifacts, variables] = await Promise.all([
    db.select({ s: stepSubmission, by: appUser.displayName }).from(stepSubmission).leftJoin(appUser, eq(appUser.id, stepSubmission.reconciledBy)).where(inArray(stepSubmission.stepExecutionId, stepIds)).orderBy(asc(stepSubmission.submissionNo)),
    db.select().from(assertionResult).where(inArray(assertionResult.stepExecutionId, stepIds)),
    db.select().from(artifact).where(inArray(artifact.stepExecutionId, stepIds)).orderBy(asc(artifact.kind), asc(artifact.name)),
    db.select().from(runVariable).where(eq(runVariable.attemptId, id)),
  ])
  return {
    id, caseId: row.e.caseId, attemptNo: row.a.attemptNo, status: row.a.status, verdict: row.a.verdict, startedAt: row.a.startedAt, finishedAt: row.a.finishedAt, environmentName: row.env, requestedBy: row.by,
    isLatest: row.a.attemptNo === row.e.attemptCount, caseRevision: row.case.no, specRevision: row.spec.no, columns: def.columns, values: Object.fromEntries(Object.entries((row.case.content as { values: Values }).values).map(([k, v]) => [k, def.columns.find((c) => c.key === k)?.sensitive ? { k: 'text', v: MASK } : v])),
    variables: variables.map((v) => ({ name: v.name, value: v.value })),
    steps: def.steps.map((d) => {
      const s = steps.find((x) => x.stepPath === d.key)!
      const subs = submissions.filter((x) => x.s.stepExecutionId === s.id)
      const names = d.assertions.map((a) => a.name)
      return {
        id: s.id, key: d.key, name: d.name, kind: d.kind, status: s.status, verdict: s.verdict, reason: s.reason, outcomeUncertain: s.outcomeUncertain, sideEffect: s.sideEffect,
        input: s.input, output: s.output, error: s.error as StepView['error'], startedAt: s.startedAt, finishedAt: s.finishedAt, externalSteps: subs.at(-1)?.s.externalSteps ?? null,
        submissions: subs.map(({ s: x, by }) => ({ requestId: x.requestId, externalRunId: x.externalRunId, outcome: x.outcome, submittedAt: x.submittedAt, settledAt: x.settledAt, apiBaseUrl: x.apiBaseUrl, reconciliation: x.reconciliation, reconciledBy: by })),
        assertions: assertions.filter((a) => a.stepExecutionId === s.id).sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name)).map(({ name, rule, expected, actual, verdict, reason }) => ({ name, rule, expected, actual, verdict, reason })),
        neededOutputs: s.status === 'RECONCILE' ? neededOutputs(def, d.key) : [],
        artifacts: artifacts.filter((a) => a.stepExecutionId === s.id).map(({ id, kind, name, status, statusReason, contentType, sizeBytes, restricted }) => ({ id, kind, name, status, statusReason, contentType, sizeBytes, restricted })),
      }
    }),
  }
}

const neededOutputs = (def: Definition, key: string): string[] => {
  const found = [...JSON.stringify(def.steps).matchAll(/"path":"steps\.([\w/-]+)\.([^"]+)"/g)]
  return [...new Set(found.filter((m) => m[1] === key).map((m) => m[2]!))]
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
  await ctx.db.transaction(async (tx) => {
    const { a, step } = await lockStep(tx, ctx, projectId, stepId)
    if (step.status !== 'ERROR' || a.row.intent !== 'RUN') throw new AppError('INVALID_STATE', 'やり直せるのは、エラーになった工程だけです')
    if (step.outcomeUncertain && !input.confirmedNotExecuted) throw invalid('confirmedNotExecuted', '業務データが更新された可能性があります。未登録であることを確かめてください')
    // lockStep が実行をロックした後に調べる。同時に始まった新しい実行も見つかる
    const { rows: newer } = await tx.execute(sql`
      select 1 from execution mine join execution e on e.case_id = mine.case_id and e.environment_id = mine.environment_id and e.id <> mine.id
      where mine.id = ${a.row.executionId} and (e.created_at > mine.created_at or exists (select 1 from execution_attempt t where t.execution_id = e.id and t.finished_at is null)) limit 1`)
    if (newer.length > 0) throw new AppError('INVALID_STATE', 'このケースには、同じ環境でのより新しい実行があります。最新の実行で操作してください')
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
    const rows = await tx.select({ id: executionAttempt.id, status: executionAttempt.status, finishedAt: executionAttempt.finishedAt }).from(executionAttempt).where(and(eq(executionAttempt.projectId, projectId), where)).orderBy(executionAttempt.id).for('update')
    if (rows.length === 0) throw notFound()
    const active = rows.filter((r) => !r.finishedAt)
    if (active.length === 0) throw new AppError('INVALID_STATE', 'すでに終わっています')
    // まだ何も送っていない試行は件数が多いため、まとめて取り消す
    const untouched = active.filter((r) => r.status === 'READY').map((r) => r.id)
    if (untouched.length > 0) {
      await tx.execute(sql`update step_execution set status = 'CANCELLED', reason = '利用者が取り消しました', next_check_at = null, finished_at = now(), version = version + 1 where attempt_id = any(${sql.param(untouched)}::uuid[])`)
      await tx.execute(sql`update execution_attempt set intent = 'CANCEL', status = 'CANCELLED', finished_at = now(), version = version + 1 where id = any(${sql.param(untouched)}::uuid[])`)
      await tx.execute(sql`update execution e set latest_verdict = 'PENDING', version = e.version + 1 from execution_attempt a where a.execution_id = e.id and a.id = any(${sql.param(untouched)}::uuid[])`)
    }
    for (const { id } of active.filter((r) => r.status !== 'READY')) {
      const a = (await Attempt.lock(tx, ctx.settings, id))!
      a.row.intent = 'CANCEL'
      await a.commit()
    }
    await audit(tx, ctx.actor, { action: 'run.cancel', projectId, targetType: one ? 'attempt' : 'batch', targetId: one ? target.attemptId : target.batchId, detail: { attempts: active.length } })
    await notify(tx, projectId)
    return { cancelled: active.length }
  })
}
