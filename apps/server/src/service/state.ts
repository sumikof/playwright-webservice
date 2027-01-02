import { type Binding, type CellValue, parseBusinessDate } from '@pws/shared'
import { and, asc, desc, eq, sql } from 'drizzle-orm'
import { appUser, environmentObservation, environmentStateSource, operation, systemEndpoint } from '../db/schema/index.js'
import type { PlaywrightApiClient } from '../engine/client.js'
import { masker } from '../run/mask.js'
import { rouse } from '../run/wake.js'
import { buildInput } from '../verify/input.js'
import { digJson } from '../verify/scope.js'
import { audit, type Ctx, type Queryable, requireRole, type Tx } from './context.js'
import { type Access, endpointClient, openSecret, requireEnvironment } from './environments.js'
import { AppError, conflict, invalid, notFound } from './errors.js'
import { loadTargets } from './preflight.js'
import { limitInbound } from './signals.js'

export type StateKind = 'business_date' | 'batch'
export interface Wanted { kind: StateKind; /** バッチの名前。業務日付では空 */ key: string; /** どの業務日付のバッチか */ date?: string | undefined }
/** 観測した内容。status は対象システムが返した値そのもの */
export type Observed = { date: string; status?: string; done?: boolean }
type Source = typeof environmentStateSource.$inferSelect
type Observation = typeof environmentObservation.$inferSelect
export type Reading =
  | { state: 'known'; value: Observed; observedAt: Date; source: Observation['source'] }
  | { state: 'unknown'; reason: string }
  /** 取得した値が古い。取得し直してから読む */
  | { state: 'stale'; sourceId: string }

const LABEL = { business_date: '業務日付', batch: 'バッチ' }
const keyOf = (w: Wanted): string => (w.kind === 'batch' ? w.key : '')

async function latest(db: Queryable, environmentId: string, w: Wanted): Promise<Observation | undefined> {
  const t = environmentObservation
  const [row] = await db.select().from(t)
    .where(and(eq(t.environmentId, environmentId), eq(t.kind, w.kind), eq(t.key, keyOf(w)), w.kind === 'batch' ? sql`${t.value}->>'date' = ${w.date}` : undefined))
    .orderBy(desc(t.observedAt)).limit(1)
  return row
}

/** 保存済みの最新の観測を読む。maxAge 秒より古ければ、取得し直すよう返す */
export async function readState(db: Queryable, environmentId: string, w: Wanted, maxAge: number): Promise<Reading> {
  const [source] = await db.select().from(environmentStateSource).where(and(eq(environmentStateSource.environmentId, environmentId), eq(environmentStateSource.kind, w.kind), eq(environmentStateSource.key, keyOf(w))))
  const row = await latest(db, environmentId, w)
  if (source?.operationId && (!row || Date.now() - row.observedAt.getTime() > maxAge * 1000)) return { state: 'stale', sourceId: source.id }
  if (!row) return { state: 'unknown', reason: w.kind === 'batch' ? `${w.date} の「${w.key}」は、まだ登録も通知もされていません` : '環境の業務日付が登録されていません' }
  if (row.error) return { state: 'unknown', reason: `${LABEL[w.kind]}を取得できません。${row.error}` }
  return { state: 'known', value: row.value as Observed, observedAt: row.observedAt, source: row.source }
}

const running = new Map<string, Promise<void>>()
/** 同じ状態を同時に知りたい工程が多くても、照会は1回で済ませる */
export function observe(ctx: Pick<Ctx, 'db' | 'settings'>, sourceId: string, date: string | undefined): Promise<void> {
  const key = `${sourceId}/${date ?? ''}`
  const now = running.get(key) ?? observeNow(ctx, sourceId, date).finally(() => running.delete(key))
  running.set(key, now)
  return now
}

