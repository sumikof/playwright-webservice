import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { type AttemptStatus, type CellValue, hasRole, type ProjectRole, type Values, type Verdict } from '@pws/shared'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { caseGeneration, sharedDataSet, specColumn, testCase, testSpec } from '../db/schema/index.js'
import { contentHash } from '../engine/contract.js'
import { audit, type Ctx, hideUnless, type Queryable, requireRole, type Tx } from './context.js'
import { SharedReads } from './shared-read.js'
import { AppError, type Issue, notFound, uniqueOr } from './errors.js'
import { once } from './idempotency.js'
import type { FailureCause } from './reviews.js'
import { loadAssets, pickEnv } from './preflight.js'
import { caseHash, recordChange, writeCases } from './specs.js'

export type CaseState = {
  id: string; latest: Verdict; first: Verdict; attempts: number; running: boolean; status: AttemptStatus | null; executedAt: string | null
  /** 最新結果が、現在の内容ではなく編集前の内容に対するもの */
  stale: boolean
  executionId: string | null; attemptId: string | null
  /** 最新結果の環境。環境を替えて実行しても、最後に始めた試行を最新とする */
  environment: string | null
  /** latest が手動判定によるもの */ manual: boolean
  /** 最新の試行に記録した原因と障害票 */ cause: FailureCause | null; ticketId: string | null
}
export interface CaseFilter { q?: string | undefined; verdicts?: Verdict[] | undefined; caseIds?: string[] | undefined }

/** 条件に合う全ケースのIDと最新結果を、表の順序で返す */
export async function queryCases(ctx: Ctx, projectId: string, specId: string, filter: CaseFilter): Promise<CaseState[]> {
  const role = await requireRole(ctx.db, ctx.actor, projectId, 'viewer')
  await requireSpec(ctx.db, projectId, specId)
  return selectCaseStates(ctx.db, specId, filter, role)
}
const allStates = new SharedReads<Buffer<ArrayBuffer>>()
const compress = promisify(gzip)
/** 全件の結果を、gzip で縮めた応答の JSON で返す。表を開いている全員が、結果が届くたびに読み直すため、問い合わせ・変換・圧縮をまとめる。条件がなければ、役割によらず同じ内容になる */
export async function allCaseStates({ db, actor }: Ctx, projectId: string, specId: string): Promise<Buffer<ArrayBuffer>> {
  const role = await requireRole(db, actor, projectId, 'viewer')
  await requireSpec(db, projectId, specId)
  return allStates.read(specId, async () => compress(JSON.stringify({ items: await selectCaseStates(db, specId, {}, role) }), { level: 1 }))
}

/** 機密でない列。閲覧者と実行者には、これ以外の値を見せず、検索もさせない */
export const visibleColumns = async (db: Queryable, specId: string): Promise<Set<string>> =>
  new Set((await db.select({ key: specColumn.key }).from(specColumn).where(and(eq(specColumn.specId, specId), eq(specColumn.sensitive, false)))).map((c) => c.key))

