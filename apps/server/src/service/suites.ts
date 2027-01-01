import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { suiteItem, testSuite } from '../db/schema/index.js'
import { audit, type Ctx, type Queryable, requireRole, type Tx } from './context.js'
import { conflict, invalid, notFound, uniqueOr } from './errors.js'

export type SuiteView = { id: string; code: string; name: string; version: number; /** いま含まれるケースの数。仕様全体を含めたものは、いまの全ケース */ cases: number }
/** caseId が null なら、その仕様の全ケース。後から増えたケースも含む */
export type SuiteItemView = { id: string; specId: string; specKind: string; specCode: string; specName: string; archived: boolean; caseId: string | null; caseCode: string; caseName: string; cases: number }

const LIVE = sql`c.deleted_at is null and s.archived_at is null`
/** スイートに含まれる、いまのケース。仕様全体と個別の両方で選ばれていても1件 */
export const suiteCases = (suiteIds: readonly string[]) => sql`
  select distinct c.id, c.spec_id from suite_item i join test_spec s on s.id = i.spec_id join test_case c on c.spec_id = i.spec_id and (i.case_id is null or i.case_id = c.id)
  where i.suite_id = any(${sql.param(suiteIds)}::uuid[]) and ${LIVE}`

export async function listSuites({ db, actor }: Ctx, projectId: string): Promise<SuiteView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  return (await db.execute<SuiteView>(sql`
    select u.id, u.code, u.name, u.version, (select count(distinct c.id)::int from suite_item i join test_spec s on s.id = i.spec_id join test_case c on c.spec_id = i.spec_id and (i.case_id is null or i.case_id = c.id) where i.suite_id = u.id and ${LIVE}) as cases
    from test_suite u where u.project_id = ${projectId} and u.archived_at is null order by u.code`)).rows
}
async function requireSuite(db: Queryable, projectId: string, id: string): Promise<void> {
  if (!(await db.select({ id: testSuite.id }).from(testSuite).where(and(eq(testSuite.projectId, projectId), eq(testSuite.id, id), isNull(testSuite.archivedAt))))[0]) throw notFound()
}
export async function listSuiteItems({ db, actor }: Ctx, projectId: string, id: string): Promise<SuiteItemView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  await requireSuite(db, projectId, id)
  return (await db.execute<SuiteItemView>(sql`
    select i.id, s.id as "specId", s.kind as "specKind", s.code as "specCode", s.name as "specName", s.archived_at is not null as archived, c.id as "caseId", coalesce(c.code, '') as "caseCode", coalesce(c.name, '') as "caseName",
      case when s.archived_at is not null or c.deleted_at is not null then 0 when c.id is not null then 1 else (select count(*)::int from test_case x where x.spec_id = s.id and x.deleted_at is null) end as cases
    from suite_item i join test_spec s on s.id = i.spec_id left join test_case c on c.id = i.case_id where i.suite_id = ${id} order by s.code, c.position nulls first, c.id`)).rows
}

export async function createSuite({ db, actor }: Ctx, projectId: string, input: { code: string; name: string }): Promise<{ id: string }> {
  await requireRole(db, actor, projectId, 'designer')
  return uniqueOr(db.transaction(async (tx) => {
    const [row] = await tx.insert(testSuite).values({ projectId, ...input }).returning({ id: testSuite.id })
    await audit(tx, actor, { action: 'suite.create', projectId, targetType: 'suite', targetId: row!.id, detail: input })
    return row!
  }), 'code', '同じスイートIDがすでに使われています')
}

const lockSuite = async (tx: Tx, projectId: string, id: string): Promise<typeof testSuite.$inferSelect> => {
  const [suite] = await tx.select().from(testSuite).where(and(eq(testSuite.projectId, projectId), eq(testSuite.id, id), isNull(testSuite.archivedAt))).for('update')
  if (!suite) throw notFound()
  return suite
}
export async function updateSuite({ db, actor }: Ctx, projectId: string, id: string, version: number, { archived, ...fields }: { code?: string | undefined; name?: string | undefined; archived?: boolean | undefined }): Promise<{ version: number }> {
  await requireRole(db, actor, projectId, 'designer')
  return uniqueOr(db.transaction(async (tx) => {
    const suite = await lockSuite(tx, projectId, id)
    if (suite.version !== version) throw conflict(suite)
    await tx.update(testSuite).set({ ...fields, ...(archived && { archivedAt: new Date() }), version: version + 1 }).where(eq(testSuite.id, id))
    await audit(tx, actor, { action: 'suite.update', projectId, targetType: 'suite', targetId: id, detail: { ...fields, archived } })
    return { version: version + 1 }
  }), 'code', '同じスイートIDがすでに使われています')
}

/** 含めるものを変える。計画へ加えた後に変えても、計画の対象は変わらない */
export async function changeSuiteItems({ db, actor }: Ctx, projectId: string, id: string, input: { addSpecIds: string[]; addCaseIds: string[]; removeIds: string[] }): Promise<{ added: number; removed: number }> {
  await requireRole(db, actor, projectId, 'designer')
  return db.transaction(async (tx) => {
    await lockSuite(tx, projectId, id)
    const { rows: specs } = await tx.execute<{ spec: string }>(sql`select id as spec from test_spec where project_id = ${projectId} and id = any(${sql.param(input.addSpecIds)}::uuid[]) and archived_at is null and kind <> 'procedure'`)
    const { rows: cases } = await tx.execute<{ spec: string; id: string }>(sql`select c.spec_id as spec, c.id from test_case c join test_spec s on s.id = c.spec_id where c.project_id = ${projectId} and c.id = any(${sql.param(input.addCaseIds)}::uuid[]) and ${LIVE} and s.kind <> 'procedure'`)
    if (specs.length < new Set(input.addSpecIds).size) throw invalid('addSpecIds', '追加できない仕様が含まれています')
    if (cases.length < new Set(input.addCaseIds).size) throw invalid('addCaseIds', '追加できないケースが含まれています。削除されたか、別のプロジェクトのものです')
    const add = await tx.execute(sql`
      insert into suite_item (project_id, suite_id, spec_id, case_id) select ${projectId}, ${id}, x.spec, x.id
      from jsonb_to_recordset(${JSON.stringify([...specs.map((s) => ({ ...s, id: null })), ...cases])}::jsonb) as x(spec uuid, id uuid) on conflict do nothing`)
    const removed = input.removeIds.length === 0 ? [] : await tx.delete(suiteItem).where(and(eq(suiteItem.suiteId, id), inArray(suiteItem.id, input.removeIds))).returning({ id: suiteItem.id })
    await audit(tx, actor, { action: 'suite.change_items', projectId, targetType: 'suite', targetId: id, detail: { added: add.rowCount, removed: removed.length, specs: input.addSpecIds } })
    return { added: add.rowCount ?? 0, removed: removed.length }
  })
}
