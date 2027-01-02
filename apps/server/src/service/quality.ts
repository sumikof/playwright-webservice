import type { Verdict } from '@pws/shared'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { requirement, testCase, testCondition, testSpec } from '../db/schema/index.js'
import { audit, type Ctx, requireRole, type Tx } from './context.js'
import { AppError, type Issue, notFound, uniqueOr } from './errors.js'
import { once } from './idempotency.js'
import { recordChange } from './specs.js'

/** 要求と観点。excludedReason があれば、網羅性の分母から除く */
export interface RequirementFields { code: string; title: string; body: string; parentId: string | null; excludedReason: string | null }
export interface ConditionFields { code: string; title: string; technique: string | null; requirementId: string | null; specId: string | null; excludedReason: string | null }
export type RequirementView = RequirementFields & { id: string; version: number }
export type ConditionView = ConditionFields & { id: string; version: number; cases: number }
export interface Batch<F> { creates: (F & { id: string })[]; updates: ({ id: string; version: number } & { [K in keyof F]?: F[K] | undefined })[]; deletes: { id: string; version: number }[] }

const requirementColumns = { id: requirement.id, code: requirement.code, title: requirement.title, body: requirement.body, parentId: requirement.parentId, excludedReason: requirement.excludedReason, version: requirement.version }
const conditionColumns = {
  id: testCondition.id, code: testCondition.code, title: testCondition.title, technique: testCondition.technique, requirementId: testCondition.requirementId, specId: testCondition.specId,
  excludedReason: testCondition.excludedReason, version: testCondition.version,
}

export async function listRequirements({ db, actor }: Ctx, projectId: string): Promise<RequirementView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  return db.select(requirementColumns).from(requirement).where(eq(requirement.projectId, projectId)).orderBy(asc(requirement.code))
}

export async function listConditions({ db, actor }: Ctx, projectId: string): Promise<ConditionView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  const count = sql<number>`(select count(*)::int from coverage_link l join test_case c on c.id = l.case_id where l.condition_id = test_condition.id and c.deleted_at is null)`
  return db.select({ ...conditionColumns, cases: count }).from(testCondition).where(eq(testCondition.projectId, projectId)).orderBy(asc(testCondition.code))
}

/** 消す行・消える前の行を除いた、反映後の一覧。参照先の検査に使う */
const changed = <F, R extends { id: string }>(rows: readonly R[], batch: Batch<F>): Map<string, R> => {
  const after = new Map(rows.map((r) => [r.id, r]))
  for (const d of batch.deletes) after.delete(d.id)
  for (const u of batch.updates) after.set(u.id, { ...after.get(u.id)!, ...definedOnly(u) })
  for (const c of batch.creates) after.set(c.id, c as unknown as R)
  return after
}
const definedOnly = <T extends object>(o: T): Partial<T> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>

function checkVersions(rows: readonly { id: string; version: number }[], batch: Batch<unknown>): void {
  const byId = new Map(rows.map((r) => [r.id, r]))
  const all = [...batch.creates, ...batch.updates, ...batch.deletes].map((r) => r.id)
  if (new Set(all).size !== all.length) throw new AppError('VALIDATION_FAILED', '同じ行が複数回指定されています')
  const stale = [...batch.updates, ...batch.deletes].filter((u) => byId.get(u.id)?.version !== u.version)
  if (stale.length > 0) throw new AppError('CONFLICT', `他の利用者が先に変更した行が${stale.length}件あります。保存していません`, { current: stale.map(({ id }) => ({ id, current: byId.get(id) ?? null })) })
}
const reject = (issues: Issue[]): void => { if (issues.length > 0) throw new AppError('VALIDATION_FAILED', issues[0]!.message, { issues: issues.slice(0, 100) }) }

