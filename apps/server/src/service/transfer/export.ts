import { type CellValue, type ColumnDef, type Values } from '@pws/shared'
import { and, eq, isNull } from 'drizzle-orm'
import { environment, operation, project, targetSystem, testCase } from '../../db/schema/index.js'
import type { Db } from '../../db/client.js'
import { audit, type Ctx, type Queryable, requireRole } from '../context.js'
import { AppError } from '../errors.js'
import { listPlanItems, listPlans } from '../plans.js'
import { listConditions, listLinks, listRequirements } from '../quality.js'
import { listSharedRows, listSharedSets } from '../shared-data.js'
import { type FolderView, getSpec, listFolders, listSpecs, type SpecKind, type SpecSummary } from '../specs.js'
import { listSuiteItems, listSuites } from '../suites.js'
import { type BundleInput, FORMAT, type Section, toRaw } from './bundle.js'

export interface ExportRequest { sections: readonly Section[]; /** 仕様とケースを、ここに挙げたものに限る */ specIds?: readonly string[] | undefined }
export const MAX_EXPORT_CASES = 100_000

/** 操作の指定。例: SALES:scenario:order-create */
export const operationRef = (o: { system: string; kind: string; externalId: string }): string => `${o.system}:${o.kind}:${o.externalId}`
export async function operationRefs(db: Queryable, projectId: string): Promise<Map<string, string>> {
  const rows = await db.select({ id: operation.id, system: targetSystem.code, kind: operation.kind, externalId: operation.externalId }).from(operation).innerJoin(targetSystem, eq(targetSystem.id, operation.systemId)).where(eq(operation.projectId, projectId))
  return new Map(rows.map((o) => [o.id, operationRef(o)]))
}

/** 機密の列の値は、だれが出力しても伏せる。未設定・NULL・参照は機密を含まないため、そのまま出す */
const hidden = (v: CellValue): boolean => !['unset', 'null', 'ref'].includes(v.k)
export function maskValues(values: Values, columns: readonly Pick<ColumnDef, 'key' | 'sensitive'>[]): { values: Values; keep?: string[] } {
  const keep = columns.filter((c) => c.sensitive && values[c.key] && hidden(values[c.key]!)).map((c) => c.key)
  // 定義から消した列の値は、機密だったか分からないため出さない
  const shown = Object.fromEntries(columns.flatMap((c) => (values[c.key] && !keep.includes(c.key) ? [[c.key, values[c.key]!]] : [])))
  return { values: shown, ...(keep.length > 0 && { keep }) }
}

