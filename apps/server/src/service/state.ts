import type { Binding } from '@pws/shared'
import { and, asc, desc, eq, isNotNull, lt, sql } from 'drizzle-orm'
import { appUser, environmentObservation, environmentStateCheck, environmentStateSource, operation } from '../db/schema/index.js'
import { rouse } from '../run/wake.js'
import { audit, type Ctx, type Queryable, requireRole, type Tx } from './context.js'
import { requireEnvironment } from './environments.js'
import { AppError, conflict, invalid, notFound } from './errors.js'
import { limitInbound } from './signals.js'
import { ABANDONED, fetchState, type Observed, type StateKind } from './state-fetch.js'

export type { Observed, StateKind }

export interface Wanted { kind: StateKind; /** バッチの名前。業務日付では空 */ key: string; /** どの業務日付のバッチか */ date?: string | undefined }
type Observation = typeof environmentObservation.$inferSelect
export type Reading =
  | { state: 'known'; /** 画面の操作で知る状態か。調べ直す間隔を空ける */ screen: boolean; value: Observed; observedAt: Date; source: Observation['source'] }
  | { state: 'unknown'; screen: boolean; reason: string }
  /** 画面の操作で確認している途中 */
  | { state: 'pending'; sourceId: string; startedAt: Date; reason: string }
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

/** 操作で知る設定に変えるか、接続先を変えたら、その前に得た値は使わない */
async function current(db: Queryable, environmentId: string, w: Wanted, configuredAt: Date | null): Promise<Observation | undefined> {
  const row = await latest(db, environmentId, w)
  return row && configuredAt && row.observedAt < configuredAt ? undefined : row
}

/** 観測を使い回してよい秒数。画面の操作は時間も接続先の枠も使うため、照会より長くする */
export interface MaxAge { query: number; screen: number }
const AGE: MaxAge = { query: 30, screen: 120 }
/** 取得した直後に読むとき。古さを問わない */
export const ANY_AGE: MaxAge = { query: Infinity, screen: Infinity }

/** 保存済みの最新の観測を読む。maxAge より古ければ、取得し直すよう返す */
export async function readState(db: Queryable, environmentId: string, w: Wanted, maxAge: MaxAge): Promise<Reading> {
  const s = environmentStateSource
  const [source] = await db.select({ id: s.id, kind: operation.kind, configuredAt: s.configuredAt }).from(s).leftJoin(operation, eq(operation.id, s.operationId))
    .where(and(eq(s.environmentId, environmentId), eq(s.kind, w.kind), eq(s.key, keyOf(w))))
  const row = source?.kind ? await current(db, environmentId, w, source.configuredAt) : await latest(db, environmentId, w)
  const screen = source?.kind === 'scenario'
  const limit = screen ? maxAge.screen : maxAge.query
  const old = !!source?.kind && (!row || Date.now() - row.observedAt.getTime() > limit * 1000)
  const c = environmentStateCheck
  const [check] = screen && (old || limit === Infinity) ? await db.select({ startedAt: c.startedAt, submittedAt: c.submittedAt }).from(c).where(and(eq(c.sourceId, source.id), eq(c.date, w.date ?? ''))) : []
  // 前の観測があっても、確認が終わるまでは現在の値とみなさない
  if (check) return { state: 'pending', sourceId: source!.id, startedAt: check.startedAt, reason: `${LABEL[w.kind]}を画面の操作で確認しています（${check.submittedAt ? '操作中' : '接続先の空きを待っています'}）` }
  if (old && limit !== Infinity) return { state: 'stale', sourceId: source!.id }
  if (!row) return { state: 'unknown', screen, reason: source?.kind ? `${LABEL[w.kind]}をまだ取得できていません` : w.kind === 'batch' ? `${w.date} の「${w.key}」は、まだ登録も通知もされていません` : '環境の業務日付が登録されていません' }
  if (row.error) return { state: 'unknown', screen, reason: `${LABEL[w.kind]}を取得できません。${row.error}` }
  return { state: 'known', screen, value: row.value as Observed, observedAt: row.observedAt, source: row.source }
}

