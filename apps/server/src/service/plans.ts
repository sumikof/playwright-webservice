import { type Definition, type Values, type Verdict } from '@pws/shared'
import { and, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm'
import { assetRevision, planAsset, planItem, testPlan } from '../db/schema/index.js'
import { referencedAssets } from '../verify/scope.js'
import { audit, type Ctx, type Queryable, requireRole, type Tx } from './context.js'
import { type DatePlan, lastUsedDay, planDates, refreshBusinessDate } from './dates.js'
import { requireEnvironment } from './environments.js'
import { AppError, conflict, invalid, notFound, uniqueOr } from './errors.js'
import { once } from './idempotency.js'
import { type Assets, checkSetup, loadAssets, loadTargets } from './preflight.js'
import { freeze, lockRevisions } from './revisions.js'
import { freezeAssets, type Planned, start, type StartResult } from './runs.js'
import { definitionHash, loadExpanded, lockProcedures } from './specs.js'
import { operationsIn } from './steps.js'

export type PlanStatus = 'draft' | 'active' | 'closed'
export type PlanView = {
  id: string; code: string; name: string; environmentId: string; environmentName: string; targetBuild: string | null; status: PlanStatus; startsOn: string | null; endsOn: string | null; version: number
  /** 対象の数と、まだ版を固定していない数、固定した後に内容が変わった数 */
  items: number; unfrozen: number; outdated: number
}
export type PlanItemView = {
  caseId: string; specId: string; specName: string; specKind: string; caseCode: string; caseName: string; frozen: boolean; outdated: boolean; deleted: boolean
  latest: Verdict; /** latest が手動判定によるもの */ manual: boolean; attemptId: string | null; status: string | null; finishedAt: Date | null
}
export interface PlanInput { code: string; name: string; environmentId: string; targetBuild: string | null; startsOn: string | null; endsOn: string | null }

const OUTDATED = sql`(cr.content_hash <> c.content_hash or sr.content_hash <> s.content_hash or c.deleted_at is not null)`
const ITEMS = sql`plan_item i join test_case c on c.id = i.case_id join test_spec s on s.id = c.spec_id left join asset_revision cr on cr.id = i.case_revision_id left join asset_revision sr on sr.id = i.spec_revision_id`

export async function listPlans({ db, actor }: Ctx, projectId: string, id?: string): Promise<PlanView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  const { rows } = await db.execute<PlanView>(sql`
    select p.id, p.code, p.name, p.environment_id as "environmentId", e.name as "environmentName", p.target_build as "targetBuild", p.status, p.starts_on::text as "startsOn", p.ends_on::text as "endsOn", p.version, n.*
    from test_plan p join environment e on e.id = p.environment_id cross join lateral (
      select count(*)::int as items, count(*) filter (where i.case_revision_id is null)::int as unfrozen, count(*) filter (where ${OUTDATED})::int as outdated
      from ${ITEMS} where i.plan_id = p.id and i.removed_at is null) n
    where p.project_id = ${projectId} ${id ? sql`and p.id = ${id}` : sql``} order by p.status = 'closed', p.code`)
  return rows
}
export async function getPlan(ctx: Ctx, projectId: string, id: string): Promise<PlanView> {
  const [plan] = await listPlans(ctx, projectId, id)
  if (!plan) throw notFound()
  return plan
}

export async function listPlanItems(ctx: Ctx, projectId: string, id: string): Promise<PlanItemView[]> {
  await getPlan(ctx, projectId, id)
  const { rows } = await ctx.db.execute<Omit<PlanItemView, 'finishedAt'> & { finishedAt: string | null }>(sql`
    select c.id as "caseId", s.id as "specId", s.name as "specName", s.kind as "specKind", c.code as "caseCode", c.name as "caseName", i.case_revision_id is not null as frozen, coalesce(${OUTDATED}, false) as outdated, c.deleted_at is not null as deleted,
      coalesce(x.latest_verdict, 'PENDING') as latest, x.manual_verdict is not null as manual, x.attempt_id as "attemptId", x.status, x.finished_at as "finishedAt"
    from ${ITEMS} left join lateral (
      select e.latest_verdict, a.id as attempt_id, a.status, a.finished_at, a.manual_verdict from execution e join execution_attempt a on a.execution_id = e.id and a.attempt_no = e.attempt_count where e.plan_item_id = i.id order by e.created_at desc limit 1) x on true
    where i.plan_id = ${id} and i.removed_at is null order by s.code, c.position, c.id`)
  return rows.map((r) => ({ ...r, finishedAt: r.finishedAt ? new Date(r.finishedAt) : null }))
}

