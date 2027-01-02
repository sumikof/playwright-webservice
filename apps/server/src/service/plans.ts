import { type Definition, isBusinessDay, type Progress, spreadOver, summarizeProgress, todayInTokyo, type Values, type Verdict } from '@pws/shared'
import { and, asc, eq, inArray, isNull, ne, notInArray, sql } from 'drizzle-orm'
import { appUser, assetRevision, environment, planAsset, planItem, projectMember, testPlan, testSuite } from '../db/schema/index.js'
import { referencedAssets } from '../verify/scope.js'
import { loadCalendar } from './calendars.js'
import { audit, type Ctx, type Queryable, requireRole, type Tx } from './context.js'
import { wakePlan } from '../run/attempt.js'
import { type DatePlan, type DatePreset, datePresets, lastUsedDay, planDates, refreshBusinessDate } from './dates.js'
import { requireEnvironment } from './environments.js'
import { AppError, conflict, invalid, notFound, uniqueOr } from './errors.js'
import { once } from './idempotency.js'
import { type Assets, checkSetup, loadAssets, loadTargets, restoredCases } from './preflight.js'
import { freeze, lockRevisions } from './revisions.js'
import { freezeAssets, type Planned, start, type StartResult } from './runs.js'
import { definitionHash, loadExpanded, lockProcedures } from './specs.js'
import { operationsIn } from './steps.js'
import { suiteCases } from './suites.js'

export type PlanStatus = 'draft' | 'active' | 'closed'
export type PlanView = {
  id: string; code: string; name: string; environmentId: string; environmentName: string; targetBuild: string | null; /** 同時に動かす操作の数の上限 */ maxConcurrency: number | null; status: PlanStatus; startsOn: string | null; endsOn: string | null; version: number
  /** 対象の数と、まだ版を固定していない数、固定した後に内容が変わった数 */
  items: number; unfrozen: number; outdated: number
}
export type PlanItemView = {
  caseId: string; specId: string; specCode: string; specName: string; specKind: string; caseCode: string; caseName: string; frozen: boolean; outdated: boolean; deleted: boolean
  /** 担当・予定日・固定の版 */ version: number; latest: Verdict; /** latest が手動判定によるもの */ manual: boolean; /** 最新の結果が、いまの固定の前の内容に対するもの */ stale: boolean; attemptId: string | null; status: string | null; finishedAt: Date | null
  /** 計画で最初に出た自動の判定と、その日（日本時間） */ first: Verdict; judgedOn: string | null; /** 計画での試行の合計 */ attempts: number
  assigneeId: string | null; assignee: string | null; /** 担当が、いまも実行できるか */ assigneeActive: boolean; plannedOn: string | null
}
export interface PlanInput { code: string; name: string; environmentId: string; targetBuild: string | null; maxConcurrency?: number | null | undefined; startsOn: string | null; endsOn: string | null }

const OUTDATED = sql`(cr.content_hash <> c.content_hash or sr.content_hash <> s.content_hash or c.deleted_at is not null)`
const ITEMS = sql`plan_item i join test_case c on c.id = i.case_id join test_spec s on s.id = c.spec_id left join asset_revision cr on cr.id = i.case_revision_id left join asset_revision sr on sr.id = i.spec_revision_id`

