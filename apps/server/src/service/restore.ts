import { type CellValue, type Definition, UNSET, type Values } from '@pws/shared'
import { and, asc, desc, eq, gt, lte, sql } from 'drizzle-orm'
import { assetChange, sharedDataRow, sharedDataSet, testCase } from '../db/schema/index.js'
import { applyCaseBatch } from './cases.js'
import { audit, type Ctx, type Queryable, requireRole } from './context.js'
import { AppError, conflict, notFound } from './errors.js'
import { type RowSnapshot, type SharedColumn, snapshot } from './shared-data.js'
import { type AssetType, loadDefinition, recordChange, reinterpret, saveDefinition } from './specs.js'

export interface CaseContent { code: string; name: string; note: string; tags: string[]; values: Values }
export interface SharedContent { name: string; columns: SharedColumn[]; rows: RowSnapshot[] }
export type Content = { columns: Definition['columns']; steps: Definition['steps'] } | CaseContent | SharedContent

/** 後の変更を新しい順に取り消して、指定した版の内容を求める */
const laterChanges = async (db: Queryable, type: AssetType, id: string, version: number): Promise<Record<string, unknown>[]> =>
  (await db.select({ diff: assetChange.diff }).from(assetChange).where(and(eq(assetChange.assetType, type), eq(assetChange.assetId, id), gt(assetChange.toVersion, version))).orderBy(desc(assetChange.toVersion))).map((r) => r.diff as Record<string, unknown>)
const TOO_OLD = '履歴に残っている内容だけでは、この版に戻せません'

async function specAt(db: Queryable, id: string, version: number): Promise<Definition> {
  const t = assetChange
  const where = and(eq(t.assetType, 'spec'), eq(t.assetId, id), sql`${t.diff} ? 'definition'`)
  const [last] = await db.select({ diff: t.diff }).from(t).where(and(where, lte(t.toVersion, version))).orderBy(desc(t.toVersion)).limit(1)
  if (last) return (last.diff as { definition: [Definition, Definition] }).definition[1]
  const [first] = await db.select({ diff: t.diff }).from(t).where(where).orderBy(asc(t.toVersion)).limit(1)
  return first ? (first.diff as { definition: [Definition, Definition] }).definition[0] : loadDefinition(db, id)
}

async function caseAt(db: Queryable, projectId: string, id: string, version: number): Promise<CaseContent> {
  const [now] = await db.select({ code: testCase.code, name: testCase.name, note: testCase.note, tags: testCase.tags, values: testCase.values, version: testCase.version }).from(testCase).where(and(eq(testCase.projectId, projectId), eq(testCase.id, id)))
  if (!now || version > now.version) throw notFound()
  const { version: _, ...content } = now
  const out = { ...content, values: { ...content.values } } as CaseContent
  for (const { deleted, created, restored, ...diff } of await laterChanges(db, 'case', id, version)) {
    if (created || restored) throw new AppError('INVALID_STATE', 'この版の時点では、ケースがありませんでした')
    if (deleted) continue
    for (const [k, v] of Object.entries(diff as Record<string, [unknown, unknown]>)) {
      if (k === 'code' || k === 'name' || k === 'note' || k === 'tags') Object.assign(out, { [k]: v[0] })
      else out.values[k] = v[0] as CellValue
    }
  }
  return { ...out, values: Object.fromEntries(Object.entries(out.values).filter(([, v]) => v.k !== 'unset')) }
}

async function sharedAt(db: Queryable, projectId: string, id: string, version: number): Promise<SharedContent & { version: number }> {
  const [set] = await db.select().from(sharedDataSet).where(and(eq(sharedDataSet.projectId, projectId), eq(sharedDataSet.id, id)))
  if (!set || version > set.version) throw notFound()
  const rows = new Map((await db.select().from(sharedDataRow).where(eq(sharedDataRow.setId, id))).map((r) => [r.id, snapshot(r)]))
  const out = { name: set.name, columns: set.columns as SharedColumn[] }
  for (const d of (await laterChanges(db, 'shared_data', id, version)) as { created?: unknown; before?: Record<string, RowSnapshot> & typeof out; after?: { columns?: unknown }; beforeRows?: RowSnapshot[]; rows?: { creates: { id: string }[] } }[]) {
    if (d.created) throw notFound()
    if (d.rows) {
      for (const c of d.rows.creates) rows.delete(c.id)
      for (const [rowId, r] of Object.entries(d.before as unknown as Record<string, RowSnapshot>)) rows.set(rowId, snapshot({ ...r, id: rowId }))
      continue
    }
    if (d.after?.columns && !d.beforeRows) throw new AppError('INVALID_STATE', TOO_OLD)
    Object.assign(out, { name: d.before!.name, columns: d.before!.columns })
    if (d.beforeRows) { rows.clear(); for (const r of d.beforeRows) rows.set(r.id, r) }
  }
  return { ...out, rows: [...rows.values()].sort((a, b) => a.key.localeCompare(b.key)), version: set.version }
}

