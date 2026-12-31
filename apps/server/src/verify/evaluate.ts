import { type Binding, type Check, type CompareOptions, parseCell, type Rule, UNARY_OPS, type Verdict } from '@pws/shared'
import { RE2JS } from 're2js'
import { compareDecimal, type Decimal, distance, formatDecimal, parseDecimal, roundDecimal } from './decimal.js'
import type { Resolved, Value } from './scope.js'

/** 規則を変えたら上げる。結果に保存し、後から同じ条件で説明できるようにする */
export const ENGINE_VERSION = 2

export interface Outcome {
  verdict: Extract<Verdict, 'PASS' | 'FAIL' | 'ERROR' | 'SKIP'>
  reason: string
  expected?: unknown
  actual?: unknown
  children?: Outcome[]
}
type Resolve = (b: Binding) => Resolved
type Scalar = Exclude<Value, { k: 'unset' | 'null' | 'invalid' | 'json' }>
type Type = 'text' | 'number' | 'boolean' | 'date'

export const MASK = '＊＊＊'
export const SECRET_IN_CHECK = '秘密値は検証に使えません。操作の入力にだけ使えます'
const TYPE_TEXT: Record<Type, string> = { text: '文字', number: '数値', boolean: 'true/false', date: '日付' }

/** 保存・表示用の値 */
export const plain = (v: Value): unknown => (v.k === 'unset' ? undefined : v.k === 'null' ? null : v.k === 'invalid' ? v.raw : v.v)
export const describe = (v: Value): string => {
  const p = plain(v)
  return p === undefined ? '未設定' : p === null ? 'NULL' : p === '' ? '空文字' : typeof p === 'string' ? `「${p}」` : v.k === 'json' ? JSON.stringify(p) : String(p)
}

const dateIn = (at: Date, timeZone: string): string => new Intl.DateTimeFormat('sv-SE', { timeZone }).format(at)