export async function listPlans({ db, actor }: Ctx, projectId: string, id?: string): Promise<PlanView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  const { rows } = await db.execute<PlanView>(sql`
    select p.id, p.code, p.name, p.environment_id as "environmentId", e.name as "environmentName", p.target_build as "targetBuild", p.max_concurrency as "maxConcurrency", p.status, p.starts_on::text as "startsOn", p.ends_on::text as "endsOn", p.version, n.*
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
    with old_asset as materialized (
      select o.revision_id as id from plan_asset o join asset_revision a on a.id = o.revision_id join plan_asset p on p.plan_id = o.plan_id and p.superseded_at is null join asset_revision n on n.id = p.revision_id and n.asset_type = a.asset_type and n.asset_id = a.asset_id
      -- 環境別の値は、使うキーが増減しただけなら変わったとみなさない
      where o.plan_id = ${id} and o.superseded_at is not null and (a.asset_type <> 'environment' or exists (select 1 from jsonb_each(a.content) x join jsonb_each(n.content) y on y.key = x.key and y.value <> x.value)))
    select c.id as "caseId", s.id as "specId", s.code as "specCode", i.version, s.name as "specName", s.kind as "specKind", c.code as "caseCode", c.name as "caseName", i.case_revision_id is not null as frozen, coalesce(${OUTDATED}, false) as outdated, c.deleted_at is not null as deleted,
      coalesce(x.latest_verdict, 'PENDING') as latest, x.manual_verdict is not null as manual, coalesce(x.case_revision_id <> i.case_revision_id or x.spec_revision_id <> i.spec_revision_id, false) or exists (select 1 from attempt_asset aa where aa.attempt_id = x.attempt_id and aa.revision_id in (select id from old_asset)) as stale, x.attempt_id as "attemptId", x.status, x.finished_at as "finishedAt", i.assignee_id as "assigneeId", u.display_name as assignee, u.disabled_at is null and m.role is not null and m.role <> 'viewer' as "assigneeActive", i.planned_on::text as "plannedOn",
      coalesce(f.first_verdict, 'PENDING') as first, (f.first_judged_at at time zone 'Asia/Tokyo')::date::text as "judgedOn", coalesce((select sum(e.attempt_count)::int from execution e where e.plan_item_id = i.id), 0) as attempts
    from ${ITEMS} left join lateral (
      select e.latest_verdict, a.id as attempt_id, a.status, a.finished_at, a.manual_verdict, a.case_revision_id, a.spec_revision_id from execution e join execution_attempt a on a.execution_id = e.id and a.attempt_no = e.attempt_count where e.plan_item_id = i.id order by e.created_at desc limit 1) x on true
    left join lateral (select e.first_verdict, e.first_judged_at from execution e where e.plan_item_id = i.id and e.first_judged_at is not null order by e.first_judged_at limit 1) f on true
    left join app_user u on u.id = i.assignee_id left join project_member m on m.project_id = i.project_id and m.user_id = i.assignee_id
    where i.plan_id = ${id} and i.removed_at is null order by s.code, c.position, c.id`)
  return rows.map((r) => ({ ...r, finishedAt: r.finishedAt ? new Date(r.finishedAt) : null }))
}

