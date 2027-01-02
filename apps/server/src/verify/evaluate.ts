import { type Binding, type Check, type CompareOptions, isRowRef, mapBinding, parseCell, REGISTERED, type Rule, type SetRule, UNARY_OPS, type Verdict } from '@pws/shared'
import { RE2JS } from 're2js'
import { compareDecimal, type Decimal, distance, formatDecimal, normalize, parseDecimal, roundDecimal } from './decimal.js'
import { asText, BadArgument, VERIFIERS } from './registered.js'
import { type Canonical, compareRows, type Row } from './rows.js'
import { digJson, fromJson, type Resolved, type sharedRows, type Value } from './scope.js'

/** 規則を変えたら上げる。結果に保存し、後から同じ条件で説明できるようにする */
export const ENGINE_VERSION = 4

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

/** 索引に使う、そろえた値。実測が期待の型にならなければ undefined */
const canonical: Canonical = (v, type, o) => {
  if (type === 'null') return v.k === 'null' || (o.emptyEqualsNull && v.k === 'text' && v.v === '') ? 'null' : undefined
  if (v.k === 'null' || v.k === 'unset' || v.k === 'invalid' || v.k === 'json') return undefined
  const c = convert(v, type as Type, o)
  return c && (c.k === 'number' ? formatDecimal(normalize(decimal(c, o))) : String(c.v))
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
  if (check.op === 'in') return evaluateIn(check, resolve)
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

/** 共通データの行を読む。分岐や待機の条件など、明細を使わない場所では渡さない */
export type ReadShared = (path: string) => ReturnType<typeof sharedRows>

/** 候補の値。配列は中の値に分け、未設定の候補は数えない */
function candidates(list: readonly Binding[], resolve: Resolve): { values: { value: Value; sensitive: boolean }[]; sensitive: boolean } | Outcome {
  const values: { value: Value; sensitive: boolean }[] = []
  let empty = false
  for (const [i, b] of list.entries()) {
    const r = resolve(b)
    if (r.state !== 'ok') return { verdict: 'ERROR', reason: `候補${i + 1}を取得できません: ${r.state === 'missing' ? r.message : '前の工程が終わっていません'}` }
    if (r.secret) return { verdict: 'ERROR', reason: SECRET_IN_CHECK }
    if (r.value.k === 'invalid') return { verdict: 'ERROR', reason: `候補${i + 1}に入力エラーがあります` }
    if (r.value.k === 'json' && Array.isArray(r.value.v)) { empty ||= r.value.v.length === 0; values.push(...r.value.v.map((v) => ({ value: fromJson(v), sensitive: r.sensitive }))) }
    else if (r.value.k !== 'unset') values.push(r)
  }
  // 明細が0件なのは、未設定とは違う。対象外とすると、照会の条件を誤ったときに気付けない
  if (empty && values.length === 0) return { verdict: 'ERROR', reason: '期待する明細が0件です。0件を確かめるときは、件数の検証を使ってください' }
  return { values, sensitive: values.some((v) => v.sensitive) }
}
const constant = (v: { value: Value; sensitive: boolean }) => (): Resolved => ({ state: 'ok', ...v })

function evaluateIn(check: Check, resolve: Resolve): Outcome {
  const list = candidates(check.list ?? [], resolve)
  if ('verdict' in list) return list
  if (list.values.length === 0) return { verdict: 'SKIP', reason: '候補がすべて未設定のため、検証していません' }
  const actual = resolve(check.actual)
  const side: Binding = { from: 'ref', path: 'candidate' }
  const results = list.values.map((v) => evaluateCheck({ ...check, op: 'eq', actual: check.actual, expected: side }, (b) => (b === side ? constant(v)() : actual)))
  const hit = results.find((r) => r.verdict === 'PASS') ?? results.find((r) => r.verdict === 'ERROR')
  const hidden = list.sensitive || (actual.state === 'ok' && actual.sensitive)
  const expected = hidden ? MASK : list.values.map((v) => plain(v.value))
  const kept = hidden && results[0]!.actual !== undefined ? MASK : results[0]!.actual
  if (hit) return { ...hit, expected, actual: kept }
  return { verdict: 'FAIL', reason: hidden ? 'どの候補とも一致しません' : `どの候補とも一致しません（候補 ${list.values.slice(0, 10).map((v) => describe(v.value)).join('、')}${list.values.length > 10 ? ` ほか${list.values.length - 10}件` : ''}）`, expected, actual: kept }
}

function rowsOf(r: Resolved, label: string): unknown[] | Outcome {
  if (r.state !== 'ok') return { verdict: 'ERROR', reason: `${label}を取得できません: ${r.state === 'missing' ? r.message : '前の工程が終わっていません'}` }
  if (r.secret) return { verdict: 'ERROR', reason: SECRET_IN_CHECK }
  return r.value.k === 'json' && Array.isArray(r.value.v) ? r.value.v : { verdict: 'ERROR', reason: `${label}が明細ではありません` }
}

const SHOWN = 20
/** 集まりとして比べる。文字と数値の違いは、候補の型にそろえて吸収する */
function evaluateSet(rule: SetRule, resolve: Resolve, negated: boolean): Outcome {
  const r = resolve(rule.actual)
  const actual = rowsOf(r, '実測値')
  if (!Array.isArray(actual)) return actual
  // 明細の条件と同じく、0件を反転して合格にしない
  if (negated && actual.length === 0) return { verdict: 'ERROR', reason: '明細が0件です。0件を確かめるときは、件数の検証を使ってください', actual: '0行' }
  const list = candidates(rule.list, resolve)
  if ('verdict' in list) return list
  if (list.values.length === 0) return { verdict: 'SKIP', reason: '期待値がすべて未設定のため、検証していません' }
  if (list.values.some((v) => v.value.k === 'json')) return { verdict: 'ERROR', reason: '期待値が行の集まりです。比べる列を選んでください' }
  if (actual.some((v) => typeof v === 'object' && v !== null)) return { verdict: 'ERROR', reason: '実測値が行の集まりです。比べる列を選んでください' }
  const hidden = list.sensitive || (r.state === 'ok' && r.sensitive)
  const left = new Map(actual.map((v) => [JSON.stringify(v), fromJson(v)]))
  // 1件ずつ比べると件数の2乗の時間がかかるため、期待の型ごとに、そろえた値の索引を作る
  const indexes = new Map<string, Map<string | undefined, string[]>>()
  const matched = new Set<string>()
  const lacking: Value[] = []
  for (const e of list.values) {
    const type = e.value.k as Type | 'null'
    if (!indexes.has(type)) indexes.set(type, Map.groupBy(left.keys(), (k) => canonical(left.get(k)!, type, {})))
    const key = canonical(e.value, type, {})
    const hits = key === undefined ? undefined : indexes.get(type)!.get(key)
    if (hits) for (const k of hits) matched.add(k)
    else lacking.push(e.value)
  }
  const extra = rule.set === 'contains' ? [] : [...left].filter(([k]) => !matched.has(k)).map(([, v]) => v)
  const names = (vs: Value[]): string => (hidden ? `${vs.length}件` : `${vs.slice(0, SHOWN).map(describe).join('、')}${vs.length > SHOWN ? ` ほか${vs.length - SHOWN}件` : ''}`)
  const ok = lacking.length === 0 && extra.length === 0
  return {
    verdict: ok ? 'PASS' : 'FAIL', expected: hidden ? MASK : list.values.slice(0, 1000).map((v) => plain(v.value)), actual: hidden ? MASK : actual.slice(0, 1000),
    reason: ok ? '期待どおり' : [lacking.length > 0 && `足りない値: ${names(lacking)}`, extra.length > 0 && `余分な値: ${names(extra)}`].filter(Boolean).join(' / '),
  }
}

function evaluateRows(rule: Extract<Rule, { rows: 'equal' }>, resolve: Resolve, shared?: ReadShared): Outcome {
  const source = rule.expected
  let expected: Row[]
  const error = (reason: string): Outcome => ({ verdict: 'ERROR', reason })
  const read = (b: Binding): Extract<Resolved, { state: 'ok' }> | Outcome => {
    const r = resolve(b)
    return r.state !== 'ok' ? error(`期待値を取得できません: ${r.state === 'missing' ? r.message : '前の工程が終わっていません'}`) : r.secret ? error(SECRET_IN_CHECK) : r
  }
  if (source.from === 'table') {
    expected = []
    for (const r of source.rows) {
      const row: Row = {}
      for (const [k, b] of Object.entries(r)) { const v = read(b); if ('verdict' in v) return v; row[k] = v }
      expected.push(row)
    }
  } else if (source.from === 'shared') {
    const set = shared?.(source.path)
    if (!set || typeof set === 'string') return error(set ?? '共通データの明細は、検証でだけ使えます')
    expected = set.rows
    if (source.match) {
      const { column, value } = source.match
      const want = read(value)
      if ('verdict' in want) return want
      if (want.value.k === 'unset') return { verdict: 'SKIP', reason: '期待する明細の指定が未設定のため、検証していません' }
      if (!set.columns.some((c) => c.key === column)) return error(`期待する明細に、列 ${column} がありません`)
      const side: Binding = { from: 'ref', path: 'row' }
      expected = expected.filter((r) => evaluateCheck({ op: 'eq', actual: side, expected: value }, (b) => (b === side ? { state: 'ok', ...r[column]! } : want)).verdict === 'PASS')
    }
  } else {
    const r = read(source)
    if ('verdict' in r) return r
    if (r.value.k === 'unset') return { verdict: 'SKIP', reason: '期待値が未設定のため、検証していません' }
    const rows = rowsOf(r, '期待値')
    if (!Array.isArray(rows)) return rows
    if (rows.some((x) => typeof x !== 'object' || x === null)) return error('期待値が、列を持つ行の明細ではありません')
    expected = rows.map((x) => Object.fromEntries(rule.columns.flatMap((c) => (Object.hasOwn(x as object, c.expected) ? [[c.expected, { value: fromJson((x as Record<string, unknown>)[c.expected]), sensitive: r.sensitive }]] : []))))
  }
  // 0件どうしを「一致」とすると、期待の指定を誤ったときに気付けない
  if (expected.length === 0) return error('期待する明細が0件です。0件を確かめるときは、件数の検証を使ってください')
  const actual = resolve(rule.actual)
  const rows = rowsOf(actual, '実測値')
  if (!Array.isArray(rows)) return rows
  const hidden = actual.state === 'ok' && actual.sensitive
  const r = compareRows(rule, rows, expected, evaluateCheck, (c) => (c.sensitive || hidden ? MASK : plain(c.value) ?? '（未設定）'), canonical)
  if (r.error) return error(r.error)
  const { counts } = r
  const reason = [counts.missing > 0 && `足りない行 ${counts.missing}件`, counts.extra > 0 && !rule.allowExtra && `余分な行 ${counts.extra}件`, counts.different > 0 && `値の違い ${counts.different}件`].filter(Boolean).join('、')
  return { verdict: r.ok ? 'PASS' : 'FAIL', reason: r.ok ? '期待どおり' : reason, expected: `${counts.expected}行`, actual: r.ok ? `${counts.actual}行` : { rows: counts.actual, missing: r.missing, extra: rule.allowExtra ? [] : r.extra, different: r.different } }
}

function evaluateEach(rule: Extract<Rule, { each: unknown }>, resolve: Resolve, shared: ReadShared | undefined, negated: boolean): Outcome {
  const source = resolve(rule.of)
  const rows = rowsOf(source, '明細')
  if (!Array.isArray(rows)) return rows
  // 0件を「すべて成り立つ」とすると、照会の条件を誤ったときに気付けない。否定の中では、反転して合格にならないようエラーにする
  if (rows.length === 0) return { verdict: negated ? 'ERROR' : 'FAIL', reason: '明細が0件です', actual: '0行' }
  const sensitive = source.state === 'ok' && source.sensitive
  const children = rows.map((row) => {
    const column = (b: Binding): Resolved => {
      const path = (b as { path: string }).path
      const found = digJson(row, path.split('.').slice(1))
      return found.found ? { state: 'ok', value: fromJson(found.value), sensitive } : { state: 'missing', message: `明細に列 ${path.slice(4)} がありません` }
    }
    return evaluateRule(rule.rule, (b) => {
      if (isRowRef(b)) return column(b)
      if (b.from !== 'calc') return resolve(b)
      // 行の値を固定値に置き換えてから、ふつうの計算として解く
      let failed: Resolved | undefined
      const filled = mapBinding(b, (x) => {
        if (!isRowRef(x)) return x
        const r = column(x)
        if (r.state === 'ok' && r.value.k !== 'json') return { from: 'const', value: r.value, ...(r.sensitive && { sensitive: true }) }
        failed ??= r.state === 'ok' ? { state: 'missing', message: '計算に使えるのは、1つの値だけです' } : r
        return x
      })
      return failed ?? resolve(filled)
    }, shared, negated)
  })
  const at = (v: Verdict): number[] => children.flatMap((c, i) => (c.verdict === v ? [i] : []))
  const pick = rule.each === 'every' ? (['FAIL', 'ERROR', 'PASS'] as const) : (['PASS', 'ERROR', 'FAIL'] as const)
  const verdict = pick.find((v) => at(v).length > 0)
  const actual = `${rows.length}行`
  if (!verdict) return { verdict: 'SKIP', reason: '評価した行がありません', actual }
  if (verdict === 'PASS') return { verdict, reason: '期待どおり', actual }
  const list = at(verdict)
  const detail = list.slice(0, 10).map((i) => `${i + 1}行目: ${children[i]!.reason}`).join(' / ')
  return { verdict, actual, reason: rule.each === 'some' && verdict === 'FAIL' ? `条件に合う行がありません（${detail}${list.length > 10 ? ' …' : ''}）` : `${list.length}行が条件に合いません（${detail}${list.length > 10 ? ' …' : ''}）` }
}

function evaluateRegistered(rule: Extract<Rule, { registered: string }>, resolve: Resolve): Outcome {
  const [def, run] = [Object.hasOwn(REGISTERED, rule.registered) ? REGISTERED[rule.registered] : undefined, Object.hasOwn(VERIFIERS, rule.registered) ? VERIFIERS[rule.registered] : undefined]
  if (!def || !run) return { verdict: 'ERROR', reason: `検証 ${rule.registered} は登録されていません` }
  const args: Record<string, string> = {}
  let sensitive = false
  for (const a of def.args) {
    const r = Object.hasOwn(rule.args, a.name) ? resolve(rule.args[a.name]!) : undefined
    if (r?.state !== 'ok') return { verdict: 'ERROR', reason: `${a.title}を取得できません${r ? `: ${r.state === 'missing' ? r.message : '前の工程が終わっていません'}` : ''}` }
    if (r.secret) return { verdict: 'ERROR', reason: SECRET_IN_CHECK }
    if (r.value.k === 'unset') return { verdict: 'SKIP', reason: `${a.title}が未設定のため、検証していません` }
    const v = asText(r.value)
    if (v === undefined) return { verdict: r.value.k === 'null' ? 'FAIL' : 'ERROR', reason: r.value.k === 'null' ? `${a.title}が NULL です` : `${a.title}の値を使えません` }
    args[a.name] = v
    sensitive ||= r.sensitive
  }
  const actual = sensitive ? MASK : Object.fromEntries(def.args.map((a) => [a.title, args[a.name]]))
  try {
    const reason = run(args)
    return { verdict: reason ? 'FAIL' : 'PASS', reason: !reason ? '期待どおり' : sensitive ? '条件に合いません' : reason, actual }
  } catch (err) {
    if (err instanceof BadArgument) return { verdict: 'ERROR', reason: sensitive ? '値を読めません' : err.message, actual }
    throw err
  }
}

export function evaluateRule(rule: Rule, resolve: Resolve, shared?: ReadShared, /** 「成り立たない」の中にある */ negated = false): Outcome {
  if ('op' in rule) return evaluateCheck(rule, resolve)
  if ('rows' in rule) return evaluateRows(rule, resolve, shared)
  if ('each' in rule) return evaluateEach(rule, resolve, shared, negated)
  if ('set' in rule) return evaluateSet(rule, resolve, negated)
  if ('registered' in rule) return evaluateRegistered(rule, resolve)
  if ('not' in rule) {
    const r = evaluateRule(rule.not, resolve, shared, !negated)
    if (r.verdict !== 'PASS' && r.verdict !== 'FAIL') return r
    return r.verdict === 'FAIL' ? { verdict: 'PASS', reason: '期待どおり', children: [r] } : { verdict: 'FAIL', reason: '成り立たないはずの条件が成り立ちました', children: [r] }
  }
  const all = 'all' in rule
  const children = (all ? rule.all : rule.any).map((r) => evaluateRule(r, resolve, shared, negated))
  const has = (v: Verdict): Outcome | undefined => children.find((c) => c.verdict === v)
  // all は最も悪い結果、any は最も良い結果を採る。対象外は数えない
  const decided = all ? has('FAIL') ?? has('ERROR') ?? has('PASS') : has('PASS') ?? has('ERROR') ?? has('FAIL')
  if (!decided) return { verdict: 'SKIP', reason: '評価した条件がありません', children }
  const reasons = children.filter((c) => c.verdict === decided.verdict).map((c) => c.reason)
  return { verdict: decided.verdict, reason: decided.verdict === 'PASS' ? '期待どおり' : reasons.join(' / '), children }
}