const checkPeriod = (p: Partial<PlanInput>): void => { if (p.startsOn && p.endsOn && p.endsOn < p.startsOn) throw invalid('endsOn', '終了日は、開始日以降にしてください') }

export async function createPlan({ db, actor }: Ctx, projectId: string, input: PlanInput): Promise<{ id: string }> {
  await requireRole(db, actor, projectId, 'designer')
  checkPeriod(input)
  return uniqueOr(db.transaction(async (tx) => {
    await requireEnvironment(tx, projectId, input.environmentId)
    const [row] = await tx.insert(testPlan).values({ projectId, ...input }).returning({ id: testPlan.id })
    await audit(tx, actor, { action: 'plan.create', projectId, targetType: 'plan', targetId: row!.id, detail: input })
    return row!
  }), 'code', '同じ計画IDがすでに使われています')
}

async function lockPlan(tx: Tx, projectId: string, id: string): Promise<typeof testPlan.$inferSelect> {
  const [plan] = await tx.select().from(testPlan).where(and(eq(testPlan.projectId, projectId), eq(testPlan.id, id))).for('update')
  if (!plan) throw notFound()
  return plan
}

export async function updatePlan({ db, actor }: Ctx, projectId: string, id: string, version: number, patch: Partial<PlanInput> & { closed?: boolean | undefined }): Promise<{ version: number }> {
  await requireRole(db, actor, projectId, 'designer')
  return uniqueOr(db.transaction(async (tx) => {
    const plan = await lockPlan(tx, projectId, id)
    if (plan.version !== version) throw conflict(plan)
    const { closed, ...fields } = patch
    checkPeriod({ ...plan, ...fields })
    if (fields.environmentId && fields.environmentId !== plan.environmentId) {
      if (plan.status !== 'draft') throw new AppError('INVALID_STATE', '開始した計画の環境は変えられません。環境別の値も固定しているためです')
      await requireEnvironment(tx, projectId, fields.environmentId)
    }
    if (closed === true && plan.status !== 'active') throw new AppError('INVALID_STATE', '終了できるのは、開始した計画だけです')
    const status = closed === undefined ? plan.status : closed ? 'closed' : plan.status === 'closed' ? 'active' : plan.status
    await tx.update(testPlan).set({ ...fields, status, version: version + 1 }).where(eq(testPlan.id, id))
    await audit(tx, actor, { action: 'plan.update', projectId, targetType: 'plan', targetId: id, detail: patch })
    return { version: version + 1 }
  }), 'code', '同じ計画IDがすでに使われています')
}