export type ScheduledItem = { planId: string; planName: string; environmentName: string; caseId: string; caseCode: string; caseName: string; specName: string; specKind: string; plannedOn: string; assignee: string | null; mine: boolean; running: boolean }
/** 進行中の計画で、今日までに予定していて、まだ判定の出ていない対象 */
export async function listScheduled({ db, actor }: Ctx, projectId: string, q: { mine?: boolean | undefined; limit: number }): Promise<{ items: ScheduledItem[]; total: number; mine: number }> {
  await requireRole(db, actor, projectId, 'viewer')
  const { rows } = await db.execute<ScheduledItem & { total: number; all: number; own: number }>(sql`
    with due as (
      select p.id as "planId", p.name as "planName", n.name as "environmentName", c.id as "caseId", c.code as "caseCode", c.name as "caseName", s.name as "specName", s.kind as "specKind", i.planned_on::text as "plannedOn", u.display_name as assignee, i.assignee_id is not distinct from ${actor.userId}::uuid as mine,
        exists (select 1 from execution e join execution_attempt a on a.execution_id = e.id where e.plan_item_id = i.id and a.finished_at is null) as running
      from test_plan p join plan_item i on i.plan_id = p.id and i.removed_at is null join test_case c on c.id = i.case_id and c.deleted_at is null join test_spec s on s.id = c.spec_id join environment n on n.id = p.environment_id left join app_user u on u.id = i.assignee_id
      where p.project_id = ${projectId} and p.status = 'active' and i.planned_on <= ${todayInTokyo()}::date and not exists (select 1 from execution e where e.plan_item_id = i.id and e.first_judged_at is not null))
    select d.*, (select count(*)::int from due) as "all", (select count(*)::int from due where mine) as own from due d ${q.mine ? sql`where d.mine` : sql``} order by d.mine desc, d."plannedOn", d."planName", d."specName", d."caseCode" limit ${q.limit}`)
  const [counts] = rows.length > 0 ? rows : (await db.execute<{ all: number; own: number }>(sql`select count(*)::int as "all", 0 as own from test_plan p join plan_item i on i.plan_id = p.id and i.removed_at is null join test_case c on c.id = i.case_id and c.deleted_at is null
    where p.project_id = ${projectId} and p.status = 'active' and i.planned_on <= ${todayInTokyo()}::date and not exists (select 1 from execution e where e.plan_item_id = i.id and e.first_judged_at is not null)`)).rows
  return { items: rows.map(({ all: _, own: _o, total: _t, ...r }) => r), total: counts!.all, mine: counts!.own }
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

export async function updatePlan({ db, actor, settings }: Ctx, projectId: string, id: string, version: number, patch: Partial<PlanInput> & { closed?: boolean | undefined }): Promise<{ version: number }> {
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
    if (fields.maxConcurrency !== undefined && fields.maxConcurrency !== plan.maxConcurrency) await wakePlan(tx, settings, id)
    await audit(tx, actor, { action: 'plan.update', projectId, targetType: 'plan', targetId: id, detail: patch })
    return { version: version + 1 }
  }), 'code', '同じ計画IDがすでに使われています')
}

/** 対象を変える。開始した計画に加えたケースは、次に版を固定するまで実行できない */
export async function changePlanItems({ db, actor }: Ctx, projectId: string, id: string, input: { addSpecIds: string[]; addCaseIds: string[]; addSuiteIds: string[]; removeCaseIds: string[] }): Promise<{ added: number; removed: number }> {
  await requireRole(db, actor, projectId, 'designer')
  return db.transaction(async (tx) => {
    const plan = await lockPlan(tx, projectId, id)
    if (plan.status === 'closed') throw new AppError('INVALID_STATE', '終了した計画は変更できません')
    if (input.addSuiteIds.length > 0) {
      const suites = await tx.select({ id: testSuite.id }).from(testSuite).where(and(eq(testSuite.projectId, projectId), inArray(testSuite.id, input.addSuiteIds), isNull(testSuite.archivedAt)))
      if (suites.length < new Set(input.addSuiteIds).size) throw invalid('addSuiteIds', '追加できないスイートが含まれています')
    }
    const { rows: found } = await tx.execute<{ id: string; spec_id: string }>(sql`
      select c.id, c.spec_id from test_case c join test_spec s on s.id = c.spec_id where c.project_id = ${projectId} and c.deleted_at is null and s.archived_at is null and s.kind <> 'procedure'
        and (c.id = any(${sql.param(input.addCaseIds)}::uuid[]) or c.spec_id = any(${sql.param(input.addSpecIds)}::uuid[]) or c.id in (select id from (${suiteCases(input.addSuiteIds)}) x))`)
    const ids = new Set(found.map((f) => f.id))
    if (input.addCaseIds.some((c) => !ids.has(c))) throw invalid('addCaseIds', '追加できないケースが含まれています。削除されたか、別のプロジェクトのものです')
    const add = await tx.execute<{ id: string }>(sql`
      insert into plan_item (project_id, plan_id, case_id) select ${projectId}, ${id}, x from unnest(${sql.param([...ids])}::uuid[]) x
      on conflict (plan_id, case_id) do update set removed_at = null, spec_revision_id = null, case_revision_id = null, version = plan_item.version + 1 where plan_item.removed_at is not null returning id`)
    const remove = input.removeCaseIds.length === 0 ? [] : await tx.update(planItem).set({ removedAt: new Date(), version: sql`${planItem.version} + 1` }).where(and(eq(planItem.planId, id), isNull(planItem.removedAt), inArray(planItem.caseId, input.removeCaseIds))).returning({ id: planItem.id })
    await audit(tx, actor, { action: 'plan.change_items', projectId, targetType: 'plan', targetId: id, detail: { added: add.rows.length, removed: remove.length, specs: input.addSpecIds, suites: input.addSuiteIds } })
    return { added: add.rows.length, removed: remove.length }
  })
}

