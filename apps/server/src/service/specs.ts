import { randomUUID } from 'node:crypto'
import { type CellValue, type ColumnDef, type Definition, edgesOf, expand, type ExpandIssue, formatCell, hasRole, MAX_STEPS, normalizeSteps, parseCell, type Procedure, ruleOf, type StepDef, type Values } from '@pws/shared'
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { appUser, assertion, assetChange, folder, sharedDataSet, specColumn, stepDependency, testCase, testSpec, testStep } from '../db/schema/index.js'
import { contentHash } from '../engine/contract.js'
import { audit, type Ctx, hideUnless, type Queryable, requireRole, type Tx } from './context.js'
import { checkSteps } from './steps.js'
import { AppError, conflict, invalid, type Issue, notFound, uniqueOr } from './errors.js'

export type SpecKind = 'integration' | 'scenario' | 'procedure'
const one = <T>(rows: T[]): T => {
  if (rows[0] === undefined) throw notFound()
  return rows[0]
}

// ---- フォルダ ----

const folderColumns = { id: folder.id, parentId: folder.parentId, name: folder.name, version: folder.version }
export type FolderView = { id: string; parentId: string | null; name: string; version: number }

export async function listFolders({ db, actor }: Ctx, projectId: string, kind: SpecKind): Promise<FolderView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  return db.select(folderColumns).from(folder).where(and(eq(folder.projectId, projectId), eq(folder.kind, kind))).orderBy(asc(folder.position), asc(folder.name))
}

const requireFolder = async (db: Queryable, projectId: string, id: string, kind: SpecKind, path: string): Promise<void> => {
  const [row] = await db.select({ id: folder.id }).from(folder).where(and(eq(folder.projectId, projectId), eq(folder.id, id), eq(folder.kind, kind)))
  if (!row) throw invalid(path, 'フォルダが見つかりません')
}

export async function createFolder({ db, actor }: Ctx, projectId: string, input: { kind: SpecKind; parentId: string | null; name: string }): Promise<FolderView> {
  await requireRole(db, actor, projectId, 'designer')
  if (input.parentId) await requireFolder(db, projectId, input.parentId, input.kind, 'parentId')
  return uniqueOr((async () => one(await db.insert(folder).values({ projectId, ...input }).returning(folderColumns)))(), 'name', '同じ場所に同じ名前のフォルダがあります')
}

export async function updateFolder({ db, actor }: Ctx, projectId: string, id: string, version: number, patch: { name?: string | undefined; parentId?: string | null | undefined }): Promise<void> {
  await requireRole(db, actor, projectId, 'designer')
  await uniqueOr(
    db.transaction(async (tx) => {
      // 移動どうしが同時に進むと循環ができるため、プロジェクト内のフォルダをまとめてロックする
      const all = await tx.select({ id: folder.id, parentId: folder.parentId, kind: folder.kind }).from(folder).where(eq(folder.projectId, projectId)).orderBy(folder.id).for('update')
      const self = one(all.filter((f) => f.id === id))
      if (patch.parentId) {
        await requireFolder(tx, projectId, patch.parentId, self.kind, 'parentId')
        for (let p: string | null | undefined = patch.parentId; p; p = all.find((f) => f.id === p)?.parentId) {
          if (p === id) throw invalid('parentId', '自分の中へは移動できません')
        }
      }
      const where = and(eq(folder.projectId, projectId), eq(folder.id, id))
      const rows = await tx.update(folder).set({ ...patch, version: sql`${folder.version} + 1` }).where(and(where, eq(folder.version, version))).returning({ id: folder.id })
      if (rows.length === 0) throw conflict(one(await tx.select(folderColumns).from(folder).where(where)))
    }),
    'name', '同じ場所に同じ名前のフォルダがあります',
  )
}

