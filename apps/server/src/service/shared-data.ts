import { type ColumnDef, hasRole, type Values } from '@pws/shared'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { environment, environmentValue, sharedDataRow, sharedDataSet } from '../db/schema/index.js'
import { audit, type Ctx, hideUnless, requireRole } from './context.js'
import { AppError, conflict, notFound, uniqueOr } from './errors.js'
import { once } from './idempotency.js'
import { recordChange, reinterpret, type SpecKind } from './specs.js'

/** 期待値の列はない。role は使わない */
export type SharedColumn = Omit<ColumnDef, 'role'>
export type SharedSetView = { id: string; code: string; name: string; columns: SharedColumn[]; version: number; rowCount: number }

export async function listSharedSets({ db, actor }: Ctx, projectId: string): Promise<SharedSetView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  const rows = await db
    .select({ id: sharedDataSet.id, code: sharedDataSet.code, name: sharedDataSet.name, columns: sharedDataSet.columns, version: sharedDataSet.version, rowCount: sql<number>`(select count(*)::int from ${sharedDataRow} where ${eq(sharedDataRow.setId, sharedDataSet.id)})` })
    .from(sharedDataSet)
    .where(and(eq(sharedDataSet.projectId, projectId), isNull(sharedDataSet.archivedAt)))
    .orderBy(asc(sharedDataSet.code))
  return rows as SharedSetView[]
}

export async function createSharedSet({ db, actor }: Ctx, projectId: string, input: { code: string; name: string }): Promise<{ id: string }> {
  await requireRole(db, actor, projectId, 'designer')
  return uniqueOr(
    db.transaction(async (tx) => {
      const [row] = await tx.insert(sharedDataSet).values({ projectId, ...input }).returning({ id: sharedDataSet.id })
      await recordChange(tx, actor.userId, projectId, 'shared_data', [{ id: row!.id, version: 1, diff: { created: input } }])
      return row!
    }),
    'code', '同じコードの共通データがあります（保管済みのものを含む）',
  )
}

export type RowSnapshot = { id: string; key: string; environmentId: string | null; values: Values }
export const snapshot = ({ id, key, environmentId, values }: RowSnapshot): RowSnapshot => ({ id, key, environmentId, values })

export interface SharedSetPatch { name?: string | undefined; columns?: SharedColumn[] | undefined; archived?: boolean | undefined }
export async function updateSharedSet({ db, actor }: Ctx, projectId: string, id: string, version: number, { archived, ...patch }: SharedSetPatch): Promise<{ version: number }> {
  await requireRole(db, actor, projectId, 'designer')
  const keys = patch.columns?.map((c) => c.key) ?? []
  if (new Set(keys).size !== keys.length) throw new AppError('VALIDATION_FAILED', '列の参照名が重複しています')
  if (keys.includes('key')) throw new AppError('VALIDATION_FAILED', '列の参照名 key は、行の名前に使っています。別の名前にしてください')
  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(sharedDataSet).where(and(eq(sharedDataSet.projectId, projectId), eq(sharedDataSet.id, id))).for('update')
    if (!before) throw notFound()
    if (before.version !== version) throw conflict({ name: before.name, columns: before.columns, version: before.version })
    await tx.update(sharedDataSet).set({ ...patch, ...(archived !== undefined && { archivedAt: archived ? new Date() : null }), version: version + 1 }).where(eq(sharedDataSet.id, id))
    // 列の型を変えると値も変わる。前の版へ戻せるよう、変える前の行を履歴に残す
    let beforeRows: RowSnapshot[] | undefined
    if (patch.columns) {
      const old = before.columns as SharedColumn[]
      const rows = await tx.select().from(sharedDataRow).where(eq(sharedDataRow.setId, id)).orderBy(sharedDataRow.id).for('update')
      beforeRows = rows.map(snapshot)
      for (const r of rows) {
        const values = { ...r.values }
        for (const c of patch.columns) {
          const prev = old.find((o) => o.key === c.key)
          if (values[c.key]) values[c.key] = reinterpret(values[c.key]!, prev && { ...prev, role: 'input' }, { ...c, role: 'input' })
        }
        if (JSON.stringify(values) !== JSON.stringify(r.values)) await tx.update(sharedDataRow).set({ values, version: r.version + 1 }).where(eq(sharedDataRow.id, r.id))
      }
    }
    await recordChange(tx, actor.userId, projectId, 'shared_data', [{ id, version: version + 1, diff: { before: { name: before.name, columns: before.columns }, after: { ...patch, archived }, beforeRows } }])
    return { version: version + 1 }
  })
}