export async function selectCaseStates(db: Queryable, specId: string, { q, verdicts, caseIds }: CaseFilter, role: ProjectRole): Promise<CaseState[]> {
  const visible = q && !hasRole(role, 'designer') ? [...await visibleColumns(db, specId)] : undefined
  const like = q ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : undefined
  const { rows } = await db.execute<CaseState>(sql`
    select c.id, coalesce(a.latest_verdict, 'PENDING') as latest, coalesce(a.first_verdict, 'PENDING') as first, coalesce(a.attempt_count, 0) as attempts,
      a.id is not null and a.finished_at is null as running, a.status, a.finished_at as "executedAt", a.execution_id as "executionId", a.id as "attemptId", n.name as environment, a.manual_verdict is not null as manual, f.cause, f.ticket_id as "ticketId",
      coalesce(cr.content_hash <> c.content_hash or sr.content_hash <> s.content_hash, false) as stale
    from test_case c
    join test_spec s on s.id = c.spec_id
    left join lateral (
      select t.*, e.latest_verdict, e.first_verdict, e.attempt_count, e.environment_id from execution e
      -- 実行ごとに索引で1件へ絞る。まとめて結合すると、大量に開始した直後は統計が古く、数秒かかる計画になる
      cross join lateral (select * from execution_attempt where execution_id = e.id order by attempt_no desc limit 1) t
      where e.case_id = c.id order by t.queue_no desc limit 1) a on true
    left join lateral (select cause, ticket_id from failure_note where attempt_id = a.id order by at desc limit 1) f on true
    left join environment n on n.id = a.environment_id
    left join asset_revision cr on cr.id = a.case_revision_id
    left join asset_revision sr on sr.id = a.spec_revision_id
    where c.spec_id = ${specId} and c.deleted_at is null
      ${like ? sql`and (c.code ilike ${like} or c.name ilike ${like} or c.note ilike ${like} or exists (select 1 from jsonb_each(c."values") v where ${visible ? sql`v.key = any(${sql.param(visible)}::text[]) and` : sql``} coalesce(v.value->>'v', v.value->>'raw', v.value->>'path') ilike ${like}))` : sql``}
      ${verdicts ? sql`and coalesce(a.latest_verdict, 'PENDING')::text = any(${sql.param(verdicts)}::text[])` : sql``}
      ${caseIds ? sql`and c.id = any(${sql.param(caseIds)}::uuid[])` : sql``}
    order by c.position, c.id`)
  const outdated = await withOldAssets(db, rows.flatMap((r) => (r.attemptId && !r.stale ? [r.attemptId] : [])))
  return outdated.size === 0 ? rows : rows.map((r) => (r.attemptId && outdated.has(r.attemptId) ? { ...r, stale: true } : r))
}

/** 使った共通データか環境別の値が、その後に変わった試行。共通データは、行ではなく1つの表の単位で比べる */
async function withOldAssets(db: Queryable, attemptIds: string[]): Promise<Set<string>> {
  if (attemptIds.length === 0) return new Set()
  const ids = sql`${sql.param(attemptIds)}::uuid[]`
  const { rows: used } = await db.execute<{ id: string; projectId: string; environmentId: string; type: string; assetId: string; hash: string; content: unknown }>(sql`
    select r.id, r.project_id as "projectId", u.environment_id as "environmentId", r.asset_type as type, r.asset_id as "assetId", r.content_hash as hash, case when r.asset_type = 'environment' then r.content end as content
    from (select distinct aa.revision_id, e.environment_id from attempt_asset aa join execution_attempt t on t.id = aa.attempt_id join execution e on e.id = t.execution_id where aa.attempt_id = any(${ids})) u
    join asset_revision r on r.id = u.revision_id`)
  const old: { id: string; environmentId: string }[] = []
  for (const [environmentId, list] of Map.groupBy(used, (u) => u.environmentId)) {
    const assets = await loadAssets(db, list[0]!.projectId, environmentId)
    const codes = new Map((await db.select({ id: sharedDataSet.id, code: sharedDataSet.code }).from(sharedDataSet).where(eq(sharedDataSet.projectId, list[0]!.projectId))).map((s) => [s.id, s.code]))
    for (const u of list) {
      const code = codes.get(u.assetId) ?? ''
      const now = u.type === 'environment' ? pickEnv(assets.env, Object.keys(u.content as object)) : Object.hasOwn(assets.shared, code) ? { code, ...assets.shared[code]! } : null
      if (contentHash(now) !== u.hash) old.push({ id: u.id, environmentId })
    }
  }
  if (old.length === 0) return new Set()
  const { rows } = await db.execute<{ id: string }>(sql`
    select distinct aa.attempt_id as id from attempt_asset aa join execution_attempt t on t.id = aa.attempt_id join execution e on e.id = t.execution_id
    join jsonb_to_recordset(${JSON.stringify(old)}::jsonb) as o(id uuid, "environmentId" uuid) on o.id = aa.revision_id and o."environmentId" = e.environment_id
    where aa.attempt_id = any(${ids})`)
  return new Set(rows.map((r) => r.id))
}

export async function requireSpec(db: Queryable, projectId: string, specId: string): Promise<void> {
  const rows = await db.select({ id: testSpec.id }).from(testSpec).where(and(eq(testSpec.projectId, projectId), eq(testSpec.id, specId)))
  if (rows.length === 0) throw notFound()
}

