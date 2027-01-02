export interface Calendar {
  /** 0 = 日曜 */
  closedWeekdays: readonly number[]
  /** 曜日によらない日。true は営業日 */
  exceptions: Readonly<Record<string, boolean>>
}
/** YYYY-MM-DD だけを扱い、時差の影響を受けない */
const next = (day: string, n = 1): string => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
export const isBusinessDay = (c: Calendar, day: string): boolean => c.exceptions[day] ?? !c.closedWeekdays.includes(new Date(`${day}T00:00:00Z`).getUTCDay())

/** D0 から n 営業日後までの日付。D0 は、休業日でもそのまま使う */
export function businessDays(c: Calendar, from: string, n: number): string[] {
  const days = [from]
  let day = from
  for (let i = 0; days.length <= n; i++) {
    // 営業日のないカレンダーで、止まらなくなるのを防ぐ
    if (i > 366 * 5) throw new RangeError('営業日カレンダーに営業日がありません')
    day = next(day)
    if (isBusinessDay(c, day)) days.push(day)
  }
  return days
}

/** n 営業日後(負なら前)の日付。0 はその日のまま */
export function shiftBusinessDay(c: Calendar, from: string, n: number): string {
  let day = from
  for (let [left, i] = [Math.abs(n), 0]; left > 0; i++) {
    if (i > 366 * 5) throw new RangeError('営業日カレンダーに営業日がありません')
    day = next(day, n < 0 ? -1 : 1)
    if (isBusinessDay(c, day)) left--
  }
  return day
}

/** その日を含む月から n か月後(負なら前)の末日 */
export const monthEnd = (day: string, n = 0): string => new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) + n, 0)).toISOString().slice(0, 10)
/** その日を含む年度(4月〜3月)から n 年度後の末日 */
export const fiscalYearEnd = (day: string, n = 0): string => `${String(Number(day.slice(0, 4)) + (Number(day.slice(5, 7)) >= 4 ? 1 : 0) + n).padStart(4, '0')}-03-31`
/** その日か、その前の最後の営業日 */
export const lastBusinessDay = (c: Calendar, day: string): string => (isBusinessDay(c, day) ? day : shiftBusinessDay(c, day, -1))

/** 対象システムが返す日付。20261001、2026/10/01、2026-10-01T00:00:00 を読む。時差の付いた日時は、日本時間の日付にする */
export function parseBusinessDate(v: unknown): string | undefined {
  const s = String(v ?? '').trim()
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}.*(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(s)) {
    const at = new Date(s.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))
    return Number.isNaN(at.getTime()) ? undefined : todayInTokyo(at)
  }
  const m = /^\s*(\d{4})(?:-(\d{1,2})-(\d{1,2})|\/(\d{1,2})\/(\d{1,2})|(\d{2})(\d{2}))(?:[T ].*)?\s*$/.exec(s)
  if (!m) return undefined
  const day = `${m[1]}-${(m[2] ?? m[4] ?? m[6])!.padStart(2, '0')}-${(m[3] ?? m[5] ?? m[7])!.padStart(2, '0')}`
  const date = new Date(`${day}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day) ? day : undefined
}
export const todayInTokyo = (at: Date = new Date()): string => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(at)
/** 日本時間の、その日の時刻 */
export const tokyoTime = (day: string, time = '00:00'): Date => new Date(`${day}T${time}:00+09:00`)