/** playwright-api の名前付きクエリで取得し、記録する。失敗も記録し、古い値を現在の値とみなさない */
async function observeNow(ctx: Pick<Ctx, 'db' | 'settings'>, sourceId: string, date: string | undefined): Promise<void> {
  const { db } = ctx
  const [source] = await db.select().from(environmentStateSource).where(eq(environmentStateSource.id, sourceId))
  if (!source?.operationId) return
  const got = await query(ctx, source, date)
  await db.transaction(async (tx) => {
    const w: Wanted = { kind: source.kind as StateKind, key: source.key, date }
    const before = await latest(tx, source.environmentId, w)
    const value = 'value' in got ? got.value : w.kind === 'batch' ? { date: date!, done: false } : null
    await tx.insert(environmentObservation).values({ projectId: source.projectId, environmentId: source.environmentId, kind: source.kind, key: source.key, value, error: 'error' in got ? got.error : null, source: 'query', observedAt: new Date() })
    // jsonb は項目の順を保たないため、文字列にして比べない。変わらないのに起こすと、照会を繰り返してしまう
    if (!sameState(before?.value as Observed | null | undefined, value)) await wakeForState(tx, ctx, source.projectId, source.environmentId)
  })
}

const sameState = (a: Observed | null | undefined, b: Observed | null): boolean => a?.date === b?.date && a?.status === b?.status && !!a?.done === !!b?.done

async function query(ctx: Access, source: Source, date: string | undefined): Promise<{ value: Observed } | { error: string }> {
  let client: PlaywrightApiClient
  let token: string | undefined
  const target = (await loadTargets(ctx.db, source.projectId, source.environmentId, [source.operationId!])).get(source.operationId!)
  if (!target?.endpoint?.enabled || !target.available) return { error: '取得に使う照会が、この環境で使えません' }
  const built = buildInput(source.inputs as Record<string, Binding>, target.contract!.inputSchema, (b) => resolveInput(b, date))
  const problem = built.issues.find((i) => i.level === 'error')
  if (problem) return { error: `照会の入力 ${problem.field}: ${problem.message}` }
  try {
    const [endpoint] = await ctx.db.select().from(systemEndpoint).where(eq(systemEndpoint.id, target.endpoint.id))
    client = await endpointClient(ctx, endpoint!)
    token = endpoint!.authSecretId ? await openSecret(ctx, source.projectId, endpoint!.authSecretId) : undefined
  } catch (err) {
    if (err instanceof AppError) return { error: err.code === 'NOT_FOUND' ? '接続先の認証に使う秘密値が削除されています' : err.message }
    throw err
  }
  const r = await client.runQuery(target.externalId, built.input)
  // 接続先が認証の情報をそのまま返しても、残さない
  const mask = masker(token ? [token] : [])
  if (r.outcome !== 'ok') return { error: mask(r.message) }
  return mask(interpret(source, { rows: r.rows, rowCount: r.rowCount }, date))
}

const resolveInput = (b: Binding, date: string | undefined): { state: 'ok'; value: Exclude<CellValue, { k: 'ref' }>; sensitive: boolean } | { state: 'missing'; message: string } => {
  if (b.from === 'const' && b.value.k !== 'ref') return { state: 'ok', value: b.value, sensitive: false }
  const path = b.from === 'ref' ? b.path : b.from === 'const' && b.value.k === 'ref' ? b.value.path : ''
  if (date && path === 'target.date') return { state: 'ok', value: { k: 'date', v: date }, sensitive: false }
  if (date && path === 'target.ymd') return { state: 'ok', value: { k: 'text', v: date.replaceAll('-', '') }, sensitive: false }
  return { state: 'missing', message: '使えるのは、固定の値と、対象の業務日付だけです' }
}

/** 対象システムの値を読む。読めないものを、成立とも不成立ともみなさない */
export function interpret(source: Pick<Source, 'kind' | 'valuePath' | 'successValue'>, output: { rows: unknown[]; rowCount: number }, date: string | undefined): { value: Observed } | { error: string } {
  const found = digJson(output, source.valuePath.split('.'))
  if (source.kind === 'business_date') {
    const day = found.found ? parseBusinessDate(found.value) : undefined
    return day ? { value: { date: day } } : { error: found.found ? '照会の結果を日付として読めません' : `照会の結果に ${source.valuePath} がありません` }
  }
  // まだ記録のないバッチは、行が返らない。取得の失敗とは区別する
  if (!found.found && output.rowCount === 0) return { value: { date: date!, status: '記録なし', done: false } }
  if (!found.found) return { error: `照会の結果に ${source.valuePath} がありません` }
  const status = String(found.value ?? 'NULL').trim()
  return { value: { date: date!, status: status.slice(0, 200), done: status === source.successValue.trim() } }
}