/** 型をそろえる。そろえられなければ undefined */
function convert(v: Scalar, type: Type, o: CompareOptions): Scalar | undefined {
  if (type === 'text') {
    let s = String(v.v)
    if (o.nfkc) s = s.normalize('NFKC')
    return { k: 'text', v: o.trim ? s.trim() : s }
  }
  if (v.k === type) return v
  if (v.k !== 'text') return undefined
  if (type === 'number') {
    const n = parseCell(o.nfkc ? v.v.normalize('NFKC') : v.v, { type: 'number' })
    return n.k === 'number' ? n : undefined
  }
  if (type === 'date') {
    // 時差の付いた日時は、日本時間の日付にする。時差がなければ書かれた日付を使う
    const m = /^(\d{4}-\d{2}-\d{2})[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(v.v.trim())
    if (m?.[2]) {
      const at = new Date(v.v.trim().replace(' ', 'T'))
      return Number.isNaN(at.getTime()) ? undefined : { k: 'date', v: dateIn(at, 'Asia/Tokyo') }
    }
    const d = parseCell(m?.[1] ?? v.v, { type: 'date' })
    return d.k === 'date' ? d : undefined
  }
  return undefined
}

const decimal = (v: Scalar, o: CompareOptions): Decimal => {
  const d = parseDecimal(String(v.v))!
  return o.round ? roundDecimal(d, o.round.digits, o.round.mode) : d
}

function order(actual: Scalar, expected: Scalar, o: CompareOptions): number {
  if (expected.k !== 'number') return actual.v < expected.v ? -1 : actual.v > expected.v ? 1 : 0
  const [a, e] = [decimal(actual, o), decimal(expected, o)]
  const tolerance = o.tolerance === undefined ? undefined : parseDecimal(o.tolerance)
  return tolerance && compareDecimal(distance(a, e), tolerance) <= 0 ? 0 : compareDecimal(a, e)
}

const ORDER = {
  eq: [(c: number) => c === 0, '一致しません'], ne: [(c: number) => c !== 0, '同じ値です'], lt: [(c: number) => c < 0, 'より小さくありません'], lte: [(c: number) => c <= 0, '以下ではありません'],
  gt: [(c: number) => c > 0, 'より大きくありません'], gte: [(c: number) => c >= 0, '以上ではありません'],
} as const

export const EMPTY_EXPECTED = '期待値が空文字です。空文字は一致・不一致だけに使えます（検証しないときは未設定にします）'
/** 空文字は、どの文字にも含まれ、どの文字よりも小さい。含む・以上などに使うと、実測によらず合格してしまう */
export const isMeaningless = (check: Check, expected: Value): boolean =>
  !UNARY_OPS.has(check.op) && check.op !== 'eq' && check.op !== 'ne' && expected.k === 'text' && (check.options?.trim ? expected.v.trim() : expected.v) === ''

function evaluateCheck(check: Check, resolve: Resolve): Outcome {
  const o = check.options ?? {}
  const sides = { actual: resolve(check.actual), expected: check.expected && resolve(check.expected), to: check.to && resolve(check.to) }
  const sensitive = Object.values(sides).some((s) => s?.state === 'ok' && s.sensitive)
  const show = (v: Value): string => (sensitive ? MASK : describe(v))
  const keep = (r: Resolved | undefined): unknown => (r?.state !== 'ok' ? undefined : sensitive ? MASK : plain(r.value))
  const done = (verdict: Outcome['verdict'], reason: string): Outcome => ({
    verdict, reason, actual: keep(sides.actual), ...(check.expected && { expected: check.op === 'between' ? [keep(sides.expected), keep(sides.to)] : keep(sides.expected) }),
  })
  const judge = (ok: boolean, reason: string): Outcome => done(ok ? 'PASS' : 'FAIL', ok ? '期待どおり' : reason)

  // 値を伏せても、合否を重ねれば1文字ずつ割り出せる
  if (Object.values(sides).some((s) => s?.state === 'ok' && s.secret)) return done('ERROR', SECRET_IN_CHECK)
  // 期待値が未設定なら、実測を見ずに対象外とする
  for (const side of [sides.expected, sides.to]) if (side?.state === 'ok' && side.value.k === 'unset') return done('SKIP', '期待値が未設定のため、検証していません')
  for (const [label, side] of [['実測値', sides.actual], ['期待値', sides.expected], ['期待値の上限', sides.to]] as const) {
    if (!side) continue
    if (side.state !== 'ok') return done('ERROR', `${label}を取得できません: ${side.state === 'missing' ? side.message : '前の工程が終わっていません'}`)
    if (side.value.k === 'unset') return done('ERROR', `${label}が未設定です`)
    if (side.value.k === 'invalid') return done('ERROR', `${label}に入力エラーがあります`)
  }
  const actual = (sides.actual as Extract<Resolved, { state: 'ok' }>).value
  if (UNARY_OPS.has(check.op)) {
    const isNull = actual.k === 'null'
    const isEmpty = (actual.k === 'text' && (o.trim ? actual.v.trim() : actual.v) === '') || (Array.isArray(plain(actual)) && (plain(actual) as unknown[]).length === 0)
    const [what, yes] = check.op.endsWith('Null') ? ['NULL', isNull] : check.op.endsWith('Empty') ? ['空文字', isEmpty] : ['NULLか空文字', isNull || isEmpty]
    return check.op.startsWith('isNot') ? judge(!yes, `${what}です`) : judge(yes, `${what}ではなく ${show(actual)} です`)
  }

  const expected = sides.expected?.state === 'ok' ? sides.expected.value : undefined
  if (!expected || expected.k === 'invalid' || expected.k === 'unset') return done('ERROR', '期待値が指定されていません')
  if (isMeaningless(check, expected) || (sides.to?.state === 'ok' && isMeaningless(check, sides.to.value))) return done('ERROR', EMPTY_EXPECTED)
  if (expected.k === 'null') {
    if (check.op !== 'eq' && check.op !== 'ne') return done('ERROR', 'NULL とは一致・不一致だけを比べられます')
    const same = actual.k === 'null' || (!!o.emptyEqualsNull && actual.k === 'text' && actual.v === '')
    return check.op === 'eq' ? judge(same, `NULL ではなく ${show(actual)} です`) : judge(!same, 'NULL です')
  }
  if (actual.k === 'null') return check.op === 'ne' || check.op === 'notContains' ? done('PASS', '期待どおり') : done('FAIL', `実測値が NULL です（期待 ${show(expected)}）`)
  if (actual.k === 'json' || expected.k === 'json') return done('ERROR', '配列やオブジェクトは、値の比較に使えません。中の項目を選んでください')

  const textOp = check.op === 'contains' || check.op === 'notContains' || check.op === 'startsWith' || check.op === 'matches'
  const type: Type = textOp ? 'text' : o.as ?? expected.k
  const a = convert(actual as Scalar, type, o)
  const mismatch = (label: string, v: Value): string => `${label} ${show(v)} を${TYPE_TEXT[type]}として読めません`
  const e = check.op === 'matches' ? (expected as Scalar) : convert(expected as Scalar, type, o)
  if (!e) return done('ERROR', mismatch('期待値', expected))
  if (!a) return done('FAIL', mismatch('実測値', actual))
  const versus = `期待 ${show(e)}、実測 ${show(a)}`

  if (textOp) {
    const [at, et] = [String(a.v), String(e.v)]
    if (check.op === 'matches') {
      const re = compilePattern(et)
      return typeof re === 'string' ? done('ERROR', `正規表現が正しくありません: ${re}`) : judge(re.matcher(at).find(), `形式に合いません（${versus}）`)
    }
    if (check.op === 'startsWith') return judge(at.startsWith(et), `先頭が一致しません（${versus}）`)
    return check.op === 'contains' ? judge(at.includes(et), `含まれていません（${versus}）`) : judge(!at.includes(et), `含まれています（${versus}）`)
  }
  if (type === 'boolean' && check.op !== 'eq' && check.op !== 'ne') return done('ERROR', 'true/false の大小は比べられません')
  const rounded = (v: Scalar): string => (type === 'number' && o.round && !sensitive ? `（丸め後 ${formatDecimal(decimal(v, o))}）` : '')
  const detail = `期待 ${show(e)}${rounded(e)}、実測 ${show(a)}${rounded(a)}`
  if (check.op === 'between') {
    const upper = sides.to?.state === 'ok' ? sides.to.value : undefined
    if (!upper || upper.k === 'unset' || upper.k === 'null' || upper.k === 'invalid' || upper.k === 'json') return done('ERROR', '範囲の上限が指定されていません')
    const u = convert(upper, type, o)
    if (!u) return done('ERROR', mismatch('期待値の上限', upper))
    return judge(order(a, e, o) >= 0 && order(a, u, o) <= 0, `範囲の外です（期待 ${show(e)}〜${show(u)}、実測 ${show(a)}）`)
  }
  const [test, reason] = ORDER[check.op as keyof typeof ORDER]
  return judge(test(order(a, e, o)), `${reason}（${detail}）`)
}

/** 入力の長さに比例する時間で終わるエンジンを使う。後方参照と先読みは使えない */
export function compilePattern(source: string): RE2JS | string {
  try {
    return RE2JS.compile(source)
  } catch (err) {
    return (err as Error).message.replace(/^error parsing regexp: /, '')
  }
}

export function evaluateRule(rule: Rule, resolve: Resolve): Outcome {
  if ('op' in rule) return evaluateCheck(rule, resolve)
  if ('not' in rule) {
    const r = evaluateRule(rule.not, resolve)
    if (r.verdict !== 'PASS' && r.verdict !== 'FAIL') return r
    return r.verdict === 'FAIL' ? { verdict: 'PASS', reason: '期待どおり', children: [r] } : { verdict: 'FAIL', reason: '成り立たないはずの条件が成り立ちました', children: [r] }
  }
  const all = 'all' in rule
  const children = (all ? rule.all : rule.any).map((r) => evaluateRule(r, resolve))
  const has = (v: Verdict): Outcome | undefined => children.find((c) => c.verdict === v)
  // all は最も悪い結果、any は最も良い結果を採る。対象外は数えない
  const decided = all ? has('FAIL') ?? has('ERROR') ?? has('PASS') : has('PASS') ?? has('ERROR') ?? has('FAIL')
  if (!decided) return { verdict: 'SKIP', reason: '評価した条件がありません', children }
  const reasons = children.filter((c) => c.verdict === decided.verdict).map((c) => c.reason)
  return { verdict: decided.verdict, reason: decided.verdict === 'PASS' ? '期待どおり' : reasons.join(' / '), children }
}