export async function deleteFolder({ db, actor }: Ctx, projectId: string, id: string): Promise<void> {
  await requireRole(db, actor, projectId, 'designer')
  await db.transaction(async (tx) => {
    one(await tx.select({ id: folder.id }).from(folder).where(and(eq(folder.projectId, projectId), eq(folder.id, id))).for('update'))
    const [child] = await tx.select({ id: folder.id }).from(folder).where(eq(folder.parentId, id)).limit(1)
    const [spec] = await tx.select({ id: testSpec.id }).from(testSpec).where(and(eq(testSpec.folderId, id), isNull(testSpec.archivedAt))).limit(1)
    if (child || spec) throw new AppError('INVALID_STATE', '中にフォルダやテスト仕様があるため削除できません')
    // 保管済みの仕様は最上位へ移し、フォルダだけを消す
    await tx.update(testSpec).set({ folderId: null }).where(eq(testSpec.folderId, id))
    await tx.delete(folder).where(eq(folder.id, id))
  })
}

// ---- テスト仕様 ----

export type SpecSummary = { id: string; folderId: string | null; code: string; name: string; tags: string[]; caseCount: number; version: number }

export async function listSpecs({ db, actor }: Ctx, projectId: string, kind: SpecKind): Promise<SpecSummary[]> {
  await requireRole(db, actor, projectId, 'viewer')
  return db
    .select({
      id: testSpec.id, folderId: testSpec.folderId, code: testSpec.code, name: testSpec.name, tags: testSpec.tags, version: testSpec.version,
      // 条件は and/eq で組む。sql に列を直接書くと表名が省かれ、別の表の列と取り違える
      caseCount: sql<number>`(select count(*)::int from ${testCase} where ${and(eq(testCase.specId, testSpec.id), isNull(testCase.deletedAt))})`,
    })
    .from(testSpec)
    .where(and(eq(testSpec.projectId, projectId), eq(testSpec.kind, kind), isNull(testSpec.archivedAt)))
    .orderBy(asc(testSpec.code))
}

export interface SpecInput { kind: SpecKind; folderId: string | null; code: string; name: string; tags?: string[] | undefined }
export async function createSpec({ db, actor }: Ctx, projectId: string, input: SpecInput): Promise<{ id: string }> {
  await requireRole(db, actor, projectId, 'designer')
  if (input.folderId) await requireFolder(db, projectId, input.folderId, input.kind, 'folderId')
  return uniqueOr(
    db.transaction(async (tx) => {
      const row = one(await tx.insert(testSpec).values({ projectId, ...input, contentHash: definitionHash({ columns: [], steps: [] }) }).returning({ id: testSpec.id }))
      await recordChange(tx, actor.userId, projectId, 'spec', [{ id: row.id, version: 1, diff: { created: { code: input.code, name: input.name } } }])
      return row
    }),
    'code', '同じコードのテスト仕様があります（保管済みのものを含む）',
  )
}

export async function loadColumns(db: Queryable, specId: string): Promise<ColumnDef[]> {
  const rows = await db.select().from(specColumn).where(eq(specColumn.specId, specId)).orderBy(asc(specColumn.position))
  return rows.map((c) => {
    const { options } = c.constraints as { options?: string[] }
    return { key: c.key, title: c.title, role: c.role, type: c.type, required: c.required, sensitive: c.sensitive, ...(options && { options }) }
  })
}

export type SpecView = Omit<SpecSummary, 'caseCount'> & { kind: SpecKind; description: string; archived: boolean } & Definition

export async function getSpec({ db, actor }: Ctx, projectId: string, id: string): Promise<SpecView> {
  await requireRole(db, actor, projectId, 'viewer')
  const s = one(await db.select().from(testSpec).where(and(eq(testSpec.projectId, projectId), eq(testSpec.id, id))))
  return {
    id: s.id, kind: s.kind, folderId: s.folderId, code: s.code, name: s.name, description: s.description, tags: s.tags, version: s.version,
    archived: s.archivedAt !== null, ...(await loadDefinition(db, id)),
  }
}