/** 古ければ取得し直してから読む */
export async function freshState(ctx: Ctx, environmentId: string, w: Wanted, maxAge = 30): Promise<Reading> {
  const first = await readState(ctx.db, environmentId, w, maxAge)
  if (first.state !== 'stale') return first
  if (!ctx.refresh) await observe(ctx, first.sourceId, w.date)
  else if (!ctx.refresh.done) {
    const { settings } = ctx
    ctx.refresh.need = (root) => observe({ db: root, settings }, first.sourceId, w.date)
    throw new AppError('INVALID_STATE', '環境の状態を取得し直しています。もう一度試してください')
  }
  return readState(ctx.db, environmentId, w, Infinity)
}

/** 業務日付かバッチの状態が変わった。待っている工程を、次の確認時刻より先に起こす */
async function wakeForState(tx: Tx, { settings }: Pick<Ctx, 'settings'>, projectId: string, environmentId: string): Promise<void> {
  await rouse(tx, settings, sql`a.project_id = ${projectId} and a.finished_at is null and e.environment_id = ${environmentId}
      and ((s.status = 'READY' and s.observed_business_date is distinct from s.expected_business_date)
        or (s.status = 'WAITING' and exists (select 1 from wait_condition w where w.step_execution_id = s.id and w.satisfied_at is null and w.kind in ('business_date', 'batch'))))`)
}

// ---- 画面とAPI ----

export interface SourceInput { operationId: string | null; inputs: Record<string, Binding>; valuePath: string; successValue: string }
export type SourceView = SourceInput & { kind: StateKind; key: string; version: number }
export type ObservationView = { kind: StateKind; key: string; value: Observed | null; error: string | null; source: Observation['source']; observedAt: Date; recordedBy: string | null }

export async function getState({ db, actor }: Ctx, projectId: string, environmentId: string): Promise<{ sources: SourceView[]; observations: ObservationView[] }> {
  await requireRole(db, actor, projectId, 'viewer')
  await requireEnvironment(db, projectId, environmentId)
  const s = environmentStateSource
  const sources = await db.select({ kind: s.kind, key: s.key, operationId: s.operationId, inputs: s.inputs, valuePath: s.valuePath, successValue: s.successValue, version: s.version }).from(s).where(eq(s.environmentId, environmentId)).orderBy(asc(s.kind), asc(s.key))
  // 業務日付は最新だけ、バッチは業務日付ごとの最新を、新しい順に示す
  const { rows } = await db.execute<Omit<ObservationView, 'observedAt'> & { observedAt: string }>(sql`
    select o.kind, o.key, o.value, o.error, o.source, o.observed_at as "observedAt", u.display_name as "recordedBy" from (
      select distinct on (kind, key, case when kind = 'batch' then value->>'date' end) * from environment_observation
      where environment_id = ${environmentId} and kind in ('business_date', 'batch') and observed_at > now() - interval '60 days'
      order by kind, key, case when kind = 'batch' then value->>'date' end, observed_at desc) o
    left join ${appUser} u on u.id = o.recorded_by order by o.kind, o.key, o.value->>'date' desc limit 300`)
  return { sources: sources as SourceView[], observations: rows.map((r) => ({ ...r, observedAt: new Date(r.observedAt) })) }
}