/** 担当にできる人。実行できる役割の、有効な利用者 */
export async function listAssignees({ db, actor }: Ctx, projectId: string): Promise<{ id: string; name: string }[]> {
  await requireRole(db, actor, projectId, 'viewer')
  return db.select({ id: appUser.id, name: appUser.displayName }).from(projectMember).innerJoin(appUser, eq(appUser.id, projectMember.userId))
    .where(and(eq(projectMember.projectId, projectId), ne(projectMember.role, 'viewer'), isNull(appUser.disabledAt))).orderBy(asc(appUser.displayName), asc(appUser.id))
}

export interface ScheduleInput { caseIds: string[]; /** undefined は変えない。null は消す */ assigneeId?: string | null | undefined; plannedOn?: string | null | undefined; /** 期間の営業日に、表の順で均等に割り振る */ spread?: { from: string; to: string } | undefined }
/** 担当と予定日を決める。固定した版には影響しないため、開始した後も変えられる */
export async function schedulePlanItems({ db, actor }: Ctx, projectId: string, id: string, input: ScheduleInput): Promise<{ changed: number; days: number }> {
  await requireRole(db, actor, projectId, 'designer')
  return db.transaction(async (tx) => {
    const plan = await lockPlan(tx, projectId, id)
    if (plan.status === 'closed') throw new AppError('INVALID_STATE', '終了した計画は変更できません')
    const ids = [...new Set(input.caseIds)]
    const { rows } = await tx.execute<{ id: string }>(sql`
      select i.id from plan_item i join test_case c on c.id = i.case_id join test_spec s on s.id = c.spec_id where i.plan_id = ${id} and i.removed_at is null and i.case_id = any(${sql.param(ids)}::uuid[]) order by s.code, c.position, c.id`)
    if (rows.length !== ids.length) throw invalid('caseIds', '計画の対象でないケースが含まれています')
    if (input.assigneeId) {
      const [member] = await tx.select({ id: projectMember.userId }).from(projectMember).innerJoin(appUser, eq(appUser.id, projectMember.userId)).where(and(eq(projectMember.projectId, projectId), eq(projectMember.userId, input.assigneeId), ne(projectMember.role, 'viewer'), isNull(appUser.disabledAt))).for('share', { of: projectMember })
      if (!member) throw invalid('assigneeId', '担当にできるのは、このプロジェクトで実行できる人だけです')
    }
    let days: string[] = []
    if (input.spread) {
      const [env] = await tx.select({ calendarId: environment.calendarId }).from(environment).where(eq(environment.id, plan.environmentId))
      // カレンダーがない環境では、土日だけを休みとする
      const calendar = env!.calendarId ? await loadCalendar(tx, env!.calendarId) : { closedWeekdays: [0, 6], exceptions: {} }
      const [from, to] = [Date.parse(input.spread.from), Date.parse(input.spread.to)]
      if (to < from) throw invalid('spread.to', '終わりの日は、始まりの日以降にしてください')
      if (to - from > 366 * 86_400_000) throw invalid('spread.to', '割り振れる期間は1年までです')
      for (let t = from; t <= to; t += 86_400_000) { const day = new Date(t).toISOString().slice(0, 10); if (isBusinessDay(calendar, day)) days.push(day) }
      if (days.length === 0) throw invalid('spread.from', 'この期間に営業日がありません')
    }
    const planned = new Map(input.spread ? spreadOver(rows, days).map(([r, day]) => [r.id, day]) : [])
    days = [...new Set(planned.values())]
    const patch = rows.map((r) => ({ id: r.id, day: planned.get(r.id) ?? input.plannedOn ?? null }))
    const dated = input.spread !== undefined || input.plannedOn !== undefined
    const { rowCount } = await tx.execute(sql`
      update plan_item i set version = i.version + 1 ${input.assigneeId !== undefined ? sql`, assignee_id = ${input.assigneeId}::uuid` : sql``} ${dated ? sql`, planned_on = x.day` : sql``}
      from jsonb_to_recordset(${JSON.stringify(patch)}::jsonb) as x(id uuid, day date) where i.id = x.id`)
    await audit(tx, actor, { action: 'plan.schedule', projectId, targetType: 'plan', targetId: id, detail: { cases: rows.length, assigneeId: input.assigneeId, plannedOn: input.plannedOn, spread: input.spread } })
    return { changed: rowCount ?? 0, days: days.length }
  })
}