/** 反映の共通部分。コードの入れ替えが途中で一意制約に触れないよう、いったん仮の名前にする */
async function apply<F extends object>(tx: Tx, table: typeof requirement | typeof testCondition, type: 'requirement' | 'condition', { actor }: Ctx, projectId: string, rows: readonly (F & { id: string; version: number })[], batch: Batch<F>): Promise<{ versions: Record<string, number> }> {
  const byId = new Map(rows.map((r) => [r.id, r]))
  const versions: Record<string, number> = {}
  const changes: { id: string; version: number; diff: unknown }[] = []
  const target = table as typeof requirement
  for (const u of [...batch.deletes, ...batch.updates.filter((u) => 'code' in u && u.code !== undefined)]) await tx.update(target).set({ code: `\u0001${u.id}` }).where(eq(target.id, u.id))
  // 追加する行どうしの親子は順序が前後するため、親は後で付ける
  if (batch.creates.length > 0) await tx.insert(target).values(batch.creates.map((c) => ({ ...(c as unknown as typeof requirement.$inferInsert), projectId, ...('parentId' in c && { parentId: null }) })))
  for (const c of batch.creates) {
    if ('parentId' in c && c.parentId) await tx.update(target).set({ parentId: c.parentId as string }).where(eq(target.id, c.id))
    versions[c.id] = 1
    changes.push({ id: c.id, version: 1, diff: { created: c } })
  }
  for (const u of batch.updates) {
    const { id, version, ...fields } = u
    await tx.update(target).set({ ...(definedOnly(fields) as object), version: version + 1 }).where(eq(target.id, id))
    versions[id] = version + 1
    changes.push({ id, version: version + 1, diff: Object.fromEntries(Object.entries(definedOnly(fields)).map(([k, v]) => [k, [byId.get(id)![k as keyof F], v]])) })
  }
  if (batch.deletes.length > 0) await tx.delete(target).where(inArray(target.id, batch.deletes.map((d) => d.id)))
  for (const d of batch.deletes) changes.push({ id: d.id, version: d.version + 1, diff: { deleted: byId.get(d.id) } })
  await recordChange(tx, actor.userId, projectId, type, changes)
  await audit(tx, actor, { action: `${type}.batch_update`, projectId, detail: { created: batch.creates.length, updated: batch.updates.length, deleted: batch.deletes.length } })
  return { versions }
}

export async function saveRequirements(ctx: Ctx, projectId: string, key: string, batch: Batch<RequirementFields>): Promise<{ versions: Record<string, number> }> {
  await requireRole(ctx.db, ctx.actor, projectId, 'designer')
  return uniqueOr(ctx.db.transaction((tx) => once(tx, ctx.actor, key, { requirements: projectId, batch }, async () => {
    const rows = await tx.select(requirementColumns).from(requirement).where(eq(requirement.projectId, projectId)).orderBy(requirement.id).for('update')
    checkVersions(rows, batch)
    const after = changed(rows, batch)
    const issues: Issue[] = []
    for (const r of [...after.values()].sort((a, b) => (a.code < b.code ? -1 : 1))) {
      if (r.parentId && !after.has(r.parentId)) issues.push({ path: `${r.id}.parentId`, message: `要求 ${r.code} の親がありません。下の要求を先に移すか、一緒に削除してください` })
      const seen = new Set<string>()
      for (let at: RequirementView | undefined = r; at?.parentId; at = after.get(at.parentId)) {
        if (seen.has(at.id)) { issues.push({ path: `${r.id}.parentId`, message: `要求 ${r.code} の親子が循環しています` }); break }
        seen.add(at.id)
      }
    }
    const gone = batch.deletes.map((d) => d.id)
    if (gone.length > 0) {
      const used = await tx.select({ code: testCondition.code, requirementId: testCondition.requirementId }).from(testCondition).where(inArray(testCondition.requirementId, gone)).limit(100)
      for (const u of used) issues.push({ path: `${u.requirementId}.code`, message: `観点 ${u.code} が使っている要求は削除できません。観点の要求を先に変えてください` })
    }
    reject(issues)
    return apply(tx, requirement, 'requirement', ctx, projectId, rows, batch)
  })), 'code', '同じコードの要求があります')
}