const caseColumns = { id: testCase.id, version: testCase.version, code: testCase.code, name: testCase.name, note: testCase.note, tags: testCase.tags, values: testCase.values }
export type CaseView = { id: string; version: number; code: string; name: string; note: string; tags: string[]; values: Values }

export async function getCases({ db, actor }: Ctx, projectId: string, specId: string, ids: string[]): Promise<CaseView[]> {
  const role = await requireRole(db, actor, projectId, 'viewer')
  await requireSpec(db, projectId, specId)
  // 1,000件ずつ、何度も呼ばれる。id を1つの配列で渡し、行を組み立て直さずに受け取る
  const { rows } = await db.execute<CaseView>(sql`select id, version, code, name, note, tags, "values" from test_case where spec_id = ${specId} and id = any(${sql.param(ids)}::uuid[]) and deleted_at is null`)
  if (hasRole(role, 'designer')) return rows
  const hide = hideUnless(await visibleColumns(db, specId))
  return rows.map((r) => ({ ...r, values: hide(r.values) }))
}

interface Fields { code?: string | undefined; name?: string | undefined; note?: string | undefined; tags?: string[] | undefined }
export interface CaseBatch {
  /** ID は呼び出し側が決める。削除済みのIDなら、その行を元に戻す。afterId=null は先頭 */
  creates: (Fields & { id: string; afterId: string | null; values: Values; /** 生成の条件から作ったケース */ generationId?: string | undefined })[]
  /** values は変更した列だけ。未設定は { k: 'unset' } */
  updates: (Fields & { id: string; version: number; values: Values })[]
  deletes: { id: string; version: number }[]
}
export type CaseBatchResult = { versions: Record<string, number> }
export type CaseConflict = { id: string; current: CaseView | null }

/** 未設定の列は保存しない */
const compact = (values: Values): Values => Object.fromEntries(Object.entries(values).filter(([, v]) => v.k !== 'unset'))
const FIELDS = ['code', 'name', 'note', 'tags'] as const

export async function updateCases(ctx: Ctx, projectId: string, specId: string, idempotencyKey: string, batch: CaseBatch): Promise<CaseBatchResult> {
  await requireRole(ctx.db, ctx.actor, projectId, 'designer')
  return uniqueOr(
    ctx.db.transaction((tx) => once(tx, ctx.actor, idempotencyKey, { specId, batch }, () => applyCaseBatch(tx, ctx, projectId, specId, batch))),
    'creates', '追加する行のIDがすでに使われています',
  )
}