/** シナリオの営業日ごとの進み具合。その日の工程がすべて終わったケースの数 */
export type ScenarioDays = { specId: string; specName: string; days: { day: number; done: number; of: number }[]; /** 工程ごとの、終わった・止まっているケースの数 */ steps: { key: string; name: string; day: number; done: number; open: number; of: number }[] }
export type PlanProgress = Omit<Progress, 'assignees' | 'specs'> & { today: string; assignees: (Progress['totals'] & { id: string | null; name: string })[]; specs: (Progress['totals'] & { id: string; name: string; kind: string })[]; scenarios: ScenarioDays[] }
export async function getPlanProgress(ctx: Ctx, projectId: string, id: string): Promise<PlanProgress> {
  const items = await listPlanItems(ctx, projectId, id)
  const today = todayInTokyo()
  const p = summarizeProgress(items.map((i) => ({ ...i, assignee: i.assigneeActive ? i.assigneeId : null, spec: i.specId, running: i.attemptId !== null && i.finishedAt === null })), today)
  const names = new Map(items.map((i) => [i.assigneeId, i.assignee]))
  const specs = new Map(items.map((i) => [i.specId, i]))
  return {
    today, totals: p.totals, days: p.days,
    assignees: p.assignees.map(({ key, ...t }) => ({ id: key, name: key ? names.get(key)! : '', ...t })).sort((a, b) => (a.id === null ? 1 : b.id === null ? -1 : a.name.localeCompare(b.name, 'ja'))),
    specs: p.specs.map(({ key, ...t }) => ({ id: key, name: specs.get(key)!.specName, kind: specs.get(key)!.specKind, ...t })),
    scenarios: await scenarioDays(ctx.db, items.filter((i) => i.specKind === 'scenario')),
  }
}