/** 途中で他の人が変えても、1つの時点の内容になるよう、まとめて読む */
export async function exportBundle(ctx: Ctx, projectId: string, { sections, specIds }: ExportRequest): Promise<{ bundle: BundleInput; code: string }> {
  await requireRole(ctx.db, ctx.actor, projectId, 'viewer')
  const wants = new Set(sections)
  const result = await ctx.db.transaction(async (tx) => {
    const c: Ctx = { ...ctx, db: tx as unknown as Db }
    const [p] = await tx.select({ code: project.code }).from(project).where(eq(project.id, projectId))
    const kinds = ['procedure', 'integration', 'scenario'] as const
    const all: (SpecSummary & { kind: SpecKind })[] = []
    for (const kind of kinds) all.push(...(await listSpecs(c, projectId, kind)).map((s) => ({ ...s, kind })))
    const specCode = new Map(all.map((s) => [s.id, s.code]))
    const chosen = all.filter((s) => !specIds || specIds.includes(s.id))
    const bundle: BundleInput = { format: FORMAT, formatVersion: 1, specs: [], shared: [], requirements: [], conditions: [], suites: [], plans: [] }

    if (wants.has('specs') || wants.has('cases')) {
      if (wants.has('cases') && chosen.reduce((n, s) => n + s.caseCount, 0) > MAX_EXPORT_CASES) throw new AppError('VALIDATION_FAILED', `一度に出力できるのは${MAX_EXPORT_CASES.toLocaleString()}件までです。仕様を絞ってください`)
      const folders = new Map<string, FolderView>()
      for (const kind of kinds) for (const f of await listFolders(c, projectId, kind)) folders.set(f.id, f)
      const pathOf = (id: string | null): string[] => { const f = id ? folders.get(id) : undefined; return f ? [...pathOf(f.parentId), f.name] : [] }
      const operations = await operationRefs(tx, projectId)
      for (const s of chosen) {
        const view = await getSpec(c, projectId, s.id)
        const definition = { columns: view.columns, steps: toRaw(view.steps, (k, v) => (k === 'operationId' ? operations.get(v) : specCode.get(v)) ?? v) }
        bundle.specs!.push({
          id: s.id, version: s.version, kind: s.kind, code: s.code,
          ...(wants.has('specs') && { name: s.name, folder: pathOf(s.folderId), description: view.description, tags: s.tags, steps: definition.steps }),
          columns: definition.columns,
          ...(wants.has('cases') && s.kind !== 'procedure' && {
            cases: (await tx.select({ id: testCase.id, version: testCase.version, code: testCase.code, name: testCase.name, note: testCase.note, tags: testCase.tags, values: testCase.values }).from(testCase).where(and(eq(testCase.specId, s.id), isNull(testCase.deletedAt))).orderBy(testCase.position, testCase.id))
              .map((r) => ({ ...r, ...maskValues(r.values, view.columns) })),
          }),
        })
      }
    }
    if (wants.has('shared')) {
      const envs = new Map((await tx.select({ id: environment.id, name: environment.name }).from(environment).where(eq(environment.projectId, projectId))).map((e) => [e.id, e.name]))
      for (const s of await listSharedSets(c, projectId)) {
        bundle.shared!.push({ id: s.id, version: s.version, code: s.code, name: s.name, columns: s.columns, rows: (await listSharedRows(c, projectId, s.id)).map((r) => ({ id: r.id, version: r.version, key: r.key, environment: r.environmentId ? envs.get(r.environmentId) ?? null : null, ...maskValues(r.values, s.columns) })) })
      }
    }
    if (wants.has('requirements')) {
      const requirements = await listRequirements(c, projectId)
      const codeOf = new Map(requirements.map((r) => [r.id, r.code]))
      bundle.requirements = requirements.map(({ parentId, ...r }) => ({ ...r, parent: parentId && codeOf.get(parentId)! }))
      const links = Map.groupBy(await listLinks(c, projectId, {}), (l) => l.conditionId)
      bundle.conditions = (await listConditions(c, projectId)).map(({ requirementId, specId, cases: _, ...r }) => ({
        ...r, requirement: requirementId && codeOf.get(requirementId)!, // 保管済みの仕様は書けない。null にすると、取り込んだときに結び付きが外れる
        spec: specId === null ? null : specCode.get(specId),
        cases: (links.get(r.id) ?? []).filter((l) => specCode.has(l.specId)).map((l) => ({ spec: specCode.get(l.specId)!, case: l.code || l.caseId })),
      }))
    }
    if (wants.has('suites')) {
      for (const { cases: _, ...s } of await listSuites(c, projectId)) {
        bundle.suites!.push({ ...s, items: (await listSuiteItems(c, projectId, s.id)).filter((i) => !i.archived && (i.caseId === null || i.cases > 0)).map((i) => ({ spec: i.specCode, case: i.caseId && (i.caseCode || i.caseId) })) })
      }
    }
    if (wants.has('plans')) {
      for (const pl of await listPlans(c, projectId)) {
        bundle.plans!.push({
          id: pl.id, version: pl.version, code: pl.code, name: pl.name, environment: pl.environmentName, targetBuild: pl.targetBuild, startsOn: pl.startsOn, endsOn: pl.endsOn, maxConcurrency: pl.maxConcurrency,
          items: (await listPlanItems(c, projectId, pl.id)).filter((i) => !i.deleted && specCode.has(i.specId)).map((i) => ({ spec: specCode.get(i.specId)!, case: i.caseCode || i.caseId, assignee: i.assignee, plannedOn: i.plannedOn, version: i.version })),
        })
      }
    }
    return { bundle, code: p!.code }
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
  const count = (list: readonly unknown[] | undefined): number => list?.length ?? 0
  const { bundle: b } = result
  await audit(ctx.db, ctx.actor, { action: 'asset.export', projectId, detail: { sections: [...wants], specs: count(b.specs), cases: b.specs!.reduce((n, s) => n + count(s.cases), 0), shared: count(b.shared), conditions: count(b.conditions), suites: count(b.suites), plans: count(b.plans) } })
  return result
}