/** 取得を1歩進めた結果。drove は、自分が接続先に確かめたか。多数の工程が待っていても、確かめるのは1つでよい */
export type Look = { state: 'done' } | { state: 'pending'; drove: boolean; startedAt: Date }
const running = new Map<string, Promise<Look>>()
/**
 * 同じ状態を同時に知りたい工程が多くても、取得は1回で済ませる。画面の操作は終わりを待たずに返し、次に呼ばれたときに続きを確かめる。
 * gap ミリ秒以内に誰かが確かめていれば、重ねて確かめない。maxAge 秒以内の結果が記録されていれば、新しい操作を始めない。
 */
export function observe(ctx: Pick<Ctx, 'db' | 'settings'>, sourceId: string, date: string | undefined, { gap = 4000, maxAge = AGE.screen } = {}): Promise<Look> {
  const key = `${sourceId}/${date ?? ''}`
  const now = running.get(key) ?? observeNow(ctx, sourceId, date, gap, maxAge).finally(() => running.delete(key))
  running.set(key, now)
  return now
}

/** playwright-api の名前付きクエリか画面操作で取得し、記録する。失敗も記録し、古い値を現在の値とみなさない */
async function observeNow(ctx: Pick<Ctx, 'db' | 'settings'>, sourceId: string, date: string | undefined, gap: number, maxAge: number): Promise<Look> {
  const { db } = ctx
  const [source] = await db.select().from(environmentStateSource).where(eq(environmentStateSource.id, sourceId))
  if (!source?.operationId) return { state: 'done' }
  const w: Wanted = { kind: source.kind as StateKind, key: source.key, date }
  const r = await fetchState(ctx, source, date, gap, async (tx) => {
    const row = await current(tx, source.environmentId, w, source.configuredAt)
    return !!row && Date.now() - row.observedAt.getTime() < maxAge * 1000
  })
  if (r.state === 'pending') return r
  if (r.state === 'known') return { state: 'done' }
  const { got } = r
  await db.transaction(async (tx) => {
    // 確かめている間に、設定か接続先が変わった。前の設定で得た値を、新しい設定の値として残さない
    const [now] = await tx.select({ configuredAt: environmentStateSource.configuredAt }).from(environmentStateSource).where(eq(environmentStateSource.id, source.id)).for('update')
    if (!now || now.configuredAt?.getTime() !== source.configuredAt?.getTime()) return
    const c = environmentStateCheck
    const ended = await tx.delete(c).where(and(eq(c.sourceId, source.id), eq(c.date, date ?? ''), r.checkId ? eq(c.id, r.checkId) : undefined)).returning({ id: c.id })
    // 別の処理が結果を記録した
    if (r.checkId && ended.length === 0) return
    const before = await latest(tx, source.environmentId, w)
    const value = 'value' in got ? got.value : w.kind === 'batch' ? { date: date!, done: false } : null
    await tx.insert(environmentObservation).values({ projectId: source.projectId, environmentId: source.environmentId, kind: source.kind, key: source.key, value, error: 'error' in got ? got.error : null, source: r.via, observedAt: new Date() })
    // jsonb は項目の順を保たないため、文字列にして比べない。照会では、変わらないのに起こすと照会を繰り返してしまう。
    // 画面の操作では、結果を待っている工程があるため、変わらなくても起こす
    if (r.via === 'screen' || !sameState(before?.value as Observed | null | undefined, value)) await wakeForState(tx, ctx, source.projectId, source.environmentId)
  })
  if (r.via === 'screen') await db.execute(sql`update system_endpoint set state_checked_at = ${new Date().toISOString()}::timestamptz where environment_id = ${source.environmentId} and system_id = (select system_id from operation where id = ${source.operationId})`)
  return { state: 'done' }
}

/** しばらく誰も確かめていない、送信済みの画面の操作を、終わりまで進める。放置されたものは片付けるだけで、誰も待っていない操作を新しく送らない */
export async function followChecks(ctx: Pick<Ctx, 'db' | 'settings'>, idle: number): Promise<number> {
  const c = environmentStateCheck
  await ctx.db.delete(c).where(lt(c.touchedAt, new Date(Date.now() - ABANDONED)))
  const rows = await ctx.db.select({ sourceId: c.sourceId, date: c.date }).from(c).where(and(isNotNull(c.runId), lt(c.touchedAt, new Date(Date.now() - idle * 1000)))).orderBy(asc(c.touchedAt)).limit(20)
  await Promise.all(rows.map((r) => observe(ctx, r.sourceId, r.date || undefined)))
  return rows.length
}

