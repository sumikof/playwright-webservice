import { businessDays, type Calendar } from '@pws/shared'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import { businessCalendar, calendarException, environment } from '../db/schema/index.js'
import { audit, type Ctx, type Queryable, requireRole, type Tx } from './context.js'
import { AppError, conflict, invalid, notFound, uniqueOr } from './errors.js'

export interface CalendarInput { name: string; closedWeekdays: number[]; exceptions: { day: string; isBusinessDay: boolean; note: string }[] }
export type CalendarView = CalendarInput & { id: string; version: number }
const c = businessCalendar

export async function listCalendars({ db, actor }: Ctx, projectId: string): Promise<CalendarView[]> {
  await requireRole(db, actor, projectId, 'viewer')
  const rows = await db.select({ id: c.id, name: c.name, closedWeekdays: c.closedWeekdays, version: c.version }).from(c).where(eq(c.projectId, projectId)).orderBy(asc(c.name))
  const exceptions = rows.length === 0 ? [] : await db.select().from(calendarException).where(inArray(calendarException.calendarId, rows.map((r) => r.id))).orderBy(asc(calendarException.day))
  return rows.map((r) => ({ ...r, exceptions: exceptions.filter((e) => e.calendarId === r.id).map((e) => ({ day: e.day, isBusinessDay: e.isBusinessDay, note: e.note ?? '' })) }))
}

export async function loadCalendar(db: Queryable, id: string): Promise<Calendar> {
  const [row] = await db.select({ closedWeekdays: c.closedWeekdays }).from(c).where(eq(c.id, id))
  const exceptions = await db.select().from(calendarException).where(eq(calendarException.calendarId, id))
  return { closedWeekdays: row!.closedWeekdays, exceptions: Object.fromEntries(exceptions.map((e) => [e.day, e.isBusinessDay])) }
}

const write = async (tx: Tx, id: string, input: CalendarInput): Promise<void> => {
  const days = input.exceptions.map((e) => e.day)
  const twice = days.findIndex((d, i) => days.indexOf(d) !== i)
  if (twice >= 0) throw invalid(`exceptions.${twice}.day`, `${days[twice]} が重複しています`)
  if (new Set(input.closedWeekdays).size === 7) throw invalid('closedWeekdays', '営業日になる曜日が必要です')
  await tx.delete(calendarException).where(eq(calendarException.calendarId, id))
  if (input.exceptions.length > 0) await tx.insert(calendarException).values(input.exceptions.map((e) => ({ ...e, calendarId: id })))
}
const closed = (input: CalendarInput): number[] => [...new Set(input.closedWeekdays)].sort()

export async function createCalendar({ db, actor }: Ctx, projectId: string, input: CalendarInput): Promise<{ id: string }> {
  await requireRole(db, actor, projectId, 'admin')
  return uniqueOr(db.transaction(async (tx) => {
    const [row] = await tx.insert(c).values({ projectId, name: input.name, closedWeekdays: closed(input) }).returning({ id: c.id })
    await write(tx, row!.id, input)
    await audit(tx, actor, { action: 'calendar.create', projectId, targetType: 'calendar', targetId: row!.id, detail: input })
    return row!
  }), 'name', '同じ名前がすでに使われています')
}

/** 動いている実行の日付は、開始時に決めたまま変わらない */
export async function updateCalendar({ db, actor }: Ctx, projectId: string, id: string, version: number, input: CalendarInput): Promise<{ version: number }> {
  await requireRole(db, actor, projectId, 'admin')
  return uniqueOr(db.transaction(async (tx) => {
    const where = and(eq(c.projectId, projectId), eq(c.id, id))
    const [row] = await tx.update(c).set({ name: input.name, closedWeekdays: closed(input), version: sql`${c.version} + 1` }).where(and(where, eq(c.version, version))).returning({ version: c.version })
    if (!row) throw await stale(tx, where)
    await write(tx, id, input)
    await audit(tx, actor, { action: 'calendar.update', projectId, targetType: 'calendar', targetId: id, detail: input })
    return row
  }), 'name', '同じ名前がすでに使われています')
}
const stale = async (tx: Tx, where: ReturnType<typeof and>): Promise<AppError> => {
  const [now] = await tx.select({ version: c.version }).from(c).where(where)
  return now ? conflict(now) : notFound()
}

export async function deleteCalendar({ db, actor }: Ctx, projectId: string, id: string, version: number): Promise<void> {
  await requireRole(db, actor, projectId, 'admin')
  await db.transaction(async (tx) => {
    const where = and(eq(c.projectId, projectId), eq(c.id, id))
    const [row] = await tx.select({ version: c.version }).from(c).where(where).for('update')
    if (!row || row.version !== version) throw await stale(tx, where)
    const used = await tx.select({ name: environment.name }).from(environment).where(eq(environment.calendarId, id))
    if (used.length > 0) throw new AppError('INVALID_STATE', `環境「${used[0]!.name}」が使っているため、削除できません`)
    await tx.delete(c).where(where)
    await audit(tx, actor, { action: 'calendar.delete', projectId, targetType: 'calendar', targetId: id })
  })
}

/** 計算できないときは、理由を返す */
export function spread(calendar: Calendar | undefined, from: string, last: number): string[] | string {
  if (last === 0) return [from]
  if (!calendar) return '環境に営業日カレンダーが設定されていません。「環境」で設定してください'
  try {
    return businessDays(calendar, from, last)
  } catch (err) {
    if (err instanceof RangeError) return err.message
    throw err
  }
}
