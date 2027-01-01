import { type ConditionState, type CoverageCase, type CoverageSummary, type GenerationMethod, type Ratio, summarizeCoverage, type Verdict } from '@pws/shared'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { caseGeneration, testPlan, testSpec } from '../db/schema/index.js'
import { selectCaseStates } from './cases.js'
import { type Ctx, requireRole } from './context.js'
import { notFound } from './errors.js'
import { listPlanItems } from './plans.js'
import { type ConditionView, listConditions, listRequirements, type RequirementView } from './quality.js'

export type CoverageView = {
  summary: CoverageSummary
  /** 観点のある要求／対象の要求。下位のある要求は、下位で数える */ requirements: Ratio & { excluded: { code: string; title: string; reason: string }[]; missing: { id: string; code: string; title: string }[] }
  /** cases は下の一覧の位置 */ conditions: { id: string; code: string; title: string; requirement: string | null; excluded: string | null; state: ConditionState; cases: number[] }[]
  cases: { id: string; specId: string; code: string; name: string; latest: Verdict; stale: boolean; manual: boolean; /** 選んだ計画に含まれない */ outside: boolean }[]
  /** ケース生成の組合せ。作った数のうち、いま残っている数 */ generations: { id: string; specId: string; method: GenerationMethod; createdAt: Date; kept: Ratio; excluded: number; infeasible: number }[]
  /** 業務フロー。いまの内容に対する最新の実行が、1件でも通った工程 */ flows: { specId: string; code: string; name: string; steps: Ratio; missing: string[] }[]
}

/** 対象外の要求に属する観点も、分母から除く */
function exclusions(requirements: readonly RequirementView[]): Map<string, { code: string; reason: string }> {
  const byId = new Map(requirements.map((r) => [r.id, r]))
  const reasons = new Map<string, { code: string; reason: string }>()
  for (const r of requirements) {
    for (let at: RequirementView | undefined = r; at; at = at.parentId ? byId.get(at.parentId) : undefined) {
      if (at.excludedReason !== null) { reasons.set(r.id, { code: at.code, reason: at.excludedReason }); break }
    }
  }
  return reasons
}
const because = (e: { code: string; reason: string } | undefined): string | null => (e ? `要求 ${e.code} が対象外: ${e.reason}` : null)

export async function getCoverage(ctx: Ctx, projectId: string, by: { specId?: string | undefined; planId?: string | undefined }): Promise<CoverageView> {
  const { db, actor } = ctx
  const role = await requireRole(db, actor, projectId, 'viewer')
  const specs = await db.select({ id: testSpec.id, code: testSpec.code, name: testSpec.name, kind: testSpec.kind }).from(testSpec).where(and(eq(testSpec.projectId, projectId), isNull(testSpec.archivedAt), sql`${testSpec.kind} <> 'procedure'`)).orderBy(asc(testSpec.code))
  if (by.specId && !specs.some((s) => s.id === by.specId)) throw notFound()
  if (by.planId && !(await db.select({ id: testPlan.id }).from(testPlan).where(and(eq(testPlan.projectId, projectId), eq(testPlan.id, by.planId))))[0]) throw notFound()
  const [requirements, all, { rows: links }] = [await listRequirements(ctx, projectId), await listConditions(ctx, projectId), await db.execute<{ conditionId: string; caseId: string; specId: string; code: string; name: string }>(sql`
    select l.condition_id as "conditionId", c.id as "caseId", c.spec_id as "specId", c.code, c.name from coverage_link l join test_case c on c.id = l.case_id and c.deleted_at is null join test_spec s on s.id = c.spec_id and s.archived_at is null
    where l.project_id = ${projectId} order by s.code, c.position, c.id`)]

  // 計画では、計画に含む仕様の観点と、計画のケースに結び付いた観点を対象とする
  const planned = by.planId ? await listPlanItems(ctx, projectId, by.planId) : undefined
  const scope = planned ? new Set(planned.map((i) => i.specId)) : by.specId ? new Set([by.specId]) : undefined
  const linked = Map.groupBy(links, (l) => l.conditionId)
  const inPlan = planned && new Set(planned.map((i) => i.caseId))
  const conditions = scope ? all.filter((c) => (c.specId && scope.has(c.specId)) || linked.get(c.id)?.some((l) => (inPlan ? inPlan.has(l.caseId) : scope.has(l.specId)))) : all

  // 観点の状態は、ほかの仕様のケースや、計画に含まれないケースも含めて決める。一部だけを見て「検証済み」としないため
  const wanted = new Map(conditions.flatMap((c) => (linked.get(c.id) ?? []).map((l) => [l.caseId, l] as const)))
  const states = new Map<string, CoverageCase>()
  const attempts = new Map<string, string[]>()
  if (planned) for (const i of planned) states.set(i.caseId, { id: i.caseId, latest: i.latest, stale: i.stale, manual: i.manual })
  if (inPlan) for (const id of wanted.keys()) if (!inPlan.has(id)) states.set(id, { id, latest: 'PENDING', stale: false, manual: false, outside: true })
  const wantedBySpec = Map.groupBy(wanted.values(), (l) => l.specId)
  for (const s of specs) {
    const flow = s.kind === 'scenario' && (!scope || scope.has(s.id))
    const ids = (wantedBySpec.get(s.id) ?? []).map((l) => l.caseId)
    if (planned || (!flow && ids.length === 0)) continue
    const rows = await selectCaseStates(db, s.id, flow ? {} : { caseIds: ids }, role)
    for (const r of rows) states.set(r.id, { id: r.id, latest: r.latest, stale: r.stale, manual: r.manual })
    if (flow) attempts.set(s.id, rows.flatMap((r) => (r.attemptId && !r.stale ? [r.attemptId] : [])))
  }
  if (planned) for (const [specId, items] of Map.groupBy(planned.filter((i) => i.specKind === 'scenario'), (i) => i.specId)) attempts.set(specId, items.flatMap((i) => (i.attemptId && !i.stale ? [i.attemptId] : [])))

  const reasons = exclusions(requirements)
  const codes = new Map(requirements.map((r) => [r.id, r.code]))
  const reasonOf = (c: ConditionView): string | null => c.excludedReason ?? because(reasons.get(c.requirementId ?? ''))
  const list = [...wanted.values()]
  const at = new Map(list.map((l, i) => [l.caseId, i]))
  const input = conditions.map((c) => ({ id: c.id, excluded: reasonOf(c), caseIds: (linked.get(c.id) ?? []).map((l) => l.caseId) }))
  const { summary, states: conditionStates } = summarizeCoverage(input, list.flatMap((l) => states.get(l.caseId) ?? []))
  return {
    summary, requirements: requirementCoverage(requirements, all, reasons),
    conditions: conditions.map((c, i) => ({ id: c.id, code: c.code, title: c.title, requirement: codes.get(c.requirementId ?? '') ?? null, excluded: input[i]!.excluded, state: conditionStates.get(c.id)!, cases: input[i]!.caseIds.map((id) => at.get(id)!) })),
    cases: list.map((l) => { const s = states.get(l.caseId); return { id: l.caseId, specId: l.specId, code: l.code, name: l.name, latest: s?.latest ?? 'PENDING', stale: s?.stale ?? false, manual: s?.manual ?? false, outside: s?.outside ?? false } }),
    generations: await generationCoverage(ctx, projectId, scope),
    flows: await flowCoverage(ctx, specs.filter((s) => attempts.has(s.id)), attempts),
  }
}

