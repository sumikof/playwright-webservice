import { createHash, randomUUID } from 'node:crypto'
import { type CellValue, cellEquals, type ColumnDef, CSV_MASK, type Definition, formatCell, normalizeSteps, parseCell, ruleOf, type StepDef, UNSET, type Values } from '@pws/shared'
import { and, eq, isNull, lt, sql } from 'drizzle-orm'
import type { Db } from '../../db/client.js'
import { environment, importJob, sharedDataSet, testCase, testSpec, testSuite } from '../../db/schema/index.js'
import { canonicalJson } from '../../engine/contract.js'
import { definition as definitionSchema } from '../../http/schemas.js'
import { applyCaseBatch, type CaseBatch, type CaseView } from '../cases.js'
import { audit, type Ctx, requireRole, type Tx } from '../context.js'
import { AppError, type Issue, notFound } from '../errors.js'
import { changePlanItems, createPlan, listAssignees, listPlanItems, listPlans, schedulePlanItems, updatePlan } from '../plans.js'
import { type ConditionFields, linkCases, listConditions, listLinks, listRequirements, type RequirementFields, saveConditions, saveRequirements } from '../quality.js'
import { createSharedSet, listSharedRows, listSharedSets, type SharedColumn, updateSharedRows, updateSharedSet } from '../shared-data.js'
import { createFolder, createSpec, type FolderView, listFolders, loadDefinition, saveDefinition, type SpecKind, updateSpec } from '../specs.js'
import { changeSuiteItems, createSuite, listSuiteItems, listSuites, updateSuite } from '../suites.js'
import { type Bundle, type BundleCase, type BundleSpec, FOLDER_SEPARATOR, mapRefs, TOO_LONG } from './bundle.js'
import { operationRefs } from './export.js'

export type AssetKind = 'spec' | 'definition' | 'case' | 'shared' | 'sharedRow' | 'requirement' | 'condition' | 'link' | 'suite' | 'plan' | 'planItem'
export interface Change { kind: AssetKind; action: 'create' | 'update'; code: string; name: string; at?: string | undefined; /** 出力した後に、他の変更があった */ stale?: true; fields: { label: string; before: string; after: string }[] }
export interface ImportSummary { counts: { kind: AssetKind; create: number; update: number; unchanged: number }[]; changes: Change[]; /** 一覧に出していない変更の数 */ more: number; notes: string[]; stale: number }
export interface ImportView { id: string; expiresAt: Date; summary: ImportSummary }
const SHOWN = 1000
const HOURS = 24

const splitTags = (s: string): string[] => s.split(/[,、]/).map((t) => t.trim()).filter((t) => t !== '')
/** 区切りだけの違いは、変更として扱わない */
const sameTags = (next: readonly string[] | undefined, now: readonly string[]): boolean => !!next && splitTags(next.join(',')).join('\n') === splitTags(now.join(',')).join('\n')
const short = (s: string): string => (s.length > 300 ? `${s.slice(0, 300)}…` : s)
const text = (v: unknown): string => (v === null || v === undefined ? '' : Array.isArray(v) ? v.join(', ') : String(v))

class Pass {
  readonly issues: Issue[] = []
  readonly notes = new Set<string>()
  readonly counts = new Map<AssetKind, { create: number; update: number; unchanged: number }>()
  readonly changes: Change[] = []
  /** 始める前からあるケースと仕様。追加したもののIDは、反映のたびに変わる */
  readonly known = new Set<string>()
  /** 始める前の仕様の版。取込の途中で上がるため、他の人の変更はこれで見分ける */
  readonly specVersions = new Map<string, number>()
  /** 定義を変える前に機密だった列。機密を外す取込で、前の値を見せない */
  readonly secrets = new Map<string, ReadonlySet<string>>()
  stale = 0
  private total = 0
  private readonly hash = createHash('sha256')
  constructor(readonly ctx: Ctx, readonly tx: Tx, readonly projectId: string) {}

  count(kind: AssetKind, what: 'create' | 'update' | 'unchanged', n = 1): void {
    const c = this.counts.get(kind) ?? { create: 0, update: 0, unchanged: 0 }
    c[what] += n
    this.counts.set(kind, c)
  }
  /** 何度反映しても同じになる形にする */
  stable(ids: readonly string[]): string[] { return ids.map((id) => (this.known.has(id) ? id : '')) }
  /** 変更を記録する。全件を照合に使い、画面に出す分だけを残す。exact は、表示では分からない違い（伏せた値、元の版など） */
  change(c: Change, exact: unknown): void {
    this.hash.update(canonicalJson([c, exact ?? null]))
    this.count(c.kind, c.action)
    if (c.stale) this.stale++
    this.total++
    if (this.changes.length < SHOWN) this.changes.push({ ...c, fields: c.fields.slice(0, 50).map((f) => ({ ...f, before: short(f.before), after: short(f.after) })) })
  }
  fail(path: string | undefined, message: string): void { this.issues.push({ path: path ?? '', message }) }
  /** 1つの資産を変える。誤りは記録して、残りも調べる */
  async attempt<T>(at: string, work: (ctx: Ctx, tx: Tx) => Promise<T>, where: (path: string) => string | undefined = () => undefined): Promise<T | undefined> {
    try {
      return await this.tx.transaction((tx) => work({ ...this.ctx, db: tx as unknown as Db }, tx))
    } catch (err) {
      if (!(err instanceof AppError)) throw err
      if (err.extra.issues?.length) for (const i of err.extra.issues) this.fail(where(i.path) ?? at, i.message)
      else this.fail(at, err.message)
      return undefined
    }
  }
  result(notes: readonly string[]): { summary: ImportSummary; hash: string } {
    return { summary: { counts: [...this.counts].map(([kind, c]) => ({ kind, ...c })), changes: this.changes, more: this.total - this.changes.length, notes: [...notes, ...this.notes], stale: this.stale }, hash: this.hash.digest('hex') }
  }
}

/** 内部のIDで探し、なければコードで探す */
function matcher<T extends { id: string; code: string }>(rows: readonly T[], p: Pass, noun: string) {
  const [byId, byCode] = [new Map(rows.map((r) => [r.id, r])), new Map(rows.map((r) => [r.code, r]))]
  const taken = new Map<string, string>()
  return (item: { id?: string | undefined; code: string; at?: string | undefined }): T | undefined | null => {
    const found = (item.id && byId.get(item.id)) || byCode.get(item.code)
    const key = found?.id ?? `+${item.code}`
    if (taken.has(key)) { p.fail(item.at ?? item.code, `${noun} ${item.code} が、${taken.get(key)} と重複しています。複写した行は、末尾の「変更不可」の列を空にしてください`); return null }
    taken.set(key, item.at ?? item.code)
    return found
  }
}
type Loose<F> = { [K in keyof F]?: F[K] | undefined }
/** 書かれている項目のうち、変わるもの */
function differs<F extends object>(now: F, next: Loose<F>): { patch: Partial<F>; keys: (keyof F & string)[] } {
  const keys = (Object.keys(next) as (keyof F & string)[]).filter((k) => next[k] !== undefined && canonicalJson(next[k] ?? null) !== canonicalJson(now[k] ?? null))
  return { patch: Object.fromEntries(keys.map((k) => [k, next[k]])) as Partial<F>, keys }
}
const fieldsOf = <F extends object>(labels: Partial<Record<keyof F & string, string>>, keys: readonly (keyof F & string)[], before: F | undefined, after: Loose<F>, show: (k: keyof F & string, v: unknown) => string = (_, v) => text(v)): Change['fields'] =>
  keys.filter((k) => labels[k] !== undefined).map((k) => ({ label: labels[k]!, before: before ? show(k, before[k]) : '', after: show(k, after[k]) })).filter((f) => f.before !== '' || f.after !== '')

