import { type Binding, CALC_ARGS, type Calendar, parseBusinessDate, parseCell, shiftBusinessDay, CALENDAR_FNS, fiscalYearEnd, lastBusinessDay, monthEnd } from '@pws/shared'
import { compareDecimal, type Decimal, divide, formatDecimal, multiply, normalize, parseDecimal, plus } from './decimal.js'
import type { Resolved, Value } from './scope.js'

type Calc = Extract<Binding, { from: 'calc' }>
type Given = Exclude<Value, { k: 'unset' | 'invalid' }>
const NAMES: Record<Calc['fn'], string> = { add: '足し算', sub: '引き算', mul: '掛け算', div: '割り算', sum: '合計', min: '最小', max: '最大', length: '件数・文字数', addBusinessDays: '営業日の加算', monthEnd: '月末日', monthEndBusinessDay: '月末営業日', fiscalYearEnd: '年度末日', fiscalYearEndBusinessDay: '年度末営業日' }
const MAX_DIGITS = 200
/** 日付と、ずらす数を受け取る */
const DATE_FNS: ReadonlySet<string> = new Set([...CALENDAR_FNS, 'monthEnd', 'fiscalYearEnd'])

const missing = (message: string): Resolved => ({ state: 'missing', message })
const number = (v: unknown): Decimal | undefined => {
  if (typeof v !== 'string' && typeof v !== 'number') return undefined
  // 照会の結果にある 1e-7 のような値も読む
  if (typeof v === 'number' || /^-?\d+(?:\.\d+)?e[+-]?\d{1,3}$/i.test(v)) return parseDecimal(String(v))
  const n = parseCell(v, { type: 'number' })
  return n.k === 'number' ? parseDecimal(n.v) : undefined
}

/**
 * 計算する。calendar は、undefined なら実行前で未定、null なら環境に設定がない。
 * NULL と数値でない値は、0とみなさずエラーにする。
 */
export function calculate(b: Calc, resolve: (b: Binding) => Resolved, calendar: Calendar | null | undefined): Resolved {
  const expected = CALC_ARGS[b.fn]
  if (b.args.length === 0 || (expected !== undefined && b.args.length !== expected)) return missing(`${NAMES[b.fn]}の値の数が正しくありません`)
  const args = b.args.map(resolve)
  const failed = args.find((a) => a.state === 'missing') ?? args.find((a) => a.state === 'deferred')
  if (failed) return failed
  const given = args as Extract<Resolved, { state: 'ok' }>[]
  const flags = { sensitive: given.some((a) => a.sensitive), ...(given.some((a) => a.secret) && { secret: true }) }
  const ok = (value: Value): Resolved => ({ state: 'ok', value, ...flags })
  if (given.some((a) => a.value.k === 'unset')) return ok({ k: 'unset' })
  if (given.some((a) => a.value.k === 'invalid')) return missing('計算に使う値に、入力エラーがあります')
  const values = given.map((a) => a.value as Given)
  if (values.some((v) => v.k === 'null')) return missing(`${NAMES[b.fn]}に NULL は使えません`)
  const raw = values.map((v) => (v as Extract<Given, { v: unknown }>).v)

  if (b.fn === 'length') return Array.isArray(raw[0]) ? ok({ k: 'number', v: String(raw[0].length) }) : typeof raw[0] === 'object' ? missing('件数を数えられるのは、明細と文字だけです') : ok({ k: 'number', v: String([...String(raw[0])].length) })
  if (DATE_FNS.has(b.fn)) {
    const [day, n] = [parseBusinessDate(raw[0]), number(raw[1])]
    if (!day) return missing(`${NAMES[b.fn]}の元になる値を、日付として読めません`)
    if (!n || n.s > 0 || Math.abs(Number(n.n)) > 1000) return missing(b.fn === 'addBusinessDays' ? '加える営業日数は、-1000〜1000の整数にしてください' : `${NAMES[b.fn]}をずらす数は、-1000〜1000の整数にしてください`)
    const end = b.fn === 'addBusinessDays' ? day : b.fn.startsWith('month') ? monthEnd(day, Number(n.n)) : fiscalYearEnd(day, Number(n.n))
    if (!CALENDAR_FNS.includes(b.fn)) return ok({ k: 'date', v: end })
    if (calendar === undefined) return { state: 'deferred' }
    if (calendar === null) return missing('営業日を計算できません。「環境」で営業日カレンダーを設定してください')
    try {
      return ok({ k: 'date', v: b.fn === 'addBusinessDays' ? shiftBusinessDay(calendar, day, Number(n.n)) : lastBusinessDay(calendar, end) })
    } catch (err) {
      if (err instanceof RangeError) return missing(err.message)
      throw err
    }
  }

  const list = raw.flatMap((v) => (Array.isArray(v) ? v : [v]) as unknown[])
  const numbers = list.map(number)
  const bad = numbers.findIndex((n) => !n)
  if (bad >= 0) return missing(`${NAMES[b.fn]}に使う値を、数値として読めません${list.length > 1 ? `（${bad + 1}件目）` : ''}`)
  const all = numbers as Decimal[]
  const [x, y] = all as [Decimal, Decimal]
  if (['add', 'sub', 'mul', 'div'].includes(b.fn) && all.length !== 2) return missing(`${NAMES[b.fn]}には、値を1つずつ指定してください`)
  // 合計する明細が0件なら0。最小・最大は決まらない
  if (all.length === 0 && b.fn !== 'sum') return missing(`${NAMES[b.fn]}を求める明細がありません`)
  const result = ((): Decimal | undefined => {
    switch (b.fn) {
      case 'add': return plus(x, y)
      case 'sub': return plus(x, { ...y, n: -y.n })
      case 'mul': return multiply(x, y)
      case 'div': return divide(x, y)
      case 'sum': return all.reduce(plus, { n: 0n, s: 0 })
      case 'min': return all.reduce((a, c) => (compareDecimal(c, a) < 0 ? c : a))
      case 'max': return all.reduce((a, c) => (compareDecimal(c, a) > 0 ? c : a))
    }
  })()
  if (!result) return missing('0で割る計算になりました')
  const v = formatDecimal(normalize(result))
  return v.length > MAX_DIGITS ? missing('計算結果の桁が多すぎます') : ok({ k: 'number', v })
}
