import { type Definition, fiscalYearEnd, lastBusinessDay, lastDay, monthEnd, parseBusinessDate, todayInTokyo, waitChecks } from '@pws/shared'
import { and, eq } from 'drizzle-orm'
import { environment, environmentStateSource } from '../db/schema/index.js'
import { loadCalendar, spread } from './calendars.js'
import type { Ctx, Queryable } from './context.js'
import { referencedAssets } from '../verify/scope.js'
import type { Assets, Finding } from './preflight.js'
import { freshState, settledState } from './state.js'

/** D0 から順に並べた業務日付と、予定の実日付 */
export interface DatePlan { businessDays: string[]; plannedDays: string[] }
/** 開始日として選びやすい日。環境のカレンダーで求める */
export interface DatePreset { label: string; day: string }
export async function datePresets(db: Queryable, environmentId: string, from: string): Promise<DatePreset[]> {
  const [env] = await db.select({ calendarId: environment.calendarId }).from(environment).where(eq(environment.id, environmentId))
  if (!env?.calendarId) return []
  const calendar = await loadCalendar(db, env.calendarId)
  try {
    return [{ label: '今月末の営業日', day: lastBusinessDay(calendar, monthEnd(from)) }, { label: '来月末の営業日', day: lastBusinessDay(calendar, monthEnd(from, 1)) }, { label: '年度末の営業日', day: lastBusinessDay(calendar, fiscalYearEnd(from)) }]
  } catch (err) {
    if (err instanceof RangeError) return []
    throw err
  }
}

/** 手順と値が使う最後の営業日。共通データや環境別の値を通して使う日付も数える */
export function lastUsedDay(def: Definition, values: readonly unknown[], assets: Assets): number | undefined {
  const used = referencedAssets([def, ...values], assets)
  return lastDay(def, [...values, ...[...used.shared].map((k) => assets.shared[k]), ...[...used.env].map((k) => assets.env[k])])
}

/** 業務日付を使う手順なら、開始の前に取得し直しておく。通信するため、トランザクションの外で呼ぶ */
export async function refreshBusinessDate(ctx: Ctx, environmentId: string, def: Definition, values: readonly unknown[], assets: Assets): Promise<void> {
  if (lastUsedDay(def, values, assets) !== undefined) await freshState(ctx, environmentId, { kind: 'business_date', key: '' })
}

/** D0 を決め、使う日付をすべて計算する。日付を使わない手順では plan を返さない */
export async function planDates(db: Queryable, environmentId: string, def: Definition, values: readonly unknown[], assets: Assets, requested?: string): Promise<{ plan?: DatePlan; findings: Finding[] }> {
  const findings: Finding[] = []
  const error = (at: string, message: string): void => void findings.push({ level: 'error', at, message })
  const batches = def.steps.flatMap((s) => (s.kind === 'wait' ? waitChecks(s.condition).flatMap((c) => (c.kind === 'batch' ? [{ at: s.key, name: s.name, key: c.key }] : [])) : []))
  if (batches.length > 0) {
    const known = new Set((await db.select({ key: environmentStateSource.key }).from(environmentStateSource).where(and(eq(environmentStateSource.environmentId, environmentId), eq(environmentStateSource.kind, 'batch')))).map((r) => r.key))
    for (const b of batches) if (!known.has(b.key)) error(b.at, `${b.name}: バッチ「${b.key}」が、この環境に登録されていません`)
  }
  const last = lastUsedDay(def, values, assets)
  if (last === undefined) return { findings }
  const [env] = await db.select({ calendarId: environment.calendarId }).from(environment).where(eq(environment.id, environmentId))
  // 直前に取得し直している。閲覧だけの人のように取得しなかった場合に、古い値を現在の業務日付とみなさない
  const now = requested ? undefined : await settledState(db, environmentId, { kind: 'business_date', key: '' })
  const old = now?.state === 'known' && ['query', 'screen'].includes(now.source) && Date.now() - now.observedAt.getTime() > 600_000
  const from = requested ? parseBusinessDate(requested) : now?.state === 'known' && !old ? now.value.date : undefined
  if (!from) {
    if (now?.state === 'pending') error('', `${now.reason}。少し待ってからもう一度試すか、開始日の業務日付を指定してください`)
    else error('', `開始日（D0）の業務日付が決まりません。${now?.state === 'unknown' ? now.reason : ''}「環境」で業務日付を登録するか、開始日の業務日付を指定してください`)
    return { findings }
  }
  const calendar = env!.calendarId ? await loadCalendar(db, env!.calendarId) : undefined
  const [business, planned] = [spread(calendar, from, last), spread(calendar, todayInTokyo(), last)]
  if (typeof business === 'string' || typeof planned === 'string') {
    error('', typeof business === 'string' ? business : (planned as string))
    return { findings }
  }
  return { plan: { businessDays: business, plannedDays: planned }, findings }
}