/** 過去の版の内容。機密の値を含みうるため、仕様以外は設計者以上だけが見られる */
export async function getRevision({ db, actor }: Ctx, projectId: string, type: AssetType, id: string, version: number): Promise<Content> {
  await requireRole(db, actor, projectId, type === 'spec' ? 'viewer' : 'designer')
  if ((await db.$count(assetChange, and(eq(assetChange.projectId, projectId), eq(assetChange.assetType, type), eq(assetChange.assetId, id), eq(assetChange.toVersion, version)))) === 0) throw notFound()
  if (type === 'spec') return specAt(db, id, version)
  if (type === 'case') return caseAt(db, projectId, id, version)
  const { version: _, ...content } = await sharedAt(db, projectId, id, version)
  return content
}

/** 過去の版を、新しい変更として現在の内容にする。間の履歴は消さない */
export async function restoreRevision(ctx: Ctx, projectId: string, type: AssetType, id: string, version: number, expected: number): Promise<{ version: number }> {
  const { db, actor } = ctx
  await requireRole(db, actor, projectId, 'designer')
  const content = await getRevision(ctx, projectId, type, id, version)
  // いまの検査をもう一度通す。なくなった操作や共通手順を使う版は、戻せない
  if (type === 'spec') return saveDefinition(ctx, projectId, id, expected, content as Definition)
  if (type === 'case') {
    const { values, ...text } = content as CaseContent
    const [row] = await db.select({ specId: testCase.specId, values: testCase.values }).from(testCase).where(and(eq(testCase.projectId, projectId), eq(testCase.id, id)))
    const { columns } = await loadDefinition(db, row!.specId)
    const next = Object.fromEntries(columns.map((c) => [c.key, values[c.key] ? reinterpret(values[c.key]!, undefined, c) : UNSET]))
    const r = await db.transaction((tx) => applyCaseBatch(tx, ctx, projectId, row!.specId, { creates: [], updates: [{ id, version: expected, ...text, values: next }], deletes: [] }))
    return { version: r.versions[id]! }
  }
  const { name, columns, rows } = content as SharedContent
  return db.transaction(async (tx) => {
    const [set] = await tx.select().from(sharedDataSet).where(and(eq(sharedDataSet.projectId, projectId), eq(sharedDataSet.id, id))).for('update')
    if (!set) throw notFound()
    if (set.version !== expected) throw conflict({ name: set.name, columns: set.columns, version: set.version })
    const beforeRows = (await tx.select().from(sharedDataRow).where(eq(sharedDataRow.setId, id))).map(snapshot)
    const next = expected + 1
    await tx.update(sharedDataSet).set({ name, columns, version: next }).where(eq(sharedDataSet.id, id))
    await tx.delete(sharedDataRow).where(eq(sharedDataRow.setId, id))
    // 行の版は集合の版を超えない。集合の版を使えば、前の版を開いている人の保存と取り違えない
    if (rows.length > 0) await tx.insert(sharedDataRow).values(rows.map((r) => ({ ...r, projectId, setId: id, version: next })))
    await recordChange(tx, actor.userId, projectId, 'shared_data', [{ id, version: next, diff: { before: { name: set.name, columns: set.columns }, after: { name, columns }, beforeRows, restored: version } }])
    await audit(tx, actor, { action: 'shared_data.restore', projectId, targetType: 'shared_data', targetId: id, detail: { restored: version, version: next, rows: rows.length } })
    return { version: next }
  })
}