/** 対象を変える。開始した計画に加えたケースは、次に版を固定するまで実行できない */
export async function changePlanItems({ db, actor }: Ctx, projectId: string, id: string, input: { addSpecIds: string[]; addCaseIds: string[]; removeCaseIds: string[] }): Promise<{ added: number; removed: number }> {
  await requireRole(db, actor, projectId, 'designer')
  return db.transaction(async (tx) => {
    const plan = await lockPlan(tx, projectId, id)
    if (plan.status === 'closed') throw new AppError('INVALID_STATE', '終了した計画は変更できません')
    const { rows: found } = await tx.execute<{ id: string; spec_id: string }>(sql`
      select c.id, c.spec_id from test_case c join test_spec s on s.id = c.spec_id where c.project_id = ${projectId} and c.deleted_at is null and s.archived_at is null and s.kind <> 'procedure'
        and (c.id = any(${sql.param(input.addCaseIds)}::uuid[]) or c.spec_id = any(${sql.param(input.addSpecIds)}::uuid[]))`)
    const ids = new Set(found.map((f) => f.id))
    if (input.addCaseIds.some((c) => !ids.has(c))) throw invalid('addCaseIds', '追加できないケースが含まれています。削除されたか、別のプロジェクトのものです')
    const add = await tx.execute<{ id: string }>(sql`
      insert into plan_item (project_id, plan_id, case_id) select ${projectId}, ${id}, x from unnest(${sql.param([...ids])}::uuid[]) x
      on conflict (plan_id, case_id) do update set removed_at = null, spec_revision_id = null, case_revision_id = null, version = plan_item.version + 1 where plan_item.removed_at is not null returning id`)
    const remove = input.removeCaseIds.length === 0 ? [] : await tx.update(planItem).set({ removedAt: new Date(), version: sql`${planItem.version} + 1` }).where(and(eq(planItem.planId, id), isNull(planItem.removedAt), inArray(planItem.caseId, input.removeCaseIds))).returning({ id: planItem.id })
    await audit(tx, actor, { action: 'plan.change_items', projectId, targetType: 'plan', targetId: id, detail: { added: add.rows.length, removed: remove.length, specs: input.addSpecIds } })
    return { added: add.rows.length, removed: remove.length }
  })
}

/**
 * 現在の内容を、計画の版として固定する。開始のときと、改訂を取り込むときに使う。
 * 一部だけを新しくすると、共通データの版が混ざるため、いつも計画全体を固定する。
 */
export async function freezePlan({ db, actor }: Ctx, projectId: string, id: string, version: number): Promise<{ version: number; changed: number }> {
  await requireRole(db, actor, projectId, 'designer')
  return db.transaction(async (tx) => {
    const plan = await lockPlan(tx, projectId, id)
    if (plan.version !== version) throw conflict(plan)
    if (plan.status === 'closed') throw new AppError('INVALID_STATE', '終了した計画は変更できません')
    await lockRevisions(tx, projectId)
    await lockProcedures(tx, projectId)
    const { rows } = await tx.execute<{ item: string; case_id: string; spec_id: string; spec_name: string; values: Values; hash: string; deleted: boolean }>(sql`
      select i.id as item, c.id as case_id, c.spec_id, s.name as spec_name, c."values", c.content_hash as hash, (c.deleted_at is not null or s.archived_at is not null) as deleted
      from plan_item i join test_case c on c.id = i.case_id join test_spec s on s.id = c.spec_id where i.plan_id = ${id} and i.removed_at is null order by c.spec_id, c.id for share of c, s`)
    const gone = rows.filter((r) => r.deleted).map((r) => r.item)
    if (gone.length > 0) await tx.update(planItem).set({ removedAt: new Date() }).where(inArray(planItem.id, gone))
    const live = rows.filter((r) => !r.deleted)
    if (live.length === 0) throw new AppError('VALIDATION_FAILED', '対象のケースがありません。ケースを追加してください')

    const defs = new Map<string, Definition>()
    for (const r of live) {
      if (defs.has(r.spec_id)) continue
      const { definition, issues } = await loadExpanded(tx, projectId, r.spec_id)
      if (issues.length > 0) throw new AppError('VALIDATION_FAILED', `「${r.spec_name}」の手順に誤りがあります。${issues[0]!.message}`)
      defs.set(r.spec_id, definition)
    }
    const specs = await freeze(tx, projectId, actor.userId, 'spec', [...defs].map(([assetId, content]) => ({ assetId, hash: definitionHash(content), content })))
    const cases = await freeze(tx, projectId, actor.userId, 'case', live.map((r) => ({ assetId: r.case_id, hash: r.hash, content: { values: r.values } })))
    const assets = await loadAssets(tx, projectId, plan.environmentId)
    const revisions = await freezeAssets(tx, projectId, actor.userId, plan.environmentId, assets, referencedAssets([...defs.values(), ...live.map((r) => r.values)], assets))
    const updated = await tx.execute(sql`
      update plan_item i set spec_revision_id = x.spec, case_revision_id = x."case", version = i.version + 1
      from jsonb_to_recordset(${JSON.stringify(live.map((r) => ({ id: r.item, spec: specs.get(r.spec_id), case: cases.get(r.case_id) })))}::jsonb) as x(id uuid, spec uuid, "case" uuid)
      where i.id = x.id and (i.spec_revision_id, i.case_revision_id) is distinct from (x.spec, x."case")`)
    await tx.update(planAsset).set({ supersededAt: new Date() }).where(and(eq(planAsset.planId, id), isNull(planAsset.supersededAt), revisions.length > 0 ? notInArray(planAsset.revisionId, revisions) : undefined))
    if (revisions.length > 0) await tx.insert(planAsset).values(revisions.map((revisionId) => ({ projectId, planId: id, revisionId }))).onConflictDoUpdate({ target: [planAsset.planId, planAsset.revisionId], set: { supersededAt: null } })
    await tx.update(testPlan).set({ status: 'active', version: version + 1 }).where(eq(testPlan.id, id))
    await audit(tx, actor, { action: plan.status === 'draft' ? 'plan.start' : 'plan.revise', projectId, targetType: 'plan', targetId: id, detail: { cases: live.length, changed: updated.rowCount, removed: gone.length } })
    return { version: version + 1, changed: updated.rowCount ?? 0 }
  })
}