/** version=0 は新規 */
export async function putSource({ db, actor }: Ctx, projectId: string, environmentId: string, kind: StateKind, key: string, version: number, input: SourceInput): Promise<{ version: number }> {
  await requireRole(db, actor, projectId, 'admin')
  if ((kind === 'batch') !== (key !== '')) throw invalid('key', 'バッチの名前を指定してください')
  return db.transaction(async (tx) => {
    await requireEnvironment(tx, projectId, environmentId)
    if (input.operationId) {
      const [op] = await tx.select({ kind: operation.kind }).from(operation).where(and(eq(operation.projectId, projectId), eq(operation.id, input.operationId)))
      if (op?.kind !== 'query') throw invalid('operationId', '状態の取得に使えるのは、照会（名前付きクエリ）だけです')
      if (!input.valuePath) throw invalid('valuePath', '値の場所を指定してください')
      if (kind === 'batch' && !input.successValue.trim()) throw invalid('successValue', '正常終了を表す値を指定してください')
      if (kind === 'batch' && !/"target\.(date|ymd)"/.test(JSON.stringify(input.inputs))) throw invalid('inputs', '対象の業務日付を、照会の入力に割り当ててください。前日のバッチを当日の完了とみなさないためです')
    }
    const s = environmentStateSource
    const where = and(eq(s.environmentId, environmentId), eq(s.kind, kind), eq(s.key, key))
    const [row] = version === 0
      ? await tx.insert(s).values({ projectId, environmentId, kind, key, ...input }).onConflictDoNothing().returning({ version: s.version })
      : await tx.update(s).set({ ...input, version: sql`${s.version} + 1` }).where(and(where, eq(s.version, version))).returning({ version: s.version })
    if (!row) throw await staleSource(tx, where)
    await audit(tx, actor, { action: 'state_source.set', projectId, targetType: 'environment', targetId: environmentId, detail: { kind, key, ...input } })
    return row
  })
}
const staleSource = async (tx: Tx, where: ReturnType<typeof and>): Promise<AppError> => {
  const [now] = await tx.select().from(environmentStateSource).where(where)
  return now ? conflict({ version: now.version }) : notFound()
}

export async function deleteSource({ db, actor }: Ctx, projectId: string, environmentId: string, kind: StateKind, key: string, version: number): Promise<void> {
  await requireRole(db, actor, projectId, 'admin')
  await db.transaction(async (tx) => {
    const s = environmentStateSource
    const where = and(eq(s.projectId, projectId), eq(s.environmentId, environmentId), eq(s.kind, kind), eq(s.key, key))
    const rows = await tx.delete(s).where(and(where, eq(s.version, version))).returning({ id: s.id })
    if (rows.length === 0) throw await staleSource(tx, where)
    await audit(tx, actor, { action: 'state_source.delete', projectId, targetType: 'environment', targetId: environmentId, detail: { kind, key } })
  })
}

export interface RecordInput { kind: StateKind; key: string; date: string; done?: boolean | undefined; note: string }
/** 人の登録と、外部からの通知。照会で取得する状態には使えない。どちらが正しいか分からなくなるため */
export async function recordState(ctx: Ctx, projectId: string, environmentId: string, input: RecordInput): Promise<void> {
  const { db, actor } = ctx
  await requireRole(db, actor, projectId, 'executor')
  if ((input.kind === 'batch') !== (input.key !== '')) throw invalid('key', 'バッチの名前を指定してください')
  if (actor.channel === 'api') await limitInbound(db, projectId)
  await db.transaction(async (tx) => {
    await requireEnvironment(tx, projectId, environmentId)
    const s = environmentStateSource
    const [source] = await tx.select({ operationId: s.operationId }).from(s).where(and(eq(s.environmentId, environmentId), eq(s.kind, input.kind), eq(s.key, input.key)))
    if (source?.operationId) throw new AppError('INVALID_STATE', 'この状態は照会で取得しています。手動では登録できません')
    if (input.kind === 'batch' && !source) throw invalid('key', `バッチ ${input.key} は、この環境に登録されていません`)
    const value: Observed = input.kind === 'batch' ? { date: input.date, status: input.done ? '正常終了' : '未完了', done: !!input.done } : { date: input.date }
    await tx.insert(environmentObservation).values({ projectId, environmentId, kind: input.kind, key: input.key, value, source: actor.channel === 'api' ? 'notification' : 'manual', observedAt: new Date(), recordedBy: actor.userId })
    await wakeForState(tx, ctx, projectId, environmentId)
    await audit(tx, actor, { action: 'state.record', projectId, targetType: 'environment', targetId: environmentId, detail: { ...input } })
  })
}

/** いまの状態を取得し直す */
export async function refreshState(ctx: Ctx, projectId: string, environmentId: string, w: Wanted): Promise<Reading> {
  await requireRole(ctx.db, ctx.actor, projectId, 'executor')
  await requireEnvironment(ctx.db, projectId, environmentId)
  return freshState(ctx, environmentId, w, 2)
}