async function scenarioDays(db: Queryable, items: readonly PlanItemView[]): Promise<ScenarioDays[]> {
  const attempts = items.flatMap((i) => i.attemptId ?? [])
  const { rows } = attempts.length === 0 ? { rows: [] } : await db.execute<{ specId: string; id: string; revision: string; open: string[] }>(sql`
    select c.spec_id as "specId", a.id, a.spec_revision_id as revision, coalesce(array_agg(x.step_path) filter (where x.status not in ('COMPLETED', 'SKIPPED')), '{}') as open
    from execution_attempt a join execution e on e.id = a.execution_id join test_case c on c.id = e.case_id join step_execution x on x.attempt_id = a.id where a.id = any(${sql.param(attempts)}::uuid[]) group by 1, 2, 3`)
  const revisions = [...new Set(rows.map((r) => r.revision))]
  const defs = new Map(revisions.length === 0 ? [] : (await db.select({ id: assetRevision.id, content: assetRevision.content }).from(assetRevision).where(inArray(assetRevision.id, revisions))).map((r) => [r.id, r.content as Definition]))
  return [...Map.groupBy(items, (i) => i.specId)].flatMap(([specId, list]) => {
    const days = new Map<number, number>()
    for (const r of rows.filter((x) => x.specId === specId)) {
      const open = new Set(r.open)
      for (const [day, steps] of Map.groupBy(defs.get(r.revision)!.steps, (s) => s.day ?? 0)) days.set(day, (days.get(day) ?? 0) + (steps.some((s) => open.has(s.key)) ? 0 : 1))
    }
    // 工程は、最後に実行した版の並びで数える。前の版にしかない工程は含めない
    const latest = rows.filter((x) => x.specId === specId)
    const steps = (defs.get(latest.at(-1)?.revision ?? '')?.steps ?? []).map((s) => {
      const ran = latest.filter((r) => defs.get(r.revision)!.steps.some((x) => x.key === s.key))
      const open = ran.filter((r) => r.open.includes(s.key)).length
      return { key: s.key, name: s.name, day: s.day ?? 0, done: ran.length - open, open, of: list.length }
    })
    return days.size === 0 ? [] : [{ specId, specName: list[0]!.specName, days: [...days].sort(([a], [b]) => a - b).map(([day, done]) => ({ day, done, of: list.length })), steps }]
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
  /** 仕様ごとの、D0 からの日付。最も長いものを返す */ dates: DatePlan | null; /** 開始日として選びやすい日 */ presets: DatePreset[]; dated: boolean; /** バックアップから復元した後、まだ確かめていない件数 */ restored: number
}
/** 実行の前に、固定した版と環境を調べる */
export async function checkPlan(ctx: Ctx, projectId: string, id: string, input: { caseIds?: string[] | undefined; businessDate?: string | undefined }): Promise<PlanCheck> {
  const { db } = ctx
  await requireRole(db, ctx.actor, projectId, 'executor')
  const plan = await getPlan(ctx, projectId, id)
  const out: PlanCheck = { total: 0, executed: 0, writes: [], setup: [], dates: null, presets: [], dated: false, restored: 0 }
  const writes = new Map<string, PlanCheck['writes'][number]>()
  for (const g of await loadPlanned(db, id, input.caseIds)) {
    const values = g.cases.map((c) => c.values)
    if (!input.businessDate) await refreshBusinessDate(ctx, plan.environmentId, g.def, values, g.assets)
    const dates = await planDates(db, plan.environmentId, g.def, values, g.assets, input.businessDate)
    const targets = await loadTargets(db, projectId, plan.environmentId, operationsIn(g.def))
    for (const t of targets.values()) if (t.sideEffect !== 'read') writes.set(t.name, { name: t.name, unclassified: t.sideEffect === 'unclassified' })
    out.setup.push(...[...checkSetup(g.def, targets), ...dates.findings].map((f) => ({ specId: g.specId, level: f.level, message: f.message })))
    out.total += g.cases.length
    out.restored += (await restoredCases(db, plan.environmentId, g.cases.map((c) => c.id))).length
    out.dated ||= lastUsedDay(g.def, values, g.assets) !== undefined
    if ((dates.plan?.businessDays.length ?? 0) > (out.dates?.businessDays.length ?? 0)) out.dates = dates.plan!
  }
  const { rows } = await db.execute<{ n: number }>(sql`select count(distinct i.id)::int as n from plan_item i join execution e on e.plan_item_id = i.id where i.plan_id = ${id} and i.removed_at is null ${input.caseIds ? sql`and i.case_id = any(${sql.param(input.caseIds)}::uuid[])` : sql``}`)
  if (out.dated) out.presets = await datePresets(db, plan.environmentId, out.dates?.businessDays[0] ?? todayInTokyo())
  return { ...out, executed: rows[0]!.n, writes: [...writes.values()] }
}

export interface PlanRunInput { caseIds?: string[] | undefined; fresh: boolean; businessDate?: string | undefined; confirmedRestored?: boolean | undefined }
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
        const r = await tx.transaction((sp) => start(sp, ctx, role, projectId, `${key}:${g.specId}`, { specId: g.specId, environmentId: locked.environmentId, caseIds: g.cases.map((c) => c.id), fresh: input.fresh, confirmedRestored: input.confirmedRestored, businessDate: input.businessDate }, g))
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