/** 固定した版を、テスト仕様ごとにまとめて読む */
async function loadPlanned(db: Queryable, planId: string, caseIds: readonly string[] | undefined): Promise<(Planned & { specId: string })[]> {
  const { rows } = await db.execute<{ item: string; case_id: string; spec_id: string; spec_rev: string; case_rev: string; content: { values: Values } }>(sql`
    select i.id as item, c.id as case_id, c.spec_id, i.spec_revision_id as spec_rev, i.case_revision_id as case_rev, r.content
    from plan_item i join test_case c on c.id = i.case_id join asset_revision r on r.id = i.case_revision_id
    where i.plan_id = ${planId} and i.removed_at is null ${caseIds ? sql`and c.id = any(${sql.param(caseIds)}::uuid[])` : sql``} order by c.position, c.id`)
  const frozen = await db.select({ id: assetRevision.id, type: assetRevision.assetType, content: assetRevision.content }).from(planAsset).innerJoin(assetRevision, eq(assetRevision.id, planAsset.revisionId)).where(and(eq(planAsset.planId, planId), isNull(planAsset.supersededAt)))
  const assets: Assets = {
    shared: Object.fromEntries(frozen.filter((f) => f.type === 'shared_data').map((f) => { const { code, ...rest } = f.content as { code: string } & Assets['shared'][string]; return [code, rest] })),
    env: (frozen.find((f) => f.type === 'environment')?.content ?? {}) as Assets['env'],
  }
  const assetRevisions = frozen.map((f) => ({ id: f.id, type: f.type, code: (f.content as { code?: string }).code ?? '' }))
  const out: (Planned & { specId: string })[] = []
  for (const [specRevisionId, list] of Map.groupBy(rows, (r) => r.spec_rev)) {
    const [spec] = await db.select({ content: assetRevision.content }).from(assetRevision).where(eq(assetRevision.id, specRevisionId))
    out.push({ specId: list[0]!.spec_id, planId, def: spec!.content as Definition, specRevisionId, assets, assetRevisions, cases: list.map((r) => ({ id: r.case_id, itemId: r.item, revisionId: r.case_rev, values: r.content.values })) })
  }
  return out
}