/** 全件が成立するか、全件とも反映しないかのどちらか */
export async function applyCaseBatch(tx: Tx, { actor }: Pick<Ctx, 'actor'>, projectId: string, specId: string, batch: CaseBatch): Promise<CaseBatchResult> {
  const { creates, updates, deletes } = batch
  const all = [...creates, ...updates, ...deletes].map((r) => r.id)
  if (new Set(all).size !== all.length) throw new AppError('VALIDATION_FAILED', '同じケースが複数回指定されています')
  // 列の定義の変更とは直列にし、行どうしの更新は並行に進める
  const [spec] = await tx.select({ archivedAt: testSpec.archivedAt }).from(testSpec).where(and(eq(testSpec.projectId, projectId), eq(testSpec.id, specId))).for(creates.length > 0 ? 'update' : 'share')
  if (!spec) throw notFound()
  if (spec.archivedAt) throw new AppError('INVALID_STATE', '保管済みのテスト仕様は変更できません')

  const known = new Set((await tx.select({ key: specColumn.key }).from(specColumn).where(eq(specColumn.specId, specId))).map((c) => c.key))
  const unknown = [...creates, ...updates].flatMap((r) => Object.keys(r.values).filter((k) => !known.has(k)).map((k) => ({ path: `${r.id}.${k}`, message: 'この列は定義にありません' })))
  if (unknown.length > 0) throw new AppError('VALIDATION_FAILED', '列の定義が変わりました。画面を読み込み直してください', { issues: unknown.slice(0, 100) })

  const rows = all.length === 0 ? [] : await tx
    .select({ ...caseColumns, deletedAt: testCase.deletedAt })
    .from(testCase)
    .where(and(eq(testCase.specId, specId), sql`${testCase.id} = any(${sql.param(all)}::uuid[])`))
    .orderBy(testCase.id)
    .for('update')
  const byId = new Map(rows.map((r) => [r.id, r]))
  const view = ({ deletedAt: _, ...r }: (typeof rows)[number]): CaseView => r
  const conflicts: CaseConflict[] = []
  for (const u of [...updates, ...deletes]) {
    const r = byId.get(u.id)
    if (!r || r.deletedAt || r.version !== u.version) conflicts.push({ id: u.id, current: r && !r.deletedAt ? view(r) : null })
  }
  for (const c of creates) {
    const r = byId.get(c.id)
    if (r && !r.deletedAt) conflicts.push({ id: c.id, current: view(r) })
  }
  if (conflicts.length > 0) throw new AppError('CONFLICT', `他の利用者が先に変更した行が${conflicts.length}件あります。保存していません`, { current: conflicts })

  const origins = [...new Set(creates.flatMap((c) => c.generationId ?? []))]
  if (origins.length > 0 && (await tx.select({ id: caseGeneration.id }).from(caseGeneration).where(and(eq(caseGeneration.specId, specId), inArray(caseGeneration.id, origins)))).length !== origins.length) throw notFound()

  const versions: Record<string, number> = {}
  const changes: { id: string; version: number; diff: Record<string, unknown> }[] = []
  const written: { id: string; version: number; values: Values; contentHash: string; code: string; name: string; note: string; tags: string[] }[] = []
  for (const u of updates) {
    const r = byId.get(u.id)!
    const values = compact({ ...r.values, ...u.values })
    const diff: Record<string, unknown> = {}
    for (const f of FIELDS) if (u[f] !== undefined && String(u[f]) !== String(r[f])) diff[f] = [r[f], u[f]]
    for (const [k, v] of Object.entries(u.values)) diff[k] = [r.values[k] ?? ({ k: 'unset' } satisfies CellValue), v]
    const version = r.version + 1
    written.push({ id: u.id, version, values, contentHash: caseHash(values), code: u.code ?? r.code, name: u.name ?? r.name, note: u.note ?? r.note, tags: u.tags ?? r.tags })
    changes.push({ id: u.id, version, diff })
  }
  const positions = creates.length > 0 ? await placeRows(tx, specId, creates) : new Map<string, number>()
  const inserted: (typeof testCase.$inferInsert)[] = []
  for (const c of creates) {
    const values = compact(c.values)
    const base = { id: c.id, values, contentHash: caseHash(values), code: c.code ?? '', name: c.name ?? '', note: c.note ?? '', tags: c.tags ?? [] }
    const prev = byId.get(c.id)
    const version = (prev?.version ?? 0) + 1
    if (prev) written.push({ ...base, version })
    else inserted.push({ ...base, generationId: c.generationId ?? null, projectId, specId, position: positions.get(c.id)!, updatedBy: actor.userId })
    changes.push({ id: c.id, version, diff: { [prev ? 'restored' : 'created']: { code: base.code, name: base.name, values } } })
  }
  for (const d of deletes) changes.push({ id: d.id, version: d.version + 1, diff: { deleted: true } })

  await checkCodes(tx, specId, all, [...written, ...inserted.map((i) => ({ id: i.id!, code: i.code }))])
  if (deletes.length > 0) {
    await tx.update(testCase).set({ deletedAt: new Date(), updatedBy: actor.userId, updatedAt: new Date(), version: sql`${testCase.version} + 1` }).where(sql`${testCase.id} = any(${sql.param(deletes.map((d) => d.id))}::uuid[])`)
  }
  // ケースIDの入れ替えが途中で一意制約に触れないよう、いったん空にする
  const renamed = written.filter((w) => byId.get(w.id)!.code !== w.code).map((w) => w.id)
  if (renamed.length > 0) await tx.update(testCase).set({ code: '' }).where(sql`${testCase.id} = any(${sql.param(renamed)}::uuid[])`)
  await writeCases(tx, actor.userId, written)
  if (written.length > 0) {
    const restored = [...positions].filter(([id]) => byId.has(id))
    await tx.execute(sql`
      update ${testCase} c set code = x.code, name = x.name, note = x.note, tags = array(select jsonb_array_elements_text(x.tags)), deleted_at = null
      from jsonb_to_recordset(${JSON.stringify(written.map(({ values: _v, contentHash: _h, ...w }) => w))}::jsonb) as x(id uuid, code text, name text, note text, tags jsonb) where c.id = x.id`)
    for (const [id, position] of restored) await tx.update(testCase).set({ position }).where(eq(testCase.id, id))
  }
  for (let i = 0; i < inserted.length; i += 3000) await tx.insert(testCase).values(inserted.slice(i, i + 3000))
  await recordChange(tx, actor.userId, projectId, 'case', changes)
  for (const c of changes) versions[c.id] = c.version
  await audit(tx, actor, { action: 'case.batch_update', projectId, targetType: 'spec', targetId: specId, detail: { created: creates.length, updated: updates.length, deleted: deletes.length } })
  return { versions }
}