export async function previewImport(ctx: Ctx, projectId: string, format: 'xlsx' | 'json', bundle: Bundle, notes: readonly string[]): Promise<ImportView> {
  await requireRole(ctx.db, ctx.actor, projectId, 'designer')
  const { summary, hash } = await rehearse(ctx, projectId, bundle, notes)
  const [row] = await ctx.db.transaction(async (tx) => {
    // 中身は大きく、機密の列の値も含みうるため、使い終わったものを残さない
    await tx.update(importJob).set({ status: 'expired', plan: {} }).where(and(eq(importJob.status, 'previewed'), lt(importJob.expiresAt, new Date())))
    await tx.update(importJob).set({ status: 'discarded', plan: {} }).where(and(eq(importJob.projectId, projectId), eq(importJob.createdBy, ctx.actor.userId), eq(importJob.status, 'previewed')))
    return tx.insert(importJob).values({ projectId, format, plan: { bundle, hash, notes }, createdBy: ctx.actor.userId, expiresAt: sql`now() + make_interval(hours => ${HOURS})` }).returning({ id: importJob.id, expiresAt: importJob.expiresAt })
  })
  return { ...row!, summary }
}

class Rehearsal extends Error {}
/** 実際に反映してから、すべて取り消す。確かめた内容と、反映する内容が食い違わない */
async function rehearse(ctx: Ctx, projectId: string, bundle: Bundle, notes: readonly string[]): Promise<ReturnType<Pass['result']>> {
  let result: ReturnType<Pass['result']> | undefined
  await ctx.db.transaction(async (tx) => {
    const p = await run(ctx, tx, projectId, bundle)
    if (p.issues.length > 0) throw rejected(p)
    result = p.result(notes)
    throw new Rehearsal()
  }).catch((err: unknown) => { if (!(err instanceof Rehearsal)) throw err })
  return result!
}
const rejected = (p: Pass): AppError => new AppError('VALIDATION_FAILED', `取り込めない箇所が${p.issues.length.toLocaleString()}件あります。何も変更していません`, { issues: p.issues.slice(0, 100) })

export async function applyImport(ctx: Ctx, projectId: string, id: string): Promise<{ summary: ImportSummary }> {
  await requireRole(ctx.db, ctx.actor, projectId, 'designer')
  return ctx.db.transaction(async (tx) => {
    const [job] = await tx.select().from(importJob).where(and(eq(importJob.projectId, projectId), eq(importJob.id, id), eq(importJob.createdBy, ctx.actor.userId))).for('update')
    if (!job) throw notFound()
    const plan = job.plan as { bundle?: Bundle; hash?: string; notes?: string[]; summary?: ImportSummary }
    // 応答を受け取れずに再び押したときは、前の結果を返す
    if (job.status === 'applied') return { summary: plan.summary! }
    if (job.status !== 'previewed' || job.expiresAt < new Date()) throw new AppError('INVALID_STATE', 'この取込は使えません。ファイルを選び直してください')
    const p = await run(ctx, tx, projectId, plan.bundle!)
    const { summary, hash } = p.result(plan.notes!)
    if (p.issues.length > 0 || hash !== plan.hash) throw new AppError('CONFLICT', '確かめた後に、他の利用者が資産を変更しました。何も反映していません。もう一度ファイルを選び、変わる内容を確かめてください', p.issues.length > 0 ? { issues: p.issues.slice(0, 100) } : {})
    await tx.update(importJob).set({ status: 'applied', appliedAt: new Date(), plan: { summary } }).where(eq(importJob.id, id))
    await audit(tx, ctx.actor, { action: 'asset.import', projectId, targetType: 'import', targetId: id, detail: { format: job.format, counts: summary.counts } })
    return { summary }
  })
}