export interface PlanCheck {
  /** いま固定している版で実行できるケースの数 */ total: number; executed: number
  writes: { name: string; unclassified: boolean }[]; setup: { specId: string; level: 'error' | 'warning'; message: string }[]
  /** 仕様ごとの、D0 からの日付。最も長いものを返す */ dates: DatePlan | null; dated: boolean
}
/** 実行の前に、固定した版と環境を調べる */
export async function checkPlan(ctx: Ctx, projectId: string, id: string, input: { caseIds?: string[] | undefined; businessDate?: string | undefined }): Promise<PlanCheck> {
  const { db } = ctx
  await requireRole(db, ctx.actor, projectId, 'executor')
  const plan = await getPlan(ctx, projectId, id)
  const out: PlanCheck = { total: 0, executed: 0, writes: [], setup: [], dates: null, dated: false }
  const writes = new Map<string, PlanCheck['writes'][number]>()
  for (const g of await loadPlanned(db, id, input.caseIds)) {
    const values = g.cases.map((c) => c.values)
    if (!input.businessDate) await refreshBusinessDate(ctx, plan.environmentId, g.def, values, g.assets)
    const dates = await planDates(db, plan.environmentId, g.def, values, g.assets, input.businessDate)
    const targets = await loadTargets(db, projectId, plan.environmentId, operationsIn(g.def))
    for (const t of targets.values()) if (t.sideEffect !== 'read') writes.set(t.name, { name: t.name, unclassified: t.sideEffect === 'unclassified' })
    out.setup.push(...[...checkSetup(g.def, targets), ...dates.findings].map((f) => ({ specId: g.specId, level: f.level, message: f.message })))
    out.total += g.cases.length
    out.dated ||= lastUsedDay(g.def, values, g.assets) !== undefined
    if ((dates.plan?.businessDays.length ?? 0) > (out.dates?.businessDays.length ?? 0)) out.dates = dates.plan!
  }
  const { rows } = await db.execute<{ n: number }>(sql`select count(distinct i.id)::int as n from plan_item i join execution e on e.plan_item_id = i.id where i.plan_id = ${id} and i.removed_at is null ${input.caseIds ? sql`and i.case_id = any(${sql.param(input.caseIds)}::uuid[])` : sql``}`)
  return { ...out, executed: rows[0]!.n, writes: [...writes.values()] }
}

export interface PlanRunInput { caseIds?: string[] | undefined; fresh: boolean; businessDate?: string | undefined }
export type PlanRunResult = { batches: (StartResult & { specId: string })[]; /** 仕様の全体が始められなかった理由 */ failed: { specId: string; reason: string }[] }
/** 固定した版で実行する。1回の実行操作の対象は1つのテスト仕様なので、仕様ごとに分けて始める */
export async function runPlan(ctx: Ctx, projectId: string, id: string, key: string, input: PlanRunInput): Promise<PlanRunResult> {
  const role = await requireRole(ctx.db, ctx.actor, projectId, 'executor')
  const plan = await getPlan(ctx, projectId, id)
  if (!input.businessDate) for (const p of await loadPlanned(ctx.db, id, input.caseIds)) await refreshBusinessDate(ctx, plan.environmentId, p.def, p.cases.map((c) => c.values), p.assets)
  return ctx.db.transaction((tx) => once(tx, ctx.actor, key, { plan: id, ...input }, async () => {
    const locked = await lockPlan(tx, projectId, id)
    if (locked.status !== 'active') throw new AppError('INVALID_STATE', locked.status === 'draft' ? '計画を開始してから実行してください' : '終了した計画は実行できません')
    const groups = await loadPlanned(tx, id, input.caseIds)
    if (groups.length === 0) throw invalid('caseIds', '版を固定したケースがありません')
    const out: PlanRunResult = { batches: [], failed: [] }
    // 仕様の数が違う順でロックして互いに待ち合わないよう、いつも同じ順に始める
    for (const g of groups.sort((a, b) => a.specId.localeCompare(b.specId))) {
      try {
        const r = await tx.transaction((sp) => start(sp, ctx, role, projectId, `${key}:${g.specId}`, { specId: g.specId, environmentId: locked.environmentId, caseIds: g.cases.map((c) => c.id), fresh: input.fresh, businessDate: input.businessDate }, g))
        out.batches.push({ specId: g.specId, ...r })
      } catch (err) {
        if (!(err instanceof AppError)) throw err
        out.failed.push({ specId: g.specId, reason: err.message })
      }
    }
    if (out.batches.length === 0) throw new AppError('VALIDATION_FAILED', out.failed[0]!.reason)
    await audit(tx, ctx.actor, { action: 'plan.run', projectId, targetType: 'plan', targetId: id, detail: { batches: out.batches.length, started: out.batches.reduce((n, b) => n + b.started, 0), failed: out.failed.length } })
    return out
  }))
}