const sameState = (a: Observed | null | undefined, b: Observed | null): boolean => a?.date === b?.date && a?.status === b?.status && !!a?.done === !!b?.done

/** 実行の前に、画面の操作の終わりを待つ秒数。過ぎたら、確認中であることを伝える */
export const SCREEN_WAIT = { seconds: 60, interval: 1 }
async function lookAndWait(ctx: Pick<Ctx, 'db' | 'settings'>, sourceId: string, date: string | undefined): Promise<void> {
  const from = Date.now()
  for (;;) {
    const look = await observe(ctx, sourceId, date, { gap: SCREEN_WAIT.interval * 900 })
    // 確認が始まった時刻から数える。1回の要求で何度呼ばれても、待つのは合わせてこの秒数まで
    if (look.state === 'done' || Date.now() - Math.min(from, look.startedAt.getTime()) >= SCREEN_WAIT.seconds * 1000) return
    await new Promise((ok) => setTimeout(ok, SCREEN_WAIT.interval * 1000))
  }
}

/** 古ければ取得し直してから読む */
export async function freshState(ctx: Ctx, environmentId: string, w: Wanted): Promise<Reading> {
  const first = await readState(ctx.db, environmentId, w, AGE)
  if (first.state !== 'stale' && first.state !== 'pending') return first
  if (!ctx.refresh) await lookAndWait(ctx, first.sourceId, w.date)
  else if (!ctx.refresh.done) {
    const { settings } = ctx
    ctx.refresh.need = (root) => lookAndWait({ db: root, settings }, first.sourceId, w.date)
    throw new AppError('INVALID_STATE', '環境の状態を取得し直しています。もう一度試してください')
  }
  return settledState(ctx.db, environmentId, w)
}
/** 取得した直後に読む。まだ新しい観測があれば、別の誰かが次の確認を始めていても、それを使う */
export async function settledState(db: Queryable, environmentId: string, w: Wanted): Promise<Reading> {
  const r = await readState(db, environmentId, w, AGE)
  return r.state === 'stale' || r.state === 'pending' ? readState(db, environmentId, w, ANY_AGE) : r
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
export type ObservationView = { kind: StateKind; key: string; value: Observed | null; error: string | null; source: Observation['source']; observedAt: Date; recordedBy: string | null; /** いまの方法に決める前の値。シナリオでは使わない */ outdated: boolean }

export async function getState({ db, actor }: Ctx, projectId: string, environmentId: string): Promise<{ sources: SourceView[]; observations: ObservationView[] }> {
  await requireRole(db, actor, projectId, 'viewer')
  await requireEnvironment(db, projectId, environmentId)
  const s = environmentStateSource
  const sources = await db.select({ kind: s.kind, key: s.key, operationId: s.operationId, inputs: s.inputs, valuePath: s.valuePath, successValue: s.successValue, version: s.version }).from(s).where(eq(s.environmentId, environmentId)).orderBy(asc(s.kind), asc(s.key))
  // 業務日付は最新だけ、バッチは業務日付ごとの最新を、新しい順に示す
  const { rows } = await db.execute<Omit<ObservationView, 'observedAt'> & { observedAt: string }>(sql`
    select o.kind, o.key, o.value, o.error, o.source, o.observed_at as "observedAt", u.display_name as "recordedBy", coalesce(s.operation_id is not null and o.observed_at < s.configured_at, false) as outdated from (
      select distinct on (kind, key, case when kind = 'batch' then value->>'date' end) * from environment_observation
      where environment_id = ${environmentId} and kind in ('business_date', 'batch') and observed_at > now() - interval '60 days'
      order by kind, key, case when kind = 'batch' then value->>'date' end, observed_at desc) o
    left join environment_state_source s on s.environment_id = o.environment_id and s.kind = o.kind and s.key = o.key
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
      const [op] = await tx.select({ kind: operation.kind, sideEffect: operation.sideEffect }).from(operation).where(and(eq(operation.projectId, projectId), eq(operation.id, input.operationId)))
      if (!op) throw invalid('operationId', '操作が見つかりません')
      if (op.kind === 'scenario' && op.sideEffect !== 'read') throw invalid('operationId', '状態の取得に使える画面操作は、「参照だけ」に分類したものだけです。待っている間、繰り返し実行するためです')
      if (!input.valuePath) throw invalid('valuePath', '値の場所を指定してください')
      if (kind === 'batch' && !input.successValue.trim()) throw invalid('successValue', '正常終了を表す値を指定してください')
      if (kind === 'batch' && !/"target\.(date|ymd)"/.test(JSON.stringify(input.inputs))) throw invalid('inputs', '対象の業務日付を、入力に割り当ててください。前日のバッチを当日の完了とみなさないためです')
    }
    const s = environmentStateSource
    const where = and(eq(s.environmentId, environmentId), eq(s.kind, kind), eq(s.key, key))
    const [row] = version === 0
      ? await tx.insert(s).values({ projectId, environmentId, kind, key, ...input, configuredAt: new Date() }).onConflictDoNothing().returning({ version: s.version })
      : await tx.update(s).set({ ...input, configuredAt: new Date(), version: sql`${s.version} + 1` }).where(and(where, eq(s.version, version))).returning({ version: s.version })
    if (!row) throw await staleSource(tx, where)
    // 前の設定で確認している途中なら、その結果を使わない
    await tx.delete(environmentStateCheck).where(sql`${environmentStateCheck.sourceId} in (select id from environment_state_source where environment_id = ${environmentId} and kind = ${kind} and key = ${key})`)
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
/** 人の登録と、外部からの通知。操作で取得する状態には使えない。どちらが正しいか分からなくなるため */
export async function recordState(ctx: Ctx, projectId: string, environmentId: string, input: RecordInput): Promise<void> {
  const { db, actor } = ctx
  await requireRole(db, actor, projectId, 'executor')
  if ((input.kind === 'batch') !== (input.key !== '')) throw invalid('key', 'バッチの名前を指定してください')
  if (actor.channel === 'api') await limitInbound(db, projectId)
  await db.transaction(async (tx) => {
    await requireEnvironment(tx, projectId, environmentId)
    const s = environmentStateSource
    const [source] = await tx.select({ operationId: s.operationId }).from(s).where(and(eq(s.environmentId, environmentId), eq(s.kind, input.kind), eq(s.key, input.key)))
    if (source?.operationId) throw new AppError('INVALID_STATE', 'この状態は、操作で取得しています。手動では登録できません')
    if (input.kind === 'batch' && !source) throw invalid('key', `バッチ ${input.key} は、この環境に登録されていません`)
    const value: Observed = input.kind === 'batch' ? { date: input.date, status: input.done ? '正常終了' : '未完了', done: !!input.done } : { date: input.date }
    await tx.insert(environmentObservation).values({ projectId, environmentId, kind: input.kind, key: input.key, value, source: actor.channel === 'api' ? 'notification' : 'manual', observedAt: new Date(), recordedBy: actor.userId })
    await wakeForState(tx, ctx, projectId, environmentId)
    await audit(tx, actor, { action: 'state.record', projectId, targetType: 'environment', targetId: environmentId, detail: { ...input } })
  })
}

/** いまの状態を取得し直す。画面の操作は終わりを待たずに pending を返すので、続けて呼んで結果を得る */
export async function refreshState(ctx: Ctx, projectId: string, environmentId: string, w: Wanted): Promise<Reading> {
  await requireRole(ctx.db, ctx.actor, projectId, 'executor')
  await requireEnvironment(ctx.db, projectId, environmentId)
  const first = await readState(ctx.db, environmentId, w, { query: 2, screen: 10 })
  if (first.state !== 'stale' && first.state !== 'pending') return first
  await observe(ctx, first.sourceId, w.date, { gap: 1000, maxAge: 10 })
  return readState(ctx.db, environmentId, w, ANY_AGE)
}