export async function saveConditions(ctx: Ctx, projectId: string, key: string, batch: Batch<ConditionFields>): Promise<{ versions: Record<string, number> }> {
  await requireRole(ctx.db, ctx.actor, projectId, 'designer')
  return uniqueOr(ctx.db.transaction((tx) => once(tx, ctx.actor, key, { conditions: projectId, batch }, async () => {
    const rows = await tx.select(conditionColumns).from(testCondition).where(eq(testCondition.projectId, projectId)).orderBy(testCondition.id).for('update')
    checkVersions(rows, batch)
    const written = [...batch.creates, ...batch.updates]
    const ids = (pick: (r: (typeof written)[number]) => string | null | undefined): string[] => [...new Set(written.flatMap((r) => pick(r) ?? []))]
    const [reqs, specs] = [ids((r) => r.requirementId), ids((r) => r.specId)]
    const found = new Set([
      ...(reqs.length ? await tx.select({ id: requirement.id }).from(requirement).where(and(eq(requirement.projectId, projectId), inArray(requirement.id, reqs))).for('share') : []),
      ...(specs.length ? await tx.select({ id: testSpec.id }).from(testSpec).where(and(eq(testSpec.projectId, projectId), inArray(testSpec.id, specs), sql`${testSpec.kind} <> 'procedure'`)) : []),
    ].map((r) => r.id))
    reject(written.flatMap((r) => [
      ...(r.requirementId && !found.has(r.requirementId) ? [{ path: `${r.id}.requirementId`, message: '要求が見つかりません' }] : []),
      ...(r.specId && !found.has(r.specId) ? [{ path: `${r.id}.specId`, message: 'テスト仕様が見つかりません' }] : []),
    ]))
    return apply(tx, testCondition, 'condition', ctx, projectId, rows, batch)
  })), 'code', '同じコードの観点があります')
}

/** ケースと観点を結び付ける、または外す。組の全てに行い、すでにそうなっているものは数えない */
export async function linkCases({ db, actor }: Ctx, projectId: string, { conditionIds, caseIds, linked }: { conditionIds: string[]; caseIds: string[]; linked: boolean }): Promise<{ changed: number }> {
  await requireRole(db, actor, projectId, 'designer')
  return db.transaction(async (tx) => {
    const [cs, ks] = [[...new Set(conditionIds)], [...new Set(caseIds)]]
    const conditions = await tx.select({ id: testCondition.id }).from(testCondition).where(and(eq(testCondition.projectId, projectId), inArray(testCondition.id, cs))).for('share')
    const [cases] = await tx.select({ n: sql<number>`count(*)::int` }).from(testCase).where(and(eq(testCase.projectId, projectId), sql`${testCase.id} = any(${sql.param(ks)}::uuid[])`, sql`${testCase.deletedAt} is null`))
    if (conditions.length !== cs.length || cases!.n !== ks.length) throw notFound()
    const pairs = sql`unnest(${sql.param(cs)}::uuid[]) c(id) cross join unnest(${sql.param(ks)}::uuid[]) k(id)`
    const { rowCount } = linked
      ? await tx.execute(sql`insert into coverage_link (project_id, condition_id, case_id) select ${projectId}::uuid, c.id, k.id from ${pairs} on conflict do nothing`)
      : await tx.execute(sql`delete from coverage_link l using ${pairs} where l.condition_id = c.id and l.case_id = k.id`)
    await audit(tx, actor, { action: linked ? 'condition.link' : 'condition.unlink', projectId, detail: { conditionIds: cs, cases: ks.length, changed: rowCount } })
    return { changed: rowCount ?? 0 }
  })
}

export type LinkView = { conditionId: string; caseId: string; specId: string; code: string; name: string; latest: Verdict }
/** 結び付き。観点か仕様で絞る */
export async function listLinks({ db, actor }: Ctx, projectId: string, by: { conditionId?: string | undefined; specId?: string | undefined }): Promise<LinkView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  const { rows } = await db.execute<LinkView>(sql`
    select l.condition_id as "conditionId", c.id as "caseId", c.spec_id as "specId", c.code, c.name, coalesce(a.latest_verdict, 'PENDING') as latest
    from coverage_link l join test_case c on c.id = l.case_id and c.deleted_at is null join test_spec s on s.id = c.spec_id
    left join lateral (select e.latest_verdict from execution e join lateral (select queue_no from execution_attempt where execution_id = e.id order by attempt_no desc limit 1) t on true where e.case_id = c.id order by t.queue_no desc limit 1) a on true
    where l.project_id = ${projectId} ${by.conditionId ? sql`and l.condition_id = ${by.conditionId}` : sql``} ${by.specId ? sql`and c.spec_id = ${by.specId}` : sql``}
    order by s.code, c.position, c.id`)
  return rows
}