function requirementCoverage(requirements: readonly RequirementView[], conditions: readonly ConditionView[], reasons: ReturnType<typeof exclusions>): CoverageView['requirements'] {
  const parents = new Set(requirements.map((r) => r.parentId))
  const used = new Set(conditions.filter((c) => c.excludedReason === null).map((c) => c.requirementId))
  const target = requirements.filter((r) => !reasons.has(r.id) && (!parents.has(r.id) || used.has(r.id)))
  const missing = target.filter((r) => !used.has(r.id))
  return { n: target.length - missing.length, of: target.length, missing: missing.map(({ id, code, title }) => ({ id, code, title })), excluded: requirements.filter((r) => reasons.has(r.id)).map((r) => ({ code: r.code, title: r.title, reason: r.excludedReason ?? because(reasons.get(r.id))! })) }
}

/** 条件の中身は機密の値を含みうるため、件数だけを返す */
async function generationCoverage({ db }: Ctx, projectId: string, scope: ReadonlySet<string> | undefined): Promise<CoverageView['generations']> {
  if (scope?.size === 0) return []
  const rows = await db.select({
    id: caseGeneration.id, specId: caseGeneration.specId, method: caseGeneration.method, createdAt: caseGeneration.createdAt, excluded: caseGeneration.excluded,
    kept: sql<number>`(select count(*)::int from test_case c where c.generation_id = case_generation.id and c.deleted_at is null)`,
    saved: sql<boolean>`exists (select 1 from test_case c where c.generation_id = case_generation.id)`,
  }).from(caseGeneration).where(and(eq(caseGeneration.projectId, projectId), scope && inArray(caseGeneration.specId, [...scope]))).orderBy(asc(caseGeneration.createdAt))
  // 表に加えず、確かめただけの生成は示さない
  return rows.filter((r) => r.saved).map(({ excluded, kept, saved: _, ...r }) => {
    const e = excluded as { generated?: number; reasons?: { count: number }[]; infeasible?: unknown[] }
    return { ...r, kept: { n: kept, of: e.generated ?? kept }, excluded: (e.reasons ?? []).reduce((n, x) => n + x.count, 0), infeasible: e.infeasible?.length ?? 0 }
  })
}

async function flowCoverage({ db }: Ctx, specs: readonly { id: string; code: string; name: string }[], attempts: ReadonlyMap<string, string[]>): Promise<CoverageView['flows']> {
  if (specs.length === 0) return []
  const { rows } = await db.execute<{ specId: string; name: string; done: boolean }>(sql`
    select t.spec_id as "specId", t.name, d.spec_id is not null as done from test_step t
    left join (select distinct a.spec_id, x.step_path from jsonb_to_recordset(${JSON.stringify([...attempts].flatMap(([spec, ids]) => ids.map((attempt) => ({ spec_id: spec, attempt }))))}::jsonb) as a(spec_id uuid, attempt uuid)
      join step_execution x on x.attempt_id = a.attempt and x.status = 'COMPLETED') d on d.spec_id = t.spec_id and d.step_path = t.key
    where t.spec_id = any(${sql.param(specs.map((s) => s.id))}::uuid[]) order by t.position`)
  const bySpec = Map.groupBy(rows, (r) => r.specId)
  return specs.flatMap((s) => {
    const steps = bySpec.get(s.id) ?? []
    return steps.length === 0 ? [] : [{ specId: s.id, code: s.code, name: s.name, steps: { n: steps.filter((x) => x.done).length, of: steps.length }, missing: steps.filter((x) => !x.done).map((x) => x.name) }]
  })
}