// ---- 反映 ----
/** 参照される側から順に反映する */
async function run(ctx: Ctx, tx: Tx, projectId: string, b: Bundle): Promise<Pass> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('pws.import:' || ${projectId}, 0))`)
  const p = new Pass(ctx, tx, projectId)
  const versions = new Map((await tx.select({ id: testCase.id, version: testCase.version }).from(testCase).where(eq(testCase.projectId, projectId))).map((c) => [c.id, c.version]))
  for (const id of versions.keys()) p.known.add(id)
  for (const s of await tx.select({ id: testSpec.id, version: testSpec.version }).from(testSpec).where(eq(testSpec.projectId, projectId))) { p.known.add(s.id); p.specVersions.set(s.id, s.version) }
  const specs = await putSpecs(p, b.specs)
  await putShared(p, b)
  await putDefinitions(p, b, specs)
  const renamed = new Map<string, string>()
  for (const s of b.specs) if (s.cases && specs.has(s.code)) await putCases(p, s, specs.get(s.code)!, versions, renamed)

  const live = await tx.select({ id: testSpec.id, code: testSpec.code }).from(testSpec).where(and(eq(testSpec.projectId, projectId), isNull(testSpec.archivedAt)))
  const specIds = new Map(live.map((s) => [s.code, s.id]))
  const wantsCases = [...b.conditions.map((c) => c.cases), ...b.suites.map((s) => s.items), ...b.plans.map((x) => x.items)].some((l) => l?.length)
  const cases = new Map<string, string>()
  if (wantsCases) {
    for (const c of await tx.select({ id: testCase.id, code: testCase.code, specId: testCase.specId }).from(testCase).where(and(eq(testCase.projectId, projectId), isNull(testCase.deletedAt)))) {
      if (c.code) cases.set(`${c.specId}\n${c.code}`, c.id)
      // Excel では、前後の空白を除いて読む
      if (c.code.trim() && !cases.has(`${c.specId}\n${c.code.trim()}`)) cases.set(`${c.specId}\n${c.code.trim()}`, c.id)
      cases.set(c.id, c.id)
    }
  }
  const caseOf = (r: { spec: string; case: string; at?: string | undefined }, owner: string): string | undefined => {
    const specId = specIds.get(r.spec)
    const id = specId && (cases.get(`${specId}\n${r.case}`) ?? cases.get(renamed.get(r.case) ?? r.case))
    if (!id) p.fail(r.at ?? owner, specId ? `仕様 ${r.spec} に、ケース ${r.case} がありません` : `仕様 ${r.spec} がありません`)
    return id
  }
  await putRequirements(p, b)
  await putConditions(p, b, specIds, caseOf)
  await putSuites(p, b, specIds, caseOf)
  await putPlans(p, b, caseOf)
  return p
}
type CaseOf = (r: { spec: string; case: string; at?: string | undefined }, owner: string) => string | undefined

async function putSpecs(p: Pass, items: readonly BundleSpec[]): Promise<Map<string, { id: string; kind: SpecKind }>> {
  const out = new Map<string, { id: string; kind: SpecKind }>()
  if (items.length === 0) return out
  const c: Ctx = { ...p.ctx, db: p.tx as unknown as Db }
  const folders = new Map<SpecKind, FolderView[]>()
  const foldersOf = async (kind: SpecKind): Promise<FolderView[]> => { if (!folders.has(kind)) folders.set(kind, await listFolders(c, p.projectId, kind)); return folders.get(kind)! }
  const pathOf = (list: readonly FolderView[], id: string | null): string[] => { const f = list.find((x) => x.id === id); return f ? [...pathOf(list, f.parentId), f.name] : [] }
  const folderId = async (ctx: Ctx, kind: SpecKind, path: readonly string[]): Promise<string | null> => {
    let parentId: string | null = null
    for (const name of path) {
      const list = await foldersOf(kind)
      let f = list.find((x) => x.parentId === parentId && x.name === name)
      if (!f) list.push(f = await createFolder(ctx, p.projectId, { kind, parentId, name }))
      parentId = f.id
    }
    return parentId
  }
  const match = matcher(await p.tx.select().from(testSpec).where(eq(testSpec.projectId, p.projectId)), p, '仕様')
  const labels = { code: '仕様ID', name: '名称', folder: 'フォルダ', description: '説明', tags: 'タグ' }
  for (const s of items) {
    const at = s.at ?? `仕様 ${s.code}`
    const now = match(s)
    if (now === null) continue
    if (now?.archivedAt) { p.fail(at, `仕様 ${s.code} は保管済みです。画面で戻してから取り込んでください`); continue }
    if (now && s.kind && s.kind !== now.kind) { p.fail(at, `仕様 ${s.code} の種別は変えられません`); continue }
    if (!now && (!s.kind || !s.name)) { p.fail(at, `仕様 ${s.code} がありません。追加するときは、種別と名称を書いてください`); continue }
    const before = now && { code: now.code, name: now.name, description: now.description, tags: now.tags, folder: pathOf(await foldersOf(now.kind), now.folderId).join(FOLDER_SEPARATOR) }
    const next = { code: s.code, name: s.name, description: s.description, tags: s.tags, folder: s.folder?.join(FOLDER_SEPARATOR) }
    if (now && sameTags(s.tags, now.tags)) next.tags = undefined
    const { keys } = differs(before ?? { code: '', name: '', description: '', tags: [] as string[], folder: '' }, next)
    if (now && keys.length === 0) { p.count('spec', 'unchanged'); out.set(s.code, now); continue }
    const row = await p.attempt(at, async (ctx) => {
      const kind = now?.kind ?? s.kind!
      const folder = keys.includes('folder') && s.folder ? await folderId(ctx, kind, s.folder) : undefined
      const { id } = now ?? await createSpec(ctx, p.projectId, { kind, folderId: folder ?? null, code: s.code, name: s.name! })
      const patch = { ...(now && keys.includes('code') && { code: s.code }), ...(now && keys.includes('name') && { name: s.name }), ...(now && folder !== undefined && { folderId: folder }), ...(keys.includes('description') && { description: s.description }), ...(keys.includes('tags') && { tags: s.tags }) }
      if (Object.keys(patch).length > 0) await updateSpec(ctx, p.projectId, id, now?.version ?? 1, patch)
      return { id, kind }
    }).finally(() => { /* 途中で取り消したときに、消えたフォルダを使わない */ folders.clear() })
    if (!row) continue
    out.set(s.code, row)
    p.change({ kind: 'spec', action: now ? 'update' : 'create', code: s.code, name: s.name ?? now!.name, at: s.at, ...(now && s.version !== undefined && s.version !== now.version && { stale: true as const }), fields: fieldsOf(labels, keys, before, next) }, now && [now.id, now.version])
  }
  return out
}

/** 共通手順は、使われる側から順に保存する */
function inOrder(specs: readonly BundleSpec[]): BundleSpec[] {
  const byCode = new Map(specs.map((s) => [s.code, s]))
  const [done, out] = [new Set<string>(), [] as BundleSpec[]]
  const visit = (s: BundleSpec): void => {
    if (done.has(s.code)) return
    done.add(s.code)
    mapRefs(s.steps ?? [], (kind, v) => { if (kind === 'procedureId' && byCode.has(v)) visit(byCode.get(v)!); return v })
    out.push(s)
  }
  specs.forEach(visit)
  return out
}
/** 書かれている順に並べ、書かれていないものは、いまの位置（直前にあったものの後ろ）に残す */
function merge<T extends { key: string }>(now: readonly T[], next: readonly T[]): { list: T[]; kept: string[] } {
  const list = [...next]
  const kept: string[] = []
  now.forEach((n, i) => {
    if (list.some((x) => x.key === n.key)) return
    kept.push(n.key)
    list.splice(i === 0 ? 0 : list.findIndex((x) => x.key === now[i - 1]!.key) + 1, 0, n)
  })
  return { list, kept }
}

async function putDefinitions(p: Pass, b: Bundle, specs: ReadonlyMap<string, { id: string; kind: SpecKind }>): Promise<void> {
  const targets = b.specs.filter((s) => s.steps !== undefined || (b.partial && s.columns !== undefined))
  if (targets.length === 0) return
  const operations = new Map([...await operationRefs(p.tx, p.projectId)].map(([id, ref]) => [ref, id]))
  const procedures = new Map((await p.tx.select({ id: testSpec.id, code: testSpec.code }).from(testSpec).where(and(eq(testSpec.projectId, p.projectId), eq(testSpec.kind, 'procedure'), isNull(testSpec.archivedAt)))).map((s) => [s.code, s.id]))
  // 同じ取込で追加した共通手順のIDは、反映のたびに変わる。画面にも、IDでなく利用者の分かる名前で示す
  const codes = new Map([...procedures, ...operations].map(([name, id]) => [id, name]))
  const named = (d: Definition): Definition => ({ ...d, steps: d.steps.map((x) => mapRefs(x, (_, v) => codes.get(v) ?? v)) as StepDef[] })
  for (const s of inOrder(targets)) {
    const spec = specs.get(s.code)
    if (!spec) continue
    const now = await loadDefinition(p.tx, spec.id)
    const at = s.at ?? `仕様 ${s.code}`
    const failed = p.issues.length
    const places = (s.steps ?? []).map((x) => x.at)
    const steps = (s.steps ?? now.steps).map((raw, i) => {
      const where = places[i] ?? `${at} 工程 ${raw.key}`
      const { at: _, ...step } = mapRefs(raw, (kind, v) => {
        if (s.steps === undefined) return v
        const id = (kind === 'operationId' ? operations : procedures).get(v)
        if (!id) p.fail(where, kind === 'operationId' ? `操作 ${v} が、このプロジェクトにありません。先に接続先を登録し、操作を同期してください` : `共通手順 ${v} がありません`)
        return id ?? v
      }) as StepDef & { at?: string }
      return fillStep(step, now.steps.find((x) => x.key === step.key), b.partial)
    })
    if (p.issues.length > failed) continue
    p.secrets.set(spec.id, new Set(now.columns.filter((c) => c.sensitive).map((c) => c.key)))
    let next: { columns: ColumnDef[]; steps: StepDef[] } = { columns: b.partial ? keepOptions(p, at, now.columns, s.columns ?? now.columns) : s.columns ?? now.columns, steps }
    if (b.partial) {
      const [columns, all] = [merge(now.columns, next.columns), merge(implicitAfter(now.steps, steps), steps)]
      if (columns.kept.length + all.kept.length > 0) p.notes.add(`仕様 ${s.code}: 書かれていない${[...(columns.kept.length ? [`列（${columns.kept.join('、')}）`] : []), ...(all.kept.length ? [`工程（${all.kept.join('、')}）`] : [])].join('と')}は、そのまま残します`)
      next = { columns: columns.list, steps: all.list }
    }
    const order = next.steps.map((x) => places[(s.steps ?? []).findIndex((y) => y.key === x.key)])
    const where = (path: string): string | undefined => { const m = /^steps\.(\d+)/.exec(path); return m ? order[Number(m[1])] ?? `${at} 工程 ${next.steps[Number(m[1])]?.key}` : undefined }
    const parsed = definitionSchema.safeParse(next)
    if (!parsed.success) { for (const i of parsed.error.issues) p.fail(where(i.path.join('.')) ?? at, `${i.path.slice(2).join('.')}: ${i.message}`.replace(/^: /, '')); continue }
    const after = parsed.data as Definition
    const [before, saved] = [named(now), named({ columns: after.columns, steps: normalizeSteps(after.steps) })]
    const fields = definitionFields(before, saved)
    if (fields.length === 0) { p.count('definition', 'unchanged'); continue }
    const [{ version }] = (await p.tx.select({ version: testSpec.version, name: testSpec.name }).from(testSpec).where(eq(testSpec.id, spec.id))) as [{ version: number; name: string }]
    if (await p.attempt(at, (ctx) => saveDefinition(ctx, p.projectId, spec.id, version, after), where)) p.change({ kind: 'definition', action: 'update', code: s.code, name: s.name ?? '', at: s.at, ...(s.version !== undefined && p.specVersions.has(spec.id) && s.version !== p.specVersions.get(spec.id) && { stale: true as const }), fields }, [before, saved, version])
  }
}
/** 選択肢の前後の空白と改行は、Excel では書き分けられない。見た目が同じなら、今の選択肢のままにする */
function keepOptions<C extends { key: string; options?: string[] | undefined }>(p: Pass, at: string, now: readonly C[], next: readonly C[]): C[] {
  const shown = (o: readonly string[] | undefined): string => (o ?? []).join('\n').split(/\r?\n/).filter((x) => x.trim() !== '').join('\n')
  return next.map((c) => {
    const old = now.find((x) => x.key === c.key)
    if (c.options?.length === 1 && c.options[0] === TOO_LONG) {
      if (!old?.options) p.fail(at, `列 ${c.key} の選択肢は、長すぎるため Excel に書かれていません。JSON で移してください`)
      return { ...c, options: old?.options }
    }
    return old?.options && shown(old.options) === shown(c.options) ? { ...c, options: old.options } : c
  })
}
/** 前の工程を省いた工程は、並びが変わると意味が変わる。残す工程の前後関係を、明示した形にする */
const implicitAfter = (now: readonly StepDef[], next: readonly StepDef[]): StepDef[] =>
  now.map((s, i) => (next.some((n) => n.key === s.key) || s.after ? s : { ...s, after: i === 0 ? [] : [{ key: now[i - 1]!.key }] }))

/** 書かれていない入力と検証を残す。空にした入力は外す */
function fillStep(step: StepDef, now: StepDef | undefined, partial: boolean): StepDef {
  const { assertions = [], ...rest } = step as StepDef & { inputs?: Record<string, unknown> }
  const old = (now && 'inputs' in now ? now.inputs : {}) as Record<string, unknown>
  const out = { ...rest } as Record<string, unknown>
  if (rest.inputs !== undefined) {
    out.inputs = Object.fromEntries(Object.entries({ ...(partial && old), ...rest.inputs }).filter(([, v]) => v !== null))
  }
  if (!partial) return { ...out, assertions } as unknown as StepDef
  // 検証は番号で対応付ける。番号のないものは末尾に加える
  const list: unknown[] = [...(now?.assertions ?? [])]
  const added: unknown[] = []
  for (const { no, ...a } of assertions as (StepDef['assertions'][number] & { no?: number })[]) if (no !== undefined && no >= 1 && no <= (now?.assertions.length ?? 0)) list[no - 1] = a; else added.push(a)
  return { ...out, assertions: [...list, ...added] } as unknown as StepDef
}

/** 変わった場所を、項目ごとに並べる */
function definitionFields(before: Definition, after: Definition): Change['fields'] {
  const flat = (v: unknown, path: string, out: Map<string, string>): Map<string, string> => {
    if (typeof v !== 'object' || v === null) out.set(path, text(v))
    else if (Object.keys(v).length === 0) out.set(path, '（なし）')
    else if (!Array.isArray(v) && (v as { from?: string }).from === 'const') out.set(path, formatCell((v as { value: CellValue }).value))
    else if (!Array.isArray(v) && (v as { from?: string }).from === 'ref') out.set(path, `\${${(v as { path: string }).path}}`)
    else for (const [k, x] of Object.entries(v)) if (x !== undefined) flat(x, path ? `${path}.${k}` : k, out)
    return out
  }
  const KINDS: Record<string, string> = { text: '文字', number: '数値', date: '日付', boolean: '真偽', null: 'NULL', unset: '未設定', ref: '参照', invalid: '入力エラー' }
  /** 表記が同じで、種類だけが違う固定値 */
  const kinds = (x: unknown, y: unknown, label: string): Change['fields'] => {
    if (typeof x !== 'object' || typeof y !== 'object' || x === null || y === null) return []
    const [a, b] = [x, y] as { from?: string; value?: CellValue }[]
    if (a!.from === 'const' && b!.from === 'const') return a!.value!.k !== b!.value!.k && formatCell(a!.value!) === formatCell(b!.value!) ? [{ label: `${label} の種類`, before: KINDS[a!.value!.k] ?? a!.value!.k, after: KINDS[b!.value!.k] ?? b!.value!.k }] : []
    return Object.keys(x).filter((k) => k in y).flatMap((k) => kinds((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k], `${label} ${k}`))
  }
  const part = (noun: string, a: readonly { key: string }[], b: readonly { key: string }[]): Change['fields'] => [
    ...a.filter((x) => !b.some((y) => y.key === x.key)).map((x) => ({ label: `${noun} ${x.key}`, before: 'あり', after: '（削除）' })),
    ...b.flatMap((y) => {
      const x = a.find((o) => o.key === y.key)
      if (!x) return [{ label: `${noun} ${y.key}`, before: '', after: '（追加）' }]
      const [m, n] = [flat(x, '', new Map()), flat(y, '', new Map())]
      const seen = [...new Set([...m.keys(), ...n.keys()])].filter((k) => m.get(k) !== n.get(k)).map((k) => ({ label: `${noun} ${y.key} ${k}`, before: m.get(k) ?? '', after: n.get(k) ?? '' }))
      if (seen.length > 0) return [...seen, ...kinds(x, y, `${noun} ${y.key}`)]
      // 表記が同じでも、値の種類などが違えば変更として示す
      const other = kinds(x, y, `${noun} ${y.key}`)
      return other.length > 0 || canonicalJson(x) === canonicalJson(y) ? other : [{ label: `${noun} ${y.key}`, before: short(canonicalJson(x)), after: short(canonicalJson(y)) }]
    }),
    ...(a.length === b.length && a.every((x) => b.some((y) => y.key === x.key)) && a.some((x, i) => x.key !== b[i]!.key) ? [{ label: `${noun}の順序`, before: a.map((x) => x.key).join(', '), after: b.map((x) => x.key).join(', ') }] : []),
  ]
  return [...part('列', before.columns, after.columns), ...part('工程', before.steps, after.steps)]
}

/** 見出しは「題名 [参照名]」。題名だけでも、1つに決まれば受け付ける */
function keyOf(heading: string, columns: readonly { key: string; title: string }[]): string | undefined {
  const inner = /\[([^[\]]+)\]\s*$/.exec(heading)?.[1]
  const titled = columns.filter((c) => c.title === heading.trim())
  return columns.find((c) => c.key === inner)?.key ?? (titled.length === 1 ? titled[0]!.key : columns.find((c) => c.key === heading.trim())?.key)
}
interface ValueSource { values: Values; raw?: Record<string, string> | undefined; keep?: string[] | undefined }
/** 変わる値だけを返す。編集していないセルは、今の値のままにする */
function readValues(p: Pass, columns: readonly Omit<ColumnDef, 'role'>[], given: readonly { key: string }[] | undefined, item: ValueSource, now: Values | undefined, place: string): Values {
  const out: Values = {}
  const raw = new Map(Object.entries(item.raw ?? {}).flatMap(([h, v]) => {
    const key = keyOf(h, columns)
    if (!key) p.notes.add(`${place}: 定義にない列「${h}」は取り込みません`)
    return key ? [[key, v] as const] : []
  }))
  for (const c of columns) {
    const current = now?.[c.key] ?? UNSET
    let v: CellValue | undefined
    if (raw.has(c.key)) {
      const s = raw.get(c.key)!
      // 伏せた印は、機密を外した後に取り込んでも値とみなさない
      if (s === TOO_LONG || s === CSV_MASK) { if (!now) p.notes.add(`${place}: 追加する行の、伏せた値と省いた値は未設定になります`); continue }
      v = now && s === formatCell(current, ruleOf(c)) ? current : parseCell(s, ruleOf(c))
    } else if (item.keep?.includes(c.key)) { if (!now) p.notes.add(`${place}: 追加する行の、伏せた値と省いた値は未設定になります`); continue } else v = item.values[c.key] ?? (item.raw === undefined && given?.some((g) => g.key === c.key) ? UNSET : undefined)
    if (v && !cellEquals(v, current)) out[c.key] = v
  }
  const unknown = Object.keys(item.values).filter((k) => !columns.some((c) => c.key === k))
  if (unknown.length > 0) p.notes.add(`${place}: 定義にない列は取り込みません: ${unknown.slice(0, 10).join('、')}`)
  return out
}
const valueFields = (columns: readonly Omit<ColumnDef, 'role'>[], now: Values | undefined, next: Values, secret: ReadonlySet<string> | undefined): Change['fields'] => Object.entries(next).filter(([, v]) => now || v.k !== 'unset').map(([k, v]) => {
  const c = columns.find((x) => x.key === k)!
  const show = (x: CellValue): string => ((c.sensitive || secret?.has(k)) && x.k !== 'unset' ? CSV_MASK : formatCell(x, ruleOf(c)))
  return { label: c.title, before: show(now?.[k] ?? UNSET), after: show(v) }
})

async function putCases(p: Pass, s: BundleSpec, spec: { id: string; kind: SpecKind }, versions: ReadonlyMap<string, number>, renamed: Map<string, string>): Promise<void> {
  const at = s.at ?? `仕様 ${s.code}`
  if (spec.kind === 'procedure') { if (s.cases!.length > 0) p.fail(at, '共通手順には、ケースを追加できません'); return }
  const { columns } = await loadDefinition(p.tx, spec.id)
  const rows: CaseView[] = await p.tx.select({ id: testCase.id, version: testCase.version, code: testCase.code, name: testCase.name, note: testCase.note, tags: testCase.tags, values: testCase.values }).from(testCase).where(and(eq(testCase.specId, spec.id), isNull(testCase.deletedAt))).orderBy(testCase.position, testCase.id)
  const [byId, byCode] = [new Map(rows.map((r) => [r.id, r])), new Map(rows.filter((r) => r.code).map((r) => [r.code, r]))]
  const batch: CaseBatch = { creates: [], updates: [], deletes: [] }
  const places = new Map<string, string>()
  const changes: [Change, unknown][] = []
  let last = rows.at(-1)?.id ?? null
  let uncoded = 0
  const labels = { code: 'ケースID', name: '名称', note: '備考', tags: 'タグ' }
  for (const [i, c] of s.cases!.entries()) {
    const where = c.at ?? `${at} ケース ${c.code || i + 1}`
    const now = (c.id && byId.get(c.id)) || (c.code ? byCode.get(c.code) : undefined)
    if (now && places.has(now.id)) { p.fail(where, `${places.get(now.id)} と同じケースです。複写した行を追加するときは、末尾の「変更不可」の列を空にし、ケースIDを変えてください`); continue }
    const values = readValues(p, columns, s.columns, c, now?.values, s.code)
    const fields: Pick<BundleCase, 'code' | 'name' | 'note' | 'tags'> = { code: c.code, name: c.name, note: c.note, tags: c.tags }
    if (now && sameTags(fields.tags, now.tags)) delete fields.tags
    if (now && fields.code === now.code.trim()) delete fields.code
    const { patch, keys } = differs<Required<Pick<CaseView, 'code' | 'name' | 'note' | 'tags'>>>(now ?? { code: '', name: '', note: '', tags: [] }, fields)
    const id = now?.id ?? randomUUID()
    places.set(id, where)
    if (c.id) renamed.set(c.id, id)
    if (now && keys.length === 0 && Object.keys(values).length === 0) { p.count('case', 'unchanged'); continue }
    if (now) batch.updates.push({ id, version: now.version, ...patch, values })
    else { batch.creates.push({ id, afterId: last, ...patch, values }); last = id; if (!c.code) uncoded++ }
    changes.push([{ kind: 'case', action: now ? 'update' : 'create', code: `${s.code} / ${c.code || now?.code || '（IDなし）'}`, name: c.name ?? now?.name ?? '', at: c.at, ...(now && c.id === now.id && c.version !== undefined && c.version !== versions.get(now.id) && { stale: true as const }), fields: [...fieldsOf(labels, keys, now, fields), ...valueFields(columns, now?.values, values, p.secrets.get(spec.id))] }, [now && [now.id, now.version, Object.keys(values).map((k) => now.values[k] ?? null)], values]])
  }
  if (uncoded > 0) p.notes.add(`仕様 ${s.code}: ケースIDのない${uncoded.toLocaleString()}件を追加します。同じファイルをもう一度取り込むと、また追加されます`)
  if (batch.creates.length + batch.updates.length === 0) return
  if (await p.attempt(at, (ctx, tx) => applyCaseBatch(tx, ctx, p.projectId, spec.id, batch), (path) => places.get(path.split('.')[0]!))) for (const [c, exact] of changes) p.change(c, exact)
}

async function putShared(p: Pass, b: Bundle): Promise<void> {
  if (b.shared.length === 0) return
  const c: Ctx = { ...p.ctx, db: p.tx as unknown as Db }
  const archived = new Set((await p.tx.select({ code: sharedDataSet.code }).from(sharedDataSet).where(and(eq(sharedDataSet.projectId, p.projectId), sql`${sharedDataSet.archivedAt} is not null`))).map((s) => s.code))
  const envs = await p.tx.select({ id: environment.id, name: environment.name, archivedAt: environment.archivedAt }).from(environment).where(eq(environment.projectId, p.projectId))
  const match = matcher(await listSharedSets(c, p.projectId), p, '共通データ')
  for (const s of b.shared) {
    const at = s.at ?? `共通データ ${s.code}`
    const now = match(s)
    if (now === null) continue
    if (!now && archived.has(s.code)) { p.fail(at, `共通データ ${s.code} は保管済みです`); continue }
    if (!now && !s.name) { p.fail(at, `共通データ ${s.code} がありません。追加するときは、シート「共通データ」に名称を書いてください`); continue }
    if (now && now.code !== s.code) { p.fail(at, `共通データのコードは変えられません（${now.code} → ${s.code}）`); continue }
    if (now) p.secrets.set(now.id, new Set(now.columns.filter((x) => x.sensitive).map((x) => x.key)))
    const columns = s.columns && (b.partial ? merge(now?.columns ?? [], keepOptions(p, at, now?.columns ?? [], s.columns as SharedColumn[])).list : s.columns as SharedColumn[])
    const before = { name: now?.name ?? '', columns: now?.columns ?? [] }
    const { patch, keys } = differs(before, { name: s.name, columns })
    let current = now as { id: string; version: number } | undefined
    if (!now || keys.length > 0) {
      current = await p.attempt(at, async (ctx) => {
        const made = now ?? { ...await createSharedSet(ctx, p.projectId, { code: s.code, name: s.name! }), version: 1 }
        const rest = now ? patch : { ...(s.columns?.length && { columns: columns! }) }
        return { id: made.id, version: Object.keys(rest).length > 0 ? (await updateSharedSet(ctx, p.projectId, made.id, made.version, rest)).version : made.version }
      })
      if (!current) continue
      p.change({ kind: 'shared', action: now ? 'update' : 'create', code: s.code, name: s.name ?? now!.name, at: s.at, ...(now && s.version !== undefined && s.version !== now.version && { stale: true as const }),
        fields: [...(keys.includes('name') ? [{ label: '名称', before: before.name, after: s.name! }] : []), ...definitionFields({ columns: before.columns.map((x) => ({ ...x, role: 'input' as const })), steps: [] }, { columns: (columns ?? before.columns).map((x) => ({ ...x, role: 'input' as const })), steps: [] })] }, [now && [now.id, now.version], patch])
    } else p.count('shared', 'unchanged')
    if (!s.rows) continue

    const defs = columns ?? now?.columns ?? []
    const rows = await listSharedRows(c, p.projectId, current!.id)
    const nameOf = (id: string | null): string | null => (id ? envs.find((e) => e.id === id)?.name ?? '' : null)
    const [byId, byKey] = [new Map(rows.map((r) => [r.id, r])), new Map(rows.map((r) => [`${r.key}\n${nameOf(r.environmentId) ?? ''}`, r]))]
    const batch = { creates: [] as Parameters<typeof updateSharedRows>[4]['creates'], updates: [] as Parameters<typeof updateSharedRows>[4]['updates'], deletes: [] }
    const changes: [Change, unknown][] = []
    const places = new Map<string, string>()
    for (const r of s.rows) {
      const where = r.at ?? `${at} 行 ${r.key}`
      const old = (r.id && byId.get(r.id)) || byKey.get(`${r.key}\n${r.environment ?? ''}`)
      if (old && places.has(old.id)) { p.fail(where, `${places.get(old.id)} と同じ行です。複写した行を追加するときは、末尾の「変更不可」の列を空にしてください`); continue }
      const sameEnv = old && (r.environment === undefined || r.environment === nameOf(old.environmentId))
      const env = sameEnv ? old.environmentId : r.environment ? envs.find((e) => e.name === r.environment && !e.archivedAt)?.id : null
      if (env === undefined) { p.fail(where, `環境「${r.environment}」が、このプロジェクトにありません`); continue }
      const values = readValues(p, defs, s.columns, r, old?.values, `共通データ ${s.code}`)
      const id = old?.id ?? randomUUID()
      places.set(id, where)
      const moved = { ...(old && old.key !== r.key && { key: r.key }), ...(old && !sameEnv && { environmentId: env }) }
      if (old && Object.keys(moved).length === 0 && Object.keys(values).length === 0) { p.count('sharedRow', 'unchanged'); continue }
      if (old) batch.updates.push({ id, version: old.version, ...moved, values })
      else batch.creates.push({ id, key: r.key, environmentId: env, values })
      changes.push([{ kind: 'sharedRow', action: old ? 'update' : 'create', code: `${s.code} / ${r.key}`, name: r.environment ?? '', at: r.at, ...(old && r.id === old.id && r.version !== undefined && r.version !== old.version && { stale: true as const }),
        fields: [...(moved.key ? [{ label: '行の名前', before: old!.key, after: r.key }] : []), ...('environmentId' in moved ? [{ label: '環境', before: nameOf(old!.environmentId) ?? '', after: r.environment ?? '' }] : []), ...valueFields(defs, old?.values, values, p.secrets.get(current!.id))] }, [old && [old.id, old.version, Object.keys(values).map((k) => old.values[k] ?? null)], values]])
    }
    if (batch.creates.length + batch.updates.length > 0 && (await p.attempt(at, (ctx) => updateSharedRows(ctx, p.projectId, current!.id, randomUUID(), batch)))) for (const [x, exact] of changes) p.change(x, exact)
  }
}

async function putRequirements(p: Pass, b: Bundle): Promise<void> {
  if (b.requirements.length === 0) return
  const c: Ctx = { ...p.ctx, db: p.tx as unknown as Db }
  const rows = await listRequirements(c, p.projectId)
  const match = matcher(rows, p, '要求')
  const found = b.requirements.map((r) => ({ r, now: match(r) })).filter((x): x is { r: typeof x.r; now: NonNullable<typeof x.now> | undefined } => x.now !== null).map((x) => ({ ...x, id: x.now?.id ?? randomUUID() }))
  const ids = new Map([...rows.map((r) => [r.code, r.id] as const), ...found.map((f) => [f.r.code, f.id] as const)])
  const codes = new Map([...rows.map((r) => [r.id, r.code] as const), ...found.map((f) => [f.id, f.r.code] as const)])
  const batch = { creates: [] as (RequirementFields & { id: string })[], updates: [] as ({ id: string; version: number } & Partial<RequirementFields>)[], deletes: [] }
  const changes: [Change, unknown][] = []
  const labels = { code: '要求ID', title: '題名', body: '内容', parentId: '親の要求', excludedReason: '対象外の理由' }
  for (const { r, now, id } of found) {
    const at = r.at ?? `要求 ${r.code}`
    const parentId = r.parent === undefined ? undefined : r.parent === null ? null : ids.get(r.parent)
    if (r.parent && !parentId) { p.fail(at, `親の要求 ${r.parent} がありません`); continue }
    if (!now && !r.title) { p.fail(at, '題名を入力してください'); continue }
    const next = { code: r.code, title: r.title, body: r.body, parentId, excludedReason: r.excludedReason }
    const empty: RequirementFields = { code: '', title: '', body: '', parentId: null, excludedReason: null }
    const { patch, keys } = differs<RequirementFields>(now ?? empty, next)
    if (now && keys.length === 0) { p.count('requirement', 'unchanged'); continue }
    if (now) batch.updates.push({ id, version: now.version, ...patch })
    else batch.creates.push({ id, ...empty, ...patch })
    changes.push([{ kind: 'requirement', action: now ? 'update' : 'create', code: r.code, name: r.title ?? now!.title, at: r.at, ...(now && r.version !== undefined && r.version !== now.version && { stale: true as const }), fields: fieldsOf<RequirementFields>(labels, keys, now, next, (k, v) => (k === 'parentId' && v ? codes.get(v as string) ?? '' : text(v))) }, now && [now.id, now.version]])
  }
  if (changes.length > 0 && (await p.attempt('要求', (ctx) => saveRequirements(ctx, p.projectId, randomUUID(), batch), (path) => { const f = found.find((x) => path.startsWith(x.id)); return f && (f.r.at ?? `要求 ${f.r.code}`) }))) for (const [x, exact] of changes) p.change(x, exact)
}

async function putConditions(p: Pass, b: Bundle, specIds: ReadonlyMap<string, string>, caseOf: CaseOf): Promise<void> {
  if (b.conditions.length === 0) return
  const c: Ctx = { ...p.ctx, db: p.tx as unknown as Db }
  const rows = await listConditions(c, p.projectId)
  const requirements = new Map((await listRequirements(c, p.projectId)).map((r) => [r.code, r.id]))
  const match = matcher(rows, p, '観点')
  const batch = { creates: [] as (ConditionFields & { id: string })[], updates: [] as ({ id: string; version: number } & Partial<ConditionFields>)[], deletes: [] }
  const changes: [Change, unknown][] = []
  const ids = new Map<string, string>()
  const labels = { code: '観点ID', title: '題名', technique: '技法', requirementId: '要求', specId: '仕様', excludedReason: '対象外の理由' }
  const nameOf = (map: ReadonlyMap<string, string>, id: unknown): string => [...map].find(([, v]) => v === id)?.[0] ?? ''
  for (const r of b.conditions) {
    const at = r.at ?? `観点 ${r.code}`
    const now = match(r)
    if (now === null) continue
    const requirementId = r.requirement ? requirements.get(r.requirement) : r.requirement
    const specId = r.spec ? specIds.get(r.spec) : r.spec
    if (r.requirement && !requirementId) { p.fail(at, `要求 ${r.requirement} がありません`); continue }
    if (r.spec && !specId) { p.fail(at, `仕様 ${r.spec} がありません`); continue }
    if (!now && !r.title) { p.fail(at, '題名を入力してください'); continue }
    const id = now?.id ?? randomUUID()
    ids.set(r.code, id)
    const next = { code: r.code, title: r.title, technique: r.technique, requirementId, specId, excludedReason: r.excludedReason } as Loose<ConditionFields>
    const empty: ConditionFields = { code: '', title: '', technique: null, requirementId: null, specId: null, excludedReason: null }
    const { patch, keys } = differs<ConditionFields>(now ?? empty, next)
    if (now && keys.length === 0) { p.count('condition', 'unchanged'); continue }
    if (now) batch.updates.push({ id, version: now.version, ...patch })
    else batch.creates.push({ id, ...empty, ...patch })
    changes.push([{ kind: 'condition', action: now ? 'update' : 'create', code: r.code, name: r.title ?? now!.title, at: r.at, ...(now && r.version !== undefined && r.version !== now.version && { stale: true as const }), fields: fieldsOf<ConditionFields>(labels, keys, now, next, (k, v) => (k === 'requirementId' ? nameOf(requirements, v) : k === 'specId' ? nameOf(specIds, v) : text(v))) }, now && [now.id, now.version]])
  }
  if (changes.length > 0) {
    if (!(await p.attempt('観点', (ctx) => saveConditions(ctx, p.projectId, randomUUID(), batch)))) return
    for (const [x, exact] of changes) p.change(x, exact)
  }
  const linked = new Set((await listLinks(c, p.projectId, {})).map((l) => `${l.conditionId}\n${l.caseId}`))
  for (const r of b.conditions) {
    const id = ids.get(r.code)
    if (!id || !r.cases) continue
    const wanted = [...new Set(r.cases.flatMap((k) => caseOf(k, `観点 ${r.code}`) ?? []))]
    const caseIds = wanted.filter((k) => !linked.has(`${id}\n${k}`))
    p.count('link', 'unchanged', wanted.length - caseIds.length)
    if (caseIds.length > 0 && (await p.attempt(`観点 ${r.code}`, (ctx) => linkCases(ctx, p.projectId, { conditionIds: [id], caseIds, linked: true })))) p.change({ kind: 'link', action: 'create', code: r.code, name: '', fields: [{ label: 'ケースとの結び付き', before: '', after: `${caseIds.length.toLocaleString()}件を追加` }] }, p.stable(caseIds))
  }
}

async function putSuites(p: Pass, b: Bundle, specIds: ReadonlyMap<string, string>, caseOf: CaseOf): Promise<void> {
  if (b.suites.length === 0) return
  const c: Ctx = { ...p.ctx, db: p.tx as unknown as Db }
  const match = matcher(await listSuites(c, p.projectId), p, 'スイート')
  const archived = new Set((await p.tx.select({ code: testSuite.code }).from(testSuite).where(and(eq(testSuite.projectId, p.projectId), sql`${testSuite.archivedAt} is not null`))).map((s) => s.code))
  for (const s of b.suites) {
    const at = s.at ?? `スイート ${s.code}`
    const now = match(s)
    if (now === null) continue
    if (!now && archived.has(s.code)) { p.fail(at, `スイート ${s.code} は保管済みです`); continue }
    if (!now && !s.name) { p.fail(at, '名称を入力してください'); continue }
    const { patch, keys } = differs({ code: now?.code ?? '', name: now?.name ?? '' }, { code: s.code, name: s.name })
    const addSpecIds: string[] = []
    const addCaseIds: string[] = []
    const items = new Set(now ? (await listSuiteItems(c, p.projectId, now.id)).map((i) => i.caseId ?? i.specId) : [])
    for (const i of s.items ?? []) {
      const id = i.case === null ? specIds.get(i.spec) : caseOf({ ...i, case: i.case }, at)
      if (i.case === null && !id) p.fail(i.at ?? at, `仕様 ${i.spec} がありません`)
      if (id && !items.has(id)) { items.add(id); (i.case === null ? addSpecIds : addCaseIds).push(id) }
    }
    const added = addSpecIds.length + addCaseIds.length
    if (now && keys.length === 0 && added === 0) { p.count('suite', 'unchanged'); continue }
    const done = await p.attempt(at, async (ctx) => {
      const { id } = now ?? await createSuite(ctx, p.projectId, { code: s.code, name: s.name! })
      if (now && keys.length > 0) await updateSuite(ctx, p.projectId, id, now.version, patch)
      if (added > 0) await changeSuiteItems(ctx, p.projectId, id, { addSpecIds, addCaseIds, removeIds: [] })
      return true
    })
    if (done) p.change({ kind: 'suite', action: now ? 'update' : 'create', code: s.code, name: s.name ?? now!.name, at: s.at, ...(now && s.version !== undefined && s.version !== now.version && { stale: true as const }), fields: [...fieldsOf({ code: 'スイートID', name: '名称' }, keys, now, { code: s.code, name: s.name ?? '' }), ...(added > 0 ? [{ label: '含むもの', before: '', after: `${added.toLocaleString()}件を追加` }] : [])] }, [now && [now.id, now.version], p.stable(addSpecIds), p.stable(addCaseIds)])
  }
}

async function putPlans(p: Pass, b: Bundle, caseOf: CaseOf): Promise<void> {
  if (b.plans.length === 0) return
  const c: Ctx = { ...p.ctx, db: p.tx as unknown as Db }
  const match = matcher(await listPlans(c, p.projectId), p, '計画')
  const envs = new Map((await p.tx.select({ id: environment.id, name: environment.name }).from(environment).where(and(eq(environment.projectId, p.projectId), isNull(environment.archivedAt)))).map((e) => [e.name, e.id]))
  const people = Map.groupBy(await listAssignees(c, p.projectId), (a) => a.name)
  const labels = { code: '計画ID', name: '名称', environment: '環境', targetBuild: '対象のビルド', startsOn: '開始日', endsOn: '終了日', maxConcurrency: '同時に動かす操作の数' }
  for (const s of b.plans) {
    const at = s.at ?? `計画 ${s.code}`
    const now = match(s)
    if (now === null) continue
    if (!now && (!s.name || !s.environment)) { p.fail(at, '名称と環境を入力してください'); continue }
    const before = now && { code: now.code, name: now.name, environment: now.environmentName, targetBuild: now.targetBuild, startsOn: now.startsOn, endsOn: now.endsOn, maxConcurrency: now.maxConcurrency }
    const next = { code: s.code, name: s.name, environment: s.environment, targetBuild: s.targetBuild, startsOn: s.startsOn, endsOn: s.endsOn, maxConcurrency: s.maxConcurrency }
    const { keys } = differs(before ?? { code: '', name: '', environment: '', targetBuild: null, startsOn: null, endsOn: null, maxConcurrency: null }, next as Loose<NonNullable<typeof before>>)
    const environmentId = s.environment === undefined || (now && !keys.includes('environment')) ? undefined : envs.get(s.environment)
    if (keys.includes('environment') && !environmentId) { p.fail(at, `環境「${s.environment}」が、このプロジェクトにありません`); continue }

    const current = new Map(now ? (await listPlanItems(c, p.projectId, now.id)).map((i) => [i.caseId, i]) : [])
    const addCaseIds: string[] = []
    /** 担当と予定の組 → ケース */
    const moves: { label: string; before: string; after: string }[] = []
    const exact: unknown[] = []
    let late = false
    const schedule = new Map<string, { assigneeId?: string | null; plannedOn?: string | null; caseIds: string[] }>()
    for (const i of s.items ?? []) {
      const id = caseOf(i, at)
      if (!id) continue
      const old = current.get(id)
      if (!old && !addCaseIds.includes(id)) addCaseIds.push(id)
      const change: { assigneeId?: string | null; plannedOn?: string | null } = {}
      if (i.assignee !== undefined && i.assignee !== (old?.assignee ?? null)) {
        const who = i.assignee === null ? null : people.get(i.assignee)
        if (who === undefined || (who && who.length > 1)) { p.fail(i.at ?? at, who ? `担当「${i.assignee}」と同じ名前の人が複数います。画面で決めてください` : `担当「${i.assignee}」は、このプロジェクトで実行できる人にいません`); continue }
        change.assigneeId = who && who[0]!.id
      }
      if (i.plannedOn !== undefined && i.plannedOn !== (old?.plannedOn ?? null)) change.plannedOn = i.plannedOn
      if (Object.keys(change).length === 0) continue
      const show = (who: string | null | undefined, day: string | null | undefined): string => [who ?? '担当なし', day ?? '予定日なし'].join(' / ')
      moves.push({ label: `${i.case} の担当・予定日`, before: old ? show(old.assignee, old.plannedOn) : '', after: show('assigneeId' in change ? i.assignee : old?.assignee, 'plannedOn' in change ? i.plannedOn : old?.plannedOn) })
      exact.push([...p.stable([id]), old && [old.version, old.assigneeId, old.plannedOn], change])
      if (old && i.version !== undefined && i.version !== old.version) late = true
      const key = canonicalJson(change)
      const group = schedule.get(key)
      if (group) group.caseIds.push(id); else schedule.set(key, { ...change, caseIds: [id] })
    }
    const moved = [...schedule.values()].reduce((n, g) => n + g.caseIds.length, 0)
    if (now && keys.length + addCaseIds.length + moved === 0) { p.count('plan', 'unchanged'); continue }
    const done = await p.attempt(at, async (ctx) => {
      const { id } = now ?? await createPlan(ctx, p.projectId, { code: s.code, name: s.name!, environmentId: environmentId!, targetBuild: s.targetBuild ?? null, startsOn: s.startsOn ?? null, endsOn: s.endsOn ?? null, maxConcurrency: s.maxConcurrency ?? null })
      if (now && keys.length > 0) {
        const { environment: _, ...rest } = Object.fromEntries(keys.map((k) => [k, next[k]])) as Partial<typeof next>
        await updatePlan(ctx, p.projectId, id, now.version, { ...rest, ...(environmentId && { environmentId }) } as Parameters<typeof updatePlan>[4])
      }
      if (addCaseIds.length > 0) await changePlanItems(ctx, p.projectId, id, { addCaseIds, addSpecIds: [], addSuiteIds: [], removeCaseIds: [] })
      for (const g of schedule.values()) await schedulePlanItems(ctx, p.projectId, id, g)
      return true
    })
    if (done) {
      p.change({ kind: 'plan', action: now ? 'update' : 'create', code: s.code, name: s.name ?? now!.name, at: s.at, ...(now && (late || (s.version !== undefined && s.version !== now.version)) && { stale: true as const }), fields: [
        ...fieldsOf(labels, keys, before, next as Loose<NonNullable<typeof before>>), ...(addCaseIds.length > 0 ? [{ label: '対象', before: '', after: `${addCaseIds.length.toLocaleString()}件を追加` }] : []), ...(moved > 0 ? [{ label: '担当・予定日', before: '', after: `${moved.toLocaleString()}件を変更` }, ...moves] : []),
      ] }, [now && [now.id, now.version], p.stable(addCaseIds), exact])
    }
  }
}