export type SharedRowView = { id: string; key: string; environmentId: string | null; values: Values; version: number }
export async function listSharedRows({ db, actor }: Ctx, projectId: string, setId: string): Promise<SharedRowView[]> {
  const role = await requireRole(db, actor, projectId, 'viewer')
  const [set] = await db.select({ columns: sharedDataSet.columns }).from(sharedDataSet).where(and(eq(sharedDataSet.projectId, projectId), eq(sharedDataSet.id, setId)))
  if (!set) throw notFound()
  const rows = await db
    .select({ id: sharedDataRow.id, key: sharedDataRow.key, environmentId: sharedDataRow.environmentId, values: sharedDataRow.values, version: sharedDataRow.version })
    .from(sharedDataRow)
    .where(eq(sharedDataRow.setId, setId))
    .orderBy(asc(sharedDataRow.key), sql`${sharedDataRow.environmentId} nulls first`)
  if (hasRole(role, 'designer')) return rows
  const hide = hideUnless(new Set((set.columns as SharedColumn[]).filter((c) => !c.sensitive).map((c) => c.key)))
  return rows.map((r) => ({ ...r, values: hide(r.values) }))
}

export interface SharedBatch {
  creates: { id: string; key: string; environmentId: string | null; values: Values }[]
  updates: { id: string; version: number; key?: string | undefined; environmentId?: string | null | undefined; values: Values }[]
  deletes: { id: string; version: number }[]
}

export async function updateSharedRows({ db, actor }: Ctx, projectId: string, setId: string, idempotencyKey: string, batch: SharedBatch): Promise<{ versions: Record<string, number> }> {
  await requireRole(db, actor, projectId, 'designer')
  return uniqueOr(
    db.transaction((tx) => once(tx, actor, idempotencyKey, { setId, batch }, async () => {
      // 集合の行をまとめてロックし、列の変更や他の保存と直列にする
      const [set] = await tx.select().from(sharedDataSet).where(and(eq(sharedDataSet.projectId, projectId), eq(sharedDataSet.id, setId))).for('update')
      if (!set) throw notFound()
      const known = new Set((set.columns as SharedColumn[]).map((c) => c.key))
      const issues = [...batch.creates, ...batch.updates].flatMap((r) => Object.keys(r.values).filter((k) => !known.has(k)).map((k) => ({ path: `${r.id}.${k}`, message: 'この列は定義にありません' })))
      if (issues.length > 0) throw new AppError('VALIDATION_FAILED', '列の定義が変わりました。画面を読み込み直してください', { issues })
      const envIds = [...new Set([...batch.creates, ...batch.updates].flatMap((r) => (r.environmentId ? [r.environmentId] : [])))]
      const envs = envIds.length === 0 ? [] : await tx.select({ id: environment.id }).from(environment).where(and(eq(environment.projectId, projectId), inArray(environment.id, envIds)))
      if (envs.length !== envIds.length) throw notFound()

      const rows = new Map((await tx.select().from(sharedDataRow).where(eq(sharedDataRow.setId, setId))).map((r) => [r.id, r]))
      const stale = [...batch.updates, ...batch.deletes].filter((u) => rows.get(u.id)?.version !== u.version)
      if (stale.length > 0) {
        throw new AppError('CONFLICT', `他の利用者が先に変更した行が${stale.length}件あります。保存していません`, {
          current: stale.map(({ id }) => { const r = rows.get(id); return { id, current: r ? { id, key: r.key, environmentId: r.environmentId, values: r.values, version: r.version } : null } }),
        })
      }
      const compact = (v: Values): Values => Object.fromEntries(Object.entries(v).filter(([, x]) => x.k !== 'unset'))
      const versions: Record<string, number> = {}
      if (batch.deletes.length > 0) await tx.delete(sharedDataRow).where(inArray(sharedDataRow.id, batch.deletes.map((d) => d.id)))
      // 行の名前を入れ替えても、途中で一意制約に触れないようにする
      for (const u of batch.updates) if (u.key !== undefined || u.environmentId !== undefined) await tx.update(sharedDataRow).set({ key: `\u0001${u.id}` }).where(eq(sharedDataRow.id, u.id))
      for (const u of batch.updates) {
        const r = rows.get(u.id)!
        await tx.update(sharedDataRow).set({ key: u.key ?? r.key, environmentId: u.environmentId === undefined ? r.environmentId : u.environmentId, values: compact({ ...r.values, ...u.values }), version: r.version + 1 }).where(eq(sharedDataRow.id, u.id))
        versions[u.id] = r.version + 1
      }
      if (batch.creates.length > 0) await tx.insert(sharedDataRow).values(batch.creates.map((c) => ({ ...c, projectId, setId, values: compact(c.values) })))
      for (const c of batch.creates) versions[c.id] = 1
      const version = set.version + 1
      await tx.update(sharedDataSet).set({ version }).where(eq(sharedDataSet.id, setId))
      const before = Object.fromEntries([...batch.updates, ...batch.deletes].map((u) => { const r = rows.get(u.id)!; return [u.id, { key: r.key, environmentId: r.environmentId, values: r.values }] }))
      await recordChange(tx, actor.userId, projectId, 'shared_data', [{ id: setId, version, diff: { rows: batch, before } }])
      await audit(tx, actor, { action: 'shared_data.batch_update', projectId, targetType: 'shared_data', targetId: setId, detail: { created: batch.creates.length, updated: batch.updates.length, deleted: batch.deletes.length } })
      return { versions }
    })),
    'key', '同じ名前の行が、同じ環境にあります',
  )
}