async function loadSteps(db: Queryable, specId: string): Promise<StepDef[]> {
  const rows = await db.select().from(testStep).where(eq(testStep.specId, specId)).orderBy(asc(testStep.position))
  const checks = await db.select().from(assertion).where(eq(assertion.specId, specId)).orderBy(asc(assertion.position))
  const links = await db.select().from(stepDependency).where(eq(stepDependency.specId, specId))
  const order = new Map(rows.map((r, i) => [r.id, i]))
  links.sort((a, b) => order.get(a.fromStepId)! - order.get(b.fromStepId)!)
  return normalizeSteps(rows.map((r) => ({
    key: r.key, name: r.name, kind: r.kind, ...(r.operationId && { operationId: r.operationId }), ...(r.procedureId && { procedureId: r.procedureId }), ...(r.config as object), day: r.dayOffset,
    after: links.filter((l) => l.toStepId === r.id).map((l) => ({ key: rows[order.get(l.fromStepId)!]!.key, ...(l.branch && { branch: l.branch }) })),
    assertions: checks.filter((a) => a.stepId === r.id).map(({ name, rule, enabled }) => ({ name, rule, enabled })),
  }) as StepDef))
}

/** 共通手順を、その中で呼ぶものも含めて読む */
export async function loadProcedures(db: Queryable, projectId: string, def: Definition): Promise<Map<string, Procedure>> {
  const found = new Map<string, Procedure>()
  let wanted = proceduresIn(def)
  while (wanted.length > 0) {
    const specs = await db.select({ id: testSpec.id, name: testSpec.name }).from(testSpec).where(and(eq(testSpec.projectId, projectId), eq(testSpec.kind, 'procedure'), inArray(testSpec.id, wanted)))
    const next: string[] = []
    for (const s of specs) {
      const definition = await loadDefinition(db, s.id)
      found.set(s.id, { name: s.name, definition })
      next.push(...proceduresIn(definition))
    }
    wanted = [...new Set(next)].filter((id) => !found.has(id))
  }
  return found
}
const proceduresIn = (def: Definition): string[] => [...new Set(def.steps.flatMap((s) => (s.kind === 'procedure' ? [s.procedureId] : [])))]