async function checkCodes(tx: Tx, specId: string, touched: string[], rows: readonly { id: string; code: string | undefined }[]): Promise<void> {
  const coded = rows.filter((r) => r.code)
  if (coded.length === 0) return
  const taken = await tx
    .select({ code: testCase.code })
    .from(testCase)
    .where(and(eq(testCase.specId, specId), isNull(testCase.deletedAt), sql`${testCase.code} = any(${sql.param(coded.map((r) => r.code))}::text[])`, sql`${testCase.id} <> all(${sql.param(touched)}::uuid[])`))
  const seen = new Set(taken.map((t) => t.code))
  const issues: Issue[] = []
  for (const r of coded) {
    if (seen.has(r.code!)) issues.push({ path: `${r.id}.code`, message: `ケースID ${r.code} が重複しています` })
    seen.add(r.code!)
  }
  if (issues.length > 0) throw new AppError('VALIDATION_FAILED', `ケースIDの重複が${issues.length}件あります。保存していません`, { issues: issues.slice(0, 100) })
}

const GAP = 1024
/** 追加する行の並び位置を決める。前後の間に入る隙間がなくなったら、表全体の番号を振り直す */
async function placeRows(tx: Tx, specId: string, creates: readonly { id: string; afterId: string | null }[]): Promise<Map<string, number>> {
  const existing = await tx.select({ id: testCase.id, position: testCase.position }).from(testCase).where(and(eq(testCase.specId, specId), isNull(testCase.deletedAt))).orderBy(testCase.position, testCase.id)
  const position = new Map(existing.map((e) => [e.id, e.position]))
  const next = new Map<string | null, string | null>()
  let last: string | null = null
  for (const e of existing) {
    next.set(last, e.id)
    last = e.id
  }
  for (const c of creates) {
    // 直前の行が他の人に消されていたら末尾に置く
    const after: string | null = c.afterId === null || position.has(c.afterId) || next.has(c.afterId) || c.afterId === last ? c.afterId : last
    const follower = next.get(after) ?? null
    next.set(after, c.id)
    if (follower) next.set(c.id, follower)
    else last = c.id
  }
  const order: string[] = []
  for (let id = next.get(null); id; id = next.get(id)) order.push(id)

  const placed = new Map<string, number>()
  let crowded = false
  for (let i = 0; i < order.length; ) {
    if (position.has(order[i]!)) { i++; continue }
    let end = i
    while (end < order.length && !position.has(order[end]!)) end++
    const before = i > 0 ? position.get(order[i - 1]!)! : undefined
    const after = end < order.length ? position.get(order[end]!)! : undefined
    const n = end - i
    const from = before ?? (after !== undefined ? after - GAP * (n + 1) : 0)
    const step = after === undefined || before === undefined ? GAP : (after - before) / (n + 1)
    if (step < 1e-6) crowded = true
    for (let k = 0; k < n; k++) placed.set(order[i + k]!, from + step * (k + 1))
    i = end
  }
  if (crowded) {
    await tx.execute(sql`update ${testCase} c set position = x.n * ${GAP} from unnest(${sql.param(order)}::uuid[]) with ordinality as x(id, n) where c.id = x.id`)
    order.forEach((id, i) => { if (placed.has(id)) placed.set(id, (i + 1) * GAP) })
  }
  return placed
}