/** この共通データを参照している仕様。手順の中の参照と、ケースの値の参照を数える */
export async function listSharedUsages({ db, actor }: Ctx, projectId: string, id: string): Promise<{ id: string; kind: SpecKind; code: string; name: string; inSteps: boolean; cases: number }[]> {
  await requireRole(db, actor, projectId, 'viewer')
  const [set] = await db.select({ code: sharedDataSet.code }).from(sharedDataSet).where(and(eq(sharedDataSet.projectId, projectId), eq(sharedDataSet.id, id)))
  if (!set) throw notFound()
  // 明細の期待では、行と列を付けずに "shared.<コード>" と書く
  const pattern = `"shared\\.${set.code}[."]`
  const { rows } = await db.execute<{ id: string; kind: SpecKind; code: string; name: string; inSteps: boolean; cases: number }>(sql`
    select * from (
      select s.id, s.kind, s.code, s.name,
        exists (select 1 from test_step t left join assertion d on d.step_id = t.id where t.spec_id = s.id and (t.config::text ~ ${pattern} or to_jsonb(d)::text ~ ${pattern})) as "inSteps",
        (select count(*)::int from test_case c where c.spec_id = s.id and c.deleted_at is null and c."values"::text ~ ${pattern}) as cases
      from test_spec s where s.project_id = ${projectId} and s.archived_at is null) x
    where x."inSteps" or x.cases > 0 order by x.code`)
  return rows
}

/** 参照の候補。shared.<集合>.<行>.<列> と env.<名前> */
export async function listReferences({ db, actor }: Ctx, projectId: string): Promise<{ path: string; label: string }[]> {
  await requireRole(db, actor, projectId, 'viewer')
  const sets = await db.select({ code: sharedDataSet.code, name: sharedDataSet.name, columns: sharedDataSet.columns, key: sharedDataRow.key })
    .from(sharedDataSet).innerJoin(sharedDataRow, eq(sharedDataRow.setId, sharedDataSet.id))
    .where(and(eq(sharedDataSet.projectId, projectId), isNull(sharedDataSet.archivedAt))).groupBy(sharedDataSet.id, sharedDataRow.key).orderBy(sharedDataSet.code, sharedDataRow.key)
  const envs = await db.selectDistinct({ key: environmentValue.key }).from(environmentValue).innerJoin(environment, eq(environment.id, environmentValue.environmentId))
    .where(and(eq(environmentValue.projectId, projectId), isNull(environment.archivedAt))).orderBy(environmentValue.key)
  return [
    ...envs.map((e) => ({ path: `env.${e.key}`, label: '環境別の値' })),
    ...sets.flatMap((s) => (s.columns as SharedColumn[]).map((c) => ({ path: `shared.${s.code}.${s.key}.${c.key}`, label: `${s.name} ${c.title}` }))),
  ].slice(0, 5000)
}