/** 共通手順を展開した、実行する形の定義 */
export async function loadExpanded(db: Queryable, projectId: string, specId: string): Promise<{ source: Definition; definition: Definition; issues: ExpandIssue[]; tooLarge?: true }> {
  const source = await loadDefinition(db, specId)
  return { source, ...expand(source, await loadProcedures(db, projectId, source)) }
}
/** 共通手順と、それを使う仕様の変更・実行が、互いの途中の状態を読まないようにする */
export const lockProcedures = (tx: Tx, projectId: string): Promise<unknown> => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('pws.procedure:' || ${projectId}, 0))`)

export const loadDefinition = async (db: Queryable, specId: string): Promise<Definition> => ({ columns: await loadColumns(db, specId), steps: await loadSteps(db, specId) })
/** 列名など、実行に影響しない見た目の違いは含めない */
export const definitionHash = (d: Definition): string => contentHash({ ...d, columns: d.columns.map(({ title: _, ...c }) => c) })

/** 版が一致する仕様をロックする。違えば現在の版を添えて409 */
async function lockSpec(tx: Tx, projectId: string, id: string, version: number): Promise<typeof testSpec.$inferSelect> {
  const row = one(await tx.select().from(testSpec).where(and(eq(testSpec.projectId, projectId), eq(testSpec.id, id))).for('update'))
  if (row.version !== version) throw conflict({ name: row.name, code: row.code, version: row.version })
  return row
}

export interface SpecPatch {
  folderId?: string | null | undefined; code?: string | undefined; name?: string | undefined; description?: string | undefined; tags?: string[] | undefined; archived?: boolean | undefined
}
export async function updateSpec({ db, actor }: Ctx, projectId: string, id: string, version: number, { archived, ...patch }: SpecPatch): Promise<{ version: number }> {
  await requireRole(db, actor, projectId, 'designer')
  return uniqueOr(
    db.transaction(async (tx) => {
      const before = await lockSpec(tx, projectId, id, version)
      if (patch.folderId) await requireFolder(tx, projectId, patch.folderId, before.kind, 'folderId')
      if (archived && before.kind === 'procedure') {
        const users = await usersOf(tx, id)
        if (users.length > 0) throw new AppError('INVALID_STATE', `この共通手順は使われています（${users.slice(0, 5).map((u) => u.code).join('、')}${users.length > 5 ? ' など' : ''}）`)
      }
      const set = { ...patch, ...(archived !== undefined && { archivedAt: archived ? new Date() : null }) }
      if (archived === false) {
        // 保管している間に、使っている共通手順が変わったことがある
        await lockProcedures(tx, projectId)
        Object.assign(set, { contentHash: definitionHash((await loadExpanded(tx, projectId, id)).definition) })
      }
      await tx.update(testSpec).set({ ...set, version: version + 1, updatedAt: new Date() }).where(eq(testSpec.id, id))
      const diff = Object.fromEntries(Object.entries({ ...patch, archived }).filter(([, v]) => v !== undefined).map(([k, v]) => [k, [k === 'archived' ? before.archivedAt !== null : before[k as keyof typeof before], v]]))
      await recordChange(tx, actor.userId, projectId, 'spec', [{ id, version: version + 1, diff }])
      if (archived !== undefined) await audit(tx, actor, { action: 'spec.archive', projectId, targetType: 'spec', targetId: id, detail: { archived } })
      return { version: version + 1 }
    }),
    'code', '同じコードのテスト仕様があります（保管済みのものを含む）',
  )
}

function checkColumns(columns: readonly ColumnDef[]): Issue[] {
  const issues: Issue[] = []
  const seen = new Set<string>()
  columns.forEach((c, i) => {
    if (seen.has(c.key)) issues.push({ path: `columns.${i}.key`, message: `参照名 ${c.key} が重複しています` })
    if (RESERVED.has(c.key)) issues.push({ path: `columns.${i}.key`, message: `${c.key} は組み込みの列が使う名前です` })
    if (c.type === 'select' && !c.options?.length) issues.push({ path: `columns.${i}.options`, message: '選択肢を1つ以上入力してください' })
    seen.add(c.key)
  })
  return issues
}
const RESERVED = new Set(['code', 'name', 'note', 'tags', 'latest', 'first', 'created', 'deleted', 'restored'])

export const caseHash = (values: Values): string => contentHash(values)

/** 列の型や選択肢が変わったら、入力済みの値を新しい型で読み直す。読めない値は原文のまま不正値として残す */
export function reinterpret(value: CellValue, before: ColumnDef | undefined, after: ColumnDef): CellValue {
  return parseCell(formatCell(value, before ? ruleOf(before) : { type: 'text' }), ruleOf(after))
}

export async function saveDefinition({ db, actor }: Ctx, projectId: string, id: string, version: number, raw: Definition): Promise<{ version: number; convertedCases: number }> {
  await requireRole(db, actor, projectId, 'designer')
  return db.transaction(async (tx) => {
    await lockProcedures(tx, projectId)
    const { kind } = await lockSpec(tx, projectId, id, version)
    const input: Definition = { columns: raw.columns, steps: normalizeSteps(raw.steps) }
    const procedures = await loadProcedures(tx, projectId, input)
    if (kind === 'procedure') procedures.set(id, { name: 'この共通手順', definition: input })
    const issues = [...checkColumns(input.columns), ...(await checkSteps(tx, projectId, input, { kind, procedures }))]
    if (issues.length > 0) throw new AppError('VALIDATION_FAILED', '定義に誤りがあります', { issues })
    const before = await loadDefinition(tx, id)
    await tx.delete(specColumn).where(eq(specColumn.specId, id))
    if (input.columns.length > 0) {
      await tx.insert(specColumn).values(input.columns.map(({ options, ...c }, position) => ({ specId: id, ...c, constraints: c.type === 'select' ? { options } : {}, position })))
    }
    await tx.delete(testStep).where(eq(testStep.specId, id))
    await insertSteps(tx, projectId, id, input.steps)
    const changed = input.columns.filter((c) => {
      const old = before.columns.find((b) => b.key === c.key)
      return !old || contentHash(ruleOf(old)) !== contentHash(ruleOf(c))
    })
    const convertedCases = await convertCases(tx, actor.userId, projectId, id, before.columns, changed)
    await tx.update(testSpec).set({ contentHash: definitionHash(expand(input, procedures).definition), version: version + 1, updatedAt: new Date() }).where(eq(testSpec.id, id))
    if (kind === 'procedure') {
      // 呼び出す側の結果も「編集前」になるよう、展開した内容のハッシュを計算し直す
      for (const user of await usersOf(tx, id)) {
        const { definition, tooLarge, issues: found } = await loadExpanded(tx, projectId, user.id)
        // 入力を機密に変えたとき、呼び出す側に書いた値が、手順を見る人に見えたまま残らないようにする
        if (found.some((i) => i.exposed)) throw new AppError('VALIDATION_FAILED', `この共通手順を使う「${user.name}」が、機密の入力に固定値を渡しています。先に「${user.name}」の値を、機密の列か秘密値の参照に変えてください`)
        if (tooLarge) throw new AppError('VALIDATION_FAILED', `この共通手順を使う「${user.name}」の工程が、展開すると${MAX_STEPS}件を超えます`)
        await tx.update(testSpec).set({ contentHash: definitionHash(definition) }).where(eq(testSpec.id, user.id))
      }
    }
    await recordChange(tx, actor.userId, projectId, 'spec', [{ id, version: version + 1, diff: { definition: [before, input] } }])
    await audit(tx, actor, { action: 'spec.update_definition', projectId, targetType: 'spec', targetId: id, detail: { version: version + 1, convertedCases } })
    return { version: version + 1, convertedCases }
  })
}

export type Usage = { id: string; kind: SpecKind; code: string; name: string; /** 別の共通手順を通して使っている */ indirect: boolean }
/** 共通手順を呼び出す仕様。別の共通手順を通すものも含む */
async function usersOf(db: Queryable, procedureId: string): Promise<Usage[]> {
  const { rows } = await db.execute<Usage>(sql`
    with recursive u(id, depth) as (
      select distinct spec_id, 1 from test_step where procedure_id = ${procedureId}
      union select t.spec_id, u.depth + 1 from test_step t join u on t.procedure_id = u.id where u.depth < 10)
    select s.id, s.kind, s.code, s.name, min(u.depth) > 1 as indirect from u join test_spec s on s.id = u.id where s.archived_at is null group by s.id order by s.code`)
  return rows
}
export async function listUsages({ db, actor }: Ctx, projectId: string, id: string): Promise<Usage[]> {
  await requireRole(db, actor, projectId, 'viewer')
  one(await db.select({ id: testSpec.id }).from(testSpec).where(and(eq(testSpec.projectId, projectId), eq(testSpec.id, id))))
  return usersOf(db, id)
}

async function insertSteps(tx: Tx, projectId: string, specId: string, steps: readonly StepDef[]): Promise<void> {
  if (steps.length === 0) return
  const rows = steps.map(({ key, name, kind, assertions, ...rest }, position) => {
    const { operationId, procedureId, day, after: _, ...config } = rest as Omit<typeof rest, 'operationId'> & { operationId?: string; procedureId?: string }
    return { id: randomUUID(), projectId, specId, key, name, kind, operationId, procedureId, dayOffset: day ?? 0, config, position, assertions }
  })
  await tx.insert(testStep).values(rows.map(({ assertions: _, ...r }) => r))
  const ids = new Map(rows.map((r) => [r.key, r.id]))
  const links = [...edgesOf(steps)].flatMap(([to, edges]) => edges.map((e) => ({ specId, fromStepId: ids.get(e.key)!, toStepId: ids.get(to)!, branch: e.branch ?? '' })))
  if (links.length > 0) await tx.insert(stepDependency).values(links)
  const checks = rows.flatMap((r) => r.assertions.map((a, position) => ({ specId, stepId: r.id, ...a, position })))
  if (checks.length > 0) await tx.insert(assertion).values(checks)
}

async function convertCases(tx: Tx, userId: string, projectId: string, specId: string, before: readonly ColumnDef[], changed: readonly ColumnDef[]): Promise<number> {
  if (changed.length === 0) return 0
  const rows = await tx
    .select({ id: testCase.id, values: testCase.values, version: testCase.version })
    .from(testCase)
    .where(and(eq(testCase.specId, specId), sql`${testCase.values} ?| ${sql.param(changed.map((c) => c.key))}::text[]`))
    .orderBy(testCase.id)
    .for('update')
  const updates = rows.flatMap((r) => {
    const diff: Record<string, [CellValue, CellValue]> = {}
    const values = { ...r.values }
    for (const c of changed) {
      const old = values[c.key]
      if (!old) continue
      const next = reinterpret(old, before.find((b) => b.key === c.key), c)
      if (contentHash(next) === contentHash(old)) continue
      diff[c.key] = [old, next]
      values[c.key] = next
    }
    return Object.keys(diff).length > 0 ? [{ id: r.id, version: r.version + 1, values, contentHash: caseHash(values), diff }] : []
  })
  await writeCases(tx, userId, updates)
  await recordChange(tx, userId, projectId, 'case', updates)
  return updates.length
}

/** 多数の行を1文で更新する */
export async function writeCases(tx: Tx, userId: string, rows: readonly { id: string; version: number; values: Values; contentHash: string }[]): Promise<void> {
  if (rows.length === 0) return
  await tx.execute(sql`
    update ${testCase} c set "values" = x."values", content_hash = x."contentHash", version = x.version, updated_at = now(), updated_by = ${userId}
    from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as x(id uuid, version int, "values" jsonb, "contentHash" text) where c.id = x.id`)
}

// ---- 変更履歴 ----

export type AssetType = 'spec' | 'case' | 'shared_data' | 'requirement' | 'condition'
export async function recordChange(tx: Queryable, userId: string, projectId: string, assetType: AssetType, rows: readonly { id: string; version: number; diff: unknown }[]): Promise<void> {
  for (let i = 0; i < rows.length; i += 5000) {
    await tx.insert(assetChange).values(rows.slice(i, i + 5000).map((r) => ({ projectId, assetType, assetId: r.id, toVersion: r.version, diff: r.diff, actorId: userId })))
  }
}

export type HistoryItem = { version: number; at: Date; actor: string | null; diff: unknown }
export async function getHistory({ db, actor }: Ctx, projectId: string, assetType: AssetType, assetId: string): Promise<HistoryItem[]> {
  const role = await requireRole(db, actor, projectId, 'viewer')
  const items = await db
    .select({ version: assetChange.toVersion, at: assetChange.at, actor: appUser.displayName, diff: assetChange.diff })
    .from(assetChange)
    .leftJoin(appUser, eq(appUser.id, assetChange.actorId))
    .where(and(eq(assetChange.projectId, projectId), eq(assetChange.assetType, assetType), eq(assetChange.assetId, assetId)))
    .orderBy(desc(assetChange.toVersion))
    .limit(200)
  if (hasRole(role, 'designer') || (assetType !== 'case' && assetType !== 'shared_data')) return items
  return hideHistory(db, projectId, assetType, assetId, items)
}

/** 履歴に残る機密の列の値を伏せる。形が分からないものは見せない */
async function hideHistory(db: Queryable, projectId: string, assetType: 'case' | 'shared_data', assetId: string, items: HistoryItem[]): Promise<HistoryItem[]> {
  if (assetType === 'case') {
    const columns = await db.select({ key: specColumn.key }).from(specColumn).innerJoin(testCase, eq(testCase.specId, specColumn.specId)).where(and(eq(testCase.projectId, projectId), eq(testCase.id, assetId), eq(specColumn.sensitive, false)))
    const hide = hideUnless(new Set(columns.map((c) => c.key)))
    return items.map((i) => ({ ...i, diff: Object.fromEntries(Object.entries(i.diff as Record<string, unknown>).map(([k, v]) => {
      if (['code', 'name', 'note', 'tags', 'deleted'].includes(k)) return [k, v]
      if (k === 'created' || k === 'restored') { const c = v as { values: Values }; return [k, { ...c, values: hide(c.values) }] }
      return [k, (v as CellValue[]).map((x) => hide({ [k]: x })[k])]
    })) }))
  }
  const [set] = await db.select({ columns: sharedDataSet.columns }).from(sharedDataSet).where(and(eq(sharedDataSet.projectId, projectId), eq(sharedDataSet.id, assetId)))
  const hide = hideUnless(new Set((set?.columns as { key: string; sensitive: boolean }[] | undefined ?? []).filter((c) => !c.sensitive).map((c) => c.key)))
  const walk = (v: unknown, key?: string): unknown => {
    if (key === 'values') return hide(v as Values)
    if (Array.isArray(v)) return v.map((x) => walk(x))
    return typeof v === 'object' && v !== null ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)])) : v
  }
  return items.map((i) => ({ ...i, diff: walk(i.diff) }))
}
